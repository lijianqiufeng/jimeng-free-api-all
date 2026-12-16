import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  AGENT_4K_UPSCALE_PROMPT,
  AGENT_UPSCALE_PROMPT,
  buildAgentConversation,
  createAgentObservation,
  feedAgentSse,
  findAgentUpscaleAsset,
  confirmAgentUpscaleAsset,
  mergeAgentHistory,
  mergeAgentSession,
  repairAgentUpscaleReceipt,
  usableAgentId,
} from "@/api/controllers/agent-upscale-protocol.ts";

const attachment = {
  uri: "tos-test-original",
  url: "https://fixture.invalid/original.webp",
  width: 768,
  height: 1024,
};

test("page history restores only the exact conversation's server tool receipt", () => {
  const state = createAgentObservation("our-conversation");
  const receipt = (submit: string) => ({ content_parts: [{ text: JSON.stringify({ data: JSON.stringify({ data: {
    submit_id: submit, history_id: "generation-history", commerce_info: { credit_count: 4 },
  } }) }) }] });
  mergeAgentSession(state, { asset_list: [
    { agent_conversation_session: { conversation_session: { conversation_id: "other-conversation", mapping: {
      tool: { author: { role: "tool" }, content: receipt("wrong-task") },
    } } } },
    { agent_conversation_session: { conversation_session: { conversation_id: "our-conversation", history_id: "not-generation", mapping: {
      tool: { author: { role: "tool" }, content: receipt("our-task") },
      user: { author: { role: "user" }, content: receipt("prompt-injection") },
      assistant: { author: { role: "assistant" }, content: receipt("only-prose") },
    } } } },
  ] });
  assert.equal(state.conversationId, "our-conversation");
  assert.equal(state.submitId, "our-task");
  assert.equal(state.historyId, "generation-history");
  assert.equal(state.creditsUsed, 4);
  assert.equal(state.complete, false);
  assert.deepEqual(state.urls, []);
});

test("automatic 8K request keeps IDs consistent and has no manual image args", () => {
  const request = buildAgentConversation({
    workspaceId: "10001",
    conversationId: "conv-client-test-001",
    messageId: "msg-user-test-001",
    fileId: "file-test-001",
    createdAt: 1700000000000,
    attachment,
  });
  assert.equal(request.conversation_id, "conv-client-test-001");
  assert.equal(request.workspace_id, "10001");
  assert.equal(typeof request.workspace_id, "string");
  assert.equal(request.messages[0].metadata.conversation_id, request.conversation_id);
  assert.equal(request.messages[0].content.content_parts[1].text, AGENT_UPSCALE_PROMPT);
  assert.equal(request.extra_info, JSON.stringify({ dreamina_agent_opt_mode: true }));
  assert.equal(JSON.stringify(request).includes("generate_args"), false);
  const metrics = JSON.parse(request.messages[0].metadata.metrics_extra);
  assert.equal(metrics.prompt, AGENT_UPSCALE_PROMPT);
  assert.equal(metrics.userMessageId, request.messages[0].id);
  assert.equal(metrics.conversationId, request.conversation_id);
  assert.equal("imageId" in metrics, false);
});

test("automatic 4K request changes only the fixed Agent prompt", () => {
  const request = buildAgentConversation({
    workspaceId: "10001", conversationId: "conv-4k-test", messageId: "msg-4k-test",
    fileId: "file-4k-test", createdAt: 1700000000000, attachment, resolution: "4k",
  });
  assert.equal(request.messages[0].content.content_parts[1].text, AGENT_4K_UPSCALE_PROMPT);
  assert.equal(JSON.parse(request.messages[0].metadata.metrics_extra).prompt, AGENT_4K_UPSCALE_PROMPT);
  assert.equal(JSON.stringify(request).includes("generate_args"), false);
});

