import { enqueueDownload, listActiveDownloads, listDownloads, retryResourceCleanup, retryResourceDownload } from "../rclone/queue";
import { toolOverridesWebdavDeletion } from "../remote/capabilities";
import { baiduToolDeletes, BaiduToolError } from "../BaiduPCSGo/config";
import { resourceFieldLimits } from "../resources/resource-input";

/** GET /api/downloads 返回当前下载任务列表及网盘工具的删除配置。 */
export function GET(request: Request) {
  // 任务状态会变化，禁止缓存。将配置值转成字符串放入响应头，供客户端读取。
  const { searchParams } = new URL(request.url);
  const progress = searchParams.get("progress") === "active";
  return Response.json(progress ? listActiveDownloads() : listDownloads(), {
    headers: {
      "Cache-Control": "no-store",
      "X-Quark-Tool-Delete": String(toolOverridesWebdavDeletion()),
      "X-Baidu-Tool-Delete": String(baiduToolDeletes()),
    },
  });
}

/** POST /api/downloads 提交下载任务或重试已下载资源的远端清理。 */
export async function POST(request: Request) {
  // 拒绝跨站请求以及 Content-Type 缺失或不以 application/json 开头的请求，返回 403。
  if (request.headers.get("sec-fetch-site") === "cross-site" ||
      !request.headers.get("content-type")?.startsWith("application/json")) {
    return Response.json({ error: "INVALID_REQUEST" }, { status: 403 });
  }
  // 重试只接受资源编号，目标参数在服务端从已保存的资源读取。
  const body = await request.json().catch(() => null);
  const retry = body?.action === "retry";
  const cleanup = body?.action === "cleanup";
  if (!retry && !cleanup && typeof body?.path !== "string") {
    return Response.json({ error: "INVALID_PATH" }, { status: 400 });
  }
  if ((retry || cleanup || body.resourceId !== undefined) && (!Number.isSafeInteger(body.resourceId) || body.resourceId <= 0)) {
    return Response.json({ error: "INVALID_RESOURCE_ID" }, { status: 400 });
  }
  if (!retry && !cleanup && body.accessCode !== undefined && (typeof body.accessCode !== "string" || body.accessCode.length > resourceFieldLimits.accessCode)) {
    return Response.json({ error: "INVALID_SHARE" }, { status: 400 });
  }
  try {
    if (retry) return Response.json(await retryResourceDownload(body.resourceId), { status: 202 });
    if (cleanup) return Response.json(await retryResourceCleanup(body.resourceId));
    // 转存目录只接收字符串，删除选项仅在严格等于 true 时启用。
    const transferDir = typeof body.transferDir === "string" ? body.transferDir : undefined;
    // 202 表示任务已被队列接受，下载进度由列表接口提供。
    return Response.json(await enqueueDownload(body.path, body.deleteAfterDownload === true, transferDir, body.resourceId, body.accessCode), { status: 202 });
  } catch (error) {
    // 将队列错误映射为 HTTP 状态。无效路径、分享或目录返回 400，队列满返回 429，删除策略限制返回 403。
    const message = error instanceof Error ? error.message : "UNKNOWN";
    if (cleanup && (error instanceof BaiduToolError || message === "REMOTE_CLEANUP_FAILED")) {
      return Response.json({ error: message }, { status: 502 });
    }
    const status = message === "INVALID_PATH" || message === "INVALID_SHARE" || message === "INVALID_TRANSFER_DIR" || message === "RESOURCE_LINK_MISMATCH" ? 400
      : message === "RESOURCE_NOT_FOUND" ? 404
       : message === "RESOURCE_DOWNLOAD_ACTIVE" || message === "RESOURCE_LINK_AMBIGUOUS" || message === "RESOURCE_NOT_RETRYABLE" || message === "RESOURCE_CLEANUP_NOT_RETRYABLE" ? 409
       : message === "UNSUPPORTED_PAN_TYPE" || message === "RESOURCE_CLEANUP_UNAVAILABLE" ? 422
      : message === "TRANSFER_STATUS_UNAVAILABLE" ? 503
      : message === "QUEUE_FULL" ? 429
       : message === "DELETE_DISABLED" || message === "WEBDAV_DELETE_OVERRIDDEN" ? 403
      : 500;
    // 500 响应保留已知配置错误码，其余异常统一为 INTERNAL_ERROR，避免暴露内部错误消息。
    const code = status === 500 && !["INVALID_CONFIG", "INVALID_QUARK_CONFIG", "INVALID_BAIDU_CONFIG"].includes(message)
      ? "INTERNAL_ERROR" : message;
    return Response.json({ error: code }, { status });
  }
}
