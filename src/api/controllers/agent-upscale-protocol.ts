import { publicJimengFailure } from "./task-errors.ts";
import { createParser, type ParseEvent } from "eventsource-parser";

export const AGENT_UPSCALE_PROMPT = "帮我8k高清放大";
export const AGENT_4K_UPSCALE_PROMPT = "帮我4k高清放大";
export type AgentUpscaleResolution = "4k" | "8k";
export const agentUpscalePrompt = (resolution: AgentUpscaleResolution, detailStrength?: number) =>
  (resolution === "4k" ? AGENT_4K_UPSCALE_PROMPT : AGENT_UPSCALE_PROMPT) + (detailStrength === undefined ? "" : `，细节生成程度${detailStrength}`);
export const SUPER_RESOLUTION_TOOL = "creative_agent_mcp_gen_image_super_resolution_v3";

const POINTS_REMINDER_DESCRIPTION = `该工具用于向用户发出提示，提醒用户后续的生视频链路可能会消耗较多积分。**发出提示一定要通过该工具进行，不可以通过自然语言进行。**
    
      ## 使用条件（满足任意一个条件就应该调用该工具提醒用户）
      1. 当用户消息里蕴含了**生成大于等于2个视频片段**的要求时
      2. 当用户消息里蕴含了**生成超过20秒的视频**的要求是
      ## 注意
      1. 每轮对话最多向用户发出一次提示即可，不需要重复提示。禁止重复多次调用该工具。
      2. 调用该工具之后应该立刻停止，等待工具返回结果后再调用生成工具，而不应该将该工具和其他工具一次性连续调用
      3. 调用该工具的时机在用户提出需求之后、调用其他任何工具之前。在一轮对话中，一旦调用了其他任何工具，例如“handoff_to_planner_agent”或者“canvas_open_new_canvas”，则绝不可以再调用该工具
      ## 例子
      * 用户说要生成20张图片，此时不要向用户发出提醒
      * 用户说要生成2个视频片段，此时需要向用户发出提醒
      * 用户要生成一个30秒的视频片段，由于每次调用生视频工具最多生成10秒的视频，因此至少要调用3次生视频工具，此时需要发出提醒`;

const POINTS_CONSUMPTION_TOOL = {
  id: "consumption_reminder",
  type: "client_function",
  name: "points_consumption_reminder",
  description: POINTS_REMINDER_DESCRIPTION,
  parameters: "{\"type\":\"object\",\"properties\":{\"reason\":{\"type\":\"string\",\"description\":\"用20字以内简述调用该工具的原因\"}},\"required\":[\"reason\"],\"additionalProperties\":false,\"$schema\":\"http://json-schema.org/draft-07/schema#\"}",
};

const SANITIZED_STREAM_FAILURE = "即梦任务失败";
const sseParsers = new WeakMap<AgentObservation, ReturnType<typeof createParser>>();

export type AgentAttachment = {
  uri: string;
  url: string;
  width: number;
  height: number;
  itemId?: string;
  sourceGenerateId?: string;
};

export type AgentObservation = {
  conversationId: string;
  requestMessageId?: string;
  submitId?: string;
  historyId?: string;
  providerLabel?: string;
  creditsUsed?: number;
  urls: string[];
  failed?: string;
  complete: boolean;
};

export type AgentHistoryResult =
  | { status: "running" }
  | {
      status: "succeeded";
      providerLabel?: string;
      creditsUsed?: number;
      historyId: string;
      urls: string[];
    }
  | { status: "failed"; error: string };

export function usableAgentId(value: unknown): string | undefined {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value === 0) return undefined;
    return String(value);
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "0") return undefined;
  return trimmed;
}

export function createAgentObservation(conversationId: string): AgentObservation {
  return { conversationId, urls: [], complete: false };
}