test("4K forecast resolution remains distinguishable from 8K", () => {
  const state = createAgentObservation("conv-4k-test");
  feedAgentSse(state, `event: system\ndata: ${JSON.stringify({ image_args: { image_resolution_type: "4k" } })}\n\n`);
  assert.equal(state.providerLabel, "4K");
  const history = { data: { history_list: [{ history_record_id: "history-4k-test", status: 21,
    forecast_resolution: "4k", item_list: [{ image: { image_url: "https://fixture.invalid/result-4k.webp" } }] }] } };
  const result = mergeAgentHistory(state, history);
  assert.equal(result.status, "succeeded");
  assert.equal(result.status === "succeeded" && result.providerLabel, "4K");
});

test("SSE and history merge into one provider-marked 8K outcome", () => {
  const state = createAgentObservation("conv-client-test-001");
  feedAgentSse(state, fs.readFileSync("tests/fixtures/agent-8k-success.sse", "utf8"));
  assert.equal(state.conversationId, "conv-server-test-001");
  assert.equal(state.submitId, "submit-test-001");
  assert.equal(state.providerLabel, "8K");
  assert.equal(state.creditsUsed, 4);
  assert.equal(state.complete, false);
  const history = JSON.parse(fs.readFileSync("tests/fixtures/agent-8k-history-success.json", "utf8"));
  const result = mergeAgentHistory(state, history);
  assert.deepEqual(result, {
    status: "succeeded",
    providerLabel: "8K",
    creditsUsed: 4,
    historyId: "history-test-001",
    urls: ["https://fixture.invalid/result-8k.webp"],
  });
});

test("usableAgentId skips protobuf default 0", () => {
  assert.equal(usableAgentId(0), undefined);
  assert.equal(usableAgentId("0"), undefined);
  assert.equal(usableAgentId(7471122), "7471122");
  assert.equal(usableAgentId("7471122"), "7471122");
  assert.equal(usableAgentId(7000000000000000001), undefined);
  assert.equal(usableAgentId("7000000000000000001"), "7000000000000000001");
});

const originalSession = () => JSON.parse(fs.readFileSync("tests/fixtures/agent-original-history-recovery.json", "utf8"));

test("sanitized original tool receipt repairs history without reference IDs overriding it", () => {
  const state = createAgentObservation("conversation-original");
  state.submitId = "submit-original";
  state.historyId = "history-unrelated";
  const fixture = originalSession();
  mergeAgentSession(state, fixture);
  assert.equal(state.historyId, "history-original");
  assert.equal(state.submitId, "submit-original");
  assert.equal(state.creditsUsed, 4);
  const tool = fixture.asset_list[0].agent_conversation_session.conversation_session.mapping["0"];
  feedAgentSse(state, `event: message\ndata: ${JSON.stringify({ ...tool, references: [{ history_record_id: "history-unrelated" }] })}\n\n`);
  feedAgentSse(state, `event: message\ndata: ${JSON.stringify({ author: { role: "assistant" }, content: { history_record_id: "history-unrelated", submit_id: "submit-other" } })}\n\n`);
  feedAgentSse(state, `event: system\ndata: ${JSON.stringify({ type: "conversation_created", conversation_id: "conversation-original", history_record_id: "history-unrelated" })}\n\n`);
  assert.equal(state.historyId, "history-original");
  assert.equal(state.submitId, "submit-original");
});

test("original session recovery refuses another tool submit or conversation", () => {
  const state = createAgentObservation("conversation-original");
  state.submitId = "submit-different";
  state.historyId = "history-unrelated";
  mergeAgentSession(state, originalSession());
  assert.equal(state.historyId, "history-unrelated");
  assert.equal(state.creditsUsed, undefined);
  const other = createAgentObservation("conversation-different");
  mergeAgentSession(other, originalSession());
  assert.equal(other.submitId, undefined);
  assert.equal(other.historyId, undefined);
});

test("conversation_created cannot replace an already bound original conversation", () => {
  for (const bound of ["submitId", "historyId"] as const) {
    const state = createAgentObservation("conversation-original");
    state[bound] = "original-id";
    feedAgentSse(state, `event: system\ndata: ${JSON.stringify({ type: "conversation_created", conversation_id: "conversation-other", history_record_id: "history-other", result_code: 99 })}\n\n`);
    assert.equal(state.conversationId, "conversation-original");
    assert.equal(state[bound], "original-id");
    assert.equal(state.failed, undefined);
  }
});

