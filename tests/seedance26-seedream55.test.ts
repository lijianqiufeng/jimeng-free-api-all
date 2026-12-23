import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import { taskInput, taskResult } from "../src/api/controllers/task-contract.ts";
import { seedanceVideoBenefit } from "../src/api/controllers/seedance-contract.ts";
import { submitSeedanceVideo } from "../src/api/controllers/seedance.ts";
import { generateImages, generateImagesWithRetry } from "../src/api/controllers/images.ts";
import { quoteSeedream55, seedream55Benefit, seedream55Config } from "../src/api/controllers/seedream-55.ts";
import { createApiKey, database } from "../src/lib/database.ts";
import pool from "../src/lib/account-pool.ts";
import { quoteVideo } from "../src/api/controllers/video-quote.ts";

const types = { "1.5k": "image_basic_v55_15k", "2k": "image_basic_v55_2k", "3k": "image_basic_v55_3k" };
const benefit = (benefit_type: string, video = true) => ({ resource_id: video ? "generate_video" : "generate_img", resource_id_type: "str", resource_sub_type: "aigc", amount: video ? 0 : 1, benefit_type });
const imageRules = { rules: Object.entries(types).map(([name, type]) => ({ resolution: [name], benefit_key: benefit(type, false) })) };
const image = {
  model_req_key: "high_aes_general_v55", feats: ["t2i", "byte_edit", "per_piece"], generate_count_options: [1, 2],
  input_image_limit: [{ ability_name: "byte_edit", max_image_num: 10 }],
  resolution_map: Object.fromEntries([["1.5k", 1536], ["2k", 2048], ["3k", 2880]].map(([name, size]) => [name, { disable_smart_scale: name === "3k", image_ratio_sizes: [{ width: size, height: size }] }])),
  commercial_config: { image_model_commerce_config: { base: imageRules, blend: imageRules } },
};
const videos = ["pro", "flash"].map(version => {
  const flash = version === "flash", sizes = flash ? ["720p", "1080p"] : ["720p", "1080p", "4k"];
  return {
    model_req_key: "dreamina_seedance_46_" + version, model_status: 0, extra: { max_prompt_length: 15000 },
    options: [
      { key: "resolution", enum_val: { string_value: sizes } }, { key: "frames", enum_val: { int_value: [96, 720] } },
      { key: "video_aspect_ratio", enum_val: { string_value: ["16:9"] } },
      { key: "unified_edit", forbidden_display: false, unified_edit_config: { max_total_count: flash ? 20 : 50 } },
    ],
    commercial_config: { resolution_price_configs: sizes.map(resolution => {
      const prefix = "seedance_26_" + (flash ? "flash_" : "") + resolution;
      return { resolution, price: benefit(prefix + "_output"), no_input_video_price: benefit(prefix + (flash ? "_no_input_video" : "_no_input_video_output")) };
    }) },
  };
});
pool.setMembershipStatusProvider(undefined);
const account = pool.create({ name: "fixture_超级", sessionId: "synthetic-fixture" });
database.prepare("UPDATE jimeng_accounts SET total_credit=500 WHERE id=?").run(account.id);
const auth = "Bearer " + createApiKey("model-fixture").key;
const posted: any[] = [];
let remaining = 500, unconfirmed = false, loseResponse = false;
axios.defaults.adapter = async config => {
  const route = String(config.url).split("?")[0].split("/").at(-1);
  const ok = (data: unknown) => ({ data, status: 200, statusText: "OK", headers: {}, config });
  if (route === "get_upload_token") return ok({ access_key_id: "fake", secret_access_key: "fake", session_token: "fake" });
  if (config.url?.includes("Action=ApplyImageUpload")) return ok({ Result: { UploadAddress: { UploadHosts: ["upload.test"], StoreInfos: [{ StoreUri: "ref", Auth: "fake" }], SessionKey: "fake" } } });
  if (config.url?.startsWith("https://upload.test/")) return ok({ code: 2000 });
  if (config.url?.includes("Action=CommitImageUpload")) return ok({ Result: { Results: [{ Uri: "ref" }] } });
  const body = JSON.parse(String(config.data || "{}"));
  const query = body.query_list?.[0], resource = { resource_id: query?.resource_id, resource_type: "aigc" };
  let data;
  if (route === "get_common_config") data = { models: String(config.url).includes("video_generate") ? videos : [image] };
  else if (route === "benefit_metadata") data = { metadata_list: [{ ...resource, benefits_pay_strategy: query.benefit_type_list.map((id: string) => ({
    benefit_type: id, unit: id.startsWith("image_") ? "page" : "second", credit_strategy: {
      credit_limits: [{ role: "standard" }], credit_pricing_info: { min_charge_cnt: 1, original_credit_unit_price: 26,
        credit_unit_price: id.includes("flash") ? 4 : id.startsWith("image_") ? 6 : id.includes("no_input") ? 26 : 13 },
    },
  })) }] };
  else if (route === "batch_get_user_benefit") data = { asset_list: query.benefit_type_list.map((benefit_type: string) => ({
    ...resource, benefit_type, asset_details: [{ pay_mode: unconfirmed ? "Other" : "UserCredit", role: "standard" }],
  })) };
  else if (route === "user_credit") data = { credit: { gift_credit: 0, purchase_credit: remaining, vip_credit: 0 } };
  else if (route === "generate") {
    posted.push(body);
    if (loseResponse) throw Error("lost receipt");
    data = { aigc_data: { history_record_id: "fixture-" + posted.length } };
  } else throw Error("unexpected network");
  return { data: { ret: "0", data }, status: 200, statusText: "OK", headers: {}, config };
};

