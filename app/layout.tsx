import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./views/globals.css";

// 通过 CSS 变量给全局主题提供正文字体和等宽字体，中文回退由全局样式指定。
const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

/** 站点默认标题和摘要，由 Next.js 写入页面元数据。 */
export const metadata: Metadata = {
  title: "RDM · 资源管理",
  description: "录入资源和管理下载任务",
};

// 允许页面延伸到移动端屏幕边缘，再由 CSS 安全区内边距避开刘海和手势区。
export const viewport: Viewport = { viewportFit: "cover" };

/** 应用外壳统一设置页面语言、字体变量和全高布局，children 是当前路由内容。 */
export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="zh-CN"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
