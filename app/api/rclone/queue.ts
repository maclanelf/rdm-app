import { spawn, execFile } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { mkdir, stat as statLocal } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { baiduAlias, baiduNativeDownloadEnabled, readBaiduTransferId, BaiduToolError, logBaiduTrace,
  redactBaiduTraceOutput, traceBaiduExec, withBaiduTrace } from "../BaiduPCSGo/config";
import { downloadNatively } from "../BaiduPCSGo/download";
import { getShareTool, isWebdavPath, prepareBaiduNativeDeletion, prepareRemoteDeletion, retryPostDownloadCleanup, type RemoteDeletion, type ShareTransfer } from "../remote/capabilities";
import { markTransferCheckpoint, resolveDownloadResource, updateResourceCleanup, updateResourceDownload } from "../resources/db";
import { parseResourceLink, withShareProtocol } from "../resources/resource-input";

/** 下载接口公开的任务状态。任务状态、执行阶段和远端清理结果分别记录。 */
export type Download = {
  id: string;
  path: string;
  status: "queued" | "downloading" | "done" | "failed";
  // 总量未知时为 null。bytes 是累计传输字节数，speed 是当前每秒传输字节数。
  percent: number | null;
  bytes: number;
  speed: number;
  totalBytes?: number;
  // 仅计划清理时初始化为 pending。清理失败可与下载成功同时出现。
  deletion?: "pending" | "deleted" | "failed";
  // 分享先转存再下载，这两个阶段都占用 downloading 并发槽。
  phase?: "transfer" | "download";
  transferDir?: string;
  error?: "TRANSFER_DIR_NOT_EMPTY" | "TRANSFER_WEBDAV_PREFLIGHT_FAILED" | BaiduToolError["code"];
};

type JobOptions = {
  execute?: (job: Download) => Promise<void>; resourceId?: number;
  title?: string | null; alias?: string | null; panType?: string;
  panlink?: string | null; accessCode?: string;
};

// 同一进程内复用队列，进程退出后记录丢失。执行选项和实时队列使用的分享信息单独按任务对象保存。
const state = globalThis as typeof globalThis & {
  rdmDownloads?: Download[];
  rdmDownloadOptions?: WeakMap<Download, JobOptions>;
  rdmRemoteCleanups?: Map<number, string>;
};
const jobs = (state.rdmDownloads ??= []);
const jobOptions = (state.rdmDownloadOptions ??= new WeakMap());
const remoteCleanups = (state.rdmRemoteCleanups ??= new Map());
const run = promisify(execFile);
const downloadConcurrency = 4;

export function listDownloads() {
  return jobs.map(downloadSummary).reverse();
}

function downloadSummary({ id, path, status, deletion, phase, transferDir, error }: Download) {
  return { id, path, status, deletion, phase, transferDir, error };
}

export function listActiveDownloads() {
  const active = jobs.filter((job) => job.status === "downloading").slice(-downloadConcurrency).reverse();
  return active.map((job) => {
      const { id, path, phase, percent, bytes, speed, totalBytes, deletion, status, error } = job;
      const { title, alias, panType, resourceId, panlink, accessCode } = jobOptions.get(job) ?? {};
      return { id, title, alias, panType, panlink, accessCode, path, phase, percent, bytes, speed, totalBytes, deletion, status, error, resourceId };
    });
}

export function enqueueDownload(input: string, deleteAfterDownload = false, transferDir?: string, requestedResourceId?: number, accessCode?: string) {
  return enqueue({ input, deleteAfterDownload, transferDir, requestedResourceId, accessCode });
}

export function retryResourceDownload(resourceId: number) {
  return enqueue({ requestedResourceId: resourceId });
}

export function isResourceBusy(resourceId: number) {
  return remoteCleanups.has(resourceId) || jobs.some((job) =>
    (job.status === "queued" || job.status === "downloading") && jobOptions.get(job)?.resourceId === resourceId);
}