test("5.5 smart framing respects the selected tier before uploading references or committing payment", async () => {
  const model = "jimeng-image-5.5", before = posted.length;
  let prepared = 0;
  const run = (resolution: string, filePaths: string[] = []) => generateImages(model, "test", {
    ratio: "auto", resolution, filePaths, n: 1, onSubmitted() {}, onPaymentPrepared() { prepared++; },
  }, "fixture");
  await assert.rejects(run("3k"), /3K 不支持智能比例/);
  await assert.rejects(run("3K", ["data:image/png;base64,AA=="]), /3K 不支持智能比例/);
  image.resolution_map["2k"].disable_smart_scale = true;
  try { await assert.rejects(run("2k"), /2K 不支持智能比例/); }
  finally { image.resolution_map["2k"].disable_smart_scale = false; }
  assert.equal(posted.length, before);
  assert.equal(prepared, 0);
  for (const resolution of ["1.5k", "2k"]) {
    await run(resolution);
    const core = JSON.parse(posted.at(-1).draft_content).component_list[0].abilities.generate.core_param;
    assert.equal(core.intelligent_ratio, true);
    assert.equal(core.image_ratio, undefined);
    assert.equal(core.large_image_info.resolution_type, resolution);
  }
  assert.equal(posted.length, before + 2);
});

test("all 5.5 fixed 3K sizes including a two-reference edit use the exact configured pixels", async () => {
  const sizes = { "1:1": [2880, 2880], "3:4": [2448, 3264], "4:3": [3264, 2448], "16:9": [3840, 2160],
    "9:16": [2160, 3840], "2:3": [2336, 3504], "3:2": [3504, 2336], "21:9": [4368, 1872] };
  const tier = image.resolution_map["3k"], original = tier.image_ratio_sizes;
  tier.image_ratio_sizes = Object.values(sizes).map(([width, height]) => ({ width, height }));
  try {
    for (const [ratio, dimensions] of Object.entries(sizes)) {
      const before = posted.length, edit = ratio === "3:4";
      await generateImages("jimeng-image-5.5", "test", { ratio, resolution: "3k", n: 1, onSubmitted() {},
        filePaths: edit ? ["data:image/png;base64,YQ==", "data:image/png;base64,Yg=="] : [] }, "fixture");
      assert.equal(posted.length, before + 1);
      const abilities = JSON.parse(posted[before].draft_content).component_list[0].abilities;
      if (edit) assert.equal(abilities.blend.ability_list.length, 2);
      const core = (edit ? abilities.blend : abilities.generate).core_param;
      assert.equal(core.intelligent_ratio, undefined);
      assert.ok(Number.isInteger(core.image_ratio));
      assert.equal(core.large_image_info.resolution_type, "3k");
      assert.deepEqual([core.large_image_info.width, core.large_image_info.height], dimensions);
      assert.equal(abilities.gen_option.gen_count, 1);
    }
  } finally { tier.image_ratio_sizes = original; }
});

