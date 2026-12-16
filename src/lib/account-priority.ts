import { database } from "./database.ts";
import { parseJimengCreditFloors, spendableJimengCredits } from "./credit-floor.ts";
import { assertJimengPriorityRevision, jimengNewAccountAllowed, jimengPriorityReceipt, parseJimengAccountPriority, type JimengPriorityReceipt } from "./account-priority-contract.ts";

export const accountPriority = parseJimengAccountPriority(process.env.JIMENG_ACCOUNT_PRIORITY);
export const accountPriorityReceipt = jimengPriorityReceipt(accountPriority, parseJimengCreditFloors());
database.exec("CREATE TABLE IF NOT EXISTS jimeng_account_priority(id INTEGER PRIMARY KEY CHECK(id=1),receipt_json TEXT NOT NULL)");
database.transaction(() => {
    const row = database.prepare("SELECT receipt_json FROM jimeng_account_priority WHERE id=1").get() as { receipt_json: string } | undefined;
    const previous: JimengPriorityReceipt | null = row ? JSON.parse(row.receipt_json) : null;
    assertJimengPriorityRevision(accountPriorityReceipt, previous);
    if (accountPriorityReceipt && JSON.stringify(previous) !== JSON.stringify(accountPriorityReceipt)) database.prepare("INSERT INTO jimeng_account_priority(id,receipt_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET receipt_json=excluded.receipt_json").run(JSON.stringify(accountPriorityReceipt));
}).immediate();

export const newAccountAllowed = (id: string, paid = true) => !paid && id !== accountPriority?.primaryAccountId || jimengNewAccountAllowed(accountPriority, id);
export class AccountPriorityError extends Error {}
export function assertNewAccountAllowed(id: string, paid = true) {
    if (!newAccountAllowed(id, paid)) throw new AccountPriorityError("当前账号已停止接收新任务，未提交生成；原任务账号保持");
}

type Candidate = { id: string; status: { totalCredit: number | null; error?: string; checkedAt: string | null } };

const earlyVideoRetirement = accountPriority?.primaryVideoShortfallLimit === 2;
if (earlyVideoRetirement) {
    database.exec(`CREATE TABLE IF NOT EXISTS jimeng_primary_video_checks (
        seq INTEGER PRIMARY KEY, account_id TEXT NOT NULL, task_id TEXT NOT NULL,
        insufficient INTEGER NOT NULL CHECK(insufficient IN (0,1)), UNIQUE(account_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS idx_jimeng_primary_video_checks_recent ON jimeng_primary_video_checks(account_id, seq DESC)`);
}

export function newVideoAccountAllowed(id: string, connection = database) {
    if (!newAccountAllowed(id)) return false;
    if (!earlyVideoRetirement || id !== accountPriority?.primaryAccountId) return true;
    const recent = connection.prepare("SELECT insufficient FROM jimeng_primary_video_checks WHERE account_id=? ORDER BY seq DESC LIMIT 2").all(id) as Array<{ insufficient: number }>;
    return recent.length < 2 || recent.some(({ insufficient }) => insufficient === 0);
}

/** Called in the same write transaction as admission or freezing the full quote. */
export function recordPrimaryVideoCheck(connection: typeof database, accountId: string, taskId: string, insufficient: boolean) {
    if (earlyVideoRetirement && accountId === accountPriority?.primaryAccountId && newVideoAccountAllowed(accountId, connection)) {
        // A queued task can become affordable before it is assigned. A confirmed full quote ends that streak.
        connection.prepare(`INSERT INTO jimeng_primary_video_checks(account_id,task_id,insufficient) VALUES(?,?,?)
            ON CONFLICT(account_id,task_id) DO UPDATE SET insufficient=0, seq=(SELECT max(seq)+1 FROM jimeng_primary_video_checks)
            WHERE excluded.insufficient=0 AND jimeng_primary_video_checks.insufficient=1`).run(accountId, taskId, Number(insufficient));
    }
}

export function confirmedVideoFunding(account: Candidate, quote: number | undefined, held: number) {
    const balance = spendableJimengCredits(account.id, account.status.totalCredit);
    const age = Date.now() - Date.parse(account.status.checkedAt || "");
    if (account.status.error || balance === null || !(age >= 0 && age < 10_000) || quote === undefined || !Number.isFinite(quote) || quote <= 0 || !Number.isFinite(held) || held < 0) return;
    return balance - held >= Math.max(5, quote);
}

/** Funding is checked before busy slots: a funded primary waits, without spending the fallback. */
export function preferredNewAccountIds(accounts: Candidate[], paid: boolean, minimumCredits?: ReadonlyMap<string, number>, reserved?: ReadonlyMap<string, number>) {
    if (!accountPriority || !paid) return undefined;
    const primary = accounts.find((account) => account.id === accountPriority.primaryAccountId && newAccountAllowed(account.id));
    if (primary) {
        const quote = minimumCredits ? minimumCredits.get(primary.id) : 5;
        if (confirmedVideoFunding(primary, quote, reserved?.get(primary.id) ?? 0) !== false) return new Set([primary.id]);
    }
    return new Set([accountPriority.fallbackAccountId]);
}
