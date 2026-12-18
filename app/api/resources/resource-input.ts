// 网盘名称与域名后缀的映射，用于生成盘类型选项并从链接推断盘类型。
const providers = [
  ["夸克", ["pan.quark.cn"]],
  ["迅雷", ["pan.xunlei.com"]],
  ["百度", ["pan.baidu.com", "yun.baidu.com"]],
  ["115", ["115.com", "115cdn.com", "115vod.com"]],
  ["阿里盘", ["alipan.com", "aliyundrive.com"]],
  ["光鸭", ["gdyunpan.com", "guangya.com"]],
  ["PikPak", ["mypikpak.com"]],
  ["OneDrive", ["1drv.ms", "onedrive.live.com", "sharepoint.com"]],
  ["123pan", ["123pan.com", "123pan.cn", "123684.com", "123685.com", "123912.com", "123865.com", "123957.com"]],
] as const;

export const panTypes = [...providers.map(([name]) => name), "磁力", "BT", "其他"];
// 字段名构成创建资源时允许复制的字段清单，数值对应 JS 字符串 length 的上限。
export const resourceFieldLimits = {
  title: 8192,
  panlink: 4096,
  accessCode: 128,
  panType: 64,
  unzipPassword1: 512,
  unzipPassword2: 512,
  unzipPassword3: 512,
  originLink: 4096,
  AIUnzipRemark: 8000,
  remark: 8000,
};
export type ResourceInput = Record<keyof typeof resourceFieldLimits, string>;

export function baiduShareFeature(url: URL) {
  if (!["https:", "http:"].includes(url.protocol) ||
      !["pan.baidu.com", "yun.baidu.com"].includes(url.host) || url.username || url.password) return "";

  const feature = /^\/s\/(1[a-z\d_-]{1,22})\/?$/i.exec(url.pathname)?.[1] ??
    (url.pathname === "/share/init" ? `1${url.searchParams.get("surl") ?? ""}` : "");
  return /^1[a-z\d_-]{1,22}$/i.test(feature) ? feature : "";
}

export function isBaiduAccessCode(code: string) {
  return /^[a-z\d]{4}$/i.test(code);
}

export function quarkShareFeature(url: URL) {
  if (url.origin !== "https://pan.quark.cn" || url.username || url.password) return "";
  return /^\/s\/([a-z\d_-]+)\/?$/i.exec(url.pathname)?.[1] ?? "";
}

export function withShareProtocol(link: string) {
  return /^(?:(?:pan|yun)\.baidu\.com|pan\.quark\.cn)\//i.test(link) ? `https://${link}` : link;
}

/** 为支持转存的分享补上单独提供的提取码，不改动其他链接。 */
export function withShareAccessCode(link: string, accessCode: string) {
  const code = accessCode.trim();
  if (!code || !URL.canParse(link)) return link;
  const url = new URL(link);
  if (!(quarkShareFeature(url) || (baiduShareFeature(url) && isBaiduAccessCode(code)))) return link;
  if (url.searchParams.getAll("pwd").length === 1 && url.searchParams.get("pwd") === code) return link;
  url.searchParams.set("pwd", code);
  return url.href;
}

/** 为复制用的网盘链接设置 pwd，不改变下载流程使用的链接。 */
export function formatShareLinkForCopy(link: string, accessCode: string) {
  if (!accessCode || !URL.canParse(link)) return link;
  const url = new URL(link);
  if (url.protocol !== "https:" && url.protocol !== "http:") return link;
  if (url.searchParams.getAll("pwd").length === 1 && url.searchParams.get("pwd") === accessCode) return link;
  url.searchParams.set("pwd", accessCode);
  return url.href;
}

