import { getQuarkPanToolConfig, quarkToolDeletes, runQuarkPanTool } from "../QuarkPanTool/config";
import { baiduAlias, baiduToolDeletes, baiduTransferDirectory, deleteBaiduDirectory, getBaiduToolConfig, transferBaiduShare } from "../BaiduPCSGo/config";
import { parseResourceLink } from "../resources/resource-input";

export type ShareTransfer = {
  directory: string;
  webdavPath: string;
  transferShare: () => Promise<void>;
  deleteRemote: () => Promise<void>;
  overridesWebdavDeletion: () => boolean;
};

type RunWebdav = (args: string[], timeout: number) => Promise<unknown>;
export type RemoteDeletion = (source: string, runWebdav: RunWebdav) => Promise<void>;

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
  prepare: (input: string, transferDir?: string, accessCode?: string) => ShareTransfer;
};

// Register additional tools by the same panType saved in the resource table.
const shareTools = new Map<string, ShareTool>([
  ["夸克", {
    isConfigured: () => Boolean(process.env.QUARK_PAN_TOOL_EXE_PATH?.trim()),
    prepare: prepareQuarkTransfer,
  }],
  ["百度", {
    isConfigured: () => Boolean(process.env.BAIDU_PCS_GO_EXE_PATH?.trim()),
    prepare: prepareBaiduTransfer,
  }],
]);

export function hasConfiguredShareTool(panType: string) {
  return shareTools.get(panType)?.isConfigured() ?? false;
}

export function getShareTool(panType: string) {
  return shareTools.get(panType);
}

function prepareQuarkTransfer(input: string, transferDir?: string): ShareTransfer {
  let share: URL;
  try {
    share = new URL(input);
  } catch {
    throw new Error("INVALID_SHARE");
  }
  if (input.length > 2048 || share.origin !== "https://pan.quark.cn" ||
      share.username || share.password || !/^\/s\/[a-z\d_-]+\/?$/i.test(share.pathname)) {
    throw new Error("INVALID_SHARE");
  }

  const directory = transferDir?.trim() ?? "";
  if (!directory.startsWith("/") || !isWebdavPath(directory.slice(1)) || directory.includes("%")) {
    throw new Error("INVALID_TRANSFER_DIR");
  }
  const { exePath, alias } = getQuarkPanToolConfig();
  if (!isWebdavPath(alias) || alias.includes("/")) throw new Error("INVALID_QUARK_CONFIG");

  const shareUrl = share.href;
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

function prepareBaiduTransfer(input: string, transferDir?: string, accessCode?: string): ShareTransfer {
  const share = URL.canParse(input) ? new URL(input) : null;
  if (input.length > 2048 || !share || !["https:", "http:"].includes(share.protocol) ||
      !["pan.baidu.com", "yun.baidu.com"].includes(share.host) || share.username || share.password) {
    throw new Error("INVALID_SHARE");
  }
  const feature = /^\/s\/(1[a-z\d_-]{1,22})\/?$/i.exec(share.pathname)?.[1] ??
    (share.pathname === "/share/init" ? `1${share.searchParams.get("surl") ?? ""}` : "");
  const password = accessCode?.trim() || share.searchParams.get("pwd")?.trim() || parseResourceLink(input)?.accessCode || "";
  if (!/^1[a-z\d_-]{1,22}$/i.test(feature) || !/^[a-z\d]{4}$/i.test(password)) throw new Error("INVALID_SHARE");

  const target = transferDir?.trim() ?? "";
  const directory = target.startsWith("/MX") ? `/dev${target}` : target;
  if (!baiduTransferDirectory.test(directory)) throw new Error("INVALID_TRANSFER_DIR");
  const config = getBaiduToolConfig();
  if (!isWebdavPath(config.alias) || config.alias.includes("/")) throw new Error("INVALID_BAIDU_CONFIG");

  let transferredId: string | undefined;
  return {
    directory,
    webdavPath: `${config.alias}${directory}`,
    transferShare: async () => {
      transferredId = await transferBaiduShare(config, directory, `https://pan.baidu.com/s/${feature}`, password);
    },
    deleteRemote: () => deleteBaiduDirectory(config, directory, transferredId),
    overridesWebdavDeletion: baiduToolDeletes,
  };
}

/** Select the cleanup operation at enqueue time. The caller verifies the download before running it. */
export function prepareRemoteDeletion(transfer: ShareTransfer | undefined, requested: boolean, path: string): RemoteDeletion | undefined {
  const overridesWebdavDeletion = transfer?.overridesWebdavDeletion ??
    (path.split("/", 1)[0].toLowerCase() === baiduAlias().toLowerCase() ? baiduToolDeletes : toolOverridesWebdavDeletion);
  if (overridesWebdavDeletion()) {
    if (transfer) return transfer.deleteRemote;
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
