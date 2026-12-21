import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import axios from "axios";
import CRC32 from "crc-32";
import models from "./fixtures/seedance-models.json";
import standardModel from "./fixtures/seedance20-model.json";
import { database, createApiKey, validateApiKey } from "@/lib/database.ts";
import pool from "@/lib/account-pool.ts";
import { createTask, queryTask, cancelTask, runVideoQueueTick } from "@/api/controllers/tasks.ts";
import { taskInput, taskResult } from "@/api/controllers/task-contract.ts";
import { resolveVideoModelConfig } from "@/api/controllers/models.ts";
import { submitSeedanceVideo } from "@/api/controllers/seedance.ts";
import { seedanceInput } from "@/api/controllers/seedance-contract.ts";
import { generateVideo, generateVideoWithRetry } from "@/api/controllers/videos.ts";
import { checkResult } from "@/api/controllers/core.ts";

let submits = 0, fail = "", draft: any, payload: any, historyStatus = 50, historyCookie = "", fetchFails = false, uploaded = 0, userReads = 0, referenceDuration = 3;
const receipts = new Map<string, string>();
test("risk diagnostics preserve only the explicit reason and safe upstream trace ID", () => {
  const response = (data: any) => ({ data, status: 200 }) as any;
  assert.throws(() => checkResult(response({ ret: 4013, errmsg: "risk rejected", fail_starling_key: "web_risk_control_message_reject_generation", logid: "202610080123456789ABCDEF" })), (error: any) => error.upstreamCode === 4013 && error.riskReason === "web_risk_control_message_reject_generation" && error.upstreamLogId === "202610080123456789ABCDEF");
  assert.throws(() => checkResult(response({ ret: "4013", errmsg: "risk rejected", fail_starling_key: "https://private.test/token", logid: "cookie=secret" })), (error: any) => error.upstreamCode === 4013 && !error.riskReason && !error.upstreamLogId);
});
const vodStages: string[] = [];
childProcess.execFile = ((_file: string, _args: string[], _options: unknown, callback: Function) => {
  const child = new EventEmitter();
  queueMicrotask(() => {
    callback(null, JSON.stringify({ format: { duration: referenceDuration }, streams: [{ codec_type: "video", width: 1280, height: 720, avg_frame_rate: "24/1" }, { codec_type: "audio" }] }));
    child.emit("close", 0);
  });
  return child;
}) as any;
globalThis.fetch = async url => {
  assert.match(String(url), /^https:\/\/fixture\.tos-cn-beijing\.volces\.com\//);
  if (fetchFails) throw Error("mock reference outage");
  return new Response(new Uint8Array(20), { headers: { "content-length": "20" } });
};
axios.defaults.adapter = async config => {
  const path = new URL(String(config.url)).pathname;
  if (path.endsWith("/benefit_metadata") || path.endsWith("/batch_get_user_benefit")) {
    const types = JSON.parse(String(config.data)).query_list[0].benefit_type_list;
    const data = path.endsWith("/benefit_metadata") ? { metadata_list: [{ resource_type: "aigc", resource_id: "generate_video", benefits_pay_strategy: types.map((benefit_type: string) => ({ benefit_type, unit: "second", credit_strategy: { credit_limits: [{ role: "all" }], credit_pricing_info: { min_charge_cnt: 1, credit_unit_price: String(config.headers?.Cookie).includes("fixture-poor") ? 8 : 6, original_credit_unit_price: 26 } } })) }] } : { asset_list: types.map((benefit_type: string) => ({ resource_type: "aigc", resource_id: "generate_video", benefit_type, asset_details: [{ pay_mode: "UserCredit", role: "all" }] })) };
    return { data: { ret: "0", data }, status: 200, statusText: "OK", headers: {}, config };
  }

  const url = String(config.url), ok = (data: unknown) => ({ data: { ret: "0", data }, status: 200, statusText: "OK", headers: {}, config });
  const raw = (data: unknown) => ({ ...ok(data), data });
  const parsed = new URL(url), action = parsed.searchParams.get("Action");
  if (parsed.hostname === "vod.bytedanceapi.com") {
    assert.equal(parsed.searchParams.get("Version"), "2020-11-19");
    assert.equal(parsed.searchParams.get("SpaceName"), "fake");
    assert.match(String(config.headers?.Authorization), /^AWS4-HMAC-SHA256 Credential=fake\/[0-9]{8}\/cn-north-1\/vod\/aws4_request,/);
    assert.ok(config.headers?.["X-Amz-Security-Token"]);
    vodStages.push(action!);
    if (action === "ApplyUploadInner") {
      assert.equal(parsed.searchParams.get("FileType"), "video"); assert.equal(parsed.searchParams.get("IsInner"), "1");
      return raw({ ResponseMetadata: {}, Result: { InnerUploadAddress: { UploadNodes: [{ UploadHost: "vod-upload.test", SessionKey: "fixture-session", StoreInfos: [{ StoreUri: "fixture-path", Auth: "fixture-auth" }] }] } } });
    }
    assert.equal(action, "CommitUploadInner");
    assert.deepEqual(JSON.parse(String(config.data)), { SessionKey: "fixture-session", Functions: [{ name: "GetMeta" }] });
    return raw({ ResponseMetadata: {}, Result: { Results: [{ Vid: "fixture-vid", VideoMeta: { Duration: 3, Width: 1280, Height: 720 } }] } });
  }
  if (parsed.hostname === "vod-upload.test") {
    assert.equal(config.method, "post"); assert.equal(parsed.pathname, "/upload/v1/fixture-path");
    assert.equal(config.headers?.["X-Storage-U"], "1234567890123456789");
    const phase = parsed.searchParams.get("phase"); vodStages.push(phase!);
    if (phase === "init") return raw({ code: 2000, data: { uploadid: "fixture-id" } });
    assert.equal(parsed.searchParams.get("uploadid"), "fixture-id");
    if (phase === "transfer") { assert.equal(config.headers?.["Content-CRC32"], (CRC32.buf(Buffer.from(config.data as any)) >>> 0).toString(16).padStart(8, "0")); return raw({ code: 2000 }); }
    assert.equal(phase, "finish"); assert.match(String(config.data), /^1:[a-f0-9]{8}$/);
    return raw({ code: 2000, data: { key: "fixture-path" } });
  }
  if (url.includes("Action=ApplyImageUpload")) return raw({ Result: { UploadAddress: { UploadHosts: ["upload.test"], StoreInfos: [{ StoreUri: `frame-${uploaded + 1}`, Auth: "fake" }], SessionKey: "fake" } } });
  if (url.startsWith("https://upload.test/")) { uploaded++; return raw({ code: 2000 }); }
  if (url.includes("Action=CommitImageUpload")) return raw({ Result: { Results: [{ Uri: `frame-${uploaded}` }] } });
  if (url.endsWith("/video_generate/get_common_config")) return ok({ models: [...models, standardModel] });
  if (url.endsWith("/get_common_config")) return ok({});
  if (url.endsWith("/user_credit")) return ok({ credit: { gift_credit: 500, purchase_credit: 0, vip_credit: 0 } });
  if (url.includes("/passport/account/info/v2")) { userReads++; return raw({ message: "success", data: { user_id: 1234567890123456789, user_id_str: "1234567890123456789", user_info: { is_vip: true } } }); }
  if (new URL(url).pathname.endsWith("/get_upload_token")) return ok({ access_key_id: "fake", secret_access_key: "fake", session_token: "fake", space_name: "fake" });
  if (url.endsWith("/aigc_draft/generate")) {
    submits++; payload = JSON.parse(String(config.data)); draft = JSON.parse(payload.draft_content);
    if (fail === "timeout") throw Object.assign(Error("timeout"), { code: "ETIMEDOUT" });
    if (fail) return { ...ok({}), data: { ret: fail === "numeric1006" ? 1006 : fail, errmsg: "private failure" } };
    const prompt = draft.component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0].prompt;
    const historyId = `history-${submits}`; receipts.set(prompt, historyId);
    return ok({ aigc_data: { history_record_id: historyId } });
  }
  if (url.endsWith("/get_history_by_ids")) {
    historyCookie = String(config.headers?.Cookie || config.headers?.cookie || "");
    const id = JSON.parse(String(config.data)).history_ids[0];
    return ok({ [id]: { status: historyStatus, item_list: [{ video: { transcoded_video: { origin: { video_url: "https://result.test/output.mp4" } } } }] } });
  }
  throw Error(`unmocked network: ${new URL(url).pathname}`);
};
const key = createApiKey("isolated video"), owner = validateApiKey(key.key).apiKeyId!, auth = `Bearer ${key.key}`;
pool.create({ name: "13800005777_超级", sessionId: "fixed-video-account" });
const base = { model: "jimeng-video-seedance-2.5", prompt: "蓝色小球滚动", ratio: "16:9", resolution: "720p", duration: 4, references: [] };
const get = (id: string) => database.prepare("SELECT * FROM canvas_tasks WHERE id=?").get(id) as any;
async function waitFor(id: string, status: string) {
  const end = Date.now() + 3000;
  while (get(id)?.status !== status && Date.now() < end) await new Promise(r => setTimeout(r, 5));
  assert.equal(get(id)?.status, status);
}