export async function retryResourceCleanup(resourceId: number) {
  const resource = resolveDownloadResource(resourceId, undefined, "");
  if (!resource) throw new Error("RESOURCE_NOT_FOUND");
  if (resource.status !== "已下载" || resource.remoteDeleted || remoteCleanups.has(resourceId)) {
    throw new Error("RESOURCE_CLEANUP_NOT_RETRYABLE");
  }
  if (!resource.alias || !/^MX\d{1,32}$/.test(resource.alias)) throw new Error("RESOURCE_CLEANUP_UNAVAILABLE");
  const tool = getShareTool(resource.panType);
  if (!tool) throw new Error("UNSUPPORTED_PAN_TYPE");
  const code = resource.accessCode?.trim() || parseResourceLink(resource.panlink ?? "")?.accessCode || "";
  const checkpoint = resource.transferCheckpoint;
  const [directory, webdavPath, originalId] = checkpoint?.split("\n") ?? [];
  const transfer = tool.prepare(withShareProtocol(resource.panlink ?? ""), `/${resource.alias}`, code, { originalDirectoryId: originalId });
  if (!checkpoint || directory !== transfer.directory || webdavPath !== transfer.webdavPath ||
      (transfer.baiduNativeCleanup && !originalId)) {
    throw new Error("RESOURCE_CLEANUP_UNAVAILABLE");
  }
  const path = transfer.webdavPath.toLowerCase();
  if ([...remoteCleanups.values()].includes(path) || jobs.some((job) =>
    (job.status === "queued" || job.status === "downloading") &&
    (jobOptions.get(job)?.resourceId === resourceId || job.path.toLowerCase() === path))) {
    throw new Error("RESOURCE_DOWNLOAD_ACTIVE");
  }
  // Manual Baidu cleanup must also empty the account's recycle bin.
  const remove = transfer.overridesWebdavDeletion() ? () => transfer.deleteRemote(resource.panType === "百度") : undefined;
  if (!remove) throw new Error("DELETE_DISABLED");
  remoteCleanups.set(resourceId, path);
  try {
    try {
      // BAIDUPCSGO_DIAG: Manual cleanup has its own trace ID and shares the resource/directory identifiers.
      if (transfer.baiduNativeCleanup) {
        await withBaiduTrace({ traceId: randomUUID(), resourceId, directory }, async () => {
          logBaiduTrace("manual-cleanup.start");
          try {
            await remove();
            logBaiduTrace("manual-cleanup.result", { status: "confirmed-by-app" });
          } catch (error) {
            logBaiduTrace("manual-cleanup.result", { status: "failed", code: error instanceof BaiduToolError ? error.code : "REMOTE_CLEANUP_FAILED" });
            throw error;
          }
        });
      } else {
        await remove();
      }
    } catch (error) {
      const code = error instanceof BaiduToolError ? error.code : "REMOTE_CLEANUP_FAILED";
      updateResourceCleanup(resourceId, resource.alias, checkpoint, code);
      throw error instanceof BaiduToolError ? error : new Error(code);
    }
    if (!updateResourceCleanup(resourceId, resource.alias, checkpoint, null)) throw new Error("RESOURCE_CLEANUP_NOT_RETRYABLE");
    return { id: resourceId, remoteDeleted: 1 };
  } finally {
    remoteCleanups.delete(resourceId);
  }
}

