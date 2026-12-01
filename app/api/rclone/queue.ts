import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, stat as statLocal } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { BaiduToolError } from "../BaiduPCSGo/config";
import { getShareTool, isWebdavPath, prepareRemoteDeletion, type RemoteDeletion, type ShareTransfer } from "../remote/capabilities";
import { resolveDownloadResource, updateResourceDownload } from "../resources/db";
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
  transfer?: ShareTransfer; deleteRemote?: RemoteDeletion; resourceId?: number;
  title?: string | null; alias?: string | null; panType?: string;
};

// 同一进程内复用队列，进程退出后记录丢失。执行选项单独按任务对象保存，避免随列表返回分享链接等参数。
const state = globalThis as typeof globalThis & {
  rdmDownloads?: Download[];
  rdmDownloadOptions?: WeakMap<Download, JobOptions>;
};
const jobs = (state.rdmDownloads ??= []);
const jobOptions = (state.rdmDownloadOptions ??= new WeakMap());
const run = promisify(execFile);
const downloadConcurrency = 4;

export function listDownloads() {
  return jobs.map(downloadSummary).reverse();
}

function downloadSummary({ id, path, status, deletion, phase, transferDir, error }: Download) {
  return { id, path, status, deletion, phase, transferDir, error };
}

export function listActiveDownloads(includeFailures = false) {
  const active = jobs.filter((job) => job.status === "downloading").slice(-downloadConcurrency).reverse();
  const failed = includeFailures ? jobs.filter((job) => job.status === "failed" && job.phase === "transfer").slice(-5).reverse() : [];
  return [...active, ...failed]
    .map((job) => {
      const { id, path, phase, percent, bytes, speed, totalBytes, deletion, status, error } = job;
      const { title, alias, panType } = jobOptions.get(job) ?? {};
      return { id, title, alias, panType, path, phase, percent, bytes, speed, totalBytes, deletion, status, error };
    });
}

export function enqueueDownload(input: string, deleteAfterDownload = false, transferDir?: string, requestedResourceId?: number, accessCode?: string) {
  const id = randomUUID();
  const normalizedInput = input.trim();
  const relativePath = withShareProtocol(normalizedInput).replace(/^\//, "");
  let shareUrl: string | undefined;
  if (/^(?:[a-z][a-z\d+.-]*:\/\/|magnet:\?)/i.test(relativePath)) {
    if (!URL.canParse(relativePath)) throw new Error("INVALID_SHARE");
    shareUrl = new URL(relativePath).href;
  }
  const resource = resolveDownloadResource(requestedResourceId, shareUrl, normalizedInput, transferDir);
  // An unbound share can still use the provider inferred from its URL.
  const panType = resource?.panType ?? (shareUrl ? parseResourceLink(shareUrl)?.panType : undefined);
  const tool = panType ? getShareTool(panType) : undefined;
  if ((resource || shareUrl) && !tool) throw new Error("UNSUPPORTED_PAN_TYPE");
  if (resource && !shareUrl && !tool?.isConfigured()) throw new Error("UNSUPPORTED_PAN_TYPE");
  const savedCode = resource?.accessCode?.trim() || parseResourceLink(resource?.panlink ?? "")?.accessCode;
  const directory = transferDir?.trim() || (resource?.alias ? `/${resource.alias}` : undefined);
  const transfer = shareUrl ? tool?.prepare(relativePath, directory, accessCode?.trim() || savedCode) : undefined;
  if (!transfer && !isWebdavPath(relativePath)) throw new Error("INVALID_PATH");
  const path = transfer?.webdavPath ?? relativePath;
  const deleteRemote = prepareRemoteDeletion(transfer, deleteAfterDownload, path);

  // 入队前确认 WebDAV 配置使用 HTTP 或 HTTPS，且 URL 本身不携带凭据。
  let url: URL;
  try {
    url = new URL(process.env.WEBDAV_URL?.trim() ?? "");
  } catch {
    throw new Error("INVALID_CONFIG");
  }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("INVALID_CONFIG");
  }
  // 等待任务最多 100 个。记录达到 150 条时尝试淘汰最早的终态任务，保留等待和执行中的任务。
  if (jobs.filter((job) => job.status === "queued").length >= 100) throw new Error("QUEUE_FULL");
  const resourceId = resource?.id;
  if (resourceId !== undefined) {
    if (jobs.some((job) => (job.status === "queued" || job.status === "downloading") &&
      jobOptions.get(job)?.resourceId === resourceId)) throw new Error("RESOURCE_DOWNLOAD_ACTIVE");
    updateResourceDownload(resourceId, "下载中");
  }
  if (jobs.length >= 150) {
    const index = jobs.findIndex((job) => job.status === "done" || job.status === "failed");
    if (index >= 0) jobs.splice(index, 1);
  }
  const job: Download = { id, path, status: "queued", percent: null, bytes: 0, speed: 0 };
  if (deleteRemote) job.deletion = "pending";
  if (transfer) {
    job.phase = "transfer";
    job.transferDir = transfer.directory;
  }
  jobOptions.set(job, { transfer, deleteRemote, resourceId, title: resource?.title, alias: resource?.alias, panType });
  jobs.push(job);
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
    void download(job, options).then(() => {
      job.status = "done";
      job.percent = 100;
    }, (error: unknown) => {
      job.status = "failed";
      if (error instanceof BaiduToolError) job.error = error.code;
      if (job.error) console.warn("Download task failed", { id: job.id, phase: job.phase, code: job.error });
      delete job.deletion;
    }).finally(() => {
      job.speed = 0;
      // Keep display metadata for transfer failures, but release the share URL and callbacks.
      if (job.status === "failed" && job.phase === "transfer") {
        const { title, alias, panType } = options;
        jobOptions.set(job, { title, alias, panType });
      } else {
        jobOptions.delete(job);
      }
      if (options.resourceId !== undefined) {
        try {
          const done = job.status === "done";
          updateResourceDownload(options.resourceId, done ? "已下载" : "未下载",
            done ? job.deletion === "deleted" : undefined);
        } catch (error) {
          console.error("Failed to persist resource download result", error);
        }
      }
      pump();
    });
  }
}

