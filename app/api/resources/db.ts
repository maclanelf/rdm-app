import { randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "libsql";
import { baiduShareFeature, quarkShareFeature, resourceQueuePageSize, type ResourceInput, type ResourceQueueItem, type ResourceQueuePage, type ResourceQueueStatus } from "./resource-input";

const chinaNow = "strftime('%Y-%m-%dT%H:%M:%f', 'now', '+8 hours') || '+08:00'";
const remoteDeletedColumn = "remoteDeleted INTEGER NOT NULL DEFAULT 0 CHECK (remoteDeleted IN (0, 1))";

/** 在进程工作目录下打开本地 SQLite 数据库，调用方负责释放连接。 */
function openDatabase() {
  // 递归创建数据目录，数据库遇到锁竞争时最多等待 5 秒。
  const dataDir = join(process.cwd(), "data");
  mkdirSync(dataDir, { recursive: true });
  return new Database(join(dataDir, "rdm.sqlite"), { timeout: 5000 });
}

/** 首次使用时创建资源表及查询所需索引，可重复执行。 */
export function initDatabase() {
  const db = openDatabase();
  try {
    // STRICT 表约束列类型。资源保存标题和盘类型，以及可选的链接、验证码、BT 二进制和解压信息。
    // 新资源默认未下载，CHECK 将状态限制在三种队列状态内。
    // 别名索引保证唯一性，状态与倒序 ID 的组合索引用于队列筛选和排序。
    db.transaction(() => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS resource (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        panType TEXT NOT NULL,
        panlink TEXT,
        accessCode TEXT,
        BTFile BLOB,
        BTFileName TEXT,
        unzipPassword1 TEXT,
        unzipPassword2 TEXT,
        unzipPassword3 TEXT,
        alias TEXT,
        status TEXT NOT NULL DEFAULT '\u672a\u4e0b\u8f7d'
          CHECK (status IN ('\u672a\u4e0b\u8f7d', '\u4e0b\u8f7d\u4e2d', '\u5df2\u4e0b\u8f7d')),
        ${remoteDeletedColumn},
        createtime TEXT DEFAULT (${chinaNow}),
        updatetime TEXT DEFAULT (${chinaNow}),
        originLink TEXT,
        AIUnzipRemark TEXT,
        remark TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS resource_alias_unique ON resource (alias);
      CREATE INDEX IF NOT EXISTS resource_status_id ON resource (status, id DESC);
      `);
      const columns = new Set((db.prepare("PRAGMA table_info(resource)").all() as { name: string }[]).map(({ name }) => name));
      if (!columns.has("remoteDeleted")) db.exec(`ALTER TABLE resource ADD COLUMN ${remoteDeletedColumn}`);
      if (!columns.has("createtime")) db.exec("ALTER TABLE resource ADD COLUMN createtime TEXT");
      if (!columns.has("updatetime")) db.exec("ALTER TABLE resource ADD COLUMN updatetime TEXT");
      if (!columns.has("BTFile")) db.exec("ALTER TABLE resource ADD COLUMN BTFile BLOB");
      if (!columns.has("BTFileName")) db.exec("ALTER TABLE resource ADD COLUMN BTFileName TEXT");
    }).immediate();
  } finally {
    db.close();
  }
}

/** 查询指定状态的队列摘要，仅选择列表需要的字段，避免返回链接及密码等数据。 */
export function listResourcesByStatus(status: ResourceQueueStatus, requestedPage: number, { panType = "", q = "" } = {}): ResourceQueuePage {
  const db = openDatabase();
  try {
    // 在同一个事务内计数并取页，保证分页元数据与结果来自同一次数据库读取。
    return db.transaction(() => {
      const conditions: string[] = [];
      const args: string[] = [];
      if (panType) {
        conditions.push("panType = ?");
        args.push(panType);
      }
      if (q) {
        conditions.push("(instr(lower(title), lower(?)) > 0 OR instr(lower(alias), lower(?)) > 0)");
        args.push(q, q);
      }
      const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
      const counts: ResourceQueuePage["counts"] = { 全部: 0, 未下载: 0, 下载中: 0, 已下载: 0 };
      const groups = db.prepare(`SELECT status, COUNT(*) AS total FROM resource ${where} GROUP BY status`).all(...args) as
        { status: ResourceQueueItem["status"]; total: number }[];
      for (const { status, total } of groups) {
        counts[status] = total;
        counts.全部 += total;
      }
      const total = counts[status];
      // 空队列仍返回第 1 页。调用方已验证页码下限，这里只处理超出总页数的请求。
      const totalPages = Math.max(1, Math.ceil(total / resourceQueuePageSize));
      const page = Math.min(requestedPage, totalPages);
      if (status !== "全部") {
        conditions.push("status = ?");
        args.push(status);
      }
      // 按 ID 倒序展示，使用占位符绑定状态、每页条数和基于 1 起始页码计算的偏移量。
      const items = db.prepare(`
        SELECT id, title, panType, alias, status, remoteDeleted, createtime, updatetime,
          CASE WHEN panType = 'BT' AND length(BTFile) > 0 THEN 1 ELSE 0 END AS hasBTFile,
          CASE WHEN panType = 'BT' THEN BTFileName END AS btFileName
        FROM resource
        ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
        ORDER BY id DESC
        LIMIT ? OFFSET ?
      `).all(...args, resourceQueuePageSize, (page - 1) * resourceQueuePageSize) as ResourceQueueItem[];
      const types = db.prepare("SELECT DISTINCT panType FROM resource WHERE panType <> '' ORDER BY panType").all() as { panType: string }[];
      return { items, page, totalPages, total, counts, panTypes: types.map(({ panType }) => panType) };
    })();
  } finally {
    db.close();
  }
}

/** 写入路由已规范化的表单数据，返回新资源 ID 和别名。 */
export function readBTFile(id: number) {
  const db = openDatabase();
  try {
    return db.prepare("SELECT BTFile, BTFileName FROM resource WHERE id = ? AND panType = 'BT'").get(id) as
      { BTFile: Uint8Array | null; BTFileName: string | null } | undefined;
  } finally {
    db.close();
  }
}

export function createResource(input: ResourceInput, torrent?: { bytes: Buffer; name: string }) {
  const db = openDatabase();
  try {
    // 用预处理语句绑定字段。省略状态以使用数据库默认值，别名冲突时跳过该次插入。
    const insert = db.prepare(`
      INSERT INTO resource (
        title, panlink, accessCode, panType, unzipPassword1, unzipPassword2,
        unzipPassword3, originLink, AIUnzipRemark, remark, alias, BTFile, BTFileName, createtime, updatetime
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${chinaNow}, ${chinaNow})
      ON CONFLICT(alias) DO NOTHING
    `);

    // 别名由 MX 和 12 位随机整数组成，最多尝试 5 次。其他数据库错误直接向调用方抛出。
    for (let attempt = 0; attempt < 5; attempt++) {
      const alias = `MX${randomInt(100_000_000_000, 1_000_000_000_000)}`;
      // 可选文本字段以 NULL 表示空值，保留所有非空内容。
      const result = insert.run(
        input.title, input.panlink || null, input.accessCode || null, input.panType,
        input.unzipPassword1 || null, input.unzipPassword2 || null, input.unzipPassword3 || null,
        input.originLink || null, input.AIUnzipRemark || null, input.remark || null, alias,
        torrent?.bytes ?? null, torrent?.name ?? null,
      );
      if (result.changes === 1) return { id: Number(result.lastInsertRowid), alias };
    }
    // 重试耗尽时交由路由处理保存失败，finally 在成功返回或出错时都关闭已打开的连接。
    throw new Error("Could not generate a unique resource alias");
  } finally {
    db.close();
  }
}

type DownloadResource = {
  id: number; title: string | null; alias: string | null; panType: string; panlink: string | null; accessCode: string | null;
};

function matchesShareLink(saved: string | null, submitted: string) {
  if (!saved || !URL.canParse(saved)) return false;
  const savedUrl = new URL(saved);
  if (savedUrl.href === submitted) return true;
  const url = new URL(submitted);
  // 旧记录可能分开保存提取码；仅比较同一网盘的分享 ID。
  return [baiduShareFeature, quarkShareFeature].some((getFeature) => {
    const feature = getFeature(savedUrl);
    return feature !== "" && feature === getFeature(url);
  });
}

export function resolveDownloadResource(resourceId: number | undefined, shareUrl: string | undefined, input: string, transferDir?: string) {
  if (resourceId === undefined && shareUrl === undefined) return undefined;
  const db = openDatabase();
  try {
    if (resourceId !== undefined) {
      const resource = db.prepare("SELECT id, title, alias, panType, panlink, accessCode FROM resource WHERE id = ?").get(resourceId) as
        DownloadResource | undefined;
      if (!resource) throw new Error("RESOURCE_NOT_FOUND");
      if (shareUrl && !matchesShareLink(resource.panlink, shareUrl)) {
        throw new Error("RESOURCE_LINK_MISMATCH");
      }
      return resource;
    }
    const alias = /^\/(?:dev\/)?(MX\d{1,32})$/.exec(transferDir?.trim() ?? "")?.[1];
    if (shareUrl && alias) {
      const resource = db.prepare("SELECT id, title, alias, panType, panlink, accessCode FROM resource WHERE alias = ?").get(alias) as
        DownloadResource | undefined;
      if (resource && matchesShareLink(resource.panlink, shareUrl)) return resource;
    }
    const matches = db.prepare("SELECT id, title, alias, panType, panlink, accessCode FROM resource WHERE panlink IN (?, ?) LIMIT 2")
      .all(shareUrl, input) as DownloadResource[];
    if (matches.length > 1) throw new Error("RESOURCE_LINK_AMBIGUOUS");
    return matches[0];
  } finally {
    db.close();
  }
}

export function updateResourceDownload(id: number, status: "未下载" | "下载中" | "已下载", remoteDeleted?: boolean) {
  const db = openDatabase();
  try {
    db.prepare(`
      UPDATE resource SET status = ?, remoteDeleted = COALESCE(?, remoteDeleted), updatetime = ${chinaNow}
      WHERE id = ?
    `).run(status, remoteDeleted === undefined ? null : Number(remoteDeleted), id);
  } finally {
    db.close();
  }
}