export function buildAgentConversation(input: {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  fileId: string;
  createdAt: number;
  attachment: AgentAttachment;
  resolution?: AgentUpscaleResolution;
  detailStrength?: number;
}) {
  const itemId = input.attachment.itemId;
  const prompt = agentUpscalePrompt(input.resolution || "8k", input.detailStrength);
  const metrics = {
    userMessageId: input.messageId,
    prompt,
    isAddImage: 1,
    conversationId: input.conversationId,
    hasRejectedAudit: 0,
    ...(itemId ? { imageId: itemId, lastPictureId: itemId } : {}),
    ...(input.attachment.sourceGenerateId ? { lastGenerateId: input.attachment.sourceGenerateId } : {}),
    enterFrom: "click",
    referenceCnt: 1,
    position: "page_bottom_box",
  };
  return {
    conversation_id: input.conversationId,
    messages: [{
      author: { role: "user" },
      metadata: {
        is_visually_hidden_from_conversation: false,
        conversation_id: input.conversationId,
        parent_message_id: "",
        metrics_extra: JSON.stringify(metrics),
      },
      id: input.messageId,
      content: {
        content_type: "",
        content_parts: [
          {
            file: {
              uri: input.attachment.uri,
              file_type: 5,
              url: input.attachment.url,
              image_metadata: {
                image_width: input.attachment.width,
                image_height: input.attachment.height,
                ...(itemId ? { item_id: itemId } : {}),
              },
              id: input.fileId,
            },
          },
          { text: prompt, is_referenced: false },
        ],
      },
      create_time: input.createdAt,
      tools: [POINTS_CONSUMPTION_TOOL],
    }],
    version: "3.0.0",
    workspace_id: input.workspaceId,
    extra_info: JSON.stringify({ dreamina_agent_opt_mode: true }),
  };
}

export function feedAgentSse(state: AgentObservation, chunk: string): void {
  let parser = sseParsers.get(state);
  if (!parser) {
    parser = createParser((event: ParseEvent) => applySseEvent(state, event));
    sseParsers.set(state, parser);
  }
  parser.feed(String(chunk ?? ""));
}

export function mergeAgentHistory(state: AgentObservation, history: unknown): AgentHistoryResult {
  const matched = findHistoryRecord(history, state.submitId, state.historyId);
  if (!matched || matched.generate_type === 36) return { status: "running" };
  const nestedSubmit = usableAgentId(matched.task?.submit_id);
  if (nestedSubmit) state.submitId = nestedSubmit;
  const status = Number(matched.status);
  if (status === 30) {
    const error = sanitizedHistoryFailure(matched);
    state.failed = error;
    state.complete = true;
    const failedHistoryId = usableAgentId(matched.history_record_id) || usableAgentId(matched.id);
    if (failedHistoryId) state.historyId = failedHistoryId;
    return { status: "failed", error };
  }
  if (status !== 21 && status !== 50) return { status: "running" };
  const urls = httpsImageUrls(matched);
  if (!urls.length) return { status: "running" };
  const forecastResolution = providerResolutionLabel(matched.forecast_resolution);
  if (forecastResolution) state.providerLabel = forecastResolution;
  const historyId = usableAgentId(matched.history_record_id) || usableAgentId(matched.id) || "";
  if (historyId) state.historyId = historyId;
  state.urls = urls;
  state.complete = true;
  return {
    status: "succeeded",
    providerLabel: state.providerLabel,
    creditsUsed: state.creditsUsed,
    historyId,
    urls,
  };
}

