import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  // 在同一份配置中启用 Next.js 的 Core Web Vitals 规则和 TypeScript 规则。
  ...nextVitals,
  ...nextTs,
  // 显式保留 Next.js 的默认忽略项，跳过构建产物和自动生成的类型声明。
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
