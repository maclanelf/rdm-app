import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const state = globalThis as typeof globalThis & {
  rdmBaiduToolTail?: Promise<void>;
  rdmBaiduToolLoggedIn?: boolean;
};

export function baiduAlias() {
  return (process.env.BAIDU_ALIAS?.trim() || "baidu1")
    .replace(/^(['"])(.*)\1$/, "$2")
    .replace(/^\/+|\/+$/g, "");
}

export function baiduToolDeletes() {
  return process.env.BAIDU_PCS_GO_DELETE?.trim() === "true";
}

export function baiduNativeDownloadEnabled() {
  return process.env.BAIDU_PCS_GO_NATIVE_DOWNLOAD?.trim() === "true";
}

export function getBaiduToolConfig() {
  const exePath = process.env.BAIDU_PCS_GO_EXE_PATH?.trim();
  const configDir = process.env.BAIDUPCS_GO_CONFIG_DIR?.trim();
  if (!exePath) throw new Error("INVALID_BAIDU_CONFIG");
  return { exePath: resolve(exePath), alias: baiduAlias(), configDir: configDir ? resolve(configDir) : undefined };
}

type Config = ReturnType<typeof getBaiduToolConfig>;

// BAIDUPCSGO_DIAG_BEGIN: Temporary diagnostics; search for this marker to remove the instrumentation.
const baiduTrace = new AsyncLocalStorage<{ traceId: string; resourceId?: number; directory?: string }>();

export function withBaiduTrace<T>(context: NonNullable<ReturnType<typeof baiduTrace.getStore>>, operation: () => T) {
  return baiduTrace.run(context, operation);
}

export function logBaiduTrace(event: string, fields: Record<string, unknown> = {}) {
  const context = baiduTrace.getStore();
  if (context) console.info(`[BAIDUPCSGO_DIAG] ${JSON.stringify({ ...context, event, ...fields })}`);
}

export function redactBaiduTraceOutput(output: string, secrets: string[] = []) {
  output = output.replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]");
  for (const secret of [...secrets, process.env.BAIDU_PCS_GO_BDUSS, process.env.BAIDU_PCS_GO_STOKEN, process.env.WEBDAV_PASSWORD]) {
    if (secret?.trim()) output = output.replaceAll(secret.trim(), () => "[redacted]");
  }
  return output.replace(/\b(BDUSS|STOKEN|BDSTOKEN|PANPSC|BDCLND|Authorization|Cookie|Set-Cookie)\s*[:=]\s*[^\r\n]*/gi, "$1=[redacted]");
}

export async function traceBaiduExec(tool: string, args: string[], operation: () => Promise<{ stdout: string; stderr: string }>) {
  if (!baiduTrace.getStore()) return operation();
  const [command, ...parameters] = args;
  const privateOutput = tool === "BaiduPCS-Go" && (command === "login" || command === "who");
  const secrets = tool === "BaiduPCS-Go" && command === "transfer" ? parameters : [];
  const loggedArgs = privateOutput || secrets.length ? [command, ...(parameters.length ? ["[redacted]"] : [])] :
    args.map((arg) => redactBaiduTraceOutput(arg));
  const started = Date.now();
  logBaiduTrace("command.start", { tool, args: loggedArgs });
  const result = (stdout?: string, stderr?: string) => privateOutput ? { outputSuppressed: true } : {
    stdout: redactBaiduTraceOutput(stdout ?? "", secrets), stderr: redactBaiduTraceOutput(stderr ?? "", secrets),
  };
  try {
    const output = await operation();
    logBaiduTrace("command.result", { tool, args: loggedArgs, exitCode: 0, durationMs: Date.now() - started, ...result(output.stdout, output.stderr) });
    return output;
  } catch (error) {
    const failure = error as { code?: string | number; signal?: string; killed?: boolean; stdout?: string; stderr?: string };
    logBaiduTrace("command.result", { tool, args: loggedArgs, exitCode: typeof failure.code === "number" ? failure.code : null,
      spawnCode: typeof failure.code === "string" ? failure.code : undefined, signal: failure.signal, killed: failure.killed,
      durationMs: Date.now() - started, ...result(failure.stdout, failure.stderr) });
    throw error;
  }
}
// BAIDUPCSGO_DIAG_END

export class BaiduToolError extends Error {
  constructor(readonly code: `BAIDU_${string}`) {
    super(code);
  }
}

function serialize<T>(operation: () => Promise<T>) {
  const result = (state.rdmBaiduToolTail ?? Promise.resolve()).then(operation);
  state.rdmBaiduToolTail = result.then(() => {}, () => {});
  return result;
}

async function execute({ exePath, configDir }: Config, args: string[]) {
  try {
    const { stdout, stderr } = await traceBaiduExec("BaiduPCS-Go", args, () => run(exePath, args, { // BAIDUPCSGO_DIAG
      cwd: dirname(exePath), windowsHide: true, timeout: args[0] === "transfer" ? 15 * 60_000 : 30_000,
      env: {
        ...process.env, WEBDAV_PASSWORD: undefined, BAIDUPCS_GO_CONFIG_DIR: configDir,
        BAIDU_PCS_GO_BDUSS: undefined, BAIDU_PCS_GO_STOKEN: undefined,
      },
    }));
    return `${stdout}\n${stderr}`.split(/\r?\n/).map((line) => line.trim());
  } catch (error) {
    // Only expose fixed codes; execFile errors can include credentials or share arguments.
    const { code, killed } = error as NodeJS.ErrnoException & { killed?: boolean };
    if (code === "ENOENT" || code === "ENOTDIR") throw new BaiduToolError("BAIDU_EXE_NOT_FOUND");
    if (code === "EACCES" || code === "EPERM") throw new BaiduToolError("BAIDU_EXE_ACCESS_DENIED");
    const command = args[0].toUpperCase();
    throw new BaiduToolError(killed ? `BAIDU_${command}_TIMEOUT` : `BAIDU_${command}_EXEC_FAILED`);
  }
}

// Call only inside serialize so concurrent jobs cannot log in twice.
async function ensureLoggedIn(config: Config) {
  if (state.rdmBaiduToolLoggedIn) return;
  const bduss = process.env.BAIDU_PCS_GO_BDUSS?.trim();
  const stoken = process.env.BAIDU_PCS_GO_STOKEN?.trim();
  if (!bduss || !stoken) throw new BaiduToolError("BAIDU_LOGIN_CREDENTIALS_MISSING");

  const lines = await execute(config, ["login", `-bduss=${bduss}`, `-stoken=${stoken}`]);
  if (lines.some((line) => line.startsWith("保存配置错误:"))) throw new BaiduToolError("BAIDU_LOGIN_SAVE_FAILED");
  if (!lines.some((line) => line.startsWith("百度帐号登录成功:"))) throw new BaiduToolError("BAIDU_LOGIN_NOT_CONFIRMED");
  if (!(await execute(config, ["who"])).some((line) => /^当前帐号 uid: [1-9]\d*,/.test(line))) {
    throw new BaiduToolError("BAIDU_LOGIN_NOT_PERSISTED");
  }
  state.rdmBaiduToolLoggedIn = true;
}

function fsId(value: string) {
  // Keep int64 IDs as strings: JavaScript numbers can round them.
  return /^[1-9]\d{0,18}$/.test(value) && (value.length < 19 || value <= "9223372036854775807");
}

function directoryId(lines: string[], directory: string) {
  if (!lines.some((line) => line.split(/\s+/).join(" ") === `目录路径 ${directory}`)) return undefined;
  const ids = lines.flatMap((line) => /^fs_id\s+(\d+)$/i.exec(line)?.[1] ?? []);
  return ids.length === 1 && fsId(ids[0]) ? ids[0] : undefined;
}

export const baiduTransferDirectory = /^\/dev\/MX\d{1,32}$/;

function confirmTransfer(lines: string[]) {
  const failure = lines.flatMap((line) => /^分享链接转存到网盘失败\s*[:：]\s*(.*)$/.exec(line)?.[1] ?? [])[0];
  if (failure === "提取码错误") throw new BaiduToolError("BAIDU_SHARE_CODE_REJECTED");
  if (failure === "页面不存在" || failure === "分享链接已失效") throw new BaiduToolError("BAIDU_SHARE_UNAVAILABLE");
  if (failure?.includes("网盘STOKEN")) {
    state.rdmBaiduToolLoggedIn = false;
    throw new BaiduToolError("BAIDU_SHARE_STOKEN_OR_PAGE_ERROR");
  }
  if (failure === "已触发验证, 请稍后再试") throw new BaiduToolError("BAIDU_SHARE_VERIFICATION_REQUIRED");
  if (failure && /^转存文件数\d+超过当前用户上限/.test(failure)) throw new BaiduToolError("BAIDU_SHARE_FILE_LIMIT");
  if (failure === "文件重复" || (failure && /^当前目录下已有.+同名文件\/文件夹$/.test(failure))) {
    throw new BaiduToolError("BAIDU_SHARE_FILE_CONFLICT");
  }
  if (failure === "提交分享项查询请求时发生错误") throw new BaiduToolError("BAIDU_SHARE_QUERY_FAILED");
  if (failure === "网络错误" || failure === "访问分享页失败") throw new BaiduToolError("BAIDU_SHARE_REQUEST_FAILED");
  if (failure === "获取分享项元数据错误") throw new BaiduToolError("BAIDU_SHARE_METADATA_FAILED");
  if (failure === "返回json解析错误") throw new BaiduToolError("BAIDU_SHARE_RESPONSE_INVALID");
  if (failure === "链接格式非法" || failure === "链接地址或提取码非法") throw new BaiduToolError("BAIDU_SHARE_ARGUMENT_REJECTED");
  // Only surface known messages and bounded numeric errno values, never raw output.
  const errno = /^未知错误[,，]\s*错误(?:代)?码\s*(-?\d{1,9})$/.exec(failure ?? "")?.[1];
  if (errno) throw new BaiduToolError(`BAIDU_SHARE_ERRNO_${errno}`);
  if (failure !== undefined) throw new BaiduToolError("BAIDU_SHARE_TRANSFER_REJECTED");
  if (!lines.some((line) => /^分享链接转存到网盘成功[,，]\s*保存了.+到当前目录$/.test(line))) {
    throw new BaiduToolError("BAIDU_TRANSFER_NOT_CONFIRMED");
  }
}

export function transferBaiduShare(config: Config, directory: string, shareUrl: string, password: string,
  onDirectoryCreated?: (id: string) => void) {
  return serialize(async () => {
    if (!baiduTransferDirectory.test(directory)) throw new Error("INVALID_TRANSFER_DIR");
    await ensureLoggedIn(config);
    if (!directoryId(await execute(config, ["meta", "/dev"]), "/dev")) {
      // mkdir can report that /dev already exists if the first metadata read was stale.
      await execute(config, ["mkdir", "/dev"]).catch((error: unknown) => {
        if (!(error instanceof BaiduToolError) || error.code !== "BAIDU_MKDIR_EXEC_FAILED") throw error;
      });
      let parentReady = false;
      for (const wait of [0, 500, 1500]) {
        if (wait) await delay(wait);
        if (directoryId(await execute(config, ["meta", "/dev"]), "/dev")) {
          parentReady = true;
          break;
        }
      }
      if (!parentReady) throw new BaiduToolError("BAIDU_PARENT_DIR_NOT_CONFIRMED");
    }
    const created = await execute(config, ["mkdir", directory]);
    if (!created.includes(`创建目录成功: ${directory}`)) throw new BaiduToolError("BAIDU_TRANSFER_DIR_NOT_CREATED");

    let directoryIdValue: string | undefined;
    for (const wait of [0, 500, 1500]) {
      if (wait) await delay(wait);
      directoryIdValue = directoryId(await execute(config, ["meta", directory]), directory);
      if (directoryIdValue) break;
    }
    if (!directoryIdValue) throw new BaiduToolError("BAIDU_TRANSFER_DIR_ID_NOT_CONFIRMED");
    onDirectoryCreated?.(directoryIdValue);

    // Verify the persisted directory used by the next CLI invocation, not the cd message.
    let selected = false;
    for (const wait of [0, 500, 1500]) {
      if (wait) await delay(wait);
      await execute(config, ["cd", directory]);
      const current = (await execute(config, ["pwd"])).filter(Boolean);
      if (current.length === 1 && current[0] === directory) {
        selected = true;
        break;
      }
    }
    if (!selected) throw new BaiduToolError("BAIDU_TRANSFER_DIR_NOT_SELECTED");
    confirmTransfer(await execute(config, password ? ["transfer", shareUrl, password] : ["transfer", shareUrl]));
    logBaiduTrace("transfer.confirmed", { directoryId: directoryIdValue }); // BAIDUPCSGO_DIAG
    return directoryIdValue;
  });
}

export function readBaiduTransferId(directory: string) {
  return serialize(async () => {
    if (!baiduTransferDirectory.test(directory)) throw new Error("INVALID_TRANSFER_DIR");
    const config = getBaiduToolConfig();
    await ensureLoggedIn(config);
    return directoryId(await execute(config, ["meta", directory]), directory);
  });
}

export function selectBaiduDirectory(config: Config, directory: string) {
  return serialize(async () => {
    if (directory !== "/dev") throw new Error("INVALID_BAIDU_DIRECTORY");
    await ensureLoggedIn(config);
    await execute(config, ["cd", directory]);
    const current = (await execute(config, ["pwd"])).filter(Boolean);
    if (current.length !== 1 || current[0] !== directory) {
      throw new BaiduToolError("BAIDU_WORKING_DIRECTORY_NOT_CONFIRMED");
    }
  });
}

export function downloadBaiduPath(config: Config, remotePath: string, localDir: string, onProgress?: (line: string) => void) {
  return serialize(async () => {
    await ensureLoggedIn(config);
  }).then(() => new Promise<void>((done, fail) => {
    const args = ["download", "--fullpath", "--saveto", localDir, remotePath];
    const started = Date.now();
    const output = { stdout: "", stderr: "" };
    let outputTruncated = false;
    let spawnCode: string | undefined;
    const tracing = Boolean(baiduTrace.getStore()); // BAIDUPCSGO_DIAG
    const loggedArgs = tracing ? args.map((arg) => redactBaiduTraceOutput(arg)) : [];
    logBaiduTrace("command.start", { tool: "BaiduPCS-Go", args: loggedArgs });
    const child = spawn(config.exePath, args, {
      cwd: dirname(config.exePath), windowsHide: true, env: {
        ...process.env, WEBDAV_PASSWORD: undefined, BAIDUPCS_GO_CONFIG_DIR: config.configDir,
        BAIDU_PCS_GO_BDUSS: undefined, BAIDU_PCS_GO_STOKEN: undefined,
      }, stdio: ["ignore", "pipe", "pipe"],
    });
    let finished = false;
    let failed = false;
    const consume = (raw: string, channel: keyof typeof output) => {
      const line = raw.trim();
      if (tracing && !line.includes("↓")) {
        const text = output[channel] + redactBaiduTraceOutput(line) + "\n";
        outputTruncated ||= text.length > 32_768;
        output[channel] = text.slice(-32_768);
      }
      if (/^下载结束\s*[,，]/.test(line)) finished = true;
      if (/^以下文件下载失败\s*[:：]/.test(line)) failed = true;
      onProgress?.(line);
    };
    for (const channel of ["stdout", "stderr"] as const) {
      const stream = child[channel];
      if (!stream) continue;
      stream.setEncoding("utf8");
      let pending = "";
      stream.on("data", (chunk: string) => {
        const lines = (pending + chunk).split(/[\r\n]+/);
        pending = lines.pop() ?? "";
        for (const line of lines) if (line) consume(line, channel);
        // Single-file status updates start with CR but have no trailing newline.
        if (pending.includes("↓") && /\/s\s+in\s+\S+,\s+left\s+\S+\s+\.{3,}$/.test(pending)) {
          consume(pending, channel);
          pending = "";
        }
      });
      stream.on("end", () => { if (pending) consume(pending, channel); });
    }
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnCode = error.code;
      fail(new BaiduToolError("BAIDU_DOWNLOAD_EXEC_FAILED"));
    });
    child.on("close", (code, signal) => {
      logBaiduTrace("command.result", { tool: "BaiduPCS-Go", args: loggedArgs, exitCode: code, signal, spawnCode,
        durationMs: Date.now() - started, finished, failed, outputTruncated, ...output });
      if (code === 0 && finished && !failed) done();
      else fail(new BaiduToolError(code === null ? "BAIDU_DOWNLOAD_EXEC_FAILED" : "BAIDU_DOWNLOAD_FAILED"));
    });
  }));
}

