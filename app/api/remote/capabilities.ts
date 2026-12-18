import { setTimeout as delay } from "node:timers/promises";
import { getQuarkPanToolConfig, quarkToolDeletes, runQuarkPanTool } from "../QuarkPanTool/config";
import { baiduAlias, baiduToolDeletes, baiduTransferDirectory, BaiduToolError, deleteBaiduDirectory, getBaiduToolConfig, logBaiduTrace, selectBaiduDirectory, transferBaiduShare } from "../BaiduPCSGo/config";
import { baiduShareFeature, isBaiduAccessCode, parseResourceLink, quarkShareFeature, withShareAccessCode } from "../resources/resource-input";

export type ShareTransfer = {
  directory: string;
  webdavPath: string;
  transferShare: () => Promise<string | void>;
  deleteRemote: (clearEntireBin?: boolean) => Promise<void>;
  baiduNativeCleanup?: () => Promise<void>;
  overridesWebdavDeletion: () => boolean;
};

type RunWebdav = (args: string[], timeout: number) => Promise<unknown>;
export type RemoteDeletion = (source: string, runWebdav: RunWebdav) => Promise<void>;

/** Retry only post-download deletion, not verification or transfer. */
export async function retryPostDownloadCleanup(cleanup: () => Promise<void>) {
  for (const wait of [0, 1000, 2000, 3000]) {
    if (wait) await delay(wait);
    logBaiduTrace("cleanup.attempt", { waitMs: wait }); // BAIDUPCSGO_DIAG
    try {
      await cleanup();
      return;
    } catch (error) {
      logBaiduTrace("cleanup.attempt-failed", { waitMs: wait, code: error instanceof BaiduToolError ? error.code : "REMOTE_CLEANUP_FAILED" }); // BAIDUPCSGO_DIAG
      if (wait === 3000) throw error;
    }
  }
}

// WebDAV paths also map to local filenames.
export function isWebdavPath(path: string) {
  return path.length <= 2048 && path.split("/").every((part) => !(
    !part || part.trim() !== part || part.endsWith(".") ||
    /[<>:"\\|?*]/.test(part) || [...part].some((ch) => ch.charCodeAt(0) < 32) ||
    /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)
  ));
}

type ShareTool = {
  isConfigured: () => boolean;
  deletesTransfer: () => boolean;
  prepare: (input: string, transferDir?: string, accessCode?: string, retry?: { originalDirectoryId?: string }) => ShareTransfer;
};

// Register additional tools by the same panType saved in the resource table.
const shareTools = new Map<string, ShareTool>([
  ["夸克", {
    isConfigured: () => Boolean(process.env.QUARK_PAN_TOOL_EXE_PATH?.trim()),
    deletesTransfer: quarkToolDeletes,
    prepare: prepareQuarkTransfer,
  }],
  ["百度", {
    isConfigured: () => Boolean(process.env.BAIDU_PCS_GO_EXE_PATH?.trim()),
    deletesTransfer: baiduToolDeletes,
    prepare: prepareBaiduTransfer,
  }],
]);

export function hasConfiguredShareTool(panType: string) {
  return shareTools.get(panType)?.isConfigured() ?? false;
}

export function getShareTool(panType: string) {
  return shareTools.get(panType);
}

function prepareQuarkTransfer(input: string, transferDir?: string, accessCode?: string): ShareTransfer {
  let share: URL;
  try {
    share = new URL(input);
  } catch {
    throw new Error("INVALID_SHARE");
  }
  if (input.length > 2048 || !quarkShareFeature(share)) {
    throw new Error("INVALID_SHARE");
  }

  const directory = transferDir?.trim() ?? "";
  if (!directory.startsWith("/") || !isWebdavPath(directory.slice(1)) || directory.includes("%")) {
    throw new Error("INVALID_TRANSFER_DIR");
  }
  const { exePath, alias } = getQuarkPanToolConfig();
  if (!isWebdavPath(alias) || alias.includes("/")) throw new Error("INVALID_QUARK_CONFIG");

  const password = share.searchParams.get("pwd")?.trim() || accessCode?.trim() || parseResourceLink(input)?.accessCode || "";
  const shareUrl = withShareAccessCode(share.href, password);
  if (shareUrl.length > 2048) throw new Error("INVALID_SHARE");
  return {
    directory,
    webdavPath: `${alias}${directory}`,
    transferShare: () => runQuarkPanTool(exePath, ["--url", shareUrl, "--dir", directory]),
    deleteRemote: () => runQuarkPanTool(exePath, ["--delete-dir", directory, "--execute", "--purge"]),
    overridesWebdavDeletion: quarkToolDeletes,
  };
}

