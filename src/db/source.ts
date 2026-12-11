/**
 * 剪切助手源库的只读访问层。
 * - 只读连接（readonly + fileMustExist），读事务保持短小（评审 C13）
 * - 所有查询都带 status=0、contentType 白名单、分组可见性（AGENTS 铁律 7、8.1；评审 SEC-06、SEC-22）
 * - 显式列出字段，禁止 SELECT *；永远不读图片/文件的 content
 * - id 一律以字符串对外（safeIntegers）
 */
import Database from "better-sqlite3";
import { JqzsError } from "../errors.js";

/** V1 只处理文本(0)和链接(2)。图片(1)、文件(3)和任何未知类型都不读正文。 */
export const READABLE_CONTENT_TYPES = [0, 2] as const;
export type ClipType = "text" | "link";
const TYPE_NAME: Record<number, ClipType> = { 0: "text", 2: "link" };

/** 已验证兼容的表结构（剪切助手 v0.0.8）。只校验我们依赖的列。 */
const REQUIRED_COLUMNS: Record<string, string[]> = {
  post: ["id", "content", "contentType", "sourceApp", "tags", "status", "groupId", "groupName", "editTime", "createTime", "updateTime"],
  post_group: ["id", "groupName", "status", "sorted"],
};

export interface GroupRow { id: string; name: string; count: number }
export interface ClipRow {
  id: string;
  type: ClipType;
  content: string;
  groupId: string | null;
  groupName: string;
  tags: string[];
  sourceApp: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 可见范围：由 policy 计算后传进来，source 层只负责把它变成 SQL 条件。 */
export interface Scope {
  /** 允许读取的分组 id；null 表示「不限分组」（只在 deny 模式下与 denyGroupIds 配合使用） */
  allowGroupIds: string[] | null;
  denyGroupIds: string[];
  includeUngrouped: boolean;
}

export interface SearchParams {
  query?: string;
  groupIds?: string[];
  sourceApp?: string;
  types?: ClipType[];
  since?: string;
  until?: string;
  limit: number;
  offset: number;
}

export class SourceDb implements SourceSync {
  private db: Database.Database;

  constructor(path: string) {
    try {
      this.db = new Database(path, { readonly: true, fileMustExist: true });
    } catch {
      throw new JqzsError("DB_UNAVAILABLE");
    }
    this.db.defaultSafeIntegers(true);
    this.db.pragma("busy_timeout = 3000");
    this.assertSchema();
  }

  close(): void {
    this.db.close();
  }

  /** 表结构不匹配就停止一切内容访问（评审 SEC-23 / C09） */
  private assertSchema(): void {
    for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
      const rows = this.db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[];
      const have = new Set(rows.map((r) => r.name));
      if (have.size === 0 || cols.some((c) => !have.has(c))) throw new JqzsError("SCHEMA_MISMATCH");
    }
  }

  /** 构造可见性条件。分组本身也必须未被删除（post_group.status = 0）。 */
  private scopeSql(scope: Scope, params: unknown[]): string {
    const parts: string[] = [];
    const groupAlive = `p.groupId IN (SELECT g.id FROM post_group g WHERE g.status = 0)`;
    if (scope.allowGroupIds !== null) {
      if (scope.allowGroupIds.length > 0) {
        parts.push(`(${groupAlive} AND CAST(p.groupId AS TEXT) IN (${scope.allowGroupIds.map(() => "?").join(",")}))`);
        params.push(...scope.allowGroupIds);
      }
    } else {
      const deny = scope.denyGroupIds.length
        ? ` AND CAST(p.groupId AS TEXT) NOT IN (${scope.denyGroupIds.map(() => "?").join(",")})`
        : "";
      parts.push(`(${groupAlive}${deny})`);
      params.push(...scope.denyGroupIds);
    }
    if (scope.includeUngrouped) parts.push(`(p.groupId IS NULL)`);
    return parts.length ? `(${parts.join(" OR ")})` : "0";
  }

  private baseWhere(scope: Scope, params: unknown[]): string {
    return [
      `p.status = 0`,
      `p.contentType IN (${READABLE_CONTENT_TYPES.join(",")})`,
      this.scopeSql(scope, params),
    ].join(" AND ");
  }

  listGroups(scope: Scope): GroupRow[] {
    const params: unknown[] = [];
    const where = this.baseWhere(scope, params);
    const rows = this.db
      .prepare(
        `SELECT g.id AS id, g.groupName AS name, COUNT(p.id) AS count
           FROM post_group g JOIN post p ON p.groupId = g.id
          WHERE g.status = 0 AND ${where}
          GROUP BY g.id ORDER BY g.sorted ASC`,
      )
      .all(...params) as { id: bigint; name: string; count: bigint }[];
    const out: GroupRow[] = rows.map((r) => ({ id: String(r.id), name: r.name, count: Number(r.count) }));
    if (scope.includeUngrouped) {
      const p2: unknown[] = [];
      const w2 = this.baseWhere(scope, p2);
      const c = this.db.prepare(`SELECT COUNT(*) AS n FROM post p WHERE ${w2} AND p.groupId IS NULL`).get(...p2) as { n: bigint };
      if (Number(c.n) > 0) out.push({ id: "ungrouped", name: "（未分组）", count: Number(c.n) });
    }
    return out;
  }

