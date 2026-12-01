import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createResource, listResourcesByStatus, readBTFile } from "./db";
import { defaultQueueStatus, parseResourceLink, resourceFieldLimits, resourceQueueSearchLimit, resourceQueueStatuses, sanitizeResourceTitle, withShareAccessCode, type ResourceInput } from "./resource-input";
import { hasConfiguredShareTool } from "../remote/capabilities";
import { enqueueDownload } from "../rclone/queue";

/** GET /api/resources 按下载状态返回资源队列的一页。 */
export function GET(request: Request) {
  // 缺省状态取队列默认值，显式传入的状态必须命中允许列表。
  const params = new URL(request.url).searchParams;
  const btId = params.get("btFile");
  if (btId !== null) {
    const id = Number(btId);
    if (!/^[1-9]\d*$/.test(btId) || !Number.isSafeInteger(id)) return new Response(null, { status: 400 });
    try {
      const file = readBTFile(id);
      if (!file?.BTFile?.length) return Response.json({ error: "没有已保存的 BT 文件。" }, { status: 404 });
      const fallback = `resource-${id}.torrent`;
      const filename = encodeURIComponent(file.BTFileName || fallback)
        .replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
      return new Response(Uint8Array.from(file.BTFile), { headers: {
        "Content-Type": "application/x-bittorrent",
        "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${filename}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      } });
    } catch (error) {
      console.error("Failed to read BT file", error);
      return Response.json({ error: "无法读取 BT 文件。" }, { status: 500 });
    }
  }
  const requestedStatus = params.get("status") ?? defaultQueueStatus;
  const status = resourceQueueStatuses.find((value) => value === requestedStatus);
  if (!status) return Response.json({ error: "无效的下载状态。" }, { status: 400 });
  // 缺省为第 1 页。只接受无前导零的十进制正整数，且必须能用 JS 安全表示。
  const pageParam = params.get("page") ?? "1";
  const page = Number(pageParam);
  if (!/^[1-9]\d*$/.test(pageParam) || !Number.isSafeInteger(page)) {
    return Response.json({ error: "无效的页码。" }, { status: 400 });
  }
  const panType = params.get("panType")?.trim() ?? "";
  const q = params.get("q")?.trim() ?? "";
  if (panType.length > resourceFieldLimits.panType || q.length > resourceQueueSearchLimit) {
    return Response.json({ error: "筛选条件超过长度限制。" }, { status: 400 });
  }

  try {
    // 数据库会将超出范围的页码收敛到最后一页，响应禁用缓存以便轮询时读取当前队列。
    return Response.json(listResourcesByStatus(status, page, { panType, q }), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // 查询异常保留在服务端日志，客户端只收到通用的 500 错误。
    console.error("Failed to load resource queue", error);
    return Response.json({ error: "无法读取下载队列。" }, { status: 500 });
  }
}

/** POST /api/resources 校验并整理资源表单，创建后返回数据库分配的别名。 */
export async function POST(request: Request) {
  // 忽略 Content-Type 的参数，规范化媒体类型后检查。跨站请求或非 JSON 请求直接返回 403。
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const multipart = contentType === "multipart/form-data";
  if (request.headers.get("sec-fetch-site") === "cross-site" || (!multipart && contentType !== "application/json") ||
      (multipart && request.headers.get("origin") !== new URL(request.url).origin)) {
    return Response.json({ error: "请求格式无效。" }, { status: 403 });
  }

  // 解析失败归为无效请求体，与空值、数组或其他非对象 JSON 一同返回 400。
  const form = multipart ? await request.formData().catch(() => null) : null;
  const body: unknown = multipart ? (form && Object.fromEntries(form)) : await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "请求格式无效。" }, { status: 400 });
  }

  const values = body as Record<string, unknown>;
  const input = {} as ResourceInput;
  // 只复制字段表列出的键。缺失或 null 按空字符串处理，并在裁剪前检查类型和长度。
  // 解压密码保留原有空白，避免改变密码本身，其他字段去掉首尾空白。
  for (const field of Object.keys(resourceFieldLimits) as (keyof ResourceInput)[]) {
    const value = values[field] ?? "";
    if (typeof value !== "string" || value.length > resourceFieldLimits[field]) {
      return Response.json({ error: "有字段格式不正确或超过长度限制。" }, { status: 400 });
    }
    input[field] = field.startsWith("unzipPassword") ? value : value.trim();
  }

  // 标题可能用于文件名，清理后若没有可用字符，则拒绝入库。
  input.title = sanitizeResourceTitle(input.title);
  if (!input.title) return Response.json({ error: "请输入有效的资源标题。" }, { status: 400 });

  // 从粘贴文本中提取链接。显式填写的非空盘类型优先，否则使用解析结果。
  const link = parseResourceLink(input.panlink);
  if (!link && (input.panType !== "BT" || input.panlink)) return Response.json({ error: "请输入有效的资源链接。" }, { status: 400 });
  input.panlink = link?.panlink ?? "";
  input.panType ||= link?.panType ?? "";
  if (!input.panType) return Response.json({ error: "请选择或填写盘类型。" }, { status: 400 });
  // 百度和夸克链接已携带的提取码也用于兼容提交了空验证码的客户端。
  if (values.accessCode == null || ((link?.panType === "百度" || link?.panType === "夸克") && !input.accessCode)) input.accessCode = link?.accessCode ?? "";
  if (input.accessCode.length > resourceFieldLimits.accessCode) {
    return Response.json({ error: "验证码超过长度限制。" }, { status: 400 });
  }
  input.panlink = withShareAccessCode(input.panlink, input.accessCode);
  if (input.panlink.length > resourceFieldLimits.panlink) {
    return Response.json({ error: "资源链接超过长度限制。" }, { status: 400 });
  }

  // 原网页链接可留空。填写时必须是无内嵌用户名或密码的 HTTP(S) URL。
  if (input.originLink) {
    const url = URL.canParse(input.originLink) ? new URL(input.originLink) : null;
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
      return Response.json({ error: "请输入有效的原网页链接。" }, { status: 400 });
    }
  }

  let resource: ReturnType<typeof createResource>;
  try {
    const file = form?.get("BTFile");
    let torrent: { bytes: Buffer; name: string } | undefined;
    if (input.panType === "BT") {
      if (!file || typeof file === "string" || !/\.torrent$/i.test(file.name) || file.size === 0 || file.size > 5 * 1024 * 1024) {
        return Response.json({ error: "请选择不超过 5 MiB 的非空 .torrent 文件。" }, { status: 400 });
      }
      torrent = { bytes: Buffer.from(await file.arrayBuffer()), name: file.name };
    } else if (multipart) {
      return Response.json({ error: "仅 BT 类型支持上传种子文件。" }, { status: 400 });
    }
    resource = createResource(input, torrent);
  } catch (error) {
    console.error("Failed to save resource", error);
    return Response.json({ error: "无法保存资源，请稍后重试。" }, { status: 500 });
  }

  const passwordBookPath = process.env.PASSWORD_BOOK_PATH?.trim();
  const passwords = [input.unzipPassword1, input.unzipPassword2, input.unzipPassword3].filter(Boolean);
  if (passwordBookPath && passwords.length) {
    try {
      await appendFile(resolve(passwordBookPath), `${passwords.join("\n")}\n`, "utf8");
    } catch (error) {
      // The resource is already committed; password-book failures must not turn the save into an API failure.
      console.error("Failed to append resource passwords to password book", resource.id, error);
    }
  }

  let download: "skipped" | "queued" | "failed" = "skipped";
  if (input.panType !== "BT" && hasConfiguredShareTool(input.panType)) {
    try {
      enqueueDownload(input.panlink, false, `/${resource.alias}`, resource.id);
      download = "queued";
    } catch (error) {
      // The record is already committed. Report the enqueue failure separately.
      console.error("Failed to enqueue saved resource", resource.id, error);
      download = "failed";
    }
  }
  return Response.json({ alias: resource.alias, download }, { status: 201 });
}