export function toolOverridesWebdavDeletion() {
  return quarkToolDeletes();
}

function prepareBaiduTransfer(input: string, transferDir?: string, accessCode?: string, retry?: { originalDirectoryId?: string }): ShareTransfer {
  const share = URL.canParse(input) ? new URL(input) : null;
  if (input.length > 2048 || !share) throw new Error("INVALID_SHARE");
  const feature = baiduShareFeature(share);
  const password = share.searchParams.get("pwd")?.trim() || accessCode?.trim() || parseResourceLink(input)?.accessCode || "";
  if (!feature || (password && !isBaiduAccessCode(password))) throw new Error("INVALID_SHARE");
  const shareUrl = withShareAccessCode(`https://pan.baidu.com/s/${feature}`, password);

  const target = transferDir?.trim() ?? "";
  const directory = target.startsWith("/MX") ? `/dev${target}` : target;
  if (!baiduTransferDirectory.test(directory)) throw new Error("INVALID_TRANSFER_DIR");
  const config = getBaiduToolConfig();
  if (!isWebdavPath(config.alias) || config.alias.includes("/")) throw new Error("INVALID_BAIDU_CONFIG");

  let transferredId = retry?.originalDirectoryId;
  const cleanup = async (clearEntireBin = false) => {
    logBaiduTrace("cleanup.prepare", { directory, expectedId: transferredId ?? null, clearEntireBin }); // BAIDUPCSGO_DIAG
    if (!transferredId) throw new BaiduToolError("BAIDU_CLEANUP_DIRECTORY_ID_MISSING");
    await selectBaiduDirectory(config, "/dev");
    await deleteBaiduDirectory(config, directory, transferredId, clearEntireBin);
  };
  return {
    directory,
    webdavPath: `${config.alias}${directory}`,
    transferShare: async () => {
      transferredId = await transferBaiduShare(config, directory, shareUrl, password, (id) => {
        transferredId = id;
      });
      return transferredId;
    },
    deleteRemote: cleanup,
    baiduNativeCleanup: cleanup,
    overridesWebdavDeletion: baiduToolDeletes,
  };
}

/** Native downloads never inherit a WebDAV deletion request. Only managed Baidu transfers can be cleaned. */
export function prepareBaiduNativeDeletion(transfer: ShareTransfer | undefined, requested: boolean) {
  const cleanup = baiduToolDeletes() ? transfer?.baiduNativeCleanup : undefined;
  if (!cleanup && requested) throw new Error(baiduToolDeletes() ? "WEBDAV_DELETE_OVERRIDDEN" : "DELETE_DISABLED");
  return cleanup;
}

/** Select the cleanup operation at enqueue time. The caller verifies the download before running it. */
export function prepareRemoteDeletion(transfer: ShareTransfer | undefined, requested: boolean, path: string): RemoteDeletion | undefined {
  const overridesWebdavDeletion = transfer?.overridesWebdavDeletion ??
    (path.split("/", 1)[0].toLowerCase() === baiduAlias().toLowerCase() ? baiduToolDeletes : toolOverridesWebdavDeletion);
  if (overridesWebdavDeletion()) {
    if (transfer) return () => transfer.deleteRemote();
    if (requested) throw new Error("WEBDAV_DELETE_OVERRIDDEN");
    return undefined;
  }
  if (!requested) return undefined;
  if (process.env.WEBDAV_ALLOW_DELETE !== "true") throw new Error("DELETE_DISABLED");

  return async (source, runWebdav) => {
    if (overridesWebdavDeletion()) throw new Error("WebDAV deletion is overridden");
    await runWebdav([transfer ? "purge" : "deletefile", source, "--retries", "1", "--low-level-retries", "1"], 30_000);
  };
}