  search(scope: Scope, q: SearchParams): ClipRow[] {
    const params: unknown[] = [];
    const conds = [this.baseWhere(scope, params)];
    if (q.query) {
      conds.push(`p.content LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(q.query)}%`);
    }
    if (q.groupIds?.length) {
      const ids = q.groupIds.filter((g) => g !== "ungrouped");
      const or: string[] = [];
      if (ids.length) {
        or.push(`CAST(p.groupId AS TEXT) IN (${ids.map(() => "?").join(",")})`);
        params.push(...ids);
      }
      if (q.groupIds.includes("ungrouped")) or.push(`p.groupId IS NULL`);
      conds.push(`(${or.join(" OR ")})`);
    }
    if (q.sourceApp) {
      conds.push(`json_extract(p.sourceApp, '$.name') = ?`);
      params.push(q.sourceApp);
    }
    if (q.types?.length) {
      const codes = q.types.map((t) => (t === "text" ? 0 : 2));
      conds.push(`p.contentType IN (${codes.map(() => "?").join(",")})`);
      params.push(...codes);
    }
    if (q.since) { conds.push(`p.createTime >= ?`); params.push(toDbTime(q.since)); }
    if (q.until) { conds.push(`p.createTime <= ?`); params.push(toDbTime(q.until)); }
    params.push(q.limit, q.offset);
    const rows = this.db
      .prepare(
        `SELECT p.id, p.contentType, p.content, p.groupId, p.groupName, p.tags, p.sourceApp, p.createTime, p.updateTime
           FROM post p WHERE ${conds.join(" AND ")}
          ORDER BY p.editTime DESC LIMIT ? OFFSET ?`,
      )
      .all(...params) as RawClip[];
    return rows.map(mapClip);
  }

  /**
   * 增量拉取：按 (updateTime, id) 复合水位，包含已删除（status=1）的行，用来把它们从索引里移除。
   * 只拉文本和链接；图片、文件、未知类型的正文永远不加载（AT-085/086/087）。
   */
  changedSince(afterTime: string, afterId: string, limit: number): ChangedRow[] {
    const rows = this.db
      .prepare(
        `SELECT p.id, p.contentType, p.status, p.content, p.groupId, p.groupName, p.tags, p.sourceApp, p.createTime, p.editTime, p.updateTime
           FROM post p
          WHERE p.contentType IN (${READABLE_CONTENT_TYPES.join(",")})
            AND (p.updateTime > ? OR (p.updateTime = ? AND CAST(p.id AS TEXT) > ?))
          ORDER BY p.updateTime ASC, CAST(p.id AS TEXT) ASC
          LIMIT ?`,
      )
      .all(afterTime, afterTime, afterId, limit) as (RawClip & { status: bigint; editTime: string })[];
    return rows.map((r) => {
      const c = mapClip(r);
      return {
        id: c.id, type: c.type, status: Number(r.status), content: c.content, groupId: c.groupId, groupName: c.groupName,
        tags: c.tags, sourceApp: c.sourceApp, createdAt: c.createdAt, editTime: toIso(r.editTime), updateTimeRaw: r.updateTime,
      };
    });
  }

  /** 按 id 取记录（用于一致性校验时补齐漏同步的记录）；同样只取文本和链接 */
  rowsByIds(ids: string[]): ChangedRow[] {
    const out: ChangedRow[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const rows = this.db
        .prepare(
          `SELECT p.id, p.contentType, p.status, p.content, p.groupId, p.groupName, p.tags, p.sourceApp, p.createTime, p.editTime, p.updateTime
             FROM post p WHERE p.contentType IN (${READABLE_CONTENT_TYPES.join(",")}) AND p.id IN (${chunk.map(() => "?").join(",")})`,
        )
        .all(...chunk.map((x) => BigInt(x))) as (RawClip & { status: bigint; editTime: string })[];
      for (const r of rows) {
        const c = mapClip(r);
        out.push({
          id: c.id, type: c.type, status: Number(r.status), content: c.content, groupId: c.groupId, groupName: c.groupName,
          tags: c.tags, sourceApp: c.sourceApp, createdAt: c.createdAt, editTime: toIso(r.editTime), updateTimeRaw: r.updateTime,
        });
      }
    }
    return out;
  }

