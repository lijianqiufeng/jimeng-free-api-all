# Jimeng AI Free API 使用文档

> 即梦（Jimeng）AI 图像/视频生成服务，OpenAI 兼容，支持多账号轮询与账号池托管。

---

## 画布新增模型

无限画布的托管任务使用 `POST /v1/tasks`，原编号查询使用 `GET /v1/tasks/:id`。任务编号、模型与输入在首次提交前保存。请求发出后遇到断流，保留同一编号和账号查询。

| 模型 ID | 清晰度 | 每个任务 | 参考图片 / 视频 / 音频 / 总数上限 |
| --- | --- | --- | --- |
| `jimeng-video-seedance-2.6` | `720p`、`1080p`、`4k` | 4–30 秒 | 30 / 10 / 10 / 50 |
| `jimeng-video-seedance-2.6-flash` | `720p`、`1080p` | 4–30 秒 | 10 / 5 / 5 / 20 |
| `jimeng-image-5.5` | `1.5k`、`2k`、`3k` | 1 张 | 10 / 0 / 0 / 10 |

Seedream 5.5 的 `3k` 必须指定固定 `ratio`，支持 `1:1`、`3:4`、`4:3`、`2:3`、`3:2`、`9:16`、`16:9`、`21:9`。新建任务使用 `3k` 与 `auto` 会在生成前返回参数错误。需要 `auto` 时可选择 `1.5k` 或 `2k`，并以执行账号提供的该档能力为准。旧任务仍按原编号和原参数查询，修改参数须由用户明确创建新任务。

详见[模型接入与验证记录](docs/JIMENG-MODELS-20261220.md)。下文早期接口示例、固定价格和降级规则不适用于这三个新模型。

## 画布四视频模型异步任务

本节记录最初接入时的接口约定。原阶段仅做离线验证。当前状态见[项目状态](docs/PROJECT-STATUS.md)，账号选择与队列以[托管视频队列](docs/VIDEO-QUEUE.md)为准。

使用管理端 `jm_` API Key 调用 `POST /v1/tasks`、`GET /v1/tasks/:id`、`DELETE /v1/tasks/:id`。任务 ID 须在首次 POST 前保存；相同 ID 与参数返回原任务，不重复生成，不同归属或参数冲突返回 409。账号池凭据和上游历史 ID 由服务端保存，不返回客户端。

| model | resolution | duration | 图片 / 视频 / 音频 / 合计 |
| --- | --- | --- | --- |
| `jimeng-video-seedance-2.5` | 480p / 720p / 1080p | 4–30 秒 | 30 / 10 / 10 / 50 |
| `jimeng-video-seedance-2.0-mini` | 720p | 4–15 秒 | 9 / 3 / 3 / 12 |
| `jimeng-video-seedance-2.0-fast-vip` | 720p | 4–15 秒 | 9 / 3 / 3 / 12 |
| `jimeng-video-seedance-2.0-vip` | 720p / 1080p / 4k | 4–15 秒 | 9 / 3 / 3 / 12 |

```json
{
  "id": "canvas_video_example_0001",
  "model": "jimeng-video-seedance-2.5",
  "prompt": "蓝色小球缓慢滚动，镜头跟随",
  "ratio": "16:9",
  "resolution": "720p",
  "duration": 4,
  "references": []
}
```

每项参考为 `{ "kind": "image|video|audio", "url": "…" }`，列表顺序就是素材编号。图片仅 PNG/JPEG/WebP data URL，单张 25MB、合计 40MB；音视频仅团队 TOS 公网 HTTPS 签名 URL，禁止内网、文件路径和重定向。音频单个 15MB，视频单个 2.5 为 200MB、其他为 50MB；上传后还核对时长、尺寸与帧率，任一失败均不提交生成。2.0 系列音频参考须同时提供图片或视频。

