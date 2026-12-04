type Field = {
  key: string;
  label: string;
  kind?: "boolean" | "url";
  hint?: string;
};

export const settingsGroups: { title: string; fields: Field[] }[] = [
  { title: "夸克网盘", fields: [
    { key: "QUARK_PAN_TOOL_EXE_PATH", label: "QuarkPanTool 程序路径" },
    { key: "QUARK_ALIAS", label: "挂载别名", hint: "留空使用 quark。" },
    { key: "QUARK_PAN_TOOL_DELETE", label: "下载验证后删除远端资源", kind: "boolean" },
  ] },
  { title: "百度网盘", fields: [
    { key: "BAIDU_PCS_GO_EXE_PATH", label: "BaiduPCS-Go 程序路径", hint: "留空不启用。" },
    { key: "BAIDU_PCS_GO_NATIVE_DOWNLOAD", label: "使用 BaiduPCS-Go 原生下载", kind: "boolean",
      hint: "开启后百度网盘路径由 BaiduPCS-Go 直接下载；其他网盘路径仍通过 OpenList。" },
    { key: "BAIDU_ALIAS", label: "挂载别名", hint: "留空使用 baidu1。" },
    { key: "BAIDUPCS_GO_CONFIG_DIR", label: "登录配置目录", hint: "留空使用工具的默认位置。" },
    { key: "BAIDU_PCS_GO_BDUSS", label: "BDUSS" },
    { key: "BAIDU_PCS_GO_STOKEN", label: "STOKEN" },
    { key: "BAIDU_PCS_GO_DELETE", label: "下载验证后删除远端资源", kind: "boolean",
      hint: "若无法确认移入回收站或单条永久删除，将永久清空该账号的整个回收站（包括其他条目）。" },
  ] },
  { title: "WebDAV", fields: [
    { key: "WEBDAV_URL", label: "WebDAV 根地址", kind: "url", hint: "使用完整地址，例如 https://example.com/dav。" },
    { key: "WEBDAV_USER", label: "用户名" },
    { key: "WEBDAV_PASSWORD", label: "密码" },
    { key: "WEBDAV_ALLOW_DELETE", label: "下载验证后删除远端资源", kind: "boolean" },
  ] },
  { title: "本地下载与密码本", fields: [
    { key: "RCLONE_EXE_PATH", label: "rclone 程序路径", hint: "留空使用项目自带的 rclone。" },
    { key: "RCLONE_DOWNLOAD_DIR", label: "下载根目录", hint: "留空使用项目下的 downloads 目录。" },
    { key: "PASSWORD_BOOK_PATH", label: "密码本文件路径", hint: "留空不追加解压密码。" },
  ] },
];

export const settingsFields = settingsGroups.flatMap(({ fields }) => fields);
export const maxSettingLength = 2048;

export type SettingsSnapshot = {
  revision: string;
  values: Record<string, string>;
};