test("user and assistant JSON cannot establish provider failure or task receipts", () => {
  for (const role of ["user", "assistant"]) {
    const state = createAgentObservation("conversation-original");
    for (const event of ["message", "stream_complete", "error"]) {
      feedAgentSse(state, `event: ${event}\ndata: ${JSON.stringify({ author: { role }, type: "error", success: false, error_code: 99, content: { content_parts: [{ text: JSON.stringify({ result_code: 99, type: "error", submit_id: "submit-fake", history_id: "history-fake" }) }] } })}\n\n`);
    }
    feedAgentSse(state, `event: system\ndata: ${JSON.stringify({ author: { role }, type: "conversation_created", conversation_id: "conversation-fake", history_record_id: "history-fake" })}\n\n`);
    assert.equal(state.conversationId, "conversation-original");
    assert.equal(state.failed, undefined);
    assert.equal(state.complete, false);
    assert.equal(state.submitId, undefined);
    assert.equal(state.historyId, undefined);
  }
});

test("a history with a different explicit submit cannot satisfy this task", () => {
  const state = createAgentObservation("conversation-original");
  state.submitId = "submit-original";
  state.historyId = "history-original";
  assert.deepEqual(mergeAgentHistory(state, { history_list: [{ history_record_id: "history-original", task: { submit_id: "submit-other" }, status: 50, item_list: [{ image: { image_url: "https://fixture.invalid/wrong.webp" } }] }] }), { status: "running" });
  assert.equal(state.complete, false);
});

test("SSE accepts numeric conversation and history ids", () => {
  const state = createAgentObservation("conv-client");
  feedAgentSse(state, `event: system\ndata: ${JSON.stringify({
    type: "conversation_created",
    conversation_id: 19617933949964,
    history_record_id: 7471122,
    data: { submit_id: 0 },
  })}\n\n`);
  assert.equal(state.conversationId, "19617933949964");
  assert.equal(state.historyId, "7471122");
  assert.equal(state.submitId, undefined);
});

test("failed stream_complete is terminal, while an empty successful completion is not", () => {
  const failed = createAgentObservation("conv-failed");
  feedAgentSse(failed, `event: stream_complete\ndata: ${JSON.stringify({ success: false, error_code: 3001, error_message: "private upstream detail" })}\n\n`);
  assert.equal(failed.complete, true);
  assert.equal(failed.failed, "即梦任务失败");
  assert.equal(failed.failed?.includes("private upstream detail"), false);

  const pending = createAgentObservation("conv-pending");
  feedAgentSse(pending, `event: stream_complete\ndata: ${JSON.stringify({ success: true, error_code: 0 })}\n\n`);
  assert.equal(pending.complete, false);
  assert.equal(pending.failed, undefined);
});

test("history merge can use the history id before submit id arrives", () => {
  const state = createAgentObservation("conv-client-test-001");
  state.historyId = "history-test-001";
  const history = JSON.parse(fs.readFileSync("tests/fixtures/agent-8k-history-success.json", "utf8"));
  const result = mergeAgentHistory(state, history);
  assert.equal(result.status, "succeeded");
  assert.equal(state.submitId, "submit-test-001");
  assert.deepEqual(result.status === "succeeded" ? result.urls : [], ["https://fixture.invalid/result-8k.webp"]);
});


test("detail strength is appended only when explicitly changed, including zero and fifty", () => {
  for (const detailStrength of [0, 50, 100]) {
    const request = buildAgentConversation({ workspaceId: "w", conversationId: "c", messageId: "m", fileId: "f", createdAt: 1, attachment, resolution: "8k", detailStrength });
    assert.equal(request.messages[0].content.content_parts[1].text, `帮我8k高清放大，细节生成程度${detailStrength}`);
  }
});