test("five official models use dynamic resolutions, frame counts and ordinary commerce", async () => {
  const expected = [
    ["jimeng-video-seedance-2.0", "dreamina_seedance_40_pro", ["720p"], 15],
    ["jimeng-video-seedance-2.5", "dreamina_seedance_45_pro", ["480p", "720p", "1080p"], 30],
    ["jimeng-video-seedance-2.0-mini", "dreamina_seedance_40_mini", ["720p"], 15],
    ["jimeng-video-seedance-2.0-fast-vip", "dreamina_seedance_40_vision", ["720p"], 15],
    ["jimeng-video-seedance-2.0-vip", "dreamina_seedance_40_pro_vision", ["720p", "1080p", "4k"], 15],
  ] as const;
  for (const [model, req, resolutions, max] of expected) {
    const config = await resolveVideoModelConfig(model, "fixed-video-account");
    assert.equal(config.modelReqKey, req);
    assert.deepEqual(config.supportedResolutions, resolutions);
    assert.ok(config.supportedDurations.includes(4) && config.supportedDurations.includes(max));
    assert.ok(!config.benefits["720p"].includes("long_video"));
    await assert.rejects(generateVideo(model, "fixture", {}, "fixed-video-account"), /\/v1\/tasks/);
    await assert.rejects(generateVideoWithRetry(req, "fixture", {}, "fixed-video-account"), /\/v1\/tasks/);
    const id = `video_fixture_${model.replaceAll(".", "_")}`;
    const input = { ...base, model, id };
    const before = submits;
    historyStatus = 20;
    await Promise.all([createTask(owner, auth, input), createTask(owner, auth, input)]);
    await waitFor(id, "running");
    assert.equal(submits, before + 1);
    const params = draft.component_list[0].abilities.gen_video.text_to_video_params;
    assert.equal(params.model_req_key, req);
    assert.equal(params.video_gen_inputs[0].duration_ms, 4000);
    assert.equal(params.video_gen_inputs[0].resolution, "720p");
    assert.ok(!payload.extend.m_video_commerce_info.benefit_type.includes("long_video"));
    if (max === 30) assert.equal(payload.extend.m_video_commerce_info.benefit_type, "seedance_25_720p_no_input_video_output");
    if (model === "jimeng-video-seedance-2.0") assert.equal(payload.extend.m_video_commerce_info.benefit_type, "dreamina_video_seedance_20_pro");
    assert.equal((await queryTask(owner + 1, id)).status, 404);
    database.prepare("UPDATE canvas_tasks SET deadline=? WHERE id=?").run(Date.now() - 1, id);
    historyStatus = 20;
    assert.equal((await queryTask(owner, id)).body.status, "running");
    assert.ok(get(id).credential, "超时仍保留已受理视频的查询凭据");
    historyStatus = 50;
    database.prepare("UPDATE canvas_tasks SET checked_at=0 WHERE id=?").run(id);
    assert.equal((await queryTask(owner, id)).body.status, "succeeded");
    assert.ok(historyCookie.includes("fixed-video-account"));
    assert.equal((await createTask(owner, auth, input)).body.status, "succeeded");
    assert.equal(submits, before + 1);
  }
});

