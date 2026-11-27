/** Next.js 的服务端启动钩子，提前初始化资源数据库。 */
export async function register() {
  // SQLite 依赖 Node.js 能力，因此仅在 Node.js 运行时加载数据库模块。
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initDatabase } = await import("./app/api/resources/db");
    initDatabase();
  }
}
