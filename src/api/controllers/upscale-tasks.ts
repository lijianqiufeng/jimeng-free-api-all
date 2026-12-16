import { officialAssetReader, officialUpscaleImage } from "./official-image-export.ts";
import { assertNewAccountAllowed } from "@/lib/account-priority.ts";
import crypto from "node:crypto";
import { database, saveMedia } from "@/lib/database.ts";
import { encrypt, decrypt, markFailure, markSuccess, readAccountSessionById } from "@/lib/account-pool.ts";
import util from "@/lib/util.ts";
import logger from "@/lib/logger.ts";
import { accountFailureCooldown, resolveAuthorization } from "./auth.ts";
import { agentUpscalePrompt, createAgentObservation, usableAgentId, type AgentObservation, type AgentUpscaleResolution } from "./agent-upscale-protocol.ts";
import {
  consumeAgentStream,
  ensureAgentWorkspace,
  prepareAgentAttachment,
  queryAgentHistory,
  recoverAgentSession,
  startAgentConversation,
  subscribeAgentWorkspace,
} from "./agent-upscale-client.ts";
import { upscaleTaskInput } from "./upscale-task-contract.ts";

const UNCONFIRMED = "提交结果未确认；为避免重复扣积分未自动重提";
const RISK_4013 = "即梦安全风控拒绝了本次请求（4013：疑似存在异常行为）；未自动重提，请前往即梦网页检查账号安全验证或联系即梦支持";
const GENERIC_FAIL = "即梦提交失败或结果未确认；未自动重提，请检查账号积分、权限和即梦生成记录";
const WAIT_TIMEOUT = "即梦任务等待超时，未重新生成；上游可能继续运行，请检查即梦记录";
const NO_PROGRESS_TIMEOUT = "即梦会话等待超时：10分钟内未返回任务编号或结果，已停止等待；上游可能继续运行，未自动重提，请检查即梦记录与积分";

function attachmentHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}
const CANCELED = "已停止等待；即梦已接收的任务可能继续运行，积分以即梦结算为准";
const CONFLICT = "任务 ID 已使用，不能替换参数或归属";
const NOT_FOUND = "任务不存在";
const DEADLINE_MS = 10 * 60_000;
const NO_PROGRESS_DEADLINE_MS = 10 * 60_000;
const QUERY_THROTTLE_MS = 5000;
const HISTORY_POLL_MS = 30_000;

type UpscaleTask = {
  id: string;
  owner: number;
  fingerprint: string;
  resolution: AgentUpscaleResolution;
  detail_strength: number | null;
  status: "submitting" | "running" | "succeeded" | "failed" | "canceled";
  account_id: string;
  credential: string;
  workspace_id: string;
  conversation_id: string;
  reference_uri: string;
  reference_item_id: string;
  provider_task_id: string;
  history_id: string;
  provider_label: string;
  credits_used: number | null;
  result: string;
  error: string;
  deadline: number;
  paid_started_at: number;
  checked_at: number;
};

database.exec(`CREATE TABLE IF NOT EXISTS agent_upscale_tasks (
  id TEXT PRIMARY KEY,
  owner INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  resolution TEXT NOT NULL DEFAULT '8k',
  status TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  credential TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  reference_uri TEXT NOT NULL DEFAULT '',
  reference_item_id TEXT NOT NULL DEFAULT '',
  provider_task_id TEXT NOT NULL DEFAULT '',
  history_id TEXT NOT NULL DEFAULT '',
  provider_label TEXT NOT NULL DEFAULT '',
  credits_used INTEGER,
  result TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  deadline INTEGER NOT NULL,
  paid_started_at INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL DEFAULT 0
)`);