test("5.5 uses only the assigned account's explicit payment mode and resolution", async () => {
  const model = "jimeng-image-5.5", config = await seedream55Config("fixture");
  assert.equal((await quoteSeedream55(auth)).status, "available");
  for (const [resolution, type] of Object.entries(types)) {
    assert.equal(seedream55Benefit(config, resolution, 10), type);
    assert.throws(() => seedream55Benefit(config, resolution, 11));
    const start = posted.length;
    const result = await generateImagesWithRetry(model, "test", { ratio: "1:1", resolution, n: 1, onSubmitted() {} }, "fixture");
    assert.deepEqual(result, []); assert.equal(posted.length, start + 1);
    const draft = JSON.parse(posted[start].draft_content).component_list[0].abilities;
    assert.equal(draft.generate.core_param.model, "high_aes_general_v55");
    assert.equal(draft.generate.core_param.intelligent_ratio, undefined);
    assert.equal(draft.generate.core_param.image_ratio, 8);
    assert.equal(draft.gen_option.gen_count, 1);
    const size = draft.generate.core_param.large_image_info;
    assert.equal(size.resolution_type, resolution);
    assert.equal(size.width, image.resolution_map[resolution].image_ratio_sizes[0].width);
  }
  const before = posted.length;
  const run = (resolution = "2k") => generateImagesWithRetry(model, "test", { resolution, n: 1, onSubmitted() {} }, "fixture");
  await assert.rejects(run("4k")); remaining = 5; await assert.rejects(run());
  remaining = 500; unconfirmed = true; await assert.rejects(run()); unconfirmed = false;
  assert.equal(posted.length, before);
  loseResponse = true; await assert.rejects(run()); loseResponse = false; assert.equal(posted.length, before + 1);
});

for (const [i, model] of ["jimeng-video-seedance-2.6", "jimeng-video-seedance-2.6-flash"].entries()) {
  test(model + " submits one matching draft after a fresh quote, refuses missing terms", async () => {
    const input = { model, resolution: "720p", duration: 4, references: [], prompt: "test", ratio: "16:9" };
    for (const hasVideo of [true, false]) {
      const quote = await quoteVideo(auth, { ...input, hasVideo, referenceVideoSeconds: hasVideo ? 3 : 0 });
      assert.equal(quote.status, "available");
      assert.equal(quote.estimatedCreditsMin, i ? hasVideo ? 28 : 16 : hasVideo ? 91 : 104);
    }
    const before = posted.length, order: string[] = [];
    const run = () => submitSeedanceVideo(input as any, "fixture", {
      beforeSubmit() {}, onQuoted(q) { order.push("quote"); assert.equal(q.estimatedCredits, i ? 16 : 104); },
      onSubmitting() { order.push("submit"); }, onSubmitted() { order.push("received"); },
    });
    await run();
    assert.deepEqual(order, ["quote", "submit", "received"]); assert.equal(posted.length, before + 1);
    const form = posted[before], commercial = form.extend.m_video_commerce_info;
    assert.equal(form.extend.root_model, videos[i].model_req_key);
    assert.equal(commercial.benefit_type, i ? "seedance_26_flash_720p_no_input_video" : "seedance_26_720p_no_input_video_output");
    assert.equal(JSON.parse(form.draft_content).component_list[0].abilities.gen_video.text_to_video_params.model_req_key, videos[i].model_req_key);
    unconfirmed = true; await assert.rejects(run()); unconfirmed = false;
    await assert.rejects(submitSeedanceVideo({ ...input, duration: 8 } as any, "fixture", { beforeSubmit() {}, onQuoted() {}, onSubmitted() {} }));
    assert.equal(posted.length, before + 1);
    assert.equal(seedanceVideoBenefit(model, "720p", true, videos[1 - i]), undefined);
    assert.throws(() => taskInput({ ...input, id: "synthetic-26-task", resolution: i ? "4k" : "480p" }));
    const history = { status: 50, submit_id: "original", item_list: [{ video: { origin_video: { video_url: "https://example.test/source.mp4" } } }] };
    for (const submitId of ["other", "original"]) assert.equal(taskResult({ h: history }, "h", "video", { model, submitId }).status, submitId === "other" ? "running" : "succeeded");
  });
}
