import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { settingsFields, type SettingsSnapshot } from "../../settings/fields";

// Keep the revision opaque even when .env contains low-entropy credentials.
const revisionKey = randomBytes(32);

export async function readEnv(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function entries(source: string) {
  // Match quoted multiline entries as a unit, so lines within them are never edited as keys.
  const pattern = /^(\uFEFF?[\t ]*(?:export[\t ]+)?([\w.-]+)[\t ]*(?:=[\t ]*|:[\t ]+))('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`|[^#\r\n]*?)[\t ]*(?:#[^\r\n]*)?(?=\r?$)/gm;
  const found = new Map<string, { start: number; end: number; raw: string }>();
  for (const match of source.matchAll(pattern)) {
    const [, prefix, key, raw] = match;
    const start = match.index + prefix.length;
    found.set(key, { start, end: start + raw.length, raw });
  }
  return found;
}

function displayValue(raw: string) {
  const unquoted = raw.replace(/^(['"`])([\s\S]*)\1$/, "$2");
  return (raw.startsWith('"') ? unquoted.replace(/\\n/g, "\n").replace(/\\r/g, "\r") : unquoted)
    .replace(/\\\$/g, "$");
}

export function snapshot(source: string): SettingsSnapshot {
  const file = entries(source);
  const values: SettingsSnapshot["values"] = {};
  for (const { key } of settingsFields) {
    values[key] = displayValue(file.get(key)?.raw ?? "");
  }
  return { revision: createHmac("sha256", revisionKey).update(source).digest("hex"), values };
}

export function encodeValue(value: string) {
  // Next.js expands dollar signs even in quoted values; submitted text is literal.
  const escaped = value.replace(/\$/g, "\\$$");
  if (!escaped || (/^[^'"`]/.test(escaped) && !escaped.includes("#") && escaped.trim() === escaped)) return escaped;
  for (const quote of ["'", "`", '"']) {
    if (!escaped.includes(quote) && !escaped.endsWith("\\") && (quote !== '"' || !/\\[nr]/.test(escaped))) {
      return `${quote}${escaped}${quote}`;
    }
  }
  return undefined;
}

export function updateEnv(source: string, changes: Record<string, string>) {
  const file = entries(source);
  const edits: { start: number; end: number; value: string }[] = [];
  const added: string[] = [];
  for (const [key, value] of Object.entries(changes)) {
    const entry = file.get(key);
    if (entry) edits.push({ ...entry, value });
    else added.push(`${key}=${value}`);
  }
  let result = source;
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + value + result.slice(end);
  }
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  if (added.length) result += `${result && !result.endsWith("\n") ? newline : ""}${added.join(newline)}${newline}`;
  return result;
}

export const envPath = resolve(".env");

export async function writeEnv(path: string, contents: string) {
  const temporary = `${path}.rdm-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
