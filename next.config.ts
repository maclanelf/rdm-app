import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["192.168.101.102"],
  // 启用缓存组件及部分预取，让框架按路由可预取的内容提前加载。
  cacheComponents: true,
  partialPrefetching: true,
  // 旧下载入口临时重定向到首页锚点，由下载抽屉识别锚点并打开。
  async redirects() {
    return [
      {
        source: "/downloads",
        destination: "/#download-queue",
        permanent: false,
      },
    ];
  },
  // 仅处理 Tailwind 入口，避免将 CSS 模块重命名为普通 CSS 而丢失类名导出。
  turbopack: {
    rules: {
      "globals.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