// 队列筛选允许的状态与数据库约束一致。默认查看下载中的资源，每页最多 10 条。
export const resourceStatuses = ["未下载", "下载中", "已下载", "转存失败"] as const;
export type ResourceStatus = (typeof resourceStatuses)[number];
export const manualResourceStatuses = resourceStatuses.filter((status) => status !== "下载中");
export type ManualResourceStatus = (typeof manualResourceStatuses)[number];
export const resourceQueueStatuses = ["全部", ...resourceStatuses] as const;
export type ResourceQueueStatus = (typeof resourceQueueStatuses)[number];
export const defaultQueueStatus: ResourceStatus = "下载中";
export const resourceQueuePageSize = 10;
export const resourceQueueSearchLimit = 160;

// 列表条目只包含展示字段，已有记录的别名可以为 null。
export type ResourceQueueItem = {
  hasBTFile: 0 | 1;
  btFileName: string | null;
  id: number;
  title: string;
  panType: string;
  panlink: string | null;
  accessCode: string | null;
  alias: string | null;
  status: ResourceStatus;
  remoteDeleted: 0 | 1;
  hasTransferCheckpoint: 0 | 1;
  downloadError: string | null;
  createtime: string | null;
  updatetime: string | null;
};

// total 和 counts 均应用盘类型与关键字筛选；total 还应用当前状态。
export type ResourceQueuePage = {
  items: ResourceQueueItem[];
  page: number;
  totalPages: number;
  total: number;
  counts: Record<ResourceQueueStatus, number>;
  panTypes: string[];
};

/** 将资源标题整理为可用于 Windows 文件名的名称，调用方负责拒绝空结果。 */
export function sanitizeResourceTitle(value: string) {
  // 将文件名禁用字符、控制字符及孤立代理项替换为空格，再合并连续空白。
  const clean = value
    .replace(/[<>:"/\\|?*\p{Cc}\p{Cs}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  // 最多保留 160 个 UTF-16 代码单元，并去掉末尾点号、空白和截断留下的高代理项。
  const name = clean.slice(0, 160).replace(/[.\s\ud800-\udbff]+$/u, "");
  // Windows 设备保留名即使带扩展名也不能直接使用，加下划线时预留一个位置。
  return /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(name)
    ? `_${name.slice(0, 159).replace(/[.\s\ud800-\udbff]+$/u, "")}`
    : name;
}

/** 从粘贴文本中提取首个链接，并尽可能识别盘类型和提取码。 */
export function parseResourceLink(value: string) {
  // 百度和夸克分享域名也可省略协议。
  const match = /(?:https?:\/\/|magnet:\?|thunder:\/\/|(?<![\w./@-])(?:(?:pan|yun)\.baidu\.com|pan\.quark\.cn)(?=\/))[^\s<>"'，。；！？、）】]+/i.exec(value);
  if (!match) return null;

  const panlink = withShareProtocol(match[0]);
  try {
    // URL 负责解析结构，带内嵌凭据的地址直接拒绝。用完整域名或带点边界的子域名匹配网盘。
    const url = new URL(panlink);
    if (url.username || url.password) return null;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    const provider = providers.find(([, domains]) =>
      domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`)),
    );
    // 磁力和迅雷协议直接确定类型。未知的 HTTP(S) 网盘留空，由路由要求调用方填写。
    const panType = url.protocol === "magnet:" ? "磁力" : url.protocol === "thunder:" ? "迅雷" : provider?.[0] ?? "";
    // 按查询参数、片段参数、链接后的带标签文本依次查找验证码，都未命中时留空。
    const params = [url.searchParams, new URLSearchParams(url.hash.slice(1).replace(/^\?/, ""))];
    const accessCode = ((panType === "百度" || panType === "夸克") && url.searchParams.get("pwd")?.trim()) || params
      .flatMap((param) => [...param])
      .find(([key, code]) => /^(?:pwd|password|passcode|accesscode|access_code|code)$/i.test(key) && code.trim())?.[1].trim()
      || /(?:提取码|访问码|验证码|口令)\s*[:：]?\s*([a-z\d]{1,32})(?![a-z\d])/i.exec(value.slice(match.index + match[0].length))?.[1]
      || "";
    return { panlink, panType, accessCode };
  } catch {
    // 链接解析异常统一返回 null，由调用方转换为无效链接响应。
    return null;
  }
}