const taskColumns = new Set((database.prepare("PRAGMA table_info(agent_upscale_tasks)").all() as Array<{ name: string }>).map((column) => column.name));
if (!taskColumns.has("reference_uri")) database.exec("ALTER TABLE agent_upscale_tasks ADD COLUMN reference_uri TEXT NOT NULL DEFAULT ''");
if (!taskColumns.has("reference_item_id")) database.exec("ALTER TABLE agent_upscale_tasks ADD COLUMN reference_item_id TEXT NOT NULL DEFAULT ''");
if (!taskColumns.has("account_id")) database.exec("ALTER TABLE agent_upscale_tasks ADD COLUMN account_id TEXT NOT NULL DEFAULT ''");
if (!taskColumns.has("history_id")) database.exec("ALTER TABLE agent_upscale_tasks ADD COLUMN history_id TEXT NOT NULL DEFAULT ''");
if (!taskColumns.has("resolution")) database.exec("ALTER TABLE agent_upscale_tasks ADD COLUMN resolution TEXT NOT NULL DEFAULT '8k'");
if (!taskColumns.has("detail_strength")) database.exec("ALTER TABLE agent_upscale_tasks ADD COLUMN detail_strength INTEGER");
if (!taskColumns.has("paid_started_at")) database.exec("ALTER TABLE agent_upscale_tasks ADD COLUMN paid_started_at INTEGER NOT NULL DEFAULT 0");

database.prepare("UPDATE agent_upscale_tasks SET status = 'failed', credential = '', error = ? WHERE status = 'submitting' AND conversation_id = '' AND provider_task_id = ''").run(UNCONFIRMED);
database.prepare("UPDATE agent_upscale_tasks SET status = 'running' WHERE status = 'submitting' AND (conversation_id != '' OR provider_task_id != '')").run();

const monitors = new Map<string, Promise<void>>();
const inflightPaid = new Set<string>();
const liveObservations = new Map<string, AgentObservation>();
const historyReads = new Map<string, { controller: AbortController; work: Promise<void> }>();

const get = (id: string) => database.prepare("SELECT * FROM agent_upscale_tasks WHERE id = ?").get(id) as UpscaleTask | undefined;
const active = (task?: UpscaleTask | null) => Boolean(task && (task.status === "submitting" || task.status === "running"));

function publicTask(task: UpscaleTask) {
  const body: Record<string, unknown> = {
    id: task.id,
    status: task.status === "submitting" ? "running" : task.status,
    resolution: task.resolution,
    detailStrength: task.detail_strength ?? undefined,
    providerLabel: task.provider_label || null,
  };
  // Tool submission commerce is a price quote; a failed generation can refund it.
  if (task.status === "succeeded" && task.credits_used != null) body.creditsUsed = task.credits_used;
  if (task.result) body.data = JSON.parse(task.result);
  if (task.error) body.error = task.error;
  return body;
}