// 流程依次为配置远端、按需转存、识别源类型、复制到本地、核实结果和按需清理远端。
async function download(job: Download, { transfer, deleteRemote, title }: JobOptions) {
  const exe = process.env.RCLONE_EXE_PATH?.trim() ||
    resolve("tools", "rclone", "rclone-v1.76.0-windows-amd64", "rclone.exe");
  const source = `rdmwebdav:${job.path}`;
  // 通过标准输入转换 WebDAV 密码；不向 rclone 传递原始密码或百度登录凭据。
  const { WEBDAV_PASSWORD: password, ...childEnv } = process.env;
  delete childEnv.BAIDU_PCS_GO_BDUSS;
  delete childEnv.BAIDU_PCS_GO_STOKEN;
  let obscuredPassword: string | undefined;
  if (password) {
    try {
      if (/[\r\n]/.test(password)) throw new Error("WebDAV password must be single-line");
      const conversion = run(exe, ["obscure", "-"], {
        env: childEnv, windowsHide: true, timeout: 10_000,
      });
      conversion.child.stdin?.on("error", () => {});
      conversion.child.stdin?.end(`${password}\n`, "utf8");
      obscuredPassword = (await conversion).stdout.trim();
    } catch (error) {
      if (transfer) job.error = "TRANSFER_WEBDAV_PREFLIGHT_FAILED";
      throw error;
    }
  }
  const options = {
    windowsHide: true,
    env: {
      ...childEnv,
      RCLONE_CONFIG_RDMWEBDAV_TYPE: "webdav",
      RCLONE_CONFIG_RDMWEBDAV_VENDOR: "other",
      RCLONE_CONFIG_RDMWEBDAV_URL: process.env.WEBDAV_URL?.trim(),
      RCLONE_CONFIG_RDMWEBDAV_USER: process.env.WEBDAV_USER,
      RCLONE_CONFIG_RDMWEBDAV_PASS: obscuredPassword,
    },
  };
  if (transfer) {
    // 转存前检查目标目录，防止复用时混入旧数据。仅目录不存在可按空目录处理。
    const existing = await run(exe, ["lsf", "--max-depth", "1", source], { ...options, timeout: 30_000 })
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
    await transfer.transferShare();
    job.phase = "download";
  }
  // 分享转存预期得到目录，直接下载预期得到文件。类型不符时在创建本地任务目录前终止。
  const { stdout } = await run(exe, ["lsjson", "--stat", source], { ...options, timeout: 30_000 });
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
    const child = spawn(exe, [...copyArgs, "--transfers", "1", "--multi-thread-streams", "0",
      "--use-json-log", "--stats", "1s", "--stats-log-level", "NOTICE"],
    { ...options, stdio: ["ignore", "ignore", "pipe"] });
    child.on("error", fail);
    const lines = createInterface({ input: child.stderr });
    lines.on("line", (line) => {
      try {
        const { stats } = JSON.parse(line);
        if (!stats) return;
        job.bytes = stats.bytes ?? 0;
        job.speed = stats.speed ?? 0;
        // 优先使用源大小，缺失时使用统计总量。复制期间最多显示 99%，避免提前报满。
        const size = stat.Size > 0 ? stat.Size : stats.totalBytes;
        if (Number.isFinite(size) && size > 0) job.totalBytes = size;
        job.percent = size > 0 ? Math.min(99, Math.floor(job.bytes / size * 100)) : null;
      } catch {
        // 跳过无法解析的日志行，复制结果以子进程退出状态为准。
      }
    });
    child.on("close", (code) => {
      lines.close();
      if (code === 0) done();
      else fail(new Error("Download failed"));
    });
  });
  // 复制成功后重新核算字节数。转存目录至少要落地一个文件，空目录不算下载成功。
  if (transfer) {
    const { stdout } = await run(exe, ["size", "--json", output], { ...options, timeout: 60_000 });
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
        await run(exe, ["check", source, output, "--size-only"], { ...options, timeout: 5 * 60_000 });
      } else {
        const local = await statLocal(output);
        if (!local.isFile() || !Number.isSafeInteger(stat.Size) || local.size !== stat.Size) {
          throw new Error("Local file size could not be verified");
        }
      }
      await deleteRemote(source, (args, timeout) => run(exe, args, { ...options, timeout }));
      job.deletion = "deleted";
    } catch (error) {
      job.deletion = "failed";
      if (error instanceof BaiduToolError) {
        job.error = error.code;
        console.warn("Baidu cleanup failed", { id: job.id, code: error.code });
      }
    }
  }
}
