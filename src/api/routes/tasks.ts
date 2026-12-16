import Request from "@/lib/request/Request.ts";
import Response from "@/lib/response/Response.ts";
import { validateApiKey } from "@/lib/database.ts";
import { createTask, queryTask, cancelTask, cancelUnsubmittedVideoTask, readTaskInterruption, interruptTask, queryOfficialImageExport, queryOfficialVideoExport } from "@/api/controllers/tasks.ts";
import { publicAccountError } from "@/api/controllers/auth.ts";

async function handle(request: Request, create: boolean, action?: "interrupt" | "cancel-unsubmitted" | "official-export" | "official-image-export") {
  const key = /^Bearer (jm_[A-Za-z0-9_-]+)$/.exec(request.headers.authorization || "")?.[1];
  const auth = key ? validateApiKey(key) : undefined;
  if (!auth?.valid || !auth.apiKeyId) return new Response({ error: "API Key 无效" }, { statusCode: 401 });
  if (action === "official-export" || action === "official-image-export") {
    try {
      const id = String(request.params.id);
      const result = action === "official-image-export" ? await queryOfficialImageExport(auth.apiKeyId, id, request.headers["x-jimeng-account-id"])
        : await queryOfficialVideoExport(auth.apiKeyId, id);
      return new Response(result.body, { statusCode: result.status });
    } catch { return new Response({ error: "即梦官方导出暂时不可用，原成果仍可保存" }, { statusCode: 503 }); }
  }
  if (action === "interrupt" || action === "cancel-unsubmitted") {
    try {
      const id = String(request.params.id);
      const result = action === "cancel-unsubmitted" ? await cancelUnsubmittedVideoTask(auth.apiKeyId, id)
        : request.method.toUpperCase() === "GET" ? readTaskInterruption(auth.apiKeyId, id) : await interruptTask(auth.apiKeyId, id, request.body ?? {});
      return new Response(result.body, { statusCode: result.status });
    } catch { return new Response({ error: "原任务中断状态暂时不可用，原绑定与积分预留保留，请稍后读取最新状态" }, { statusCode: 503 }); }
  }
  if (create) {
    try {
      const result = await createTask(auth.apiKeyId, request.headers.authorization, request.body, request.headers["x-jimeng-account-id"]);
      return new Response(result.body, { statusCode: result.status });
    } catch (error) {
      return new Response({ error: publicAccountError(error) || "即梦参数无效或暂无可用账号，请检查模型、比例、清晰度、时长及参考图" }, { statusCode: 400 });
    }
  }
  const result = request.method.toUpperCase() === "DELETE" ? cancelTask(auth.apiKeyId, String(request.params.id)) : await queryTask(auth.apiKeyId, String(request.params.id));
  return new Response(result.body, { statusCode: result.status });
}

export default {
  prefix: "/v1/tasks",
  post: {
    "": async (request: Request) => handle(request, true),
    "/:id/interrupt": async (request: Request) => handle(request, false, "interrupt"),
    "/:id/cancel-unsubmitted": async (request: Request) => handle(request, false, "cancel-unsubmitted"),
  },
  get: {
    "/:id": async (request: Request) => handle(request, false),
    "/:id/interrupt": async (request: Request) => handle(request, false, "interrupt"),
    "/:id/official-export": async (request: Request) => handle(request, false, "official-export"),
    "/:id/official-image-export": async (request: Request) => handle(request, false, "official-image-export"),
  },
  delete: { "/:id": async (request: Request) => handle(request, false) },
};