function isAmbiguousNetworkError(error: unknown) {
  const value = error as { code?: string; message?: string };
  const code = String(value?.code || "");
  if (["ETIMEDOUT", "ECONNABORTED", "ECONNRESET", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE", "ERR_CANCELED"].includes(code)) return true;
  const message = String(value?.message || "");
  return /(?:ETIMEDOUT|ECONNABORTED|ECONNRESET)\b/.test(message) || /(?:^|\s)timeout(?:\s|$)/i.test(message);
}

function isRisk4013(error: unknown) {
  return /\b4013\b/.test(String((error as { message?: string })?.message || error || ""));
}

function sameUpscaleOrigin(previous: UpscaleTask, current: UpscaleTask) {
  return current.owner === previous.owner && current.account_id === previous.account_id
    && current.fingerprint === previous.fingerprint && current.resolution === previous.resolution
    && current.workspace_id === previous.workspace_id && current.conversation_id === previous.conversation_id
    && current.reference_uri === previous.reference_uri && current.reference_item_id === previous.reference_item_id;
}

function restoreObservation(task: UpscaleTask): AgentObservation {
  const observation = createAgentObservation(task.conversation_id);
  const submitId = usableAgentId(task.provider_task_id);
  const historyId = usableAgentId(task.history_id);
  if (submitId) observation.submitId = submitId;
  if (historyId) observation.historyId = historyId;
  if (task.provider_label) observation.providerLabel = task.provider_label;
  if (task.credits_used != null) observation.creditsUsed = Number(task.credits_used);
  return observation;
}

function persistObservation(id: string, observation: AgentObservation) {
  const task = get(id);
  if (!active(task)) return;
  const submitId = usableAgentId(observation.submitId) || usableAgentId(task!.provider_task_id) || "";
  const historyId = usableAgentId(observation.historyId) || usableAgentId(task!.history_id) || "";
  const conversationId = usableAgentId(observation.conversationId) || task!.conversation_id || "";
  const label = observation.providerLabel || task!.provider_label || "";
  const credits = observation.creditsUsed != null ? observation.creditsUsed : task!.credits_used;
  if (conversationId === task!.conversation_id && submitId === task!.provider_task_id && historyId === task!.history_id
    && label === task!.provider_label && credits === task!.credits_used) return;
  database.prepare("UPDATE agent_upscale_tasks SET conversation_id = ?, provider_task_id = ?, history_id = ?, provider_label = ?, credits_used = ? WHERE id = ? AND status IN ('submitting', 'running')")
    .run(conversationId, submitId, historyId, label, credits ?? null, id);
}

function watchObservation(id: string, observation: AgentObservation): AgentObservation {
  const proxy = new Proxy(observation, {
    set(target, prop, value) {
      if (Reflect.get(target, prop) === value) return true;
      Reflect.set(target, prop, value);
      if (prop === "submitId" || prop === "historyId" || prop === "providerLabel" || prop === "creditsUsed" || prop === "conversationId") {
        persistObservation(id, target);
      }
      return true;
    },
  });
  liveObservations.set(id, proxy);
  return proxy;
}

function stopLiveObservation(id: string): void {
  historyReads.get(id)?.controller.abort();
  const observation = liveObservations.get(id);
  if (observation) observation.complete = true;
  liveObservations.delete(id);
}

function failTask(id: string, error: string, cause?: unknown, cooldownMs?: number | null) {
  stopLiveObservation(id);
  const task = get(id);
  if (!active(task)) return;
  const updated = database.prepare("UPDATE agent_upscale_tasks SET status = 'failed', credential = '', error = ? WHERE id = ? AND status IN ('submitting', 'running')").run(error, id);
  if (!updated.changes || !task!.account_id) return;
  if (cooldownMs != null) markFailure(task!.account_id, cooldownMs);
  else {
    const classified = accountFailureCooldown(cause);
    if (classified != null) markFailure(task!.account_id, classified);
  }
}

function deadlineFailMessage(task: UpscaleTask) {
  if (!task.conversation_id && !task.provider_task_id) return UNCONFIRMED;
  return WAIT_TIMEOUT;
}

function failClosedIfPastDeadline(id: string, cause?: unknown) {
  const task = get(id);
  if (!task || !active(task) || Date.now() < task.deadline) return false;
  failTask(id, deadlineFailMessage(task), cause);
  return true;
}

function noProgressDeadline(task: UpscaleTask): number {
  if (!task.conversation_id || task.provider_task_id || task.history_id) return task.deadline;
  const started = task.paid_started_at || task.deadline - DEADLINE_MS;
  return Math.min(task.deadline, started + NO_PROGRESS_DEADLINE_MS);
}

function failClosedIfNoProgress(id: string, task = get(id)): boolean {
  if (!task || !active(task) || !task.conversation_id || task.provider_task_id || task.history_id || Date.now() < noProgressDeadline(task)) return false;
  stopLiveObservation(id);
  if (task.error !== NO_PROGRESS_TIMEOUT) database.prepare("UPDATE agent_upscale_tasks SET error = ? WHERE id = ? AND status = 'running'").run(NO_PROGRESS_TIMEOUT, id);
  return true;
}

function succeedTask(id: string, observation: AgentObservation) {
  const task = get(id);
  if (!active(task)) return false;
  const urls = observation.urls.filter((url) => /^https:\/\//i.test(url));
  if (!urls.length) return false;
  const label = observation.providerLabel || task!.provider_label || "";
  const credits = observation.creditsUsed != null ? observation.creditsUsed : task!.credits_used;
  const updated = database.prepare("UPDATE agent_upscale_tasks SET status = 'succeeded', result = ?, provider_label = ?, credits_used = ?, credential = '', error = '' WHERE id = ? AND status IN ('submitting', 'running')")
    .run(JSON.stringify(urls.map((url) => ({ url }))), label, credits, id);
  if (!updated.changes) return false;
  stopLiveObservation(id);
  for (const url of urls) saveMedia("image", url, `jimeng-agent-${task!.resolution}`, agentUpscalePrompt(task!.resolution, task!.detail_strength ?? undefined), "");
  if (task!.account_id) markSuccess(task!.account_id);
  return true;
}

function applyTerminal(id: string, observation: AgentObservation) {
  if (observation.failed) {
    failTask(id, observation.failed);
    return true;
  }
  if (observation.urls.length) return succeedTask(id, observation);
  return false;
}

function refreshHistory(id: string, token: string, observation: AgentObservation): Promise<void> {
  const pending = historyReads.get(id);
  if (pending) return pending.work;
  const task = get(id);
  if (!active(task)) return Promise.resolve();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  const work = readHistory(id, token, observation, controller.signal).finally(() => {
    clearTimeout(timer);
    if (historyReads.get(id)?.work === work) historyReads.delete(id);
  });
  historyReads.set(id, { controller, work });
  return work;
}

async function readHistory(id: string, token: string, observation: AgentObservation, signal: AbortSignal) {
  const task = get(id);
  if (!task || !active(task) || signal.aborted) return;
  // Keep asynchronous repairs private until both SSE writers and the stored row
  // still agree with the exact binding from the start of this read.
  const { conversationId, submitId, historyId } = observation;
  let next = { ...observation, urls: [...observation.urls] };
  const unchanged = () => {
    const current = get(id);
    return !signal.aborted && current && active(current) && sameUpscaleOrigin(task, current)
      && current.provider_task_id === task.provider_task_id && current.history_id === task.history_id
      && conversationId === task.conversation_id && observation.conversationId === conversationId
      && observation.submitId === submitId && observation.historyId === historyId && !observation.complete;
  };
  if (!historyId && task.workspace_id && conversationId) {
    const repaired = await recoverAgentSession(token, task.workspace_id, next, signal, task.reference_uri, task.resolution, Date.now() >= task.deadline);
    if (!unchanged()) return;
    if (repaired) {
      if (repaired.conversationId !== conversationId || !repaired.submitId || !repaired.historyId) return;
      next = repaired;
    }
  }
  if (!next.complete) {
    await queryAgentHistory(token, next, signal, task.workspace_id, task.reference_uri, task.resolution, Date.now() >= task.deadline);
    if (!unchanged() || next.conversationId !== conversationId) return;
  }
  database.transaction(() => { Object.assign(observation, next); persistObservation(id, observation); })();
}

function classifySubmitFailure(id: string, error: unknown, paidAttempted: boolean) {
  const task = get(id);
  if (!active(task)) return;
  if (isRisk4013(error)) {
    failTask(id, RISK_4013, error);
    return;
  }
  if (paidAttempted && isAmbiguousNetworkError(error)) {
    // The Agent may have accepted the conversation before resetting the socket.
    // Preserve its IDs and credential for read-only subscription; never resend.
    database.prepare("UPDATE agent_upscale_tasks SET status = 'running' WHERE id = ? AND status = 'submitting'").run(id);
    ensureMonitor(id);
    return;
  }
  const cooldown = accountFailureCooldown(error);
  failTask(id, publicSubmitFailure(error), error, cooldown);
}

function publicSubmitFailure(error: unknown) {
  const message = String((error as { message?: unknown })?.message || "").trim();
  if (/^即梦/.test(message) && message.length <= 160 && !/https?:|sessionid|jm_|Cookie|token=/i.test(message)) {
    return message;
  }
  return GENERIC_FAIL;
}

function promoteReadOnly(task: UpscaleTask) {
  if (inflightPaid.has(task.id) || task.status !== "submitting" || !task.conversation_id) return task;
  database.prepare("UPDATE agent_upscale_tasks SET status = 'running' WHERE id = ? AND status = 'submitting' AND conversation_id != ''").run(task.id);
  return get(task.id) || task;
}

async function runMonitor(id: string, context?: { observation?: AgentObservation; token: string; workspaceId: string }) {
  let task = get(id);
  if (!task || !active(task)) return;
  if (!task.conversation_id && !task.provider_task_id && Date.now() >= task.deadline) {
    failTask(id, UNCONFIRMED);
    return;
  }
  if (!task.credential) {
    failClosedIfPastDeadline(id);
    return;
  }
  task = promoteReadOnly(task);
  if (task.status !== "running") {
    failClosedIfPastDeadline(id);
    return;
  }
  const token = context?.token || decrypt(task.credential);
  const workspaceId = context?.workspaceId || task.workspace_id;
  const observation = liveObservations.get(id) || context?.observation || watchObservation(id, restoreObservation(task));
  let finalCheck: Promise<void> | undefined;
  const finishWaiting = () => finalCheck ||= (async () => {
    try { await refreshHistory(id, token, observation); } catch { /* Original result remains unconfirmed; never infer provider failure. */ }
    if (applyTerminal(id, observation) || !active(get(id))) return;
    stopLiveObservation(id);
    if (get(id)?.error !== WAIT_TIMEOUT) database.prepare("UPDATE agent_upscale_tasks SET error = ? WHERE id = ? AND status = 'running'").run(WAIT_TIMEOUT, id);
  })();
  if (Date.now() >= task.deadline) {
    await finishWaiting();
    return;
  }
  let nextHistoryAt = 0;
  let checkingHistory = false;
  let lastHistory = observation.historyId;
  let lastSubmit = observation.submitId;
  const checked = () => {
    nextHistoryAt = Date.now() + HISTORY_POLL_MS;
    lastHistory = observation.historyId;
    lastSubmit = observation.submitId;
  };
  // One monitor owns polling until terminal, cancellation or the original deadline.
  // A subscription may close normally or disconnect before the image is ready.
  let stopPolling!: () => void;
  const stopped = new Promise<void>(resolve => { stopPolling = resolve; });
  const historyPoll = setInterval(() => {
    const current = get(id);
    if (!active(current) || liveObservations.get(id) !== observation) return stopPolling();
    if (Date.now() >= current!.deadline) { void finishWaiting().finally(stopPolling); return; }
    if (failClosedIfNoProgress(id, current)) return stopPolling();
    if (checkingHistory || Date.now() < nextHistoryAt && lastHistory === observation.historyId && lastSubmit === observation.submitId) return;
    checkingHistory = true;
    checked();
    void refreshHistory(id, token, observation).then(() => applyTerminal(id, observation)).catch((error) => {
      if (Date.now() >= (get(id)?.deadline ?? Infinity)) { void finishWaiting(); return; }
      if (isRisk4013(error)) failTask(id, RISK_4013, error);
      else {
        const current = get(id);
        const cooldown = accountFailureCooldown(error);
        if (active(current) && current!.account_id && cooldown != null) markFailure(current!.account_id, cooldown);
      }
    }).finally(() => { checkingHistory = false; });
  }, 1000);
  historyPoll.unref();
  try {
    try { if (observation.historyId || !context) { checked(); await refreshHistory(id, token, observation); } } catch (error) {
      if (Date.now() >= (get(id)?.deadline ?? Infinity)) { await finishWaiting(); return; }
      if (isRisk4013(error)) {
        failTask(id, RISK_4013, error);
        return;
      }
      const cooldown = accountFailureCooldown(error);
      if (task.account_id && cooldown != null) markFailure(task.account_id, cooldown);
    }
    if (applyTerminal(id, observation)) return;
    if (!active(get(id))) return;
    if (Date.now() >= (get(id)?.deadline ?? Infinity)) { await finishWaiting(); return; }
    if (failClosedIfNoProgress(id)) return;
    if (workspaceId && observation.conversationId) {
      await subscribeAgentWorkspace(token, workspaceId, observation, noProgressDeadline(get(id) || task));
      if (applyTerminal(id, observation) || !active(get(id))) return;
      if (Date.now() >= (get(id)?.deadline ?? Infinity)) { await finishWaiting(); return; }
      checked();
      try { await refreshHistory(id, token, observation); } catch (error) {
        if (Date.now() >= (get(id)?.deadline ?? Infinity)) { await finishWaiting(); return; }
        if (isRisk4013(error)) {
          failTask(id, RISK_4013, error);
          return;
        }
        const cooldown = accountFailureCooldown(error);
        if (task.account_id && cooldown != null) markFailure(task.account_id, cooldown);
      }
      if (applyTerminal(id, observation)) return;
    }
    const current = get(id);
    if (current && active(current) && Date.now() >= current.deadline) await finishWaiting();
    else failClosedIfNoProgress(id);
  } catch (error) {
    if (Date.now() >= (get(id)?.deadline ?? Infinity)) { await finishWaiting(); return; }
    if (isRisk4013(error)) {
      classifySubmitFailure(id, error, true);
      return;
    }
    const current = get(id);
    if (!current || !active(current)) return;
    const cooldown = accountFailureCooldown(error);
    if (current.account_id && cooldown != null) markFailure(current.account_id, cooldown);
  } finally {
    if (liveObservations.get(id) === observation && active(get(id))) await stopped;
    clearInterval(historyPoll);
  }
}

function ensureMonitor(id: string, context?: { observation?: AgentObservation; token: string; workspaceId: string }) {
  if (monitors.has(id)) return;
  const work = runMonitor(id, context).finally(() => {
    if (monitors.get(id) === work) monitors.delete(id);
  });
  monitors.set(id, work);
}

async function consumePaidStream(
  id: string,
  stream: NodeJS.ReadableStream,
  observation: AgentObservation,
  token: string,
  workspaceId: string,
) {
  const task = get(id);
  if (!task || !active(task)) return;
  try {
    ensureMonitor(id, { observation, token, workspaceId });
    await consumeAgentStream(stream, observation, task.deadline);
    if (liveObservations.get(id) !== observation || applyTerminal(id, observation)) return;
    if (!active(get(id))) return;
    try { await refreshHistory(id, token, observation); } catch (error) {
      const cooldown = accountFailureCooldown(error);
      if (task.account_id && cooldown != null) markFailure(task.account_id, cooldown);
      if (isRisk4013(error)) {
        failTask(id, RISK_4013, error);
        return;
      }
    }
    if (applyTerminal(id, observation)) return;
    ensureMonitor(id, { observation, token, workspaceId });
  } catch (error) {
    // Once the paid handshake succeeded, a body transport error is not a rejection.
    if (isRisk4013(error)) classifySubmitFailure(id, error, true);
    else if (active(get(id)) && !applyTerminal(id, observation)) ensureMonitor(id, { observation, token, workspaceId });
  }
}

async function orchestrate(input: { id: string; image: string; resolution: AgentUpscaleResolution; detailStrength?: number }, token: string, accountId: string) {
  const id = input.id;
  const stillSubmitting = () => {
    const current = get(id);
    if (!current || current.status !== "submitting") return current;
    if (Date.now() >= current.deadline) {
      failTask(id, WAIT_TIMEOUT);
      return get(id);
    }
    return current;
  };
  if (stillSubmitting()?.status !== "submitting") return;
  const attachment = await prepareAgentAttachment(input.image, token);
  logger.info(`即梦参考图已解析 host=${attachmentHost(attachment.url)} width=${attachment.width} height=${attachment.height}`);
  database.prepare("UPDATE agent_upscale_tasks SET reference_uri = ?, reference_item_id = ? WHERE id = ? AND status = 'submitting'")
    .run(attachment.uri, attachment.itemId || "", id);
  if (stillSubmitting()?.status !== "submitting") return;
  // Reuse this account's last upscale workspace; task conversation IDs isolate receipts.
  const previousWorkspace = accountId ? database.prepare("SELECT workspace_id FROM agent_upscale_tasks WHERE account_id = ? AND workspace_id != '' ORDER BY rowid DESC LIMIT 1").get(accountId) as { workspace_id: string } | undefined : undefined;
  const workspaceId = previousWorkspace?.workspace_id || await ensureAgentWorkspace(accountId, token);
  database.prepare("UPDATE agent_upscale_tasks SET workspace_id = ? WHERE id = ? AND status = 'submitting'").run(workspaceId, id);
  if (stillSubmitting()?.status !== "submitting") return;
  if (accountId) assertNewAccountAllowed(accountId);
  inflightPaid.add(id);
  const conversationId = util.uuid();
  database.prepare("UPDATE agent_upscale_tasks SET conversation_id = ?, paid_started_at = ? WHERE id = ? AND status = 'submitting'").run(conversationId, Date.now(), id);
  let paidAttempted = false;
  try {
    const pending = stillSubmitting();
    if (pending?.status !== "submitting") return;
    paidAttempted = true;
    const started = await startAgentConversation(token, workspaceId, attachment, conversationId, pending.deadline, input.resolution, input.detailStrength);
    database.prepare("UPDATE agent_upscale_tasks SET status = 'running' WHERE id = ? AND status = 'submitting'").run(id);
    const observation = watchObservation(id, started.observation);
    persistObservation(id, observation);
    void consumePaidStream(id, started.stream, observation, token, workspaceId);
  } catch (error) {
    classifySubmitFailure(id, error, paidAttempted);
  } finally {
    inflightPaid.delete(id);
  }
}

export async function createUpscaleTask(owner: number, authorization: string, body: unknown, requestedAccountId?: string) {
  const input = upscaleTaskInput(body);
  // Legacy 8K task IDs hashed only id and image. Preserve that fingerprint across upgrades.
  const fingerprintInput = input.resolution === "8k" && input.detailStrength === undefined ? { id: input.id, image: input.image } : input;
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify(fingerprintInput)).digest("hex");
  const previous = get(input.id);
  if (previous) {
    if (previous.owner !== owner || previous.fingerprint !== fingerprint) return { status: 409, body: { error: CONFLICT } };
    return { status: 200, body: publicTask(previous) };
  }
  const credential = await resolveAuthorization(authorization, requestedAccountId, `jimeng-${input.resolution}`, true);
  const reserved = database.prepare("INSERT OR IGNORE INTO agent_upscale_tasks (id, owner, fingerprint, resolution, detail_strength, status, credential, account_id, deadline) VALUES (?, ?, ?, ?, ?, 'submitting', ?, ?, ?)")
    .run(input.id, owner, fingerprint, input.resolution, input.detailStrength ?? null, encrypt(credential.token), credential.accountId || "", Date.now() + DEADLINE_MS);
  if (!reserved.changes) return createUpscaleTask(owner, authorization, body, requestedAccountId);
  void orchestrate(input, credential.token, credential.accountId || "").catch((error) => classifySubmitFailure(input.id, error, false));
  return { status: 202, body: publicTask(get(input.id)!) };
}

async function originalAccountDownload(task: UpscaleTask, body: Record<string, unknown>, requestedAccountId?: string, exportTimeoutMs?: number) {
  if (task.status !== "succeeded" || !task.account_id || requestedAccountId !== task.account_id || !task.history_id || !task.provider_task_id
    || !Array.isArray(body.data) || !body.data.length) return { status: 200, body };
  let url: string | undefined;
  try {
    const token = readAccountSessionById(task.account_id);
    url = await officialUpscaleImage(officialAssetReader(token, exportTimeoutMs), task.history_id, task.provider_task_id);
  } catch { /* An unavailable official export does not discard the completed original result. */ }
  const current = get(task.id);
  if (!current || current.owner !== task.owner || current.account_id !== task.account_id || current.history_id !== task.history_id
    || current.provider_task_id !== task.provider_task_id || current.status !== task.status || current.conversation_id !== task.conversation_id || current.workspace_id !== task.workspace_id)
    return { status: 409, body: { error: "原高清任务已变化，未重新生成" } };
  return { status: 200, body: url ? { ...body, data: [{ ...body.data[0], url }, ...body.data.slice(1)], officialExport: true } : body };
}

export async function queryUpscaleTask(owner: number, id: string, refreshResult = false, requestedAccountId?: string) {
  let task = get(id);
  if (!task || task.owner !== owner) return { status: 404, body: { error: NOT_FOUND } };
  if (requestedAccountId && requestedAccountId !== task.account_id) return { status: 404, body: { error: NOT_FOUND } };
  if (refreshResult && task.status === "running" && Date.now() >= task.deadline && !inflightPaid.has(id)) {
    if (!task.account_id || requestedAccountId !== task.account_id || !task.workspace_id || !task.conversation_id) {
      return { status: 409, body: { error: "原高清回执不完整，未重新生成" } };
    }
    const live = liveObservations.get(id) || watchObservation(id, restoreObservation(task));
    try {
      await refreshHistory(id, readAccountSessionById(task.account_id), live);
      const updated = get(id);
      if (!updated || !sameUpscaleOrigin(task, updated) || updated.status === "canceled") {
        return { status: 409, body: { error: "原高清任务已变化，未重新生成" } };
      }
      applyTerminal(id, live);
      const saved = get(id)!;
      // Leave time within the Canvas client's 25-second original-result query.
      return await originalAccountDownload(saved, publicTask(saved), requestedAccountId, 7_000);
    } catch {
      return { status: 503, body: { error: "原高清结果暂时无法读取，未重新生成" } };
    } finally {
      if (!monitors.has(id) && liveObservations.get(id) === live) liveObservations.delete(id);
    }
  }
  if (refreshResult && ["succeeded", "failed"].includes(task.status)) {
    if (!task.account_id || requestedAccountId !== task.account_id || !task.workspace_id || !task.conversation_id || !task.provider_task_id || !task.history_id) return { status: 409, body: { error: "原高清回执不完整，未重新生成" } };
    const observation = restoreObservation(task);
    try {
      const token = readAccountSessionById(task.account_id);
      const result = await queryAgentHistory(token, observation, AbortSignal.timeout(15_000), task.workspace_id, task.reference_uri, task.resolution, true);
      if (result.status !== "succeeded" || observation.historyId !== task.history_id || observation.submitId !== task.provider_task_id) return { status: 503, body: { error: "原高清结果暂时无法读取，未重新生成" } };
      const current = get(id);
      if (!current || current.status !== task.status || current.account_id !== task.account_id || current.history_id !== task.history_id || current.provider_task_id !== task.provider_task_id || current.workspace_id !== task.workspace_id || current.conversation_id !== task.conversation_id) return { status: 409, body: { error: "原高清任务已变化，未重新生成" } };
      return originalAccountDownload(current, { ...publicTask(current), status: "succeeded", error: undefined, data: result.urls.map((url) => ({ url })) }, requestedAccountId);
    } catch {
      return { status: 503, body: { error: "原高清结果暂时无法读取，未重新生成" } };
    }
  }
  if (task.status === "submitting" && task.conversation_id && !inflightPaid.has(id)) task = promoteReadOnly(task);
  const now = Date.now();
  if (active(task) && !inflightPaid.has(id) && !monitors.has(id) && !historyReads.has(id)
    && (now >= task.deadline || task.credential) && now - task.checked_at >= QUERY_THROTTLE_MS) {
    database.prepare("UPDATE agent_upscale_tasks SET checked_at = ? WHERE id = ?").run(now, id);
    ensureMonitor(id);
    task = get(id)!;
  }
  return originalAccountDownload(task, publicTask(task), requestedAccountId);
}

export function cancelUpscaleTask(owner: number, id: string) {
  if (!/^[A-Za-z0-9_-]{16,100}$/.test(id)) return { status: 400, body: { error: "任务 ID 无效" } };
  const previous = get(id);
  if (previous && previous.owner !== owner) return { status: 404, body: { error: NOT_FOUND } };
  stopLiveObservation(id);
  database.prepare("INSERT OR IGNORE INTO agent_upscale_tasks (id, owner, fingerprint, status, deadline) VALUES (?, ?, '', 'canceled', ?)").run(id, owner, Date.now());
  database.prepare("UPDATE agent_upscale_tasks SET status = 'canceled', credential = '', error = ? WHERE id = ? AND status IN ('submitting', 'running', 'canceled')").run(CANCELED, id);
  return { status: 200, body: publicTask(get(id)!) };
}