test("standard 2.0 uses the official reference-video commerce branch and rejects unsupported settings", async () => {
  const model = "jimeng-video-seedance-2.0", image = "data:image/png;base64," + readFileSync("tests/fixtures/seedance-reference.png").toString("base64");
  const references = [{ kind: "image", url: image }, { kind: "image", url: image }, { kind: "video", url: "https://fixture.tos-cn-beijing.volces.com/a.mp4" }, { kind: "audio", url: "https://fixture.tos-cn-beijing.volces.com/a.mp3" }];
  const before = submits, previousUploads = uploaded;
  await submitSeedanceVideo(seedanceInput({ ...base, model, references }), "fixed-video-account", { beforeSubmit() {}, onQuoted() {}, onSubmitted() {} });
  assert.equal(submits, before + 1);
  assert.equal(payload.extend.m_video_commerce_info.benefit_type, "dreamina_video_seedance_20_video_add");
  assert.deepEqual(payload.extend.m_video_commerce_info_list, [payload.extend.m_video_commerce_info]);
  const input = draft.component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0].unified_edit_input;
  assert.deepEqual(input.material_list.map((m: any) => m.material_type), ["image", "image", "video", "audio"]);
  assert.deepEqual(input.meta_list.slice(0, 4).map((m: any) => m.material_ref.material_idx), [0, 1, 2, 3]);
  assert.equal(uploaded, previousUploads + 2);
  assert.throws(() => seedanceInput({ ...base, model, resolution: "1080p" }));
  assert.throws(() => seedanceInput({ ...base, model, duration: 16 }));
  assert.throws(() => seedanceInput({ ...base, model, references: Array(10).fill(references[0]) }));
  await assert.rejects(generateVideoWithRetry("seedance-2.0-pro", "fixture", {}, "fixed-video-account"), /\/v1\/tasks/);
  const commercial = standardModel.commercial_config;
  try {
    standardModel.commercial_config = {} as any;
    await assert.rejects(submitSeedanceVideo(seedanceInput({ ...base, model }), "new-no-commerce-fixture", { beforeSubmit() {}, onQuoted() {}, onSubmitting() { assert.fail(); }, onSubmitted() { assert.fail(); } }), /计费项未确认/);
  } finally { standardModel.commercial_config = commercial; }
  assert.equal(submits, before + 1);
});
test("unsupported parameters and internal URLs fail before any paid request", () => {
  for (const change of [{ duration: -1 }, { n: 2 }, { resolution: "4k" }, { ratio: "adaptive" }, { model: "jimeng-video-seedance-2.0-mini", duration: 30 }, { references: [{ kind: "video", url: "http://127.0.0.1/private" }] }]) assert.throws(() => taskInput({ ...base, id: "video_invalid_12345", ...change }));
  assert.equal(taskResult({ a: { status: 40 } }, "a", "video").status, "failed");
});
test("legacy video and chat aliases cannot bypass the durable queue", async () => {
  const before = submits;
  for (const model of ["jimeng-video-seedance-1.5-pro", "jimeng-video-3.0", "seedance-1.0"]) {
    await assert.rejects(generateVideo(model, "fixture", {}, "fixed-video-account"), /\/v1\/tasks/);
    await assert.rejects(generateVideoWithRetry(model, "fixture", {}, "fixed-video-account"), /\/v1\/tasks/);
  }
  assert.equal(submits, before);
});
test("all multimodal references must upload, preserving material order", async () => {
  const image = `data:image/png;base64,${readFileSync("tests/fixtures/seedance-reference.png").toString("base64")}`;
  const references = [{ kind: "image", url: image }, { kind: "image", url: image }, { kind: "video", url: "https://fixture.tos-cn-beijing.volces.com/a.mp4" }, { kind: "audio", url: "https://fixture.tos-cn-beijing.volces.com/a.mp3" }];
  let submitted = "";
  vodStages.length = 0;
  const previousReads = userReads, previousUploads = uploaded;
  let submitting = 0;
  await submitSeedanceVideo(seedanceInput({ ...base, references }), "fixed-video-account", { beforeSubmit() {}, onQuoted() {}, onSubmitting() { submitting++; assert.equal(vodStages.at(-1), "CommitUploadInner"); }, onSubmitted(id) { submitted = id; } });
  assert.ok(submitted);
  assert.equal(submitting, 1);
  assert.equal(userReads, previousReads + 1, "全部参考音视频复用一次真实账号 UID 查询");
  assert.deepEqual(vodStages, ["ApplyUploadInner", "init", "transfer", "finish", "CommitUploadInner", "ApplyUploadInner", "init", "transfer", "finish", "CommitUploadInner"]);
  const unified = draft.component_list[0].abilities.gen_video.text_to_video_params.video_gen_inputs[0].unified_edit_input;
  assert.deepEqual(unified.material_list.map((x: any) => x.material_type), ["image", "image", "video", "audio"]);
  assert.deepEqual(unified.meta_list.slice(0, 4).map((x: any) => x.material_ref.material_idx), [0, 1, 2, 3]);
  assert.deepEqual(unified.material_list.slice(0, 2).map((x: any) => [x.image_info.image_uri, x.image_info.width, x.image_info.height]), [[`frame-${previousUploads + 1}`, 512, 512], [`frame-${previousUploads + 2}`, 512, 512]]);
  assert.equal(payload.extend.m_video_commerce_info.benefit_type, "seedance_25_720p_output");
  const before = submits; fetchFails = true;
  await assert.rejects(submitSeedanceVideo(seedanceInput({ ...base, references }), "fixed-video-account", { beforeSubmit() {}, onQuoted() {}, onSubmitting() { assert.fail(); }, onSubmitted() { assert.fail(); } }), /参考视频 1：读取失败，未提交生成/);
  fetchFails = false; assert.equal(submits, before);
});
test("two simultaneous VIP inputs queue on one account and keep independent receipts and results", async () => {
  const before = submits;
  const inputs = [1, 2].map(index => ({ ...base, model: "jimeng-video-seedance-2.0-vip", id: `video_concurrent_${index}_1234567890`, prompt: `并行脚本${index}` }));
  await Promise.all(inputs.map(input => createTask(owner, auth, input)));
  for (const input of inputs) {
    await runVideoQueueTick();
    const deadline = Date.now() + 3000;
    while (!get(input.id).history_id && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(get(input.id).history_id);
    assert.equal((await queryTask(owner, input.id)).body.status, "succeeded");
  }
  assert.equal(submits, before + 2);
  assert.equal(new Set(inputs.map(input => get(input.id).history_id)).size, 2);
  for (const input of inputs) assert.equal(get(input.id).history_id, receipts.get(input.prompt));
  const results = await Promise.all(inputs.map(input => queryTask(owner, input.id)));
  assert.ok(results.every(result => result.body.status === "succeeded"));
  await Promise.all(inputs.map(input => createTask(owner, auth, input)));
  assert.equal(submits, before + 2);
});

test("short-video preparation errors survive the durable queue without a paid submission or account hold", async () => {
  const id = "video_short_1234567890", before = submits;
  referenceDuration = 1.5;
  try {
    await createTask(owner, auth, { ...base, id, references: [{ kind: "video", url: "https://fixture.tos-cn-beijing.volces.com/short.mp4" }] });
    await runVideoQueueTick(); await waitFor(id, "failed");
    assert.match((await queryTask(owner, id)).body.error, /参考视频 1：时长 1.5 秒，不足即梦要求的 2 秒.*未提交生成/);
    assert.equal(submits, before); assert.equal(get(id).provider_hold, 0); assert.equal(get(id).paid_started_at, 0);
  } finally { referenceDuration = 3; }
});

test("cancel before POST cannot dispatch; insufficient credit, ambiguous errors and 4013 never retry", async () => {
  const canceled = "video_cancel_1234567890", before = submits;
  cancelTask(owner, canceled);
  assert.equal((await createTask(owner, auth, { ...base, id: canceled })).status, 409);
  assert.equal(submits, before);
  for (const failure of ["1006", "numeric1006", "5000", "4013", "timeout"]) {
    fail = failure; const id = `video_failure_${failure}_1234567890`, input = { ...base, id };
    database.prepare("UPDATE jimeng_accounts SET cooldown_until=NULL").run();
    await createTask(owner, auth, input); await runVideoQueueTick(); await waitFor(id, failure === "timeout" ? "uncertain" : "failed");
    assert.equal(Boolean(get(id).provider_hold), failure === "timeout");
    const count = submits;
    await createTask(owner, auth, input); await queryTask(owner, id);
    assert.equal(submits, count);
    assert.ok(!JSON.stringify((await queryTask(owner, id)).body).includes("private failure"));
    if (["1006", "numeric1006", "5000"].includes(failure)) {
      assert.match(get(id).error, /积分不足.*上游已拒绝/);
      assert.doesNotMatch(get(id).error, /结果未确认/);
      assert.equal(get(id).history_id, "");
    }
  }
  fail = "";
});