async function enqueue({ input, deleteAfterDownload = false, transferDir, requestedResourceId, accessCode }: {
  input?: string; deleteAfterDownload?: boolean; transferDir?: string; requestedResourceId?: number; accessCode?: string;
}) {
  const retry = input === undefined;
  const savedResource = retry ? resolveDownloadResource(requestedResourceId, undefined, "") : undefined;
  if (savedResource && savedResource.status === "下载中") throw new Error("RESOURCE_NOT_RETRYABLE");
  if (savedResource && !getShareTool(savedResource.panType)) throw new Error("UNSUPPORTED_PAN_TYPE");
  const normalizedInput = (input ?? savedResource?.panlink ?? "").trim();
  const id = randomUUID();
  const relativePath = withShareProtocol(normalizedInput).replace(/^\//, "");
  let shareUrl: string | undefined;
  if (/^(?:[a-z][a-z\d+.-]*:\/\/|magnet:\?)/i.test(relativePath)) {
    if (!URL.canParse(relativePath)) throw new Error("INVALID_SHARE");
    shareUrl = new URL(relativePath).href;
  }
  if (retry && !shareUrl) throw new Error("INVALID_SHARE");
  const resource = savedResource ?? resolveDownloadResource(requestedResourceId, shareUrl, normalizedInput, transferDir);
  const resourceId = resource?.id;
  // An unbound share can still use the provider inferred from its URL.
  const panType = resource?.panType ?? (shareUrl ? parseResourceLink(shareUrl)?.panType : undefined);
  const tool = panType ? getShareTool(panType) : undefined;
  if ((resource || shareUrl) && !tool) throw new Error("UNSUPPORTED_PAN_TYPE");
  if (resource && !shareUrl && !tool?.isConfigured()) throw new Error("UNSUPPORTED_PAN_TYPE");
  const savedCode = resource?.accessCode?.trim() || parseResourceLink(resource?.panlink ?? "")?.accessCode;
  const alias = baiduAlias();
  const code = accessCode?.trim() || savedCode;
  if (retry && !tool?.deletesTransfer()) throw new Error("DELETE_DISABLED");
  let resumedTransfer: ShareTransfer | undefined;
  if (savedResource?.status === "未下载" && savedResource.transferCheckpoint && tool) {
    const [directory, webdavPath, originalId] = savedResource.transferCheckpoint.split("\n");
    const candidate = savedResource.alias && /^MX\d{1,32}$/.test(savedResource.alias)
      ? tool.prepare(relativePath, `/${savedResource.alias}`, code, { originalDirectoryId: originalId || undefined }) : undefined;
    if (candidate && candidate.directory === directory && candidate.webdavPath === webdavPath) {
      // Baidu needs the original directory ID for safe permanent cleanup, including through WebDAV.
      const exists = candidate.baiduNativeCleanup
        ? Boolean(originalId && await withBaiduTrace({ traceId: id, resourceId, directory }, () => readBaiduTransferId(candidate.directory)).catch(() => { // BAIDUPCSGO_DIAG
          throw new Error("TRANSFER_STATUS_UNAVAILABLE");
        }) === originalId)
        : await transferExists(candidate.webdavPath);
      if (exists) resumedTransfer = candidate;
    }
  }
  let freshAlias: string | undefined;
  if (retry && !resumedTransfer) {
    do { freshAlias = `MX${randomInt(100_000_000_000, 1_000_000_000_000)}`; } while (freshAlias === resource?.alias);
  }
  const currentAlias = freshAlias ?? resource?.alias;
  const directory = transferDir?.trim() || (currentAlias ? `/${currentAlias}` : undefined);
  const transfer = resumedTransfer ?? (shareUrl ? tool?.prepare(relativePath, directory, code, retry ? {} : undefined) : undefined);
  const managedTransfer = transfer ? {
    ...transfer,
    transferShare: async () => {
      const directoryId = await transfer.transferShare();
      if (resourceId !== undefined && currentAlias && transfer.directory ===
        (transfer.baiduNativeCleanup ? `/dev/${currentAlias}` : `/${currentAlias}`)) {
        markTransferCheckpoint(resourceId, currentAlias, [transfer.directory, transfer.webdavPath, directoryId ?? ""].join("\n"));
      }
    },
  } : undefined;
  if (!transfer && !isWebdavPath(relativePath)) throw new Error("INVALID_PATH");
  const path = transfer?.webdavPath ?? relativePath;
  if ((resourceId !== undefined && remoteCleanups.has(resourceId)) || [...remoteCleanups.values()].includes(path.toLowerCase())) {
    throw new Error("RESOURCE_DOWNLOAD_ACTIVE");
  }
  // Select the backend and its cleanup policy once, before the job enters the queue.
  const native = baiduNativeDownloadEnabled() && (!transfer || Boolean(transfer.baiduNativeCleanup)) &&
    path.toLowerCase().startsWith(`${alias.toLowerCase()}/`);
  // Only reuse a directory this queue confirmed was transferred for the same resource.
  const reuseTransfer = Boolean(resumedTransfer);
  const nativeCleanup = native ? prepareBaiduNativeDeletion(transfer, retry || deleteAfterDownload) : undefined;
  const webdavCleanup = !native ? prepareRemoteDeletion(transfer, retry || deleteAfterDownload, path) : undefined;
  if (!native) {
    const raw = process.env.WEBDAV_URL?.trim() ?? "";
    const url = URL.canParse(raw) ? new URL(raw) : null;
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("INVALID_CONFIG");
  }
  const runDownload = async (job: Download) => {
    if (native) await downloadNatively(job, alias, resource?.title, managedTransfer?.transferShare, nativeCleanup, reuseTransfer);
    else await downloadViaWebdav(job, { transfer: managedTransfer, deleteRemote: webdavCleanup, title: resource?.title, reuseTransfer });
  };
  // BAIDUPCSGO_DIAG: Scope all subprocess and workflow events to this task, including concurrent jobs.
  const execute = (job: Download) => !native && !transfer?.baiduNativeCleanup ? runDownload(job) :
    withBaiduTrace({ traceId: job.id, resourceId, directory: transfer?.directory }, async () => {
      logBaiduTrace("workflow.start", { backend: native ? "native" : "webdav", reuseTransfer, cleanupEnabled: Boolean(nativeCleanup || webdavCleanup) });
      try {
        await runDownload(job);
        logBaiduTrace("workflow.result", { status: "downloaded", deletion: job.deletion ?? "skipped", code: job.error });
      } catch (error) {
        logBaiduTrace("workflow.result", { status: "failed", phase: job.phase, code: error instanceof BaiduToolError ? error.code : job.error });
        throw error;
      }
    });
  // 等待任务最多 100 个。记录达到 150 条时尝试淘汰最早的终态任务，保留等待和执行中的任务。
  if (jobs.filter((job) => job.status === "queued").length >= 100) throw new Error("QUEUE_FULL");
  if (resourceId !== undefined && jobs.some((job) => (job.status === "queued" || job.status === "downloading") &&
    jobOptions.get(job)?.resourceId === resourceId)) throw new Error("RESOURCE_DOWNLOAD_ACTIVE");
  if (resourceId !== undefined && !updateResourceDownload(resourceId, "下载中", false, resource?.status,
    freshAlias, reuseTransfer ? undefined : null, resource?.alias)) {
    throw new Error(retry ? "RESOURCE_NOT_RETRYABLE" : "RESOURCE_DOWNLOAD_ACTIVE");
  }
  if (jobs.length >= 150) {
    const index = jobs.findIndex((job) => job.status === "done" || job.status === "failed");
    if (index >= 0) jobs.splice(index, 1);
  }
  const job: Download = { id, path, status: "queued", percent: null, bytes: 0, speed: 0 };
  if (nativeCleanup || webdavCleanup) job.deletion = "pending";
  if (transfer) {
    job.phase = reuseTransfer ? "download" : "transfer";
    job.transferDir = transfer.directory;
  }
  jobOptions.set(job, {
    execute, resourceId, title: resource?.title, alias: currentAlias, panType,
    panlink: shareUrl ?? resource?.panlink,
    accessCode: shareUrl ? new URL(shareUrl).searchParams.get("pwd")?.trim() || code : code,
  });
  jobs.push(job);
  if (resourceId !== undefined) {
    for (let index = jobs.length - 2; index >= 0; index--) {
      if (jobs[index].status === "failed" && jobOptions.get(jobs[index])?.resourceId === resourceId) jobs.splice(index, 1);
    }
  }
  // 调度同步标记已启动的任务，调用方拿到的任务状态可能已经是 downloading。
  pump();
  return downloadSummary(job);
}

// 每轮按入队顺序检查，最多同时执行 4 项。目录冲突时跳过该项，后续无冲突任务仍可启动。
function pump() {
  let active = jobs.filter((job) => job.status === "downloading").length;
  const activeDirs = jobs.flatMap((job) =>
    job.status === "downloading" && job.transferDir ? [job.path.toLowerCase()] : []);
  for (const job of jobs) {
    if (active >= downloadConcurrency) break;
    if (job.status !== "queued") continue;
    // 忽略目录大小写，并按斜杠边界检测同目录和祖先、子孙目录冲突。
    const dir = job.transferDir ? job.path.toLowerCase() : undefined;
    if (dir && activeDirs.some((activeDir) =>
      dir === activeDir || dir.startsWith(`${activeDir}/`) || activeDir.startsWith(`${dir}/`))) continue;
    active++;
    if (dir) activeDirs.push(dir);
    job.status = "downloading";
    const options = jobOptions.get(job) ?? {};
    // 成功标记完成，执行异常则标记失败并撤销清理状态。结算后清零速度并补充调度。
    void (options.execute?.(job) ?? Promise.reject(new Error("Missing download executor"))).then(() => {
      job.status = "done";
      job.percent = 100;
    }, (error: unknown) => {
      job.status = "failed";
      if (error instanceof BaiduToolError) job.error = error.code;
      if (job.error) console.warn("Download task failed", { id: job.id, phase: job.phase, code: job.error });
      if (job.deletion === "pending") delete job.deletion;
    }).finally(() => {
      job.speed = 0;
      // Keep only retry/display metadata after a failure, not the share or executor.
      if (job.status === "failed" && (job.phase === "transfer" || options.resourceId !== undefined)) {
        const { title, alias, panType, resourceId } = options;
        jobOptions.set(job, { title, alias, panType, resourceId });
      } else {
        jobOptions.delete(job);
      }
      if (options.resourceId !== undefined) {
        try {
          const done = job.status === "done";
          const transferFailed = !done && job.phase === "transfer";
          updateResourceDownload(options.resourceId, done ? "已下载" : transferFailed ? "转存失败" : "未下载",
            done ? job.deletion === "deleted" : undefined, "下载中", undefined,
            done && job.deletion === "deleted" ? null : undefined,
            options.alias ?? null,
            transferFailed ? job.error ?? "BAIDU_SHARE_TRANSFER_REJECTED" : done && job.deletion === "failed" ? job.error ?? "REMOTE_CLEANUP_FAILED" : null);
        } catch (error) {
          console.error("Failed to persist resource download result", error);
        }
      }
      pump();
    });
  }
}

async function transferExists(path: string) {
  try {
    const { exe, options } = await webdavOptions();
    const source = `rdmwebdav:${path}`;
    const { stdout: metadata } = await run(exe, ["lsjson", "--stat", source], { ...options, timeout: 30_000 });
    if (JSON.parse(metadata)?.IsDir !== true) return false;
    const { stdout } = await run(exe, ["size", "--json", source], { ...options, timeout: 30_000 });
    const { count } = JSON.parse(stdout);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid remote file count");
    return count > 0;
  } catch (error) {
    const code = (error as { code?: string | number }).code;
    if (code === 3 || code === 4) return false;
    if (error instanceof Error && error.message === "INVALID_CONFIG") throw error;
    throw new Error("TRANSFER_STATUS_UNAVAILABLE");
  }
}

async function webdavOptions() {
  const exe = process.env.RCLONE_EXE_PATH?.trim() ||
    resolve("tools", "rclone", "rclone-v1.76.0-windows-amd64", "rclone.exe");
  const raw = process.env.WEBDAV_URL?.trim() ?? "";
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("INVALID_CONFIG");
  const { WEBDAV_PASSWORD: password, ...childEnv } = process.env;
  delete childEnv.BAIDU_PCS_GO_BDUSS;
  delete childEnv.BAIDU_PCS_GO_STOKEN;
  let obscuredPassword: string | undefined;
  if (password) {
    if (/[\r\n]/.test(password)) throw new Error("INVALID_CONFIG");
    const conversion = run(exe, ["obscure", "-"], { env: childEnv, windowsHide: true, timeout: 10_000 });
    conversion.child.stdin?.on("error", () => {});
    conversion.child.stdin?.end(`${password}\n`, "utf8");
    obscuredPassword = (await conversion).stdout.trim();
  }
  const options = {
    windowsHide: true,
    env: {
      ...childEnv,
      RCLONE_CONFIG_RDMWEBDAV_TYPE: "webdav",
      RCLONE_CONFIG_RDMWEBDAV_VENDOR: "other",
      RCLONE_CONFIG_RDMWEBDAV_URL: raw,
      RCLONE_CONFIG_RDMWEBDAV_USER: process.env.WEBDAV_USER,
      RCLONE_CONFIG_RDMWEBDAV_PASS: obscuredPassword,
    },
  };
  return { exe, options };
}

// 流程依次为配置远端、按需转存、识别源类型、复制到本地、核实结果和按需清理远端。
async function downloadViaWebdav(job: Download, { transfer, deleteRemote, title, reuseTransfer }: {
  transfer?: ShareTransfer; deleteRemote?: RemoteDeletion; title?: string | null; reuseTransfer: boolean;
}) {
  const { exe, options } = await webdavOptions().catch((error) => {
    if (transfer && !reuseTransfer) job.error = "TRANSFER_WEBDAV_PREFLIGHT_FAILED";
    throw error;
  });
  const source = `rdmwebdav:${job.path}`;
  // BAIDUPCSGO_DIAG: Exclude webdavOptions/obscure, whose output contains the obscured password.
  const runWebdav = (args: string[], timeout: number) => traceBaiduExec("rclone", args, () => run(exe, args, { ...options, timeout }));
  if (transfer && !reuseTransfer) {
    // 转存前检查目标目录，防止复用时混入旧数据。仅目录不存在可按空目录处理。
    const existing = await runWebdav(["lsf", "--max-depth", "1", source], 30_000)
      .catch((error) => {
        if (error.code !== 3) { // Rclone 退出码 3 表示目录不存在。
          job.error = "TRANSFER_WEBDAV_PREFLIGHT_FAILED";
          throw new Error(job.error);
        }
        return { stdout: "" };
      });
    if (existing.stdout.length > 0) {
      job.error = "TRANSFER_DIR_NOT_EMPTY";
      throw new Error(job.error);
    }
    try {
      await transfer.transferShare();
    } catch (error) {
      job.error = error instanceof BaiduToolError ? error.code : "BAIDU_SHARE_TRANSFER_REJECTED";
      try {
        await transfer.deleteRemote();
      } catch (cleanupError) {
        console.warn("Failed to remove directory after share transfer failure", {
          id: job.id,
          code: cleanupError instanceof BaiduToolError ? cleanupError.code : "REMOTE_CLEANUP_FAILED",
        });
      }
      throw error;
    }
    job.phase = "download";
  }
  // 分享转存预期得到目录，直接下载预期得到文件。类型不符时在创建本地任务目录前终止。
  const { stdout } = await runWebdav(["lsjson", "--stat", source], 30_000);
  const stat = JSON.parse(stdout);
  if (stat?.IsDir !== Boolean(transfer)) throw new Error("Unexpected WebDAV item type");
  if (!stat.IsDir && Number.isFinite(stat.Size) && stat.Size >= 0) job.totalBytes = stat.Size;

  const root = resolve(process.env.RCLONE_DOWNLOAD_DIR?.trim() || "downloads");
  const filename = job.path.split("/").at(-1)!;
  // Keep the title a single Windows-safe path component.
  const cleanTitle = (title?.trim() || filename)
    .replace(/[<>:"/\\|?*]|[\x00-\x1f]/g, "_")
    .slice(0, 120).replace(/[\s.]+$/, "");
  const name = /^(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\s*\.|$)/i.test(cleanTitle)
    ? `_${cleanTitle}` : cleanTitle || job.id;
  await mkdir(root, { recursive: true });
  let folder: string;
  for (let suffix = 1; ; suffix++) {
    folder = join(root, suffix === 1 ? name : `${name} (${suffix})`);
    try {
      await mkdir(folder);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const output = transfer ? folder : join(folder, filename);
  await new Promise<void>((done, fail) => {
    // 转存任务复制目录内容并保留空子目录，直接下载使用 copyto 写入指定文件。
    // 单任务限制为一个传输且关闭多线程流，每秒从标准错误读取 JSON 统计。
    const copyArgs = transfer ? ["copy", source, output, "--create-empty-src-dirs"] : ["copyto", source, output];
    const args = [...copyArgs, "--transfers", "1", "--multi-thread-streams", "0",
      "--use-json-log", "--stats", "1s", "--stats-log-level", "NOTICE"];
    // BAIDUPCSGO_DIAG: Keep non-progress stderr, bounded for large transfers.
    const tracing = Boolean(transfer?.baiduNativeCleanup);
    const loggedArgs = tracing ? args.map((arg) => redactBaiduTraceOutput(arg)) : [];
    const started = Date.now();
    let stderr = "";
    let outputTruncated = false;
    let spawnCode: string | undefined;
    const record = (line: string) => {
      if (!tracing) return;
      const text = stderr + redactBaiduTraceOutput(line) + "\n";
      outputTruncated ||= text.length > 32_768;
      stderr = text.slice(-32_768);
    };
    logBaiduTrace("command.start", { tool: "rclone", args: loggedArgs });
    const child = spawn(exe, args, { ...options, stdio: ["ignore", "ignore", "pipe"] });
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnCode = error.code;
      fail(error);
    });
    const lines = createInterface({ input: child.stderr });
    lines.on("line", (line) => {
      try {
        const { stats } = JSON.parse(line);
        if (!stats) return record(line);
        job.bytes = stats.bytes ?? 0;
        job.speed = stats.speed ?? 0;
        // 优先使用源大小，缺失时使用统计总量。复制期间最多显示 99%，避免提前报满。
        const size = stat.Size > 0 ? stat.Size : stats.totalBytes;
        if (Number.isFinite(size) && size > 0) job.totalBytes = size;
        job.percent = size > 0 ? Math.min(99, Math.floor(job.bytes / size * 100)) : null;
      } catch {
        record(line);
        // 跳过无法解析的日志行，复制结果以子进程退出状态为准。
      }
    });
    child.on("close", (code, signal) => {
      lines.close();
      logBaiduTrace("command.result", { tool: "rclone", args: loggedArgs, exitCode: code, signal, spawnCode,
        durationMs: Date.now() - started, stderr, outputTruncated });
      if (code === 0) done();
      else fail(new Error("Download failed"));
    });
  });
  // 复制成功后重新核算字节数。转存目录至少要落地一个文件，空目录不算下载成功。
  if (transfer) {
    const { stdout } = await runWebdav(["size", "--json", output], 60_000);
    const { count, bytes } = JSON.parse(stdout);
    if (!(count > 0)) throw new Error("No files were downloaded from the transfer directory");
    job.bytes = bytes;
    job.totalBytes = bytes;
  } else if (stat.Size >= 0) {
    job.bytes = stat.Size;
  }
  // 清理期间进度可为 100%，任务仍占用并发槽。删除前按大小核验目录或本地文件。
  // 核验或删除异常只更新清理结果，成功落地的下载仍会进入 done。
  if (deleteRemote) {
    job.percent = 100;
    job.speed = 0;
    try {
      if (transfer) {
        await runWebdav(["check", source, output, "--size-only"], 5 * 60_000);
      } else {
        const local = await statLocal(output);
        if (!local.isFile() || !Number.isSafeInteger(stat.Size) || local.size !== stat.Size) {
          throw new Error("Local file size could not be verified");
        }
      }
      await retryPostDownloadCleanup(() => deleteRemote(source, runWebdav));
      job.deletion = "deleted";
    } catch (error) {
      job.deletion = "failed";
      if (error instanceof BaiduToolError) job.error = error.code;
      console.warn("Remote cleanup failed", { id: job.id, code: job.error ?? "REMOTE_CLEANUP_FAILED" });
    }
  }
}
