const transferNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${transferNumber.format(bytes)} ${units[unit]}`;
}