async function recycleDirectoryIds(config: Config, directory?: string) {
  const ids = new Set<string>();
  for (let page = 1; page <= 100; page++) {
    const lines = await execute(config, ["recycle", "list", `--page=${page}`]);
    if (!lines.some((line) => /^#\s+fs(?:_|\s+)id\s+文件大小\s+.*\s路径$/i.test(line))) {
      throw new BaiduToolError("BAIDU_RECYCLE_LIST_UNREADABLE");
    }
    const rows = lines.filter((line) => /^\d+\s+\d+\s/.test(line));
    for (const row of rows) {
      const columns = row.split(/\s+/);
      if (directory === undefined || (columns[2] === "-" && [directory, `${directory}/`].includes(columns.at(-1) ?? ""))) {
        if (!fsId(columns[1])) throw new BaiduToolError("BAIDU_RECYCLE_ID_INVALID");
        ids.add(columns[1]);
      }
    }
    if (rows.length < 100) return ids;
  }
  throw new BaiduToolError("BAIDU_RECYCLE_PAGE_LIMIT");
}

export function deleteBaiduDirectory(config: Config, directory: string, id: string | undefined, clearEntireBin = false) {
  return serialize(async () => {
    logBaiduTrace("delete.start", { directory, expectedId: id, clearEntireBin }); // BAIDUPCSGO_DIAG
    try {
      await deleteBaiduDirectoryLocked(config, directory, id, clearEntireBin);
      logBaiduTrace("delete.result", { status: "confirmed-by-app" });
    } catch (error) {
      logBaiduTrace("delete.result", { status: "failed", code: error instanceof BaiduToolError ? error.code : "BAIDU_CLEANUP_DELETE_FAILED" });
      throw error;
    }
  });
}

async function clearBaiduRecycleBin(config: Config) {
  const cleared = await execute(config, ["recycle", "delete", "-all"]);
  const confirmed = cleared.some((line) => /^清空回收站成功\s*[,，]\s*数量\s*[:：]\s*\d+$/.test(line));
  logBaiduTrace("recycle.clear-check", { confirmed }); // BAIDUPCSGO_DIAG
  if (!confirmed) {
    throw new BaiduToolError("BAIDU_RECYCLE_CLEAR_NOT_CONFIRMED");
  }
}

async function deleteBaiduDirectoryLocked(config: Config, directory: string, id: string | undefined, clearEntireBin: boolean) {
  if (!baiduTransferDirectory.test(directory)) throw new Error("INVALID_TRANSFER_DIR");
  if (!id || !fsId(id)) throw new BaiduToolError("BAIDU_CLEANUP_DIRECTORY_ID_MISSING");
  await ensureLoggedIn(config);
  const actualId = directoryId(await execute(config, ["meta", directory]), directory);
  logBaiduTrace("delete.identity", { expectedId: id, actualId: actualId ?? null }); // BAIDUPCSGO_DIAG
  if (actualId !== id) {
    throw new BaiduToolError("BAIDU_CLEANUP_DIRECTORY_ID_MISMATCH");
  }

  // The recycle entry can have a different ID. Exclude older entries with the same path.
  const before = clearEntireBin ? undefined : await recycleDirectoryIds(config, directory).catch((error: unknown) => {
    logBaiduTrace("recycle.snapshot.failed", { code: error instanceof BaiduToolError ? error.code : "BAIDU_RECYCLE_SNAPSHOT_UNAVAILABLE" }); // BAIDUPCSGO_DIAG
    return undefined;
  });
  logBaiduTrace("recycle.before-rm", { matchingIds: before ? [...before] : null, skipped: clearEntireBin }); // BAIDUPCSGO_DIAG
  let rmConfirmed = false;
  try {
    const removed = await execute(config, ["rm", directory]);
    rmConfirmed = removed.some((line) => /^操作成功\s*[,，]\s*以下文件\/目录已删除\s*[,，]\s*可在网盘文件回收站找回\s*[:：]$/.test(line));
    logBaiduTrace("delete.rm-check", { rmConfirmed }); // BAIDUPCSGO_DIAG
    if (!rmConfirmed) throw new BaiduToolError("BAIDU_RM_NOT_CONFIRMED");
    if (clearEntireBin) return await clearBaiduRecycleBin(config);

    if (!before) throw new BaiduToolError("BAIDU_RECYCLE_SNAPSHOT_UNAVAILABLE");
    // The recycle list can lag behind rm. Retry the lookup, never rm itself.
    let added: string[] = [];
    for (const wait of [0, 500, 1500]) {
      if (wait) await delay(wait);
      const matchingIds = [...await recycleDirectoryIds(config, directory)];
      added = matchingIds.filter((recycleId) => !before.has(recycleId));
      logBaiduTrace("recycle.after-rm", { waitMs: wait, matchingIds, addedIds: added }); // BAIDUPCSGO_DIAG
      if (added.length) break;
    }
    if (!added.length) throw new BaiduToolError("BAIDU_RECYCLE_ENTRY_NOT_FOUND");
    if (added.length !== 1) throw new BaiduToolError("BAIDU_RECYCLE_ENTRY_NOT_UNIQUE");
    const [recycleId] = added;
    const purged = await execute(config, ["recycle", "delete", recycleId]);
    const successTextMatched = purged.includes("删除成功");
    logBaiduTrace("recycle.delete-check", { recycleId, successTextMatched }); // BAIDUPCSGO_DIAG
    if (successTextMatched) return;

    // Some builds do not print the exact success line. Check the original entry without issuing another delete.
    for (const wait of [0, 500, 1500]) {
      if (wait) await delay(wait);
      const remaining = await recycleDirectoryIds(config);
      const stillListed = remaining.has(recycleId);
      logBaiduTrace("recycle.verify", { recycleId, waitMs: wait, stillListed }); // BAIDUPCSGO_DIAG
      if (!stillListed) return;
    }
    throw new BaiduToolError("BAIDU_RECYCLE_DELETE_NOT_CONFIRMED");
  } catch (error) {
    // A manual retry already uses the whole-bin operation; do not repeat it on failure.
    if (clearEntireBin) throw error;
    logBaiduTrace("recycle.fallback", { rmConfirmed, code: error instanceof BaiduToolError ? error.code : "BAIDU_CLEANUP_DELETE_FAILED" }); // BAIDUPCSGO_DIAG
    console.warn("Baidu cleanup falling back to clearing the entire recycle bin", {
      code: error instanceof BaiduToolError ? error.code : "BAIDU_CLEANUP_DELETE_FAILED",
    });
    await clearBaiduRecycleBin(config);
    // An empty bin does not prove that the original remote directory was removed.
    if (!rmConfirmed) throw error;
  }
}