  /** 所有有效记录的 id（只取 id，不取内容），用于每日一致性校验 */
  liveIds(): Set<string> {
    const rows = this.db
      .prepare(`SELECT p.id FROM post p WHERE p.status = 0 AND p.contentType IN (${READABLE_CONTENT_TYPES.join(",")})`)
      .all() as { id: bigint }[];
    return new Set(rows.map((r) => String(r.id)));
  }

  /** 批量确认哪些 id 当前仍然有效、且在可见范围内（返回结果前的最终把关，评审 SEC-06） */
  visibleIds(scope: Scope, ids: string[]): Set<string> {
    const out = new Set<string>();
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const params: unknown[] = [];
      const where = this.baseWhere(scope, params);
      params.push(...chunk.map((x) => BigInt(x)));
      const rows = this.db
        .prepare(`SELECT p.id FROM post p WHERE ${where} AND p.id IN (${chunk.map(() => "?").join(",")})`)
        .all(...params) as { id: bigint }[];
      for (const r of rows) out.add(String(r.id));
    }
    return out;
  }

  /** 所有未删除的分组及其中有效记录数（给 init / config check 用，只读名称和数量，不读内容） */
  allGroups(): { id: string; name: string; count: number; deleted: boolean }[] {
    const rows = this.db
      .prepare(
        `SELECT g.id, g.groupName AS name, g.status,
                (SELECT COUNT(*) FROM post p WHERE p.groupId = g.id AND p.status = 0 AND p.contentType IN (${READABLE_CONTENT_TYPES.join(",")})) AS n
           FROM post_group g ORDER BY g.sorted ASC`,
      )
      .all() as { id: bigint; name: string; status: bigint; n: bigint }[];
    return rows.map((r) => ({ id: String(r.id), name: r.name, count: Number(r.n), deleted: Number(r.status) !== 0 }));
  }

  ungroupedCount(): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM post p WHERE p.groupId IS NULL AND p.status = 0 AND p.contentType IN (${READABLE_CONTENT_TYPES.join(",")})`)
      .get() as { n: bigint };
    return Number(r.n);
  }

  /** 数据库身份：用于确认索引对应的是同一个源库（换库后重建索引） */
  sourceIdentity(): string {
    const r = this.db.prepare(`SELECT MIN(createTime) AS t, MIN(id) AS i FROM post`).get() as { t: string | null; i: bigint | null };
    return `${r.t ?? "empty"}|${r.i ?? 0}`;
  }

  getById(scope: Scope, id: string): ClipRow | null {
    const params: unknown[] = [];
    const where = this.baseWhere(scope, params);
    params.push(BigInt(id));
    const row = this.db
      .prepare(
        `SELECT p.id, p.contentType, p.content, p.groupId, p.groupName, p.tags, p.sourceApp, p.createTime, p.updateTime
           FROM post p WHERE ${where} AND p.id = ?`,
      )
      .get(...params) as RawClip | undefined;
    return row ? mapClip(row) : null;
  }
}

export interface ChangedRow {
  id: string; type: ClipType; status: number; content: string; groupId: string | null; groupName: string;
  tags: string[]; sourceApp: string | null; createdAt: string; editTime: string; updateTimeRaw: string;
}

/** 给 SourceDb 补充索引同步需要的方法（只读） */
export interface SourceSync {
  changedSince(afterTime: string, afterId: string, limit: number): ChangedRow[];
  liveIds(): Set<string>;
  rowsByIds(ids: string[]): ChangedRow[];
  visibleIds(scope: Scope, ids: string[]): Set<string>;
  sourceIdentity(): string;
}

interface RawClip {
  id: bigint; contentType: bigint; content: string; groupId: bigint | null; groupName: string;
  tags: string | null; sourceApp: string | null; createTime: string; updateTime: string;
}

function mapClip(r: RawClip): ClipRow {
  return {
    id: String(r.id),
    type: TYPE_NAME[Number(r.contentType)] ?? "text",
    content: r.content,
    groupId: r.groupId === null ? null : String(r.groupId),
    groupName: r.groupName,
    tags: parseTags(r.tags),
    sourceApp: parseSourceName(r.sourceApp),
    createdAt: toIso(r.createTime),
    updatedAt: toIso(r.updateTime),
  };
}

/** LIKE 转义 %、_ 和转义符本身（评审 SEC-16） */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function parseTags(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** sourceApp 是 JSON；只取 name，不返回图标 URL 等其他字段（评审 SEC-13） */
function parseSourceName(raw: string | null): string | null {
  try {
    const v = JSON.parse(raw ?? "null");
    return typeof v?.name === "string" ? v.name : null;
  } catch {
    return null;
  }
}

/** 源库时间格式：`2026-12-11 07:19:04.367 +00:00` */
function toIso(dbTime: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?) \+00:00$/.exec(dbTime);
  return m ? `${m[1]}T${m[2]}Z` : dbTime;
}

export function toDbTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new JqzsError("INVALID_INPUT");
  return d.toISOString().replace("T", " ").replace("Z", " +00:00");
}
