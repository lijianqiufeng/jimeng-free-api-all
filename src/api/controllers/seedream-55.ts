import { request, tokenSplit } from "./core.ts";
import { fetchImageModelConfigs, type JimengModelConfig } from "./models.ts";
import accountPool, { MIN_PAID_CREDIT, readAccountSessionById } from "@/lib/account-pool.ts";
import { newAccountAllowed } from "@/lib/account-priority.ts";
import { jimengCreditFloor } from "@/lib/credit-floor.ts";
import db from "@/lib/database.ts";

export const SEEDREAM_55 = "jimeng-image-5.5";
const reqKey = "high_aes_general_v55";
const benefits = { "1.5k": "image_basic_v55_15k", "2k": "image_basic_v55_2k", "3k": "image_basic_v55_3k" } as const;
export const isSeedream55 = (name: string) => name === SEEDREAM_55 || name === reqKey;
type Resolution = keyof typeof benefits;

// The model supports smart framing, but its 3K tier explicitly disables it.
export function seedream55RatioError(model: string, resolution: string, ratio: string, config?: JimengModelConfig) {
  if (!isSeedream55(model) || ratio !== "auto") return;
  const key = resolution.toLowerCase();
  if (key === "3k" || config?.raw?.resolution_map?.[key]?.disable_smart_scale === true)
    return `当前账号的即梦 5.5 ${key.toUpperCase()} 不支持智能比例，请选择固定比例，未提交生成`;
}

export async function seedream55Config(token: string) {
  const config = await fetchImageModelConfigs(token, true).then(models => models.find(model => model.modelReqKey === reqKey)).catch(() => undefined);
  if (!config || config.id !== SEEDREAM_55 || config.source !== "dynamic" || config.raw?.model_status != null && config.raw.model_status !== 0) throw Error("当前账号未开放 Seedream 5.5，未提交生成");
  return config;
}

export function seedream55Benefit(config: JimengModelConfig, resolution: string, references: number) {
  const raw = config.raw;
  const mode = references ? "blend" : "base";
  const rules = raw?.commercial_config?.image_model_commerce_config?.[mode]?.rules;
  const rule = Array.isArray(rules) ? rules.filter(item => Array.isArray(item.resolution) && item.resolution.includes(resolution)) : [];
  const key = rule.length === 1 && rule[0].benefit_key;
  const limit = raw?.input_image_limit?.find((item: any) => item.ability_name === "byte_edit")?.max_image_num;
  if (raw?.model_req_key !== reqKey || !config.supportedResolutions.includes(resolution) || !Object.hasOwn(benefits, resolution) || !raw.resolution_map?.[resolution] ||
      !raw.feats?.includes("per_piece") || !raw.feats.includes(references ? "byte_edit" : "t2i") ||
      !raw.generate_count_options?.includes(1) || references && (!Number.isInteger(limit) || references > Math.min(10, limit)) ||
      key?.resource_id !== "generate_img" || key.resource_id_type !== "str" || key.resource_sub_type !== "aigc" ||
      key.amount !== 1 || key.benefit_type !== benefits[resolution as Resolution])
    throw Error("当前账号未确认 Seedream 5.5 的清晰度或计费项，未提交生成");
  return key.benefit_type as string;
}

// Display rates are short-lived. Only the original account's confirmed bill can settle a task.
export async function seedream55Prices(token: string, types: string[]) {
  const data = { query_list: [{ resource_type: "aigc", resource_id: "generate_img", benefit_type_list: types }] };
  const [meta, user] = await Promise.all([
    request("post", "/commerce/v3/resource/benefit_metadata", token, { data }),
    request("post", "/commerce/v3/benefits/batch_get_user_benefit", token, { data }),
  ]);
  const selected = (entry: any) => entry.resource_id === "generate_img" && entry.resource_type === "aigc";
  const rules = meta?.metadata_list?.filter(selected).flatMap((item: any) => item.benefits_pay_strategy || []) || [];
  const assets = user?.asset_list?.filter(selected) || [];
  return types.map(type => {
    const matching = rules.filter((rule: any) => rule.benefit_type === type);
    const strategy = matching.length === 1 && matching[0].unit === "page" && matching[0].credit_strategy;
    const price = strategy?.credit_pricing_info;
    const eligible = assets.some((asset: any) => asset.benefit_type === type && asset.asset_details?.some((detail: any) =>
      detail.pay_mode === "UserCredit" && strategy?.credit_limits?.some((limit: any) => limit.role === "all" || limit.role === detail.role)));
    if (!eligible || price?.min_charge_cnt !== 1 || !Number.isSafeInteger(price.credit_unit_price) || price.credit_unit_price <= 0 ||
        !Number.isSafeInteger(price.original_credit_unit_price) || price.original_credit_unit_price < price.credit_unit_price)
      throw Error("当前账号图片官方报价未确认，未提交生成");
    return price.credit_unit_price as number;
  });
}

let cached: { key: string; until: number; prices: Promise<Awaited<ReturnType<typeof readPrices>>> } | undefined;

async function readPrices(ids: string[]) {
  const resolutions = Object.keys(benefits) as Resolution[];
  const results = await Promise.allSettled(ids.map(async id => {
    const token = readAccountSessionById(id);
    const config = await seedream55Config(token);
    const types = resolutions.map(res => {
      const type = seedream55Benefit(config, res, 0);
      if (seedream55Benefit(config, res, 1) !== type) throw Error("图片参考报价不一致");
      return type;
    });
    return seedream55Prices(token, types);
  }));
  const values = results.flatMap(item => item.status === "fulfilled" ? [item.value] : []);
  if (!values.length || values.length !== ids.length) return { status: "unavailable" };
  const rates = Object.fromEntries(resolutions.map((res, i) => {
    const prices = values.map(row => row[i]);
    return [res, { min: Math.min(...prices), max: Math.max(...prices) }];
  }));
  return { status: "available", model: SEEDREAM_55, unit: "jimeng-credit", checkedAt: new Date().toISOString(), rates };
}

export async function quoteSeedream55(authorization: string) {
  if (!tokenSplit(authorization).some(token => db.validateApiKey(token).valid)) throw Error("API key is invalid or disabled");
  const ids = accountPool.list().filter(a => newAccountAllowed(a.id) && !jimengCreditFloor(a.id) && a.enabled && !a.status.error &&
      (a.status.totalCredit ?? 0) >= MIN_PAID_CREDIT && (!a.cooldownUntil || Date.parse(a.cooldownUntil) <= Date.now())).map(a => a.id).sort();
  if (!ids.length) return { status: "unavailable" };
  const key = JSON.stringify(ids);
  if (cached?.key !== key || cached.until <= Date.now()) cached = { key, until: Date.now() + 60_000, prices: readPrices(ids) };
  return cached.prices;
}
