/** init 向导与 config check（PRD §4.5，评审 D2） */
import { describe, it, expect } from "vitest";
import { buildConfig, checkConfig, clientSnippets, PINNED_VERSION, type GroupInfo } from "../src/cli/config-tools.js";
import { ConfigSchema, Policy } from "../src/policy.js";

const groups: GroupInfo[] = [
  { id: "101", name: "我的提示词", count: 10, deleted: false },
  { id: "102", name: "工作", count: 5, deleted: false },
  { id: "103", name: "家人聊天", count: 7, deleted: false },
  { id: "104", name: "未命名9999", count: 0, deleted: true },
];

describe("init 生成的配置", () => {
  it("默认只读提示词分组、不能写；结构通过 schema 校验", () => {
    const c = buildConfig(groups, { promptGroups: ["101"] });
    expect(ConfigSchema.parse(c)).toBeTruthy();
    expect(c.defaultProfile).toBe("prompts-only");
    const p = new Policy(c);
    expect(p.readScope()).toEqual({ allowGroupIds: ["101"], denyGroupIds: [], includeUngrouped: false });
    expect(p.canWrite()).toBe(false);
  });
  it("不依赖分组名：任意命名的分组都能当提示词分组", () => {
    const c = buildConfig(groups, { promptGroups: ["102"] });
    expect(new Policy(c).readScope().allowGroupIds).toEqual(["102"]);
  });
  it("一个提示词分组都不选时，默认配置什么都看不到（而不是看到全部）", () => {
    const c = buildConfig(groups, { promptGroups: [] });
    expect(new Policy(c).readScope().allowGroupIds).toEqual([]);
  });
  it("额外配置用排除名单", () => {
    const c = buildConfig(groups, { promptGroups: ["101"], extraProfile: { name: "work", excludeGroups: ["103"], includeUngrouped: true } });
    expect(new Policy(c, "work").readScope()).toEqual({ allowGroupIds: null, denyGroupIds: ["103"], includeUngrouped: true });
  });
  it("引用已删除或不存在的分组会报错", () => {
    expect(() => buildConfig(groups, { promptGroups: ["104"] })).toThrowError();
    expect(() => buildConfig(groups, { promptGroups: ["999"] })).toThrowError();
  });
  it("客户端配置片段固定版本号（SEC-11）", () => {
    const s = clientSnippets("prompts-only");
    expect(s).toContain(`jqzs-mcp@${PINNED_VERSION}`);
    expect(s).toContain("--profile");
  });
});

describe("config check", () => {
  const config = buildConfig(groups, { promptGroups: ["101"], extraProfile: { name: "work", excludeGroups: ["103"], includeUngrouped: false } });
  it("识别改名、删除和新增，并说明新分组在哪些配置里默认可见", () => {
    const now: GroupInfo[] = [
      { id: "101", name: "提示词库", count: 10, deleted: false },
      { id: "102", name: "工作", count: 5, deleted: true },
      { id: "103", name: "家人聊天", count: 7, deleted: false },
      { id: "105", name: "新分组", count: 1, deleted: false },
    ];
    const r = checkConfig(config, now);
    expect(r.renamed).toEqual([{ id: "101", old: "我的提示词", now: "提示词库" }]);
    expect(r.deleted.map((x) => x.id)).toEqual(["102"]);
    expect(r.added).toEqual([{ id: "105", name: "新分组", visibleIn: ["work"] }]);
  });
});
