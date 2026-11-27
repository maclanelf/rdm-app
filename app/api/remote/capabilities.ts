import { getQuarkPanToolConfig, quarkToolDeletes, runQuarkPanTool } from "../QuarkPanTool/config";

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
  prepare: (input: string, transferDir?: string) => ShareTransfer;
};

// Register additional tools by the same panType saved in the resource table.
const shareTools = new Map<string, ShareTool>([
  ["夸克", {
    isConfigured: () => Boolean(process.env.QUARK_PAN_TOOL_EXE_PATH?.trim()),
    prepare: prepareQuarkTransfer,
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

/** Select the cleanup operation at enqueue time. The caller verifies the download before running it. */
export function prepareRemoteDeletion(transfer: ShareTransfer | undefined, requested: boolean): RemoteDeletion | undefined {
  const overridesWebdavDeletion = transfer?.overridesWebdavDeletion ?? toolOverridesWebdavDeletion;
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