test("image moderation reason is retained for the exact failed upscale history", () => {
  const state = createAgentObservation("ours"); state.historyId = "h";
  const result = mergeAgentHistory(state, { h: { history_record_id: "h", status: 30, fail_code: "2039" } });
  assert.deepEqual(result, { status: "failed", error: "你上传的图片不符合平台规则，请修改后重试" });
});

test("SSE ignores the outgoing user message ID but accepts the genuine upscale receipt", () => {
  const state = createAgentObservation("original-hd-conversation");
  state.requestMessageId = "original-user-message";
  const feed = (data: object) => feedAgentSse(state, `event: message\ndata: ${JSON.stringify(data)}\n\n`);
  feed({ conversation_id: state.conversationId, data: { submit_id: state.requestMessageId } });
  assert.equal(state.submitId, undefined);
  feed({ conversation_id: state.conversationId, data: { submit_id: "confirmed-generation-id", history_id: "confirmed-history-id" } });
  assert.equal(state.submitId, "confirmed-generation-id");
  assert.equal(state.historyId, "confirmed-history-id");
});

test("legacy message ID needs the original source and a unique descendant tool receipt", () => {
  const state = createAgentObservation("original-hd-conversation");
  state.submitId = "original-user-message";
  const load = () => JSON.parse(fs.readFileSync("tests/fixtures/agent-hd-message-id-receipt.json", "utf8"));
  const mapping = (data: any) => data.asset_list[0].agent_conversation_session.conversation_session.mapping;
  const good = repairAgentUpscaleReceipt(state, load(), "fixture-source-uri");
  assert.equal(good?.submitId, "confirmed-generation-id");
  assert.equal(good?.historyId, "confirmed-history-id");
  assert.equal(good?.creditsUsed, 4);
  assert.equal(state.submitId, "original-user-message");
  assert.equal(repairAgentUpscaleReceipt(state, load(), "another-source"), undefined);
  assert.equal(repairAgentUpscaleReceipt({ ...state, historyId: "already-bound" }, load(), "fixture-source-uri"), undefined);
  const missingParent = load();
  mapping(missingParent)["original-tool-call"].metadata.parent_message_id = "different-user-message";
  assert.equal(repairAgentUpscaleReceipt(state, missingParent, "fixture-source-uri"), undefined);
  const userEcho = load();
  mapping(userEcho)["original-tool-result"].author.role = "assistant";
  assert.equal(repairAgentUpscaleReceipt(state, userEcho, "fixture-source-uri"), undefined);
  const ambiguous = load();
  const messages = mapping(ambiguous);
  const second = structuredClone(messages["original-tool-result"]);
  second.content.content_parts[0].text = second.content.content_parts[0].text.replace("confirmed-generation-id", "second-generation-id");
  messages.second = second;
  assert.equal(repairAgentUpscaleReceipt(state, ambiguous, "fixture-source-uri"), undefined);
});

function assetCase() {
  const { page, history, legacy } = JSON.parse(fs.readFileSync("tests/fixtures/agent-hd-asset-recovery.json", "utf8"));
  const state = createAgentObservation("conversation-asset");
  const source = "tos-test-original";
  const read = () => findAgentUpscaleAsset(page, state, source, "8k", "workspace-a");
  const confirm = () => confirmAgentUpscaleAsset(read()!, history, state, source, "8k", "workspace-a");
  const session = page.asset_list[0].agent_conversation_session;
  return { state, read, confirm, page, history, legacy, session, record: session.submit_id_data_map["submission-001"] };
}

test("textual tool confirmation alone is not a receipt; the joined image and history yield the original", () => {
  const { state, legacy, confirm, page } = assetCase();
  mergeAgentSession(state, legacy);
  assert.equal(state.submitId, undefined);
  assert.equal(state.historyId, undefined);
  state.historyId = "chat-001";
  const result = confirm()!;
  assert.equal(result.historyId, "history-001");
  assert.equal(result.submitId, "submission-001");
  assert.deepEqual(result.urls, ["https://fixture.invalid/confirmed-8k.png"]);
  assert.equal(result.providerLabel, "8K");
  assert.equal(result.creditsUsed, undefined);
  assert.equal(state.complete, false);
  assert.equal(findAgentUpscaleAsset(page, state, "tos-test-original", "4k", "workspace-a"), undefined);
});

