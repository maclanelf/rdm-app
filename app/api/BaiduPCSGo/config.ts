import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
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

export function getBaiduToolConfig() {
  const exePath = process.env.BAIDU_PCS_GO_EXE_PATH?.trim();
  const configDir = process.env.BAIDUPCS_GO_CONFIG_DIR?.trim();
  if (!exePath) throw new Error("INVALID_BAIDU_CONFIG");
  return { exePath: resolve(exePath), alias: baiduAlias(), configDir: configDir ? resolve(configDir) : undefined };
}

type Config = ReturnType<typeof getBaiduToolConfig>;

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
    const { stdout, stderr } = await run(exePath, args, {
      cwd: dirname(exePath), windowsHide: true, timeout: args[0] === "transfer" ? 15 * 60_000 : 30_000,
      env: {
        ...process.env, WEBDAV_PASSWORD: undefined, BAIDUPCS_GO_CONFIG_DIR: configDir,
        BAIDU_PCS_GO_BDUSS: undefined, BAIDU_PCS_GO_STOKEN: undefined,
      },
    });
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

export function transferBaiduShare(config: Config, directory: string, shareUrl: string, password: string) {
  return serialize(async () => {
    if (!baiduTransferDirectory.test(directory)) throw new Error("INVALID_TRANSFER_DIR");
    await ensureLoggedIn(config);
    if (!directoryId(await execute(config, ["meta", "/dev"]), "/dev")) {
      const parent = await execute(config, ["mkdir", "/dev"]);
      if (!parent.includes("创建目录成功: /dev")) throw new BaiduToolError("BAIDU_PARENT_DIR_NOT_CONFIRMED");
    }
    const created = await execute(config, ["mkdir", directory]);
    if (!created.includes(`创建目录成功: ${directory}`)) throw new BaiduToolError("BAIDU_TRANSFER_DIR_NOT_CREATED");

    // The upstream CLI persists its cloud working directory between invocations.
    const changed = await execute(config, ["cd", directory]);
    if (!changed.includes(`改变工作目录: ${directory}`) || !(await execute(config, ["pwd"])).includes(directory)) {
      throw new BaiduToolError("BAIDU_TRANSFER_DIR_NOT_SELECTED");
    }
    confirmTransfer(await execute(config, ["transfer", shareUrl, password]));
    if (!baiduToolDeletes()) return undefined;
    // Metadata failure blocks cleanup, not the download of an already successful transfer.
    const metadata = await execute(config, ["meta", directory]).catch(() => []);
    return directoryId(metadata, directory);
  });
}

async function recycleDirectoryIds(config: Config, directory: string) {
  const ids = new Set<string>();
  for (let page = 1; page <= 100; page++) {
    const lines = await execute(config, ["recycle", "list", `--page=${page}`]);
    if (!lines.some((line) => /^#\s+fs(?:_|\s+)id\s+文件大小\s+.*\s路径$/i.test(line))) {
      throw new Error("BaiduPCS-Go could not read the recycle list");
    }
    const rows = lines.filter((line) => /^\d+\s+\d+\s/.test(line));
    for (const row of rows) {
      const columns = row.split(/\s+/);
      if (columns[2] === "-" && columns.at(-1) === `${directory}/`) {
        if (!fsId(columns[1])) throw new Error("BaiduPCS-Go returned an invalid recycle ID");
        ids.add(columns[1]);
      }
    }
    if (rows.length < 100) return ids;
  }
  throw new Error("BaiduPCS-Go recycle list exceeded the page limit");
}

export function deleteBaiduDirectory(config: Config, directory: string, id: string | undefined) {
  return serialize(async () => {
    if (!baiduTransferDirectory.test(directory)) throw new Error("INVALID_TRANSFER_DIR");
    if (!id || !fsId(id)) throw new Error("BaiduPCS-Go could not verify the original transfer directory");
    await ensureLoggedIn(config);
    if (directoryId(await execute(config, ["meta", directory]), directory) !== id) {
      throw new Error("BaiduPCS-Go could not verify the original transfer directory");
    }

    // The recycle entry can have a different ID. Exclude older entries with the same path.
    const before = await recycleDirectoryIds(config, directory).catch(() => undefined);
    const removed = await execute(config, ["rm", directory]);
    if (!removed.includes("操作成功, 以下文件/目录已删除, 可在网盘文件回收站找回:")) {
      throw new Error("BaiduPCS-Go did not confirm the directory removal");
    }

    try {
      if (!before) throw new BaiduToolError("BAIDU_RECYCLE_SNAPSHOT_UNAVAILABLE");
      const added = [...await recycleDirectoryIds(config, directory)].filter((recycleId) => !before.has(recycleId));
      if (added.length !== 1) throw new BaiduToolError("BAIDU_RECYCLE_ENTRY_NOT_UNIQUE");
      const purged = await execute(config, ["recycle", "delete", added[0]]);
      if (!purged.includes("删除成功")) throw new BaiduToolError("BAIDU_RECYCLE_DELETE_NOT_CONFIRMED");
    } catch {
      console.warn("BaiduPCS-Go is clearing the entire recycle bin after unconfirmed item deletion");
      const cleared = await execute(config, ["recycle", "delete", "-all"]);
      if (!cleared.some((line) => /^清空回收站成功, 数量: \d+$/.test(line))) {
        throw new BaiduToolError("BAIDU_RECYCLE_CLEAR_NOT_CONFIRMED");
      }
    }
  });
}
