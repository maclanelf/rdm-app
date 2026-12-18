import { constants } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { isWebdavPath, retryPostDownloadCleanup } from "../remote/capabilities";
import type { Download } from "../rclone/queue";
import { sanitizeResourceTitle } from "../resources/resource-input";
import { BaiduToolError, downloadBaiduPath, getBaiduToolConfig, logBaiduTrace } from "./config";

const sizeField = String.raw`(\d+(?:\.\d+)?)\s*([KMGTP]?i?B)`;
const progressLine = new RegExp(String.raw`^\[(\d+)\]\s*↓\s*${sizeField}\s*/\s*${sizeField}\s+${sizeField}\s*/\s*s\b`, "i");

function trackProgress(job: Download, directory: boolean) {
  const active = new Map<string, { bytes: number; total: number; speed: number; time: number }>();
  let completedBytes = 0;
  const size = (value: string, unit: string) => Math.round(Number(value) * 1024 ** "BKMGTP".indexOf(unit[0].toUpperCase()));
  return (line: string) => {
    const progress = progressLine.exec(line);
    const complete = /^\[(\d+)\]\s*下载完成\s*[,，]/.exec(line);
    const now = Date.now();
    if (progress) {
      const [, id, bytes, bytesUnit, total, totalUnit, speed, speedUnit] = progress;
      const sample = { bytes: size(bytes, bytesUnit), total: size(total, totalUnit), speed: size(speed, speedUnit), time: now };
      active.set(id, sample);
      // The CLI reports a total per file, not per directory.
      if (!directory && sample.total > 0) {
        job.totalBytes = sample.total;
        job.percent = Math.min(99, Math.floor(sample.bytes / sample.total * 100));
      }
    } else if (complete) {
      const sample = active.get(complete[1]);
      if (sample) completedBytes += Math.max(sample.bytes, sample.total);
      active.delete(complete[1]);
    } else return;
    job.bytes = completedBytes;
    job.speed = 0;
    for (const sample of active.values()) {
      job.bytes += sample.bytes;
      if (now - sample.time < 3000) job.speed += sample.speed;
    }
  };
}

/** Native workflow: transfer if needed, verify local output, publish, then run optional Baidu cleanup. */
export async function downloadNatively(job: Download, alias: string, title?: string | null,
  transfer?: () => Promise<void>, cleanup?: () => Promise<void>, reuseTransfer = false) {
  const config = getBaiduToolConfig();
  const remotePath = `/${job.path.slice(alias.length + 1)}`;
  if (!isWebdavPath(remotePath.slice(1)) || /[[\]]/.test(remotePath)) throw new Error("INVALID_PATH");
  const root = resolve(process.env.RCLONE_DOWNLOAD_DIR?.trim() || "downloads");
  const filename = remotePath.split("/").at(-1)!;
  const folder = join(root, sanitizeResourceTitle(title ?? "") || sanitizeResourceTitle(filename) || job.id);
  if (transfer && !reuseTransfer) {
    try {
      await transfer();
    } catch (error) {
      try {
        await cleanup?.();
      } catch (cleanupError) {
        console.warn("Baidu cleanup after transfer failure failed", {
          id: job.id,
          code: cleanupError instanceof BaiduToolError ? cleanupError.code : "BAIDU_CLEANUP_DELETE_FAILED",
        });
      }
      throw error;
    }
  }
  job.phase = "download";
  await mkdir(root, { recursive: true });
  // Isolate CLI output so existing files cannot be skipped and counted as a new download.
  const staging = await mkdtemp(join(root, ".rdm-baidu-"));
  const downloaded = join(staging, remotePath.slice(1));
  let keepStaging = false;
  try {
    await downloadBaiduPath(config, remotePath, staging, trackProgress(job, Boolean(transfer)));
    const local = await stat(downloaded);
    if (transfer ? !local.isDirectory() : !local.isFile()) throw new BaiduToolError("BAIDU_DOWNLOAD_OUTPUT_INVALID");
    if (transfer) {
      const entries = await readdir(downloaded, { recursive: true, withFileTypes: true });
      const files = entries.filter((entry) => entry.isFile());
      if (!files.length || files.some((entry) => entry.name.endsWith(".BaiduPCS-Go-downloading"))) {
        throw new BaiduToolError("BAIDU_DOWNLOAD_OUTPUT_INVALID");
      }
      job.bytes = 0;
      for (const entry of files) job.bytes += (await stat(join(entry.parentPath, entry.name))).size;
    } else {
      job.bytes = local.size;
    }
    job.totalBytes = job.bytes;
    job.speed = 0;
    // Keep verified files recoverable if publishing to the title directory fails.
    keepStaging = true;
    await mkdir(folder, { recursive: true });
    if (transfer) {
      // The MX directory is a remote wrapper, not part of the shared content.
      for (const entry of await readdir(downloaded, { withFileTypes: true })) {
        await publishItem(join(downloaded, entry.name), folder, entry.name, entry.isDirectory());
      }
    } else {
      await publishItem(downloaded, folder, filename, false);
    }
    keepStaging = false;
  } catch (error) {
    if (error instanceof BaiduToolError) throw error;
    throw new BaiduToolError("BAIDU_DOWNLOAD_OUTPUT_INVALID");
  } finally {
    if (!keepStaging) await rm(staging, { recursive: true, force: true }).catch(() => {
      console.warn("Could not remove Baidu download staging directory", { id: job.id });
    });
  }

  // Local success is independent of cleanup; the callback verifies the remote identity with BaiduPCS-Go.
  logBaiduTrace("download.published", { bytes: job.bytes }); // BAIDUPCSGO_DIAG
  if (cleanup) {
    job.percent = 100;
    try {
      await retryPostDownloadCleanup(cleanup);
      job.deletion = "deleted";
    } catch (error) {
      job.deletion = "failed";
      job.error = error instanceof BaiduToolError ? error.code : "BAIDU_CLEANUP_DELETE_FAILED";
      console.warn("Baidu cleanup failed", { id: job.id, code: job.error });
    }
  }
}

async function publishItem(source: string, folder: string, name: string, directory: boolean) {
  const extension = directory ? "" : extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let suffix = 1; ; suffix++) {
    const output = join(folder, suffix === 1 ? name : `${stem} (${suffix})${extension}`);
    try {
      if (directory) await mkdir(output);
      else await copyFile(source, output, constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    if (directory) await cp(source, output, { recursive: true, force: false, errorOnExist: true });
    return;
  }
}
