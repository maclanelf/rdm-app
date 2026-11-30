import { connection } from "next/server";
import { maxSettingLength, settingsFields } from "../../settings/fields";
import { encodeValue, envPath, readEnv, snapshot, updateEnv, writeEnv } from "./env-file";

const fields = new Map(settingsFields.map((field) => [field.key, field]));
let writeTail: Promise<unknown> = Promise.resolve();

function json(body: object, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET() {
  await connection();
  try {
    return json(snapshot(await readEnv(envPath)));
  } catch {
    return json({ error: "无法读取项目的 .env 文件。" }, 500);
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function PATCH(request: Request) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return json({ error: "配置请求必须使用 JSON。" }, 415);
  }
  const body: unknown = await request.json().catch(() => null);
  if (!object(body) || typeof body.revision !== "string" || !object(body.changes)) {
    return json({ error: "配置请求格式无效。" }, 400);
  }
  const { revision, changes } = body;
  const encoded: Record<string, string> = {};
  for (const [key, value] of Object.entries(changes)) {
    const field = fields.get(key);
    if (!field) return json({ error: "请求包含不可编辑的配置项。" }, 400);
    if (typeof value !== "string" || value.length > maxSettingLength || /[\x00-\x1f\x7f]/.test(value)) {
      return json({ error: `${field.label}必须是有效的单行文本。` }, 400);
    }
    if (field.kind === "boolean" && value !== "true" && value !== "false") {
      return json({ error: `${field.label}只能选择开启或关闭。` }, 400);
    }
    if (field.kind === "url" && value) {
      try {
        const url = new URL(value.trim());
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error();
      } catch {
        return json({ error: "WebDAV 根地址必须是 HTTP 或 HTTPS 地址，且不能内嵌凭据。" }, 400);
      }
    }
    const serialized = encodeValue(value);
    if (serialized === undefined) return json({ error: `${field.label}包含无法保存到 .env 的引号或反斜杠组合。` }, 400);
    encoded[key] = serialized;
  }

  // Serialize competing updates and reject forms based on an older copy of the file.
  const result = writeTail.then(async () => {
    try {
      const source = await readEnv(envPath);
      const current = snapshot(source);
      if (current.revision !== revision) return json({ error: ".env 已被修改，请重新读取配置后再保存。" }, 409);
      const updated = updateEnv(source, encoded);
      if (updated !== source) await writeEnv(envPath, updated);
      return json(snapshot(updated));
    } catch {
      return json({ error: "无法保存 .env，请检查项目目录的写入权限。" }, 500);
    }
  });
  writeTail = result;
  return result;
}
