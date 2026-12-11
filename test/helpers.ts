/** 测试辅助：每个用例用独立的临时 fixture 库、临时索引和固定的内存密钥，绝不碰真实数据。 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeFixture } from "./fixtures/make-fixture.js";
import { SourceDb } from "../src/db/source.js";
import { Policy, loadConfig } from "../src/policy.js";
import { IndexStore } from "../src/index/store.js";
import { deriveKey } from "../src/security/keys.js";
import { buildServer } from "../src/server.js";

export const CONFIG = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "config.json");

export interface Env {
  dir: string;
  dbPath: string;
  db: SourceDb;
  master: Buffer;
  /** 直接写 fixture 库（模拟剪切助手 App 的写入） */
  raw: Database.Database;
  index: IndexStore;
  policy: (name: string) => Policy;
  connect: (profile: string) => Promise<Client>;
  close: () => void;
}

export function makeEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), "jqzs-env-"));
  const dbPath = makeFixture(join(dir, "source.sqlite"));
  const raw = new Database(dbPath);
  const db = new SourceDb(dbPath);
  const master = randomBytes(32);
  const index = new IndexStore(join(dir, "data", "index.sqlite"), deriveKey(master, "index"), db, { throttleMs: 0 });
  index.sync(10_000, true);
  const policy = (name: string) => new Policy(loadConfig(CONFIG), name);
  const connect = async (profile: string) => {
    const server = buildServer({ db, policy: policy(profile), index, cursorKey: deriveKey(master, "cursor"), version: "test" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  };
  return {
    dir, dbPath, db, master, raw, index, policy, connect,
    close: () => { index.close(); db.close(); raw.close(); },
  };
}

let seq = 900;
/** 往 fixture 库插一条记录（模拟用户复制了一段内容），返回 id */
export function addClip(
  env: Env,
  content: string,
  opts: { group?: string | null; groupName?: string; type?: number; status?: number; tags?: string[]; sourceApp?: string; time?: string } = {},
): string {
  const id = `100000000000${String(seq++).padStart(3, "0")}`;
  // 默认时间晚于 fixture 里所有记录，并且单调递增（模拟 App 正常写入）
  const t = opts.time ?? new Date(Date.UTC(2027, 0, 1) + seq * 1000).toISOString().replace("T", " ").replace("Z", " +00:00");
  const type = opts.type ?? 0;
  env.raw
    .prepare(
      `INSERT INTO post (id, title, content, contentType, sourceApp, tags, status, groupId, groupName, editTime, isDelete, createTime, updateTime)
       VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    )
    .run(
      BigInt(id), "文本", content, type,
      JSON.stringify({ name: opts.sourceApp ?? "ChatGPT", icon: "https://example.invalid/i.png", platform: "mac" }),
      JSON.stringify(opts.tags ?? []), opts.status ?? 0,
      opts.group === undefined ? BigInt("100000000000102") : opts.group === null ? null : BigInt(opts.group),
      opts.groupName ?? "工作资料", t, t, t,
    );
  return id;
}

/** 调用工具并把整个返回（包括 structuredContent）序列化成字符串，便于做「零泄露」断言 */
export async function callText(c: Client, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    return JSON.stringify(await c.callTool({ name, arguments: args }));
  } catch (e) {
    return JSON.stringify({ thrown: String(e) });
  }
}