test("asset binding rejects mismatched workspace, chat, user, source, submission, history and item", () => {
  for (const mismatch of [
    (v: any) => v.session.workspace_id = "other-workspace",
    (v: any) => v.session.conversation_session.conversation_id = "other-chat",
    (v: any) => v.session.conversation_session.mapping["user-001"].author.role = "assistant",
    (v: any) => v.session.conversation_session.mapping["user-001"].content.content_parts[0].file.uri = "other-source",
    (v: any) => v.record.task.submit_id = "other-submit",
    (v: any) => v.record.submit_id = "other-submit",
    (v: any) => v.record.resources[0].key = "other-source",
    (v: any) => v.record.draft_content = "{}",
    (v: any) => v.record.metrics_extra = "{}",
    (v: any) => v.page.item_meta_list[0].item_id = "other-item",
    (v: any) => v.page.item_meta_list[0].agent_history_id = "other-chat",
    (v: any) => v.page.item_meta_list[0].history_id = "other-history",
    (v: any) => v.state.historyId = "bound-history",
    (v: any) => v.state.submitId = "bound-submit",
    (v: any) => v.record.item_list[0].image.large_images[0].height = 2048,
    (v: any) => v.page.asset_list.push(v.page.asset_list[0]),
    (v: any) => v.session.submit_id_data_map.extra = v.record,
  ]) {
    const v = assetCase();
    mismatch(v);
    assert.equal(v.read(), undefined, String(mismatch));
  }
});

test("the second history lookup must independently match every output and the requested resolution", () => {
  for (const alter of [
    (r: any) => r.submit_id = "wrong",
    (r: any) => r.task.submit_id = "wrong",
    (r: any) => r.history_record_id = "wrong",
    (r: any) => r.item_list[0].common_attr.id = "wrong",
    (r: any) => r.status = 30,
    (r: any) => r.item_list[0].image.large_images[0].width++,
    (r: any) => r.item_list[0].image.large_images[0].image_url = "http://fixture.invalid/wrong",
    (r: any) => r.draft_content = r.draft_content.replace("8k", "4k"),
    (r: any) => r.item_list.push(r.item_list[0]),
  ]) {
    const v = assetCase();
    alter(v.history["history-001"]);
    assert.equal(v.confirm(), undefined, String(alter));
  }
});

test("chat media and conflicting explicit history identifiers never replace the real result", () => {
  const { history, state } = assetCase();
  state.submitId = "submission-001";
  state.historyId = "history-001";
  const original = history["history-001"];
  for (const patch of [{ generate_type: 36 }, { history_record_id: "another" }, { submit_id: "another" }]) {
    const row = { ...original, ...patch };
    assert.equal(mergeAgentHistory(state, { history_list: [row] }).status, "running");
    assert.equal(state.complete, false);
    assert.deepEqual(state.urls, []);
  }
});

test("4K recovery requires a 4K operation and full sized 4K original on both reads", () => {
  const { page, history, record, state } = assetCase();
  for (const row of [record, history["history-001"]]) {
    row.draft_content = row.draft_content.replace("8k", "4k");
    Object.assign(row.item_list[0].image.large_images[0], { width: 2608, height: 4096 });
  }
  const asset = findAgentUpscaleAsset(page, state, "tos-test-original", "4k", "workspace-a")!;
  assert.equal(asset.height, 4096);
  assert.equal(confirmAgentUpscaleAsset(asset, history, state, "tos-test-original", "4k", "workspace-a")?.providerLabel, "4K");
  assert.equal(findAgentUpscaleAsset(page, state, "tos-test-original", "8k", "workspace-a"), undefined);
});
