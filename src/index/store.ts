/**
 * 加密侧车索引（评审 SEC-06、SEC-16、SEC-17、SEC-20、SEC-22；接口文档 §1.1）
 *
 * - 文件：~/.jqzs-mcp/index.sqlite，SQLCipher 兼容加密，密钥在 macOS 钥匙串
 * - 只存脱敏后的文本（AGENTS 铁律 12）；搜索也只能搜到脱敏后的内容，防止用搜索试探密钥
 * - 增量同步：(updateTime, id) 复合水位 + 5 分钟回看；每日全量一致性校验
 * - 索引只是缓存：返回前一律回源库确认可见性；索引坏了就删掉重建
 * - 启动自检：文件头不能是明文 SQLite、错误密钥必须打不开；失败就拒绝使用索引，绝不退回明文
 */
import Database from "better-sqlite3-multiple-ciphers";
import { existsSync, mkdirSync, rmSync, chmodSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { JqzsError } from "../errors.js";
import type { SourceSync, Scope, ClipType, ChangedRow } from "../db/source.js";
import { toMarkdown, headline as makeHeadline } from "../text/clean.js";
import { redactText } from "../redact/index.js";

const SCHEMA_VERSION = "1";
const OVERLAP_MS = 5 * 60 * 1000;
const FULL_CHECK_MS = 24 * 3600 * 1000;
const SYNC_THROTTLE_MS = 2000;

export interface IndexHit {
  id: string; type: ClipType; headline: string; body: string; groupId: string | null; groupName: string;
  tags: string[]; sourceApp: string | null; createdAt: string; score: number;
}

export interface IndexQuery {
  query?: string;
  groupIds?: string[];
  sourceApp?: string;
  tags?: string[];
  types?: ClipType[];
  since?: string;
  until?: string;
}

export class IndexStore {
  private db: Database.Database;
  private lastSync = 0;

  private readonly throttleMs: number;

  constructor(
    private readonly path: string,
    private readonly key: Buffer,
    private readonly source: SourceSync,
    opts: { throttleMs?: number } = {},
  ) {
    this.throttleMs = opts.throttleMs ?? SYNC_THROTTLE_MS;
    if (key.length !== 32) throw new JqzsError("INTERNAL");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = this.openOrRebuild();
    this.selfTest();
    this.ensureSchema();
  }

  private open(key: Buffer): Database.Database {
    const db = new Database(this.path);
    db.pragma(`cipher='sqlcipher'`);
    db.pragma(`legacy=4`);
    db.pragma(`key="x'${key.toString("hex")}'"`);
    db.prepare("SELECT count(*) FROM sqlite_master").get(); // 密钥不对会在这里抛错
    db.pragma("busy_timeout = 3000");
    db.pragma("journal_mode = DELETE");
    return db;
  }

  private openOrRebuild(): Database.Database {
    try {
      const db = this.open(this.key);
      chmodSync(this.path, 0o600);
      return db;
    } catch {
      // 打不开（密钥换了、文件损坏）：索引只是缓存，删掉重建
      rmSync(this.path, { force: true });
      const db = this.open(this.key);
      chmodSync(this.path, 0o600);
      return db;
    }
  }

  /** 加密是否真的生效（SEC-20）。任何一步不通过都拒绝使用索引 */
  private selfTest(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    this.db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES ('selftest', ?)").run(new Date().toISOString());
    const fd = openSync(this.path, "r");
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    closeSync(fd);
    if (head.toString("latin1").startsWith("SQLite format 3")) throw new JqzsError("INDEX_UNENCRYPTED");
    let wrongKeyOpened = false;
    try {
      const w = this.open(randomBytes(32));
      w.close();
      wrongKeyOpened = true;
    } catch {
      /* 预期：错误密钥打不开 */
    }
    if (wrongKeyOpened) throw new JqzsError("INDEX_UNENCRYPTED");
    if ((statSync(this.path).mode & 0o077) !== 0) chmodSync(this.path, 0o600);
  }

  private meta(k: string): string | undefined {
    return (this.db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined)?.v;
  }
  private setMeta(k: string, v: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)").run(k, v);
  }

  private ensureSchema(): void {
    const identity = this.source.sourceIdentity();
    if (this.meta("schema") !== SCHEMA_VERSION || this.meta("source") !== identity) {
      this.db.exec(`
        DROP TABLE IF EXISTS clips; DROP TABLE IF EXISTS clips_fts;
        CREATE TABLE clips(
          id TEXT PRIMARY KEY, type TEXT NOT NULL, group_id TEXT, group_name TEXT NOT NULL, tags TEXT NOT NULL,
          source_app TEXT, created_at TEXT NOT NULL, edit_time TEXT NOT NULL, headline TEXT NOT NULL, body TEXT NOT NULL);
        CREATE INDEX clips_edit ON clips(edit_time);
        CREATE VIRTUAL TABLE clips_fts USING fts5(id UNINDEXED, headline, body, tokenize='trigram');
      `);
      this.setMeta("schema", SCHEMA_VERSION);
      this.setMeta("source", identity);
      this.setMeta("wm_time", "");
      this.setMeta("wm_id", "");
      this.setMeta("full_check", "0");
    }
  }

  close(): void {
    this.db.close();
  }

  /** 增量同步。budgetMs 内处理不完的下次继续 */
  sync(budgetMs = 1500, force = false): { upserted: number; removed: number } {
    const now = Date.now();
    if (!force && now - this.lastSync < this.throttleMs) return { upserted: 0, removed: 0 };
    this.lastSync = now;
    let upserted = 0;
    let removed = 0;
    const wm = this.meta("wm_time") ?? "";
    // 回看 5 分钟，防止同一时间戳的多条记录或时钟回拨导致漏同步
    let curTime = wm ? shiftDbTime(wm, -OVERLAP_MS) : "";
    let curId = "";
    let maxTime = wm;
    const deadline = now + budgetMs;
    for (;;) {
      const batch = this.source.changedSince(curTime, curId, 200);
      if (batch.length === 0) break;
      const r = this.upsertRows(batch);
      upserted += r.upserted;
      removed += r.removed;
      const last = batch[batch.length - 1]!;
      curTime = last.updateTimeRaw;
      curId = last.id;
      if (curTime > maxTime) maxTime = curTime;
      if (batch.length < 200 || Date.now() > deadline) break;
    }
    if (maxTime && maxTime !== wm) this.setMeta("wm_time", maxTime);
    // 一致性校验：强制同步时和每天一次。清掉多余的（AT-096），补上漏掉的（时钟回拨等导致水位跳过的记录）
    if (force || now - Number(this.meta("full_check") ?? "0") > FULL_CHECK_MS) {
      const r = this.reconcile();
      removed += r.removed;
      upserted += r.added;
    }
    return { upserted, removed };
  }

  /** 写入或删除一批记录（在一个 IMMEDIATE 事务里） */
  private upsertRows(rows: ChangedRow[]): { upserted: number; removed: number } {
    let upserted = 0;
    let removed = 0;
    const del = this.db.prepare("DELETE FROM clips WHERE id = ?");
    const delFts = this.db.prepare("DELETE FROM clips_fts WHERE id = ?");
    const ins = this.db.prepare(
      `INSERT INTO clips(id, type, group_id, group_name, tags, source_app, created_at, edit_time, headline, body) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    const insFts = this.db.prepare("INSERT INTO clips_fts(id, headline, body) VALUES (?,?,?)");
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        del.run(r.id);
        delFts.run(r.id);
        if (r.status !== 0) { removed++; continue; }
        let md: string;
        try {
          md = redactText(toMarkdown(r.content));
        } catch {
          md = "[内容无法处理]"; // 单条坏数据不能拖垮整个同步
        }
        const head = makeHeadline(md);
        ins.run(
          r.id, r.type, r.groupId, redactText(r.groupName), JSON.stringify(r.tags.map(redactText)),
          r.sourceApp === null ? null : redactText(r.sourceApp), r.createdAt, r.editTime, head, md,
        );
        insFts.run(r.id, head, md);
        upserted++;
      }
    });
    tx.immediate();
    return { upserted, removed };
  }

  /** 一致性校验：删除索引里多余的记录，补齐漏掉的记录（每次最多补 2000 条，剩下的下次继续） */
  reconcile(): { removed: number; added: number } {
    const live = this.source.liveIds();
    const indexed = new Set((this.db.prepare("SELECT id FROM clips").all() as { id: string }[]).map((r) => r.id));
    const stale = [...indexed].filter((id) => !live.has(id));
    const missing = [...live].filter((id) => !indexed.has(id)).slice(0, 2000);
    const tx = this.db.transaction(() => {
      for (const id of stale) {
        this.db.prepare("DELETE FROM clips WHERE id = ?").run(id);
        this.db.prepare("DELETE FROM clips_fts WHERE id = ?").run(id);
      }
    });
    tx.immediate();
    const added = missing.length ? this.upsertRows(this.source.rowsByIds(missing)).upserted : 0;
    this.setMeta("full_check", String(Date.now()));
    return { removed: stale.length, added };
  }

  /**
   * 检索候选。范围过滤只是优化，最终是否可见由调用方回源库确认。
   * 查询词 ≥3 字用 FTS5 trigram 短语匹配（转成字面量，防止 FTS 语法注入，SEC-16）；<3 字用 LIKE。
   */
  candidates(scope: Scope, q: IndexQuery, max = 300, promptGroups: string[] = []): IndexHit[] {
    const where: string[] = [];
    const params: unknown[] = [];
    // 范围预过滤
    const scopeParts: string[] = [];
    if (scope.allowGroupIds !== null) {
      if (scope.allowGroupIds.length) {
        scopeParts.push(`c.group_id IN (${scope.allowGroupIds.map(() => "?").join(",")})`);
        params.push(...scope.allowGroupIds);
      }
    } else {
      scopeParts.push(
        scope.denyGroupIds.length
          ? `(c.group_id IS NOT NULL AND c.group_id NOT IN (${scope.denyGroupIds.map(() => "?").join(",")}))`
          : `c.group_id IS NOT NULL`,
      );
      params.push(...scope.denyGroupIds);
    }
    if (scope.includeUngrouped) scopeParts.push(`c.group_id IS NULL`);
    where.push(scopeParts.length ? `(${scopeParts.join(" OR ")})` : "0");

    if (q.groupIds?.length) {
      const named = q.groupIds.filter((g) => g !== "ungrouped");
      const or: string[] = [];
      if (named.length) { or.push(`c.group_id IN (${named.map(() => "?").join(",")})`); params.push(...named); }
      if (q.groupIds.includes("ungrouped")) or.push(`c.group_id IS NULL`);
      where.push(`(${or.join(" OR ")})`);
    }
    if (q.sourceApp) { where.push(`c.source_app = ?`); params.push(q.sourceApp); }
    if (q.types?.length) { where.push(`c.type IN (${q.types.map(() => "?").join(",")})`); params.push(...q.types); }
    if (q.since) { where.push(`c.created_at >= ?`); params.push(q.since); }
    if (q.until) { where.push(`c.created_at <= ?`); params.push(q.until); }
    for (const t of q.tags ?? []) {
      where.push(`EXISTS (SELECT 1 FROM json_each(c.tags) WHERE json_each.value = ?)`);
      params.push(t);
    }

    const query = q.query?.trim();
    let rows: (Omit<IndexHit, "tags" | "score"> & { tags: string; rank: number | null })[];
    const cols = `c.id, c.type, c.headline, c.body, c.group_id AS groupId, c.group_name AS groupName, c.tags, c.source_app AS sourceApp, c.created_at AS createdAt`;
    if (query && [...query].length >= 3) {
      const phrase = `"${query.replace(/"/g, '""')}"`;
      rows = this.db
        .prepare(
          `SELECT ${cols}, bm25(clips_fts) AS rank FROM clips_fts f JOIN clips c ON c.id = f.id
            WHERE clips_fts MATCH ? AND ${where.join(" AND ")} ORDER BY rank LIMIT ?`,
        )
        .all(phrase, ...params, max) as typeof rows;
    } else if (query) {
      rows = this.db
        .prepare(
          `SELECT ${cols}, NULL AS rank FROM clips c WHERE (c.body LIKE ? ESCAPE '\\' OR c.headline LIKE ? ESCAPE '\\')
              AND ${where.join(" AND ")} ORDER BY c.edit_time DESC LIMIT ?`,
        )
        .all(`%${esc(query)}%`, `%${esc(query)}%`, ...params, max) as typeof rows;
    } else {
      rows = this.db
        .prepare(`SELECT ${cols}, NULL AS rank FROM clips c WHERE ${where.join(" AND ")} ORDER BY c.edit_time DESC LIMIT ?`)
        .all(...params, max) as typeof rows;
    }

    const now = Date.now();
    const hits: IndexHit[] = rows.map((r, i) => {
      // FTS5 的 bm25 越小越相关，先取负数（评审纠正 R2）；再乘时间衰减（半衰期 30 天）和提示词分组加权
      const relevance = r.rank === null ? rows.length - i : -r.rank;
      const ageDays = Math.max(0, (now - Date.parse(r.createdAt)) / 86_400_000);
      const decay = Math.pow(0.5, ageDays / 30);
      const boost = r.groupId && promptGroups.includes(r.groupId) ? 1.5 : 1;
      return { ...r, tags: safeJsonArray(r.tags), score: relevance * (0.5 + 0.5 * decay) * boost };
    });
    if (query && [...query].length >= 3) hits.sort((a, b) => b.score - a.score);
    return hits;
  }

  count(): number {
    return (this.db.prepare("SELECT count(*) AS n FROM clips").get() as { n: number }).n;
  }

  /** 测试辅助：直接读出索引里存了什么，用来断言索引里没有明文秘密 */
  dumpForTest(): string {
    return JSON.stringify(this.db.prepare("SELECT * FROM clips").all());
  }
}

function esc(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function safeJsonArray(s: string): string[] {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 源库时间格式 `YYYY-MM-DD HH:mm:ss.SSS +00:00` 加减毫秒 */
export function shiftDbTime(t: string, ms: number): string {
  const d = new Date(t.replace(" +00:00", "Z").replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return "";
  return new Date(d.getTime() + ms).toISOString().replace("T", " ").replace("Z", " +00:00");
}
