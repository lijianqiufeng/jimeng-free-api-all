import { request } from "./core.ts";
import { findHistoryRecord } from "./agent-upscale-protocol.ts";

type OfficialAssetRead = (uri: string, data: object) => Promise<any>;
type ImageIdentity = { itemId?: string; width?: number; height?: number };

export function officialAssetReader(token: string, timeoutMs = 9_000) {
  const signal = AbortSignal.timeout(timeoutMs);
  const params = { web_version: "7.5.0", da_version: "3.3.40", aigc_features: "app_lip_sync" };
  const headers = { Cookie: ["sessionid", "sessionid_ss", "sid_tt"].map(name => `${name}=${token}`).join("; ") };
  return (uri: string, data: object) => request("post", uri, token, { data, params, headers, signal });
}

export async function officialImageExportEnabled(read: OfficialAssetRead) {
  return (await read("/mweb/v1/get_settings", {}))?.user_custom_settings?.close_watermark === true;
}

export function originalImageIdentity(item: any): ImageIdentity {
  const source = item?.image?.large_images?.[0];
  return { itemId: String(item?.common_attr?.id ?? ""), width: source?.width, height: source?.height };
}

// Use the same full-item download request for plain images, expansions and upscales.
export async function officialImageItems(read: OfficialAssetRead, sources: ImageIdentity[]) {
  const ids = sources.map(source => source.itemId);
  if (ids.length < 1 || ids.length > 4 || new Set(ids).size !== ids.length
    || ids.some(id => !id || id === "0" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) return;
  const image_scene_list = [2400, 1080, 900, 720, 480, 360].map((width, index) => ({
    scene: index === 0 ? "normal" : "loss", width, height: width, uniq_key: String(width), format: "webp",
  }));
  const response = await read("/mweb/v1/get_local_item_list", {
    item_id_list: ids, pack_item_opt: { scene: 1, need_data_integrity: true },
    image_info: { width: 2048, height: 2048, format: "webp", image_scene_list }, is_for_video_download: false,
  });
  const items = response?.item_list;
  if (!Array.isArray(items) || items.length !== ids.length) return;
  const result: { index: number; itemId: string; url: string; width: number; height: number }[] = [];
  for (const [index, source] of sources.entries()) {
    const itemId = source.itemId!;
    const matched = items.filter(item => String(item?.common_attr?.id) === itemId);
    const variants = matched[0]?.image?.large_images;
    if (matched.length !== 1 || !Array.isArray(variants) || variants.length !== 1) return;
    const { width, height, image_url: url } = variants[0] || {};
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || Math.min(width, height) < 1
      || source.width && source.width !== width || source.height && source.height !== height || typeof url !== "string") return;
    let address: URL;
    try { address = new URL(url); } catch { return; }
    if (address.protocol !== "https:" || address.username || address.password || address.port
      || !/^p\d+-dreamina-sign\.byteimg\.com$/.test(address.hostname)) return;
    result.push({ index, itemId, url: address.href, width, height });
  }
  return result;
}

export async function officialUpscaleImage(read: OfficialAssetRead, historyId: string, submitId: string) {
  if (!await officialImageExportEnabled(read)) return;
  const history = findHistoryRecord(await read("/mweb/v1/get_history_by_ids", { history_ids: [historyId] }), submitId, historyId);
  if (!history || ![21, 50].includes(Number(history.status)) || String(history.history_record_id || history.id) !== historyId
    || String(history.task?.submit_id) !== submitId || !Array.isArray(history.item_list) || history.item_list.length !== 1
    || !history.item_list[0]?.image) return;
  return (await officialImageItems(read, [originalImageIdentity(history.item_list[0])]))?.[0]?.url;
}
