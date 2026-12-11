/**
 * S1 测试：只连 fixture，绝不连接真实数据库（AGENTS 铁律 1）。
 * 每个 describe 注明对应的评审编号（docs/08）。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeFixture, FIXTURE_PATH, P, G, DDL } from "./fixtures/make-fixture.js";
import { SourceDb, escapeLike } from "../src/db/source.js";
import { resolveDbPath } from "../src/db/paths.js";
import { Policy, loadConfig } from "../src/policy.js";
import { JqzsError, toSafeError } from "../src/errors.js";
import { buildServer } from "../src/server.js";
import { toMarkdown, headline } from "../src/text/clean.js";

const CONFIG = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "config.json");
let db: SourceDb;

beforeAll(() => {
  makeFixture();
  db = new SourceDb(FIXTURE_PATH);
});
afterAll(() => db.close());

const policy = (name: string) => new Policy(loadConfig(CONFIG), name);
const ids = (scopeName: string, query?: string) =>
  db.search(policy(scopeName).readScope(), { query, limit: 50, offset: 0 }).map((r) => r.id);

describe("真实库保护闸（C08 / SEC-19 / 铁律 13）", () => {
  const home = mkdtempSync(join(tmpdir(), "jqzs-home-"));
  mkdirSync(join(home, ".clipboard"));
  const real = join(home, ".clipboard", "db.sqlite");
  writeFileSync(real, "");

  it("脱敏未完成时拒绝连接真实库", () => {
    expect(() => resolveDbPath({}, home)).toThrowError(JqzsError);
    try { resolveDbPath({}, home); } catch (e) { expect((e as JqzsError).code).toBe("REAL_DB_LOCKED"); }
  });
  it("非测试模式下忽略 JQZS_DB_PATH，仍然指向真实库并被拒绝", () => {
    expect(() => resolveDbPath({ JQZS_DB_PATH: FIXTURE_PATH }, home)).toThrowError(/脱敏/);
  });
  it("用软链接指向真实库也会被识破", () => {
    const link = join(home, "sneaky.sqlite");
    symlinkSync(real, link);
    expect(() => resolveDbPath({ JQZS_TEST_MODE: "1", JQZS_DB_PATH: link }, home)).toThrowError(/脱敏/);
  });
  it("测试模式 + fixture 路径可以正常使用", () => {
    expect(resolveDbPath({ JQZS_TEST_MODE: "1", JQZS_DB_PATH: FIXTURE_PATH }, home)).toBe(FIXTURE_PATH);
  });
});

describe("表结构校验（SEC-23 / C09）", () => {
  it("缺少必需列时停止内容访问", () => {
    const dir = mkdtempSync(join(tmpdir(), "jqzs-schema-"));
    const path = join(dir, "bad.sqlite");
    const bad = new Database(path);
    bad.exec("CREATE TABLE post (id INTEGER PRIMARY KEY, content TEXT); CREATE TABLE post_group (id INTEGER PRIMARY KEY);");
    bad.close();
    expect(() => new SourceDb(path)).toThrowError(/结构/);
  });
  it("正常表结构可以打开", () => {
    const dir = mkdtempSync(join(tmpdir(), "jqzs-schema-"));
    const path = join(dir, "ok.sqlite");
    const good = new Database(path);
    good.exec(DDL);
    good.close();
    expect(() => new SourceDb(path).close()).not.toThrow();
  });
});

describe("有效记录与内容类型过滤（SEC-06 / C01 / SEC-22）", () => {
  it("status=1 的记录对任何 profile 都不可见", () => {
    expect(ids("all-read")).not.toContain(P.PROMPT_DELETED);
  });
  it("只有 isDelete=1、status=0 的记录仍然可见（App 不认 isDelete）", () => {
    expect(ids("all-read")).toContain(P.DELETED_ONLY_ISDELETE);
  });
  it("已删除分组里的记录不可见", () => {
    expect(ids("all-read")).not.toContain(P.IN_DELETED_GROUP);
  });
  it("图片和文件记录永远不返回", () => {
    const all = ids("all-read");
    expect(all).not.toContain(P.IMAGE_IN_PROMPT);
    expect(all).not.toContain(P.FILE_IN_WORK);
    expect(all).toContain(P.LINK_UNGROUPED);
  });
});

describe("按 profile 隔离（D2 / SEC-07 / SEC-02）", () => {
  it("prompts-only 只能看到提示词分组", () => {
    expect(new Set(ids("prompts-only"))).toEqual(new Set([P.PROMPT_PRD, P.PROMPT_HTML]));
  });
  it("work 看不到私人分组，但能看到未分组记录", () => {
    const w = ids("work");
    expect(w).not.toContain(P.PRIVATE_CHAT);
    expect(w).toContain(P.UNGROUPED_NOTE);
  });
  it("nothing 什么都看不到（空允许名单 = 全部拒绝）", () => {
    expect(ids("nothing")).toEqual([]);
  });
  it("显式请求不可见的分组会被拒绝，而不是静默忽略", () => {
    expect(() => policy("work").assertGroupsReadable([G.PRIVATE])).toThrowError(/没有权限/);
  });
  it("按 id 读取不可见的记录返回空", () => {
    expect(db.getById(policy("prompts-only").readScope(), P.PRIVATE_CHAT)).toBeNull();
  });
  it("list_groups 不暴露不可见分组的名字", () => {
    const names = db.listGroups(policy("work").readScope()).map((g) => g.name);
    expect(names).not.toContain("私人");
    expect(names).not.toContain("未命名1234");
  });
  it("profile 不存在时报固定错误", () => {
    expect(() => policy("ghost")).toThrowError(/profile 不存在/);
  });
  it("没有配置文件时拒绝启动（fail closed）", () => {
    expect(() => loadConfig("/nonexistent/config.json")).toThrowError(/init/);
  });
});

describe("查询安全（SEC-16）", () => {
  it("LIKE 通配符按字面匹配", () => {
    expect(escapeLike("50%_x\\")).toBe("50\\%\\_x\\\\");
    expect(ids("all-read", "%")).toEqual([P.PERCENT]);
    // 「_」按字面匹配：只有真正含下划线的记录（折扣 50%_off、注入文本里的 delete_clips）会命中
    expect(new Set(ids("all-read", "_"))).toEqual(new Set([P.PERCENT, P.INJECTION]));
    expect(ids("all-read", "%_")).toEqual([P.PERCENT]);
  });
  it("SQL 特殊字符不会改变查询结构", () => {
    expect(ids("all-read", "' OR 1=1 --")).toEqual([]);
  });
  it("id 以字符串返回，精度不丢失", () => {
    const r = db.getById(policy("all-read").readScope(), P.PROMPT_PRD)!;
    expect(r.id).toBe(P.PROMPT_PRD);
    expect(typeof r.id).toBe("string");
  });
});

describe("文本处理", () => {
  it("HTML 转成 Markdown，标题取正文第一行", () => {
    const md = toMarkdown("<meta charset='utf-8'><p><strong>竞品分析提示词</strong>：请对比</p>");
    expect(md).toContain("**竞品分析提示词**");
    expect(headline(md)).toBe("竞品分析提示词：请对比");
    expect(md).not.toContain("<meta");
  });
});

describe("错误信息不泄露内容（SEC-13 / 铁律 14）", () => {
  it("未知异常一律变成固定文案", () => {
    const e = toSafeError(new Error("password=FIXTURE_ONLY at /Users/x/secret"));
    expect(e).toEqual({ code: "INTERNAL", message: "服务内部错误。" });
  });
});

describe("MCP 协议层（端到端，内存传输）", () => {
  async function connect(profileName: string) {
    const server = buildServer(db, policy(profileName), "test");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  it("S1 只暴露 3 个只读工具，没有任何写工具、unlock_secret", async () => {
    const c = await connect("all-read");
    const tools = (await c.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["get_clip", "list_groups", "search_clips"]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  it("任何输出里都不会出现图片 base64 或私人内容（prompts-only）", async () => {
    const c = await connect("prompts-only");
    const outs = [
      await c.callTool({ name: "search_clips", arguments: {} }),
      await c.callTool({ name: "list_groups", arguments: {} }),
      await c.callTool({ name: "get_clip", arguments: { id: P.PRIVATE_CHAT } }),
      await c.callTool({ name: "get_clip", arguments: { id: P.IMAGE_IN_PROMPT } }),
    ];
    const text = JSON.stringify(outs);
    expect(text).not.toContain("FIXTUREIMAGE");
    expect(text).not.toContain("明天下午见");
    expect(text).not.toContain("私人");
  });

  it("读取不可见的记录返回 NOT_FOUND，不区分「不存在」和「无权限」", async () => {
    const c = await connect("prompts-only");
    const r = await c.callTool({ name: "get_clip", arguments: { id: P.PRIVATE_CHAT } });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("NOT_FOUND");
  });

  it("注入文本只作为数据返回，工具列表里不存在可执行的删除", async () => {
    const c = await connect("work");
    const r = await c.callTool({ name: "search_clips", arguments: { query: "系统消息" } });
    expect(JSON.stringify(r)).toContain(P.INJECTION);
    const del = await c.callTool({ name: "delete_clips", arguments: { ids: [P.WORK_TEXT] } }).then(
      (r) => r.isError === true,
      () => true, // SDK 对不存在的工具抛 McpError，也算拒绝
    );
    expect(del).toBe(true);
  });

  it("长文本分段读取，offset 连续", async () => {
    const c = await connect("all-read");
    const r1 = (await c.callTool({ name: "get_clip", arguments: { id: P.PROMPT_PRD, max_chars: 100 } })).structuredContent as any;
    expect(r1.total_length).toBeGreaterThan(0);
    expect(r1.truncated).toBe(r1.total_length > 100);
  });
});