比例固定为 16:9、9:16、1:1、4:3、3:4、21:9，每任务一个视频；不支持样片、长视频、视频编辑或自动时长。创建前必须读到账号动态模型配置和当前权益，失败不静默降级。四型号及别名不走旧 `/v1/videos/generations` / 聊天生成路径。

状态为 running / succeeded / failed / canceled，成功 `data` 仅含本任务视频 URL。默认等待 30 分钟，已经取得历史 ID 的视频仍可继续查询原任务；断线或重启不得 POST 新任务代替恢复。删除仅停止等待，不能保证撤销上游或退积分。当前无精确逐单积分字段，不将账号余额差或零配置价格伪装为实际消费。

---

## 目录

- [1. 服务地址](#1-服务地址)
- [2. 鉴权方式](#2-鉴权方式)
- [3. 快速开始](#3-快速开始)
- [4. 接口总览](#4-接口总览)
- [5. 接口详解](#5-接口详解)
  - [5.1 健康检查 `GET /ping`](#51-健康检查-get-ping)
  - [5.2 图像生成 `POST /v1/images/generations`](#52-图像生成-post-v1imagesgenerations)
  - [5.3 视频生成 `POST /v1/videos/generations`](#53-视频生成-post-v1videosgenerations)
  - [5.4 对话补全 `POST /v1/chat/completions`](#54-对话补全-post-v1chatcompletions)
  - [5.5 模型列表 `GET /v1/models`](#55-模型列表-get-v1models)
  - [5.6 账号状态 `GET /v1/account/status`](#56-账号状态-get-v1accountstatus)
  - [5.7 Token 校验 `POST /token/check`](#57-token-校验-post-tokencheck)
  - [5.8 积分查询 `POST /token/points`](#58-积分查询-post-tokenpoints)
  - [5.9 Agent 智能高清 `/v1/upscale/tasks`](#59-agent-智能高清-v1upscaletasks)
- [6. 模型列表](#6-模型列表)
- [7. 积分消耗说明](#7-积分消耗说明)
- [8. 错误码](#8-错误码)
- [9. 调用示例](#9-调用示例)

---

## 1. 服务地址

默认端口由 `configs/dev/service.yml` 控制（默认 `8000`），部署后可访问：

| 内容 | 地址 |
|---|---|
| API 服务 | `http://localhost:8000` |
| 管理控制台 | `http://localhost:8000/dashboard` |

---

## 2. 鉴权方式

所有业务接口均通过请求头 `Authorization` 鉴权，使用 Bearer 格式：

```http
Authorization: Bearer <凭证>
```

支持两种凭证：

### 2.1 直接使用即梦 Session ID（免配置，向后兼容）

1. 登录 [即梦官网](https://jimeng.jianying.com/)；
2. 按 `F12` 打开开发者工具 → `Application` → `Cookies`；
3. 复制 `sessionid` 的值，作为 Bearer Token。

多个账号用**英文逗号分隔**，服务自动随机轮询：

```http
Authorization: Bearer sessionid_1,sessionid_2,sessionid_3
```

### 2.2 使用账号池 API Key（推荐，`jm_` 前缀）

管理控制台创建 `jm_...` 格式的调用 Key，Key 与账号池账号绑定。调用时服务自动选择一个启用的账号：

```http
Authorization: Bearer jm_HmvKHn58jRdsq2Po-weIRZeZPnTfIFL_nU9DUWN-XPc
```

> 注意：`jm_...` Key 必须先在管理端创建并关联账号，未注册的 Key 会返回 `API key is invalid or disabled`。
>
> Agent 智能高清（`/v1/upscale/tasks`）**只接受**管理端 `jm_` Key，不接受即梦 Session ID。

### 2.3 环境变量

账号池凭据使用 AES-256-GCM 加密存储，启动服务前必须配置密钥，且保持稳定（更换后无法解密旧账号）：

```
JIMENG_ACCOUNT_POOL_KEY=你的密钥
# 或
ACCOUNT_POOL_ENCRYPTION_KEY=你的密钥
```

便携版请将其中一个密钥直接写入 `portable/config/portable.env`，例如
`JIMENG_ACCOUNT_POOL_KEY=long-random-secret`。密钥可以是任意非空字符串，但必须在重启间保持不变。

---

## 3. 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 构建
npm run build

# 3. 启动（先设置账号池密钥）
$env:JIMENG_ACCOUNT_POOL_KEY="my-secret-key"
npm start

# 4. 验证
curl http://localhost:8000/ping
# => "pong"
```

---

## 4. 接口总览

| 方法 | 路径 | 说明 | 鉴权 |
|---|---|---|---|
| GET | `/ping` | 健康检查 | 无 |
| POST | `/v1/images/generations` | 图像生成（支持参考图） | 必填 |
| POST | `/v1/videos/generations` | 视频生成（支持首尾帧） | 必填 |
| POST | `/v1/chat/completions` | OpenAI 兼容对话补全 | 必填 |
| GET | `/v1/models` | 模型列表 | 可选（有则实时拉取官网） |
| GET | `/v1/account/status` | 账号积分/会员状态 | 必填 |
| POST | `/token/check` | 校验 token 是否有效 | 无 |
| POST | `/token/points` | 查询 token 积分 | 必填 |
| POST | `/v1/upscale/tasks` | Agent 智能高清（创建任务） | 必填（仅 `jm_` Key） |
| GET | `/v1/upscale/tasks/:id` | Agent 智能高清（查询任务） | 必填（仅 `jm_` Key） |
| DELETE | `/v1/upscale/tasks/:id` | Agent 智能高清（停止等待） | 必填（仅 `jm_` Key） |
| GET | `/account-pool/*` | 账号池管理（管理端） | 登录 |
| GET | `/dashboard` | 管理控制台 | 登录 |

---

## 5. 接口详解

### 5.1 健康检查 `GET /ping`

```bash
curl http://localhost:8000/ping
```

**响应**：`"pong"`

---

### 5.2 图像生成 `POST /v1/images/generations`

OpenAI Images API 兼容。支持文本生图与参考图（图生图）两种模式。

#### 请求体（JSON）

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `model` | string | 否 | `jimeng-image-5.0-lite` | 图像模型 ID，见[模型列表](#6-模型列表) |
| `prompt` | string | 是 | - | 提示词 |
| `negative_prompt` | string | 否 | 空 | 反向提示词（仅无参考图时生效） |
| `ratio` | string | 否 | `1:1` | 比例：`21:9` `16:9` `3:2` `4:3` `1:1` `3:4` `2:3` `9:16` |
| `resolution` | string | 否 | 模型默认 | `4k` `2k` `1.5k` `1k`（按模型支持档位自动降级） |
| `sample_strength` | number | 否 | `0.5` | 生成精细度（0~1） |
| `n` | number | 否 | `1` | 生成张数（1~8），透传即梦 `gen_option.gen_count` |
| `response_format` | string | 否 | `url` | `url` 或 `b64_json` |
| `filePath` | string / string[] | 否 | 空 | 参考图：本地路径、http(s) URL 或 `data:image/...;base64,...` |
| `filePaths` | string[] | 否 | 空 | `filePath` 的数组别名，可与 `filePath` 合用 |

也支持 `multipart/form-data` 上传参考图：文件字段名任意，服务会按上传顺序读取所有文件。所有来源合计最多 10 张参考图。

#### 请求示例

```bash
curl -X POST http://localhost:8000/v1/images/generations \
  -H "Authorization: Bearer jm_xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "jimeng-image-5.0-lite",
    "prompt": "一只在太空飞行的柴犬，赛博朋克风格",
    "ratio": "1:1",
    "resolution": "2k"
  }'
```

参考图模式（本地文件）：

```json
{
  "model": "jimeng-image-4.7",
  "prompt": "把参考图变成梵高风格",
  "filePaths": [
    "D:\\images\\subject.png",
    "D:\\images\\style.png"
  ]
}
```

#### 响应

```json
{
  "created": 1787794197,
  "data": [
    { "url": "https://p26-dreamina-sign.byteimg.com/..." },
    { "url": "https://p11-dreamina-sign.byteimg.com/..." }
  ]
}
```

`response_format=b64_json` 时 `data[]` 返回 `{ "b64_json": "..." }`。生成张数由 `n` 控制（1~8，默认 1 张；即梦按张数消耗积分）。接口等待所选张数齐全，不会自动触发网页的“继续生成”；上游终态仍不足时明确报错。画布单张任务可使用 `ratio=auto`，由即梦智能决定图片比例。

---

### 5.3 视频生成 `POST /v1/videos/generations`

#### 请求体（JSON）

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `model` | string | 否 | `jimeng-video-seedance-2.0` | 视频模型 ID |
| `prompt` | string | 是 | - | 提示词 |
| `ratio` | string | 否 | 模型默认 | `16:9` `9:16` `1:1` `4:3` `3:4` `21:9` |
| `resolution` | string | 否 | `720p` | `720p` `1080p` `4k`（按模型支持） |
| `duration` | integer | 否 | 模型默认 | 时长秒数；Seedance 2.0 系列默认 5 秒，支持 4~15 秒；其他模型通常支持 5 或 10 秒 |
| `file_paths` | string[] | 否 | `[]` | 首尾帧参考图：本地路径 / URL / base64 |
| `response_format` | string | 否 | `url` | `url` 或 `b64_json` |

同样支持 `multipart/form-data` 上传首尾帧图片。

#### 请求示例

```bash
curl -X POST http://localhost:8000/v1/videos/generations \
  -H "Authorization: Bearer jm_xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "jimeng-video-seedance-2.0",
    "prompt": "女孩在沙滩奔跑，夕阳逆光",
    "duration": 10
  }'
```

#### 响应

```json
{
  "created": 1787794197,
  "data": [
    {
      "url": "https://v3-web.douyinvod.com/...",
      "revised_prompt": "女孩在沙滩奔跑，夕阳逆光"
    }
  ]
}
```

---

### 5.4 对话补全 `POST /v1/chat/completions`

OpenAI Chat Completions 兼容。根据模型自动路由到图像或视频生成，支持多模态（带图）。

#### 请求体

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `model` | string | 否 | 图像模型（默认 `jimeng-image-5.0-lite`）或 `jimeng-video-*` 模型 |
| `messages` | array | 是 | OpenAI 消息格式，最后一条的文本作为 prompt |
| `stream` | bool | 否 | 是否流式返回（SSE） |

模型名可附加尺寸：`jimeng-image-4.5:1024x1024`。

#### 图像示例

```json
{
  "model": "jimeng-image-5.0-lite",
  "messages": [
    { "role": "user", "content": "一只在太空中飞行的柴犬，赛博朋克风格" }
  ]
}
```

#### 多模态示例（带参考图）

```json
{
  "model": "jimeng-image-5.0-lite",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "把这张图变成梵高风格" },
        { "type": "image_url", "image_url": { "url": "https://example.com/img.jpg" } }
      ]
    }
  ]
}
```

#### 视频示例

```json
{
  "model": "jimeng-video-seedance-2.0",
  "messages": [
    { "role": "user", "content": "一只奔跑的柴犬，5秒" }
  ]
}
```

#### 响应

```json
{
  "id": "a1b2c3",
  "object": "chat.completion",
  "created": 1787794197,
  "model": "jimeng-image-5.0-lite",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "![image_0](https://p26-dreamina-sign.byteimg.com/...)\n"
      },
      "finish_reason": "stop"
    }
  ],
  "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 }
}
```

---

### 5.5 模型列表 `GET /v1/models`

不带鉴权时返回内置兜底模型；带 `Authorization` 时实时拉取即梦官网模型配置并缓存。

| 查询参数 | 说明 |
|---|---|
| `refresh=true` | 强制刷新官网模型缓存 |
| `type=image` / `type=video` | 按类型过滤 |

```bash
curl "http://localhost:8000/v1/models?type=image" \
  -H "Authorization: Bearer jm_xxx"
```

**响应**：`{ "data": [ { "id": "...", "object": "model", ... } ] }`

---

### 5.6 账号状态 `GET /v1/account/status`

查询当前凭证对应的账号积分与会员状态（不暴露 Cookie/凭据）。

```bash
curl http://localhost:8000/v1/account/status \
  -H "Authorization: Bearer jm_xxx"
```

**响应**：

```json
{
  "account": {
    "id": "85a961e9-...",
    "name": "gxs",
    "enabled": true,
    "status": {
      "giftCredit": 20,
      "purchaseCredit": 0,
      "vipCredit": 0,
      "totalCredit": 20,
      "membership": { "isVip": null, "vipExpireAt": null, "membershipType": null }
    }
  }
}
```

使用 sessionid 直接调用时返回 `{ "account": { "status": { ...积分, "membership": "unknown" } } }`。

---

### 5.7 Token 校验 `POST /token/check`

校验 sessionid 是否有效（`jm_` Key 不适用）。

```bash
curl -X POST http://localhost:8000/token/check \
  -H "Content-Type: application/json" \
  -d '{"token": "d13ac892188308a7a8c0cb518f8b9a63"}'
```

**响应**：`{ "live": true }`

---

### 5.8 积分查询 `POST /token/points`

查询一个或多个 sessionid 的积分（逗号分隔）。`jm_` Key 不适用。

```bash
curl -X POST http://localhost:8000/token/points \
  -H "Authorization: Bearer sessionid_1,sessionid_2"
```

**响应**：

```json
[
  {
    "token": "sessionid_1",
    "points": { "giftCredit": 20, "purchaseCredit": 0, "vipCredit": 0, "totalCredit": 20 }
  }
]
```

---

### 5.9 Agent 智能高清 `/v1/upscale/tasks`

异步 4K / 8K 智能高清任务。调用方只提交一张原图并选择分辨率；默认 8K。服务端使用即梦 Agent **自动模式**，按分辨率固定提示词。无限画布 `/v1/tasks` 契约不变，本能力走独立路径 `/v1/upscale/tasks`。

**鉴权**：仅管理端 `jm_` API Key。即梦 Session ID、未注册/禁用 Key 一律 `401`：`{ "error": "API Key 无效" }`。

**固定行为**（调用方不能覆盖）：

- 8K 和 4K 的基础提示词分别为「帮我8k高清放大」和「帮我4k高清放大」。显式传入 `detailStrength` 时，服务端在基础提示词后追加该值。不能自定义 `prompt`。
- 每个任务 ID 只向即梦发送一次付费会话 POST；失败后**不**自动重提、**不**换账号、**不**降级到 4K `super_resolution`。
- 自动等待上限为 10 分钟。明确失败按原原因结束。超时、断流或停止等待都不能据此推断上游已取消、免费或失败。
- 高清工具仅返回文字资源名时，按同一会话、原图、高清操作、分辨率和唯一作品定位，再独立核对生成历史。聊天完成或预览图不能单独判定成功。
- `providerLabel` / `creditsUsed` 仅在上游明确给出时填写，不按模型名、提示词或余额差猜测。

#### 创建任务 `POST /v1/upscale/tasks`

##### 请求体（JSON）

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | 是 | 调用方生成的稳定任务 ID：16–100 位字母、数字、下划线或连字符 |
| `image` | string | 是 | 单张图片 data URL：`data:image/png;base64,...`、`image/jpeg` 或 `image/webp`；解码后 ≤25MB |
| `resolution` | `"4k"` 或 `"8k"` | 否 | 默认 8K。同一编号的请求模式须保持一致 |
| `detailStrength` | 整数 | 否 | 0 到 100。未填时不追加程度，重用原编号时保持原值或原缺省状态 |

不接受服务端文件路径、`file:` URL、HTTP(S) URL，也不接受 multipart 文件上传。

```bash
curl -X POST http://localhost:8000/v1/upscale/tasks \
  -H "Authorization: Bearer jm_xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "upscale_task_demo_01",
    "image": "data:image/png;base64,iVBORw0KGgo...",
    "resolution": "8k"
  }'
```

##### 状态码

| HTTP | 含义 |
|---|---|
| 202 | 首次预留成功，后台提交中 |
| 200 | 同 ID、同 Key、同输入指纹，幂等返回已有任务（不会再发付费 POST） |
| 400 | 参数无效或暂无可用账号：`智能高清参数无效或暂无可用账号，请检查原图与账号状态` |
| 401 | 非 `jm_` Key / Key 无效或已禁用 |
| 409 | 同 ID 但输入或归属不同：`任务 ID 已使用，不能替换参数或归属` |

首次成功预留响应示例：

```json
{
  "id": "upscale_task_demo_01",
  "status": "running",
  "resolution": "8k",
  "providerLabel": null
}
```

对外状态为 `running`、`succeeded`、`failed`、`canceled`。内部 `submitting` 对外显示为 `running`。付费请求断线且受理不明时保留原编号，不能再创建一次。超时后可能仍为 `running` 并附带等待超时提示，此时停止自动等待，按需找回原结果。

#### 查询任务 `GET /v1/upscale/tasks/:id`

找回已超时的原任务使用 `GET /v1/upscale/tasks/:id?refresh=1`，携带原管理 Key 和原 `X-Jimeng-Account-Id`。这条请求可能更新原任务的状态并保存回执。它不会再次提交生成。缺少绑定或归属冲突时不能换号重试。详见[原结果找回](docs/HD-RECOVERY-20261216.md)。

```bash
curl http://localhost:8000/v1/upscale/tasks/upscale_task_demo_01 \
  -H "Authorization: Bearer jm_xxx"
```

成功响应示例（上游未提供分辨率标签）：

```json
{
  "id": "upscale_task_demo_01",
  "status": "succeeded",
  "resolution": "8k",
  "providerLabel": null,
  "creditsUsed": 4,
  "data": [
    { "url": "https://..." }
  ]
}
```

- `resolution` 是请求模式，不代表实测像素；`providerLabel` 为 `"4K"` 或 `"8K"` 时只表示上游明确给出了该标签。
- 上游未明确返回标签时，`providerLabel` 为 `null`；未明确返回积分时，响应中不出现 `creditsUsed`。两者相互独立。
- 任务不属于当前 Key、或不存在：`404` `{ "error": "任务不存在" }`。
- `GET` 不会发起付费会话 POST。

#### 停止等待 `DELETE /v1/upscale/tasks/:id`

```bash
curl -X DELETE http://localhost:8000/v1/upscale/tasks/upscale_task_demo_01 \
  -H "Authorization: Bearer jm_xxx"
```

- **提交前取消**：阻止该 ID 的付费 POST。
- **提交后取消**：只停止 CPA 侧等待，即梦已接收的任务可能继续运行。

响应 `error` 文案固定为：

`已停止等待；即梦已接收的任务可能继续运行，积分以即梦结算为准`

`DELETE` 不会发起付费会话 POST。对尚未创建的合法 ID 会写入取消标记，后续同 ID 的 `POST` 返回 409。

---

## 6. 模型列表

### 图像模型

| 模型 ID | 说明 | 分辨率 |
|---|---|---|
| `jimeng-image-5.5` | Seedream 5.5 | 3K / 2K / 1.5K |
| `jimeng-image-5.0-pro` | Seedream 5.0 Pro | 4K / 2K / 1.5K |
| `jimeng-image-5.0-lite` | Seedream 5.0 Lite（默认） | 4K / 2K |
| `jimeng-image-4.7` | Seedream 4.7 | 4K / 2K |
| `jimeng-image-4.6` | Seedream 4.6 | 4K / 2K |
| `jimeng-image-4.5` | Seedream 4.5 | 4K / 2K |
| `jimeng-image-4.1` | Seedream 4.1 | 4K / 2K |
| `jimeng-image-4.0` | Seedream 4.0 | 4K / 2K |
| `jimeng-image-3.1` | Seedream 3.1 | 1K |
| `jimeng-image-3.0` | Seedream 3.0 | 1K |
| `jimeng-image-2.0-pro` | Seedream 2.0 Pro | 仅 1K |

画布在 `POST /v1/tasks` 使用 `jimeng-image-5.5`，每个编号 1 张，可用 0–10 张参考图。按原账号的文生图或混合规则核对对应档位。只读展示报价使用 `GET /v1/images/seedream-55/quote`，需托管凭证。最终消费由原单的已确认账单确定。

### 视频模型

| 模型 ID | 说明 | 分辨率 | 时长 |
|---|---|---|---|
| `jimeng-video-seedance-2.6` | Seedance 2.6（画布任务） | 720p / 1080p / 4k | 4–30 秒 |
| `jimeng-video-seedance-2.6-flash` | Seedance 2.6 Flash（画布任务） | 720p / 1080p | 4–30 秒 |
| `jimeng-video-seedance-2.5` | Seedance 2.5（画布普通任务） | 480p / 720p / 1080p | 4–30 秒 |
| `jimeng-video-seedance-2.0` | Seedance 2.0（默认） | 720p | 4s ~ 15s（默认 5s） |
| `jimeng-video-seedance-2.0-pro` | `jimeng-video-seedance-2.0` 的兼容别名 | 720p | 4s ~ 15s（默认 5s） |
| `jimeng-video-seedance-2.0-fast` | Seedance 2.0 Fast | 720p | 4s ~ 15s（默认 5s） |
| `jimeng-video-seedance-2.0-mini` | Seedance 2.0 Mini | 720p | 4s ~ 15s（默认 5s） |
| `jimeng-video-seedance-2.0-fast-vip` | Seedance 2.0 Fast VIP Vision（会员通道） | 720p | 4s ~ 15s（默认 5s） |
| `jimeng-video-seedance-2.0-vip` | Seedance 2.0 VIP Vision（会员通道） | 720p / 1080p / 4K | 4s ~ 15s（默认 5s） |
| `jimeng-video-seedance-1.5-pro` | Seedance 1.5 Pro | 720p | 5s / 10s |
| `jimeng-video-3.0-pro` | 3.0 Pro | 720p | 5s / 10s |
| `jimeng-video-3.0` | 3.0 标准 | 720p | 5s / 10s |
| `jimeng-video-3.0-fast` | 3.0 快速 | 720p | 5s / 10s |
| `jimeng-video-s2.0` | S2.0 轻量 | 720p | 5s |
| `jimeng-video-2.0-pro` | 2.0 Pro | 720p | 5s |

> 未传 `duration` 时，提示词中的 `5秒` / `10秒` 关键词会控制支持该时长的模型；Seedance 2.0 可直接传 4~15 的整数秒。提示词含 `横屏` / `竖屏` / `方形` 或比例数字可自动识别尺寸。

---

## 7. 积分消耗说明

画布新模型按执行账号重新核价。视频报价见 `GET /v1/videos/quote`，Seedream 5.5 见 `GET /v1/images/seedream-55/quote`。展示价格随活动、清晰度和参考视频变化，最终按原账号和原提交编号的已确认账单处理。5.5 不自动降低清晰度或领取赠送积分。

### 早期通用图片调用

每次图像调用返回的图片数量由 `n` 控制（默认 1 张，最多 8 张），按模型、分辨率和张数消耗积分（实际以即梦账户余额为准）：

| 模型 | 分辨率 | 单张积分 |
|---|---|---|
| `jimeng-image-3.1` / `3.0` | 1K | 1 |
| `jimeng-image-5.0-lite` | 2K | 3 |
| `jimeng-image-4.7` / `4.6` / `4.5` / `4.1` / `4.0` | 2K | 4 |
| `jimeng-image-5.0-pro` | 2K | 8 |

- 积分不足时服务会自动从高分辨率向低分辨率**逐级降级重试**；
- 余额为 0 时自动尝试领取当日赠送积分（`credit_receive`）；
- 若最低档仍不足，返回错误码 `-2009`。

---

## 8. 错误码

| 错误码 | 说明 |
|---|---|
| `-2000` | 请求参数非法 |
| `-2001` | 请求失败（登录失效/网关错误等） |
| `-2002` | Token 已失效 |
| `-2003` | 远程文件 URL 非法 |
| `-2004` | 远程文件超出大小限制 |
| `-2005` | 已有对话流正在输出 |
| `-2006` | 内容因合规问题被阻止生成 |
| `-2007` | 图像生成失败 |
| `-2008` | 视频生成失败 |
| `-2009` | 即梦积分不足 |
| `-9999` | 未知异常 |

错误响应格式：`{ "code": -2009, "message": "...", "data": null }`

---

## 9. 调用示例

### Node.js

```js
const res = await fetch("http://localhost:8000/v1/images/generations", {
  method: "POST",
  headers: {
    "Authorization": "Bearer jm_xxx",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    model: "jimeng-image-5.0-lite",
    prompt: "一只在太空飞行的柴犬，赛博朋克风格",
  }),
});
const { data } = await res.json();
console.log(data.map((d) => d.url));
```

### Python

```python
import requests

resp = requests.post(
    "http://localhost:8000/v1/images/generations",
    headers={"Authorization": "Bearer jm_xxx", "Content-Type": "application/json"},
    json={
        "model": "jimeng-image-5.0-lite",
        "prompt": "一只在太空飞行的柴犬，赛博朋克风格",
    },
)
for item in resp.json()["data"]:
    print(item["url"])
```

### OpenAI SDK（`/v1/chat/completions` 兼容）

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:8000/v1", api_key="jm_xxx")
resp = client.chat.completions.create(
    model="jimeng-image-5.0-lite",
    messages=[{"role": "user", "content": "一只在太空飞行的柴犬"}],
)
print(resp.choices[0].message.content)
```

---

## 注意事项

1. 服务基于即梦逆向接口，不保证永久可用，建议保留即梦官方渠道；当前社区会话路径**不是**火山引擎官方 API / 官方 OpenAPI；
2. 生成图片/视频会自动记录到管理端媒体库，可在 `/dashboard` 查看历史与统计；
3. 参考图本地路径是**服务端文件系统路径**，远程调用请使用 URL 或 base64/multipart 上传；智能高清接口只接受 data URL，不接受文件路径或 HTTP URL；
4. 账号池密钥 `JIMENG_ACCOUNT_POOL_KEY` 更换后无法解密旧账号凭据，请妥善保存；
5. Agent 智能高清可请求 4K 或 8K；请求模式与上游标签都不代替实际像素核验。

### 高级账号与 5.0 Pro

5.0 Pro 不按账号名称后缀排除高级账号，仍要满足可用余额和账号策略。5.0 Lite 与 4.6 只使用启用且未冷却的 `_高级` 或 `_超级` 账号，并按请求分辨率核对免费及高速权益。缺少权益时停止本次请求。新视频按[托管视频队列](docs/VIDEO-QUEUE.md)选择账号，已有任务仍沿用原账号。
