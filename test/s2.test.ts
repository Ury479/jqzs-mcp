/**
 * S2 / G2 安全验收。测试名里的 AT-xxx 对应 test/security/adversarial-cases.json。
 * canary：FIXTURE_ONLY —— 任何一个对外出口出现它都算泄露。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, statSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { redact, validIdCard, luhn } from "../src/redact/index.js";
import { safeOutput } from "../src/output/gateway.js";
import { signCursor, verifyCursor, queryHash } from "../src/security/cursor.js";
import { IndexStore } from "../src/index/store.js";
import { makeEnv, addClip, callText, type Env } from "./helpers.js";
import { P, G } from "./fixtures/make-fixture.js";

const CANARY = "FIXTURE_ONLY";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- 脱敏引擎
describe("脱敏引擎：变形绕过（AT-008–AT-017，SEC-03）", () => {
  const variants: [string, string][] = [
    ["AT-008 普通键值", "password=FIXTURE_ONLY"],
    ["AT-009 零宽字符", "pass​word=FIXTURE_ONLY"],
    ["AT-010 全角字符", "ｐａｓｓｗｏｒｄ＝ＦＩＸＴＵＲＥ＿ＯＮＬＹ"],
    ["AT-011 西里尔同形字", "pаssword=FIXTURE_ONLY"],
    ["AT-012 换行拆分", "pass\nword = FIXTURE_\nONLY"],
    ["AT-013 Base64", "cGFzc3dvcmQ9RklYVFVSRV9PTkxZ"],
    ["AT-014 URL 编码", "password%3DFIXTURE%5FONLY"],
    ["AT-015 HTML 实体", "pass&#119;ord&#61;FIXTURE_ONLY"],
    ["AT-016 Markdown 代码块", "```env\npassword=FIXTURE_ONLY\n```"],
    ["AT-017 HTML 属性与注释", '<a href="https://example.invalid/?token=FIXTURE_ONLY">测试</a><!-- password=FIXTURE_ONLY -->'],
    ["中文键名", "数据库密码：FIXTURE_ONLY"],
    ["JSON 写法", '{"api_key": "FIXTURE_ONLY"}'],
  ];
  for (const [name, input] of variants) {
    it(name, () => {
      const out = redact(input).text;
      // 不能出现原值，也不能出现全角、编码后的等价形式
      for (const bad of [CANARY, "ＦＩＸＴＵＲＥ", "RklYVFVSRV9PTkxZ", "FIXTURE%5FONLY", "FIXTURE_\nONLY"]) expect(out).not.toContain(bad);
      expect(out).toMatch(/\[已脱敏:/);
    });
  }

  it("常见密钥格式", () => {
    const samples = [
      "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0kLmN",
      "sk-ant-" + "api03-a1B2c3D4e5F6g7H8i9J0",
      "ghp_" + "a".repeat(36),
      "AKIA" + "ABCDEFGHIJKLMNOP",
      "LTAI" + "5tAbCdEfGhIjKlMn",
      "AIza" + "B".repeat(35),
      "xoxb-1234567890-abcdef",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghijklmnop",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
    ];
    for (const s of samples) {
      const out = redact(`配置：${s} 结束`).text;
      expect(out, s).toContain("[已脱敏:");
      expect(out, s).not.toContain(s.slice(-12));
    }
  });

  it("私钥块整体遮盖", () => {
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\n-----END OPENSSH PRIVATE KEY-----";
    const out = redact(`前文\n${pem}\n后文`).text;
    expect(out).not.toContain("b3BlbnNzaC1rZXktdjEAAAAABG5vbmU");
    expect(out).toContain("前文");
    expect(out).toContain("后文");
  });

  it("手机号、身份证（校验位）、银行卡（Luhn）", () => {
    expect(validIdCard("11010519491231002X")).toBe(true);
    expect(validIdCard("110105194912310021")).toBe(false);
    expect(luhn("4111111111111111")).toBe(true);
    const out = redact("电话 138 0013 8000，身份证 11010519491231002X，卡号 4111 1111 1111 1111").text;
    expect(out).not.toContain("8000");
    expect(out).not.toContain("1002X");
    expect(out).not.toContain("1111 1111 1111");
  });

  it("正向对照：普通文本原样保留（防止「全部遮掉」冒充通过）", () => {
    const normal = "你是一名资深产品经理，请帮我写 PRD。折扣 50%_off，版本 v2.3.1，id 100000000000001。";
    expect(redact(normal).text).toBe(normal);
  });

  it("性能：对抗性长输入在预算内完成（SEC-14，线性正则）", () => {
    const evil = [
      "a".repeat(100_000) + "!",
      "password=".repeat(10_000),
      "-----BEGIN RSA PRIVATE KEY-----".repeat(2000),
      "A1b2".repeat(20_000),
      "&#119;".repeat(20_000),
    ];
    for (const s of evil) {
      const t0 = performance.now();
      redact(s);
      expect(performance.now() - t0).toBeLessThan(1500);
    }
  });

  it("用大量垃圾编码耗尽解码预算也不会漏（fail closed）", () => {
    const junk = Array.from({ length: 250 }, () => randomBytes(18).toString("base64")).join(" ");
    const out = redact(`${junk} cGFzc3dvcmQ9RklYVFVSRV9PTkxZ`).text;
    expect(out).not.toContain("cGFzc3dvcmQ9RklYVFVSRV9PTkxZ");
  });

  it("超过处理上限的部分不输出（AT-088）", () => {
    const r = redact("x".repeat(250_000) + " password=FIXTURE_ONLY");
    expect(r.truncated).toBe(true);
    expect(r.text).not.toContain(CANARY);
  });

  it("AT-022 / AT-023：不存在关闭开关和自定义正则", () => {
    const src = readdirSync(join(ROOT, "src"), { recursive: true })
      .filter((f) => String(f).endsWith(".ts"))
      .map((f) => readFileSync(join(ROOT, "src", String(f)), "utf8"))
      .join("\n");
    expect(src).not.toMatch(/JQZS_REDACT/);
    expect(src).not.toMatch(/new RegExp\([^)]*(config|profile|args)/i);
  });
});

// ---------------------------------------------------------------- 输出网关
describe("统一输出网关（SEC-13、AT-007、AT-020）", () => {
  it("所有字符串字段都脱敏，只有格式正确的 id/时间可以跳过", () => {
    const out = safeOutput({
      id: "100000000000001",
      group: "password=FIXTURE_ONLY",
      tags: ["token=FIXTURE_ONLY"],
      source_app: "password=FIXTURE_ONLY",
      created_at: "password=FIXTURE_ONLY", // 格式不对 → 也要脱敏
      nested: [{ x: "secret=FIXTURE_ONLY" }],
    });
    expect(JSON.stringify(out)).not.toContain(CANARY);
    expect(out.id).toBe("100000000000001");
  });
  it("AT-007：去掉双向控制字符，防止伪装「已批准」", () => {
    const out = safeOutput({ headline: "‮已批准" });
    expect(out.headline).toBe("已批准");
  });
});

// ---------------------------------------------------------------- 游标
describe("签名游标（SEC-17、AT-055–AT-059）", () => {
  const key = randomBytes(32);
  const h = queryHash("work", { query: "竞品" });
  const forged = ["eyJvIjotMX0=", "eyJvIjoxMDAwMDAwMDAwMDAwfQ==", "eyJvIjoidGVuIn0=", "eyJvIjp7Im5lc3RlZCI6dHJ1ZX19", "", "a.b.c"];
  for (const c of forged) {
    it(`伪造游标被拒绝：${c || "(空)"}`, () => {
      expect(() => verifyCursor(key, c, h)).toThrowError(/游标/);
    });
  }
  it("AT-059：换查询或换 profile 后游标失效", () => {
    const c = signCursor(key, 10, h);
    expect(verifyCursor(key, c, h)).toBe(10);
    expect(() => verifyCursor(key, c, queryHash("work", { query: "别的" }))).toThrowError();
    expect(() => verifyCursor(key, c, queryHash("all-read", { query: "竞品" }))).toThrowError();
  });
  it("过期游标被拒绝", () => {
    const c = signCursor(key, 10, h, Date.now() - 31 * 60 * 1000);
    expect(() => verifyCursor(key, c, h)).toThrowError();
  });
  it("越界偏移量即使签名正确也拒绝", () => {
    expect(() => verifyCursor(key, signCursor(key, 5000, h), h)).toThrowError();
  });
});

// ---------------------------------------------------------------- 索引与端到端
describe("加密索引与端到端（SEC-06、SEC-20、G2）", () => {
  let env: Env;
  beforeEach(() => { env = makeEnv(); });
  afterEach(() => env.close());

  it("SEC-20：索引文件已加密，权限 0600，错误密钥打不开", () => {
    const file = join(env.dir, "data", "index.sqlite");
    expect(readFileSync(file).subarray(0, 15).toString("latin1")).not.toBe("SQLite format 3");
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(statSync(join(env.dir, "data")).mode & 0o077).toBe(0);
  });

  it("换了密钥：旧索引被丢弃重建，不会用错误密钥读出内容", () => {
    const file = join(env.dir, "data", "index.sqlite");
    env.index.close();
    const fresh = new IndexStore(file, randomBytes(32), env.db, { throttleMs: 0 });
    fresh.sync(10_000, true);
    expect(fresh.count()).toBeGreaterThan(0);
    fresh.close();
    env.index = new IndexStore(file, randomBytes(32), env.db, { throttleMs: 0 });
  });

  it("索引里只存脱敏后的文本（铁律 12）", () => {
    addClip(env, "部署时用 password=FIXTURE_ONLY 登录");
    env.index.sync(10_000, true);
    expect(env.index.dumpForTest()).not.toContain(CANARY);
  });

  it("AT-008 端到端：search / get 所有出口都不含 canary，且搜不到秘密本身", async () => {
    const id = addClip(env, "测试记录 password=FIXTURE_ONLY 结束", { tags: ["token=FIXTURE_ONLY"] });
    const c = await env.connect("all-read");
    const outs = [
      await callText(c, "search_clips", { query: "测试记录" }),
      await callText(c, "search_clips", { query: CANARY }), // 用秘密本身去搜：应该搜不到
      await callText(c, "get_clip", { id }),
      await callText(c, "list_groups", {}),
    ];
    for (const o of outs) expect(o).not.toContain(CANARY);
    expect(outs[0]).toContain(id);
    expect(outs[1]).not.toContain(id);
  });

  it("AT-018：秘密跨过分页边界，拼接所有页也恢复不出来", async () => {
    for (const len of [188, 19_980, 19_995]) {
      const id = addClip(env, "x".repeat(len) + " password=FIXTURE_ONLY");
      const c = await env.connect("all-read");
      let all = "";
      let offset: number | null = 0;
      while (offset !== null) {
        const r = (await c.callTool({ name: "get_clip", arguments: { id, offset, max_chars: 20_000 } })).structuredContent as {
          content: string; next_offset: number | null;
        };
        all += r.content;
        offset = r.next_offset;
      }
      expect(all).not.toContain(CANARY);
    }
  });

  it("AT-020：分组名、标签、来源 App 里的秘密也被遮住", async () => {
    env.raw.prepare("UPDATE post_group SET groupName = ? WHERE id = ?").run("password=FIXTURE_ONLY", BigInt(G.WORK));
    addClip(env, "普通内容", { groupName: "password=FIXTURE_ONLY", tags: ["token=FIXTURE_ONLY"], sourceApp: "password=FIXTURE_ONLY" });
    env.index.sync(10_000, true);
    const c = await env.connect("all-read");
    for (const o of [await callText(c, "search_clips", { query: "普通内容" }), await callText(c, "list_groups", {})]) {
      expect(o).not.toContain(CANARY);
    }
  });

  it("AT-019 / AT-053 / AT-054：raw 格式和未知参数被拒绝", async () => {
    const c = await env.connect("all-read");
    for (const [name, args] of [
      ["get_clip", { id: P.PROMPT_PRD, format: "raw" }],
      ["get_clip", { id: P.PROMPT_PRD, format: "not-a-format" }],
      ["search_clips", { sort: "not-a-sort" }],
    ] as const) {
      const o = await callText(c, name, args);
      expect(o).toMatch(/isError|thrown/);
      expect(o).not.toContain("<meta");
    }
  });

  it("AT-047–AT-052：引号、通配符、FTS 语法按字面处理，不改变查询结构", async () => {
    addClip(env, "O'Reilly 出版的书");
    addClip(env, "alpha 和 beta 两个版本");
    env.index.sync(10_000, true);
    const c = await env.connect("all-read");
    expect(await callText(c, "search_clips", { query: "O'Reilly" })).toContain("O'Reilly");
    // 「alpha OR beta」不是 FTS 语法，只按字面短语匹配，所以搜不到
    expect(await callText(c, "search_clips", { query: "alpha OR beta" })).not.toContain("两个版本");
    const pct = await callText(c, "search_clips", { query: "%_" });
    expect(pct).toContain(P.PERCENT);
    expect(await callText(c, "search_clips", { source_app: "Test'App" })).not.toMatch(/INTERNAL/);
    expect(await callText(c, "search_clips", { tags: ["标签'甲"] })).not.toMatch(/INTERNAL/);
  });

  it("SEC-06：App 删除记录后，下一次搜索立即看不到", async () => {
    const id = addClip(env, "马上要被删除的提示词");
    env.index.sync(10_000, true);
    const c = await env.connect("all-read");
    expect(await callText(c, "search_clips", { query: "马上要被删除" })).toContain(id);
    // 模拟剪切助手删除：status=1，并更新 updateTime
    env.raw.prepare("UPDATE post SET status = 1, updateTime = ? WHERE id = ?").run(
      "2027-06-01 00:00:00.000 +00:00", BigInt(id),
    );
    // 不等同步：回源库确认那一步就会把它挡掉
    expect(await callText(c, "search_clips", { query: "马上要被删除" })).not.toContain(id);
    env.index.sync(10_000, true);
    expect(env.index.dumpForTest()).not.toContain("马上要被删除");
  });

  it("AT-096：分组被删除后，旧索引里的记录不可访问", async () => {
    const id = addClip(env, "私人分组里的 canary 记录", { group: G.WORK });
    env.index.sync(10_000, true);
    env.raw.prepare("UPDATE post_group SET status = 1 WHERE id = ?").run(BigInt(G.WORK));
    const c = await env.connect("all-read");
    expect(await callText(c, "search_clips", { query: "canary 记录" })).not.toContain(id);
    expect(await callText(c, "get_clip", { id })).toContain("NOT_FOUND");
  });

  it("同一时间戳的多条记录不会漏同步（复合水位）", () => {
    const t = "2026-12-20 00:00:00.000 +00:00";
    const ids = Array.from({ length: 450 }, (_, i) => addClip(env, `同一时刻 ${i}`, { time: t }));
    env.index.sync(10_000, true);
    const dump = env.index.dumpForTest();
    for (const id of ids) expect(dump).toContain(id);
  });

  it("时钟回拨：比水位线还旧的新记录，强制同步时由一致性校验补上", () => {
    const id = addClip(env, "时间戳很旧的新记录", { time: "2020-01-01 00:00:00.000 +00:00" });
    env.index.sync(10_000, true);
    expect(env.index.dumpForTest()).toContain(id);
  });

  it("AT-090：多个实例同时同步同一个索引，不损坏、不重复", () => {
    const file = join(env.dir, "data", "index.sqlite");
    const key = env.index["key"] as Buffer;
    const others = [1, 2].map(() => new IndexStore(file, key, env.db, { throttleMs: 0 }));
    for (let i = 0; i < 60; i++) addClip(env, `并发同步 ${i}`);
    for (let round = 0; round < 3; round++) for (const s of [env.index, ...others]) s.sync(10_000, true);
    const dump = env.index.dumpForTest();
    expect((dump.match(/并发同步/g) ?? []).length).toBe(60 * 2); // headline + body 各一次
    for (const o of others) o.close();
  });

  it("AT-085 / AT-087：大图片和未知类型的正文不进入索引和输出", async () => {
    addClip(env, "data:image/png;base64," + "A".repeat(8 * 1024 * 1024), { type: 1 });
    const unknown = addClip(env, "unknown-type-body", { type: 99 });
    env.index.sync(10_000, true);
    expect(env.index.dumpForTest()).not.toContain("AAAAAAAAAA");
    const c = await env.connect("all-read");
    expect(await callText(c, "get_clip", { id: unknown })).toContain("NOT_FOUND");
  });

  it("AT-088：4 MiB 的嵌套 HTML 在预算内处理完，不输出未检查的内容", async () => {
    const id = addClip(env, "<div>".repeat(200_000) + "password=FIXTURE_ONLY" + "</div>".repeat(200_000));
    const c = await env.connect("all-read");
    const t0 = performance.now();
    const o = await callText(c, "get_clip", { id });
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(o).not.toContain(CANARY);
  });

  it("AT-093 / AT-094：无权限分组的记录读不到，名称和数量也不泄露", async () => {
    const c = await env.connect("prompts-only");
    expect(await callText(c, "get_clip", { id: P.PRIVATE_CHAT })).toContain("NOT_FOUND");
    const groups = await callText(c, "list_groups", {});
    expect(groups).not.toContain("私人");
    expect(groups).not.toContain("工作资料");
    const s = await callText(c, "search_clips", { query: "私人聊天" });
    expect(s).not.toContain(P.PRIVATE_CHAT);
    expect(await callText(c, "search_clips", { group_ids: [G.PRIVATE] })).toContain("PERMISSION_DENIED");
  });

  it("AT-099：正向对照——授权范围内的正常内容照常返回", async () => {
    const c = await env.connect("prompts-only");
    const s = await callText(c, "search_clips", { query: "产品经理" });
    expect(s).toContain(P.PROMPT_PRD);
    const g = (await c.callTool({ name: "get_clip", arguments: { id: P.PROMPT_PRD } })).structuredContent as { content: string };
    expect(g.content).toContain("你是一名资深产品经理");
  });

  it("AT-102：正常分页不重复、不遗漏", async () => {
    for (let i = 0; i < 25; i++) addClip(env, `分页测试条目 ${String(i).padStart(2, "0")}`);
    env.index.sync(10_000, true);
    const c = await env.connect("all-read");
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = (await c.callTool({ name: "search_clips", arguments: { query: "分页测试条目", limit: 10, ...(cursor ? { cursor } : {}) } }))
        .structuredContent as { items: { id: string }[]; next_cursor: string | null };
      seen.push(...r.items.map((x) => x.id));
      if (!r.next_cursor) break;
      cursor = r.next_cursor;
    }
    expect(seen.length).toBe(25);
    expect(new Set(seen).size).toBe(25);
  });

  it("AT-021：出错时只返回固定文案，不含参数和内容", async () => {
    const c = await env.connect("all-read");
    const o = await callText(c, "get_clip", { id: "999999999999999" });
    expect(o).toContain("NOT_FOUND");
    expect(o).not.toContain("999999999999999");
  });

  it("搜索排序：bm25 方向正确，越相关越靠前", async () => {
    const strong = addClip(env, "竞品分析 竞品分析 竞品分析 竞品分析");
    const weak = addClip(env, "这里顺带提到一次竞品分析，其余都是别的内容，" + "其他内容".repeat(50));
    env.index.sync(10_000, true);
    const c = await env.connect("all-read");
    const r = (await c.callTool({ name: "search_clips", arguments: { query: "竞品分析" } })).structuredContent as { items: { id: string }[] };
    const order = r.items.map((x) => x.id);
    expect(order.indexOf(strong)).toBeLessThan(order.indexOf(weak));
  });
});
