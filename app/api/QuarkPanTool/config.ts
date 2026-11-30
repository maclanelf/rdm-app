import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// 在当前进程中共享操作链，确保多个调用方使用同一个串行队列。
const state = globalThis as typeof globalThis & { rdmQuarkToolTail?: Promise<void> };

/** 读取可执行文件路径和网盘别名，并将路径解析为绝对路径。 */
export function getQuarkPanToolConfig() {
  const exePath = process.env.QUARK_PAN_TOOL_EXE_PATH?.trim();
  // 未设置别名时使用 quark，去掉配置值外层的配对引号和首尾斜杠。
  const alias = (process.env.QUARK_ALIAS?.trim() || "quark")
    .replace(/^(["'])(.*)\1$/, "$2")
    .replace(/^\/+|\/+$/g, "");
  if (!exePath) throw new Error("INVALID_QUARK_CONFIG");
  return { exePath: resolve(exePath), alias };
}

/** 只有显式配置为 true 时，才允许调用方走远端删除流程。 */
export function quarkToolDeletes() {
  return process.env.QUARK_PAN_TOOL_DELETE?.trim() === "true";
}

/** 在工具所在目录执行命令，并让共享登录状态和回收站的操作串行运行。 */
export function runQuarkPanTool(exePath: string, args: string[]) {
  const operation = (state.rdmQuarkToolTail ?? Promise.resolve()).then(async () => {
    // 参数直接传给可执行文件，Windows 下隐藏子进程窗口，单次最多等待 15 分钟。
    await run(exePath, args, {
      cwd: dirname(exePath), windowsHide: true, timeout: 15 * 60_000,
      env: { ...process.env, BAIDU_PCS_GO_BDUSS: undefined, BAIDU_PCS_GO_STOKEN: undefined },
    });
  });
  // 调用方仍收到本次的失败，队尾则吸收异常，避免后续操作被一起跳过。
  state.rdmQuarkToolTail = operation.catch(() => {});
  return operation;
}