export function applySseEvent(state: AgentObservation, event: ParseEvent): void {
  if (event.type !== "event") return;
  const payload = parseJsonValue(event.data);
  if (payload === undefined) {
    if (event.event === "error") markStreamFailure(state);
    return;
  }
  const created = payload as Record<string, unknown>;
  const role = (created?.author as { role?: string } | undefined)?.role;
  if (created?.type === "conversation_created" && role !== "user" && role !== "assistant") {
    const conversationId = usableAgentId(created.conversation_id);
    if (conversationId && conversationId !== state.conversationId && (state.submitId || state.historyId)) return;
    if (conversationId) state.conversationId = conversationId;
    // A conversation's provisional ID cannot replace its exact tool receipt.
    const historyId = usableAgentId(created.history_record_id);
    if (!state.historyId && historyId) state.historyId = historyId;
  }
  if (event.event === "error" && role !== "user" && role !== "assistant") markStreamFailure(state);
  inspectJson(state, payload, new Set());
  if (event.event === "stream_complete" && role !== "user" && role !== "assistant" && payload && typeof payload === "object" && !Array.isArray(payload) && isFailedCompletion(payload as Record<string, unknown>)) {
    markStreamFailure(state);
  }
}

function inspectJson(state: AgentObservation, value: unknown, seen: Set<object>, receipt = true): void {
  if (typeof value === "string") {
    const nested = parseJsonValue(value);
    if (nested !== undefined && nested !== value) inspectJson(state, nested, seen, receipt);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  const record = value as Record<string, unknown>;
  const role = (record.author as { role?: string } | undefined)?.role;
  if (role === "user" || role === "assistant") receipt = false;
  const conversationId = usableAgentId(record.conversation_id);
  if (conversationId && conversationId !== state.conversationId) return;
  const observedSubmitId = usableAgentId(record.submit_id);
  const submitId = receipt && observedSubmitId !== state.requestMessageId ? observedSubmitId : undefined;
  if (submitId && state.submitId && submitId !== state.submitId) return;
  const resolution = nestedResolutionType(record);
  const resolutionLabel = providerResolutionLabel(resolution);
  if (resolutionLabel) state.providerLabel = resolutionLabel;
  const toolName = typeof record.name === "string" ? record.name : typeof (record.func as { name?: unknown } | undefined)?.name === "string" ? (record.func as { name: string }).name : undefined;
  if (toolName === SUPER_RESOLUTION_TOOL && resolutionLabel) state.providerLabel = resolutionLabel;
  if (submitId) state.submitId = submitId;
  if (submitId) applyCommerce(state, record.commerce_info);
  const historyId = usableAgentId(record.history_record_id) || usableAgentId(record.history_id);
  // Asset/reference IDs elsewhere in an SSE message are not generation IDs.
  if (submitId && historyId) state.historyId = historyId;
  if (receipt && record.type === "stream_complete" && (state.urls.length > 0 || state.failed)) state.complete = true;
  if (receipt && isTerminalError(record)) markStreamFailure(state);
  for (const nested of Array.isArray(value) ? value : Object.values(record)) inspectJson(state, nested, seen, receipt);
}

function nestedResolutionType(record: Record<string, unknown>): string | undefined {
  const direct = record.image_resolution_type;
  const fromArgs = (record.image_args as { image_resolution_type?: unknown } | undefined)?.image_resolution_type;
  const fromGenerate = (record.generate_args as { image_args?: { image_resolution_type?: unknown } } | undefined)?.image_args?.image_resolution_type;
  const value = fromGenerate ?? fromArgs ?? direct;
  return typeof value === "string" ? value : undefined;
}

type AgentSessionMessage = {
  id?: string;
  author?: { role?: string; name?: string };
  metadata?: { parent_message_id?: string; conversation_id?: string };
  content?: { content_parts?: Array<{ text?: string; file?: { uri?: string } }> };
};

function originalAgentMapping(assets: unknown, conversationId: string): Record<string, AgentSessionMessage> | undefined {
  const list = (assets as { asset_list?: any[] })?.asset_list;
  if (!Array.isArray(list)) return;
  const sessions = list.map((item) => item?.agent_conversation_session?.conversation_session)
    .filter((item) => item?.conversation_id === conversationId);
  const mapping = sessions.length === 1 ? sessions[0].mapping : undefined;
  if (mapping && typeof mapping === "object" && !Array.isArray(mapping)) return mapping;
}

function agentRecord(value: unknown): Record<string, any> | undefined {
  const parsed = typeof value === "string" ? parseJsonValue(value) : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, any> : undefined;
}

function descendsFromUserMessage(node: AgentSessionMessage, mapping: Record<string, AgentSessionMessage>, userId: string) {
  const seen = new Set<string>();
  let parent = node.metadata?.parent_message_id;
  while (parent && !seen.has(parent)) {
    if (parent === userId) return true;
    seen.add(parent);
    parent = mapping[parent]?.metadata?.parent_message_id;
  }
  return false;
}

/** Some Agent events echo the user message ID before the actual HD tool receipt. */
export function repairAgentUpscaleReceipt(state: AgentObservation, assets: unknown, sourceUri: string): AgentObservation | undefined {
  const userId = state.submitId;
  if (state.historyId || !userId || !sourceUri) return;
  const mapping = originalAgentMapping(assets, state.conversationId);
  const user = mapping?.[userId];
  if (!mapping || user?.id !== userId || user.author?.role !== "user") return;
  const files = user.content?.content_parts?.filter((part) => part.file) || [];
  if (files.length !== 1 || files[0].file?.uri !== sourceUri) return;

  const candidates = new Map<string, AgentObservation>();
  for (const tool of Object.values(mapping)) {
    if (tool?.author?.role !== "tool" || tool.author.name !== "dreamina_image_super_resolution"
      || !descendsFromUserMessage(tool, mapping, userId)) continue;
    for (const part of tool.content?.content_parts || []) {
      const envelope = agentRecord(agentRecord(part.text)?.data);
      const receipt = agentRecord(envelope?.data);
      const submitId = usableAgentId(receipt?.submit_id);
      const historyId = usableAgentId(receipt?.history_id);
      if (!submitId || submitId === userId || !historyId || receipt?.submit_info?.code !== 0) continue;
      const repaired = { ...createAgentObservation(state.conversationId), submitId, historyId };
      applyCommerce(repaired, receipt?.commerce_info);
      candidates.set(JSON.stringify([submitId, historyId]), repaired);
    }
  }
  return candidates.size === 1 ? candidates.values().next().value : undefined;
}

export function mergeAgentSession(state: AgentObservation, assets: unknown): void {
  const mapping = originalAgentMapping(assets, state.conversationId);
  if (!mapping) return;
  // Only server tool replies contain generation receipts. User prompts and
  // assistant prose (including "已提交") cannot establish a submitted task.
  for (const message of Object.values(mapping)) {
    if (message?.author?.role !== "tool") continue;
    for (const part of message.content?.content_parts || []) {
      if (typeof part.text === "string") inspectJson(state, part.text, new Set());
    }
  }
}

// A conversation history describes the chat, not the generated image. The asset page
// joins these two records by agent_history_id and the exact output item.
type UpscaleAsset = {
  submitId: string;
  historyId: string;
  itemId: string;
  width: number;
  height: number;
};

function conflictsWithWorkspace(value: unknown, expected: string) {
  // Agent responses use protobuf zero for an omitted workspace. Never use it as a binding.
  return value != null && value !== "" && value !== 0 && value !== "0" && usableAgentId(value) !== expected;
}

function verifiedHdItem(record: any, state: AgentObservation, sourceUri: string, resolution: AgentUpscaleResolution, workspace: string) {
  if (!record || ![21, 50].includes(record.status) || !Array.isArray(record.item_list) || record.item_list.length !== 1) return;
  if (record.generate_type !== 35 || conflictsWithWorkspace(record.workspace_id, workspace)) return;
  const metrics = agentRecord(record.metrics_extra);
  const draft = agentRecord(record.draft_content);
  const components = draft?.component_list;
  const hd = Array.isArray(components) && components.length === 1 ? components[0]?.abilities?.pro_hd : undefined;
  const origin = hd?.postedit_param?.origin_image;
  if (metrics?.conversationId !== state.conversationId || hd?.resolution_type !== resolution ||
      origin?.image_uri !== sourceUri || (origin.uri && origin.uri !== sourceUri) ||
      !Array.isArray(record.resources) || record.resources.length !== 1 || record.resources[0]?.key !== sourceUri) return;
  const item = record.item_list[0];
  const itemId = usableAgentId(item?.common_attr?.id);
  const variants = item?.image?.large_images;
  if (!itemId || !Array.isArray(variants) || variants.length !== 1) return;
  const { width, height, image_url: url } = variants[0] || {};
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || Math.min(width, height) <= 0 ||
      Math.max(width, height) !== (resolution === "8k" ? 8192 : 4096) || typeof url !== "string" || !/^https:\/\//i.test(url)) return;
  return { itemId, width, height, url };
}

export function findAgentUpscaleAsset(page: any, state: AgentObservation, sourceUri: string, resolution: AgentUpscaleResolution, workspace: string): UpscaleAsset | undefined {
  if (!sourceUri || !usableAgentId(workspace) || !usableAgentId(state.conversationId) ||
      !Array.isArray(page?.asset_list) || !Array.isArray(page.item_meta_list)) return;
  const matches = page.asset_list.filter((v: any) => v?.agent_conversation_session?.conversation_session?.conversation_id === state.conversationId);
  if (matches.length !== 1) return;
  const session = matches[0].agent_conversation_session;
  const chat = session.conversation_session;
  const chatId = usableAgentId(chat.history_record_id);
  if (!chatId || matches[0].id !== chatId || [chat.workspace_id, session.workspace_id].some(id => conflictsWithWorkspace(id, workspace))) return;
  const users = Object.values<AgentSessionMessage>(chat.mapping || {}).filter(msg => msg?.author?.role === "user");
  const user = users[0];
  const files = user?.content?.content_parts?.filter(part => part.file);
  if (users.length !== 1 || !user?.id || (state.requestMessageId && user.id !== state.requestMessageId) || chat.mapping[user.id] !== user || user.metadata?.conversation_id !== state.conversationId ||
      files?.length !== 1 || files[0].file?.uri !== sourceUri) return;
  const entries = Object.entries<any>(session.submit_id_data_map || {});
  if (entries.length !== 1) return;
  const [submitId, record] = entries[0];
  const historyId = usableAgentId(record?.history_record_id);
  if (!usableAgentId(submitId) || !historyId || historyId === chatId || submitId === user.id ||
      submitId !== record?.task?.submit_id || submitId !== record?.submit_id ||
      (state.submitId && state.submitId !== user.id && state.submitId !== submitId) ||
      (state.historyId && state.historyId !== chatId && state.historyId !== historyId)) return;
  const item = verifiedHdItem(record, state, sourceUri, resolution, workspace);
  const meta = page.item_meta_list.filter((v: any) => v?.agent_history_id === chatId);
  if (!item || meta.length !== 1 || meta[0].history_id !== historyId || meta[0].item_id !== item.itemId) return;
  return { submitId, historyId, itemId: item.itemId, width: item.width, height: item.height };
}

export function confirmAgentUpscaleAsset(asset: UpscaleAsset, history: unknown, state: AgentObservation, sourceUri: string, resolution: AgentUpscaleResolution, workspace: string): AgentObservation | undefined {
  const { submitId, historyId } = asset;
  const records = historyRecords(history).filter(r => r.history_record_id === historyId);
  const record = records[0];
  if (records.length !== 1 || record?.task?.submit_id !== submitId || record.submit_id !== submitId) return;
  const item = verifiedHdItem(record, state, sourceUri, resolution, workspace);
  if (!item || item.itemId !== asset.itemId || item.width !== asset.width || item.height !== asset.height) return;
  return { ...createAgentObservation(state.conversationId), submitId, historyId,
    providerLabel: resolution.toUpperCase(), urls: [item.url], complete: true };
}

function providerResolutionLabel(value: unknown): "4K" | "8K" | undefined {
  const resolution = String(value || "").toLowerCase();
  if (resolution === "4k") return "4K";
  if (resolution === "8k") return "8K";
  return undefined;
}

function applyCommerce(state: AgentObservation, commerce: unknown): void {
  if (!commerce || typeof commerce !== "object") return;
  const info = commerce as { credit_count?: unknown; credit_display_info?: { actual_credits?: unknown } };
  const credits = Number(info.credit_display_info?.actual_credits ?? info.credit_count);
  if (Number.isFinite(credits)) state.creditsUsed = credits;
}

function isTerminalError(record: Record<string, unknown>): boolean {
  const type = String(record.type || "");
  if (type === "error" || type === "system_error" || type.endsWith("_error")) return true;
  if (type === "stream_complete" && isFailedCompletion(record)) return true;
  if (typeof record.result_code === "number" && record.result_code !== 0) return true;
  const submit = record.submit_info as { code?: unknown } | undefined;
  if (typeof submit?.code === "number" && submit.code !== 0) return true;
  return false;
}

function isFailedCompletion(record: Record<string, unknown>): boolean {
  if (record.success === false || record.success === 0) return true;
  const code = record.error_code;
  if (typeof code === "number") return code !== 0;
  if (typeof code === "string") return code.trim() !== "" && code.trim() !== "0";
  return false;
}

function markStreamFailure(state: AgentObservation): void {
  state.failed = SANITIZED_STREAM_FAILURE;
  state.complete = true;
}

function parseJsonValue(text: string): unknown {
  const trimmed = String(text).trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[" && trimmed[0] !== "\"")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function findHistoryRecord(history: unknown, submitId: string | undefined, historyId?: string): Record<string, any> | undefined {
  const records = historyRecords(history).filter(record => {
    const id = usableAgentId(record.history_record_id) || usableAgentId(record.id);
    const top = usableAgentId(record.submit_id);
    const nested = usableAgentId(record.task?.submit_id);
    return !(historyId && id && historyId !== id) && !(top && ((submitId && top !== submitId) || (nested && top !== nested)));
  });
  if (submitId) {
    const matched = records.find((record) => String(record?.task?.submit_id || "") === submitId);
    if (matched) return matched;
  }
  if (historyId) {
    const matched = records.find((record) => (!submitId || !record?.task?.submit_id) && (usableAgentId(record?.history_record_id) === historyId || usableAgentId(record?.id) === historyId));
    if (matched) return matched;
  }
  return !submitId && !historyId && records.length === 1 ? records[0] : undefined;
}

function historyRecords(history: unknown): Array<Record<string, any>> {
  if (!history || typeof history !== "object") return [];
  if (Array.isArray(history)) return history.filter((item) => item && typeof item === "object");
  const record = history as Record<string, unknown>;
  const collected: Array<Record<string, any>> = [];
  if (record.data && typeof record.data === "object") collected.push(...historyRecords(record.data));
  for (const list of [record.history_list, record.history_records]) {
    if (Array.isArray(list)) collected.push(...list.filter((item) => item && typeof item === "object"));
  }
  for (const value of Object.values(record)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const item = value as Record<string, any>;
    if (item.task || item.item_list || item.history_record_id || item.forecast_resolution || item.status !== undefined) {
      collected.push(item);
    }
  }
  return collected;
}

function httpsImageUrls(record: Record<string, any>): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const items = Array.isArray(record.item_list) ? record.item_list : [];
  for (const item of items) {
    const largeImages = item?.image?.large_images;
    const candidates = [
      ...(Array.isArray(largeImages) ? largeImages.map((image: { image_url?: unknown }) => image?.image_url) : []),
      item?.image?.image_url,
    ];
    for (const url of candidates) {
      if (typeof url !== "string" || !/^https:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

function sanitizedHistoryFailure(record: Record<string, any>): string {
  return publicJimengFailure(record);
}
