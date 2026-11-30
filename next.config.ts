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
  // 通过 Tailwind 的 Turbopack 加载器处理样式入口，输出仍按 CSS 解析。
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
