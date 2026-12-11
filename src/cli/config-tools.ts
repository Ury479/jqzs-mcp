/**
 * init 向导和 config check 的核心逻辑（纯函数，方便测试）。
 * 只处理分组的 id、名称和条数，不接触任何剪贴内容。
 */
import type { Config } from "../policy.js";

export interface GroupInfo { id: string; name: string; count: number; deleted: boolean }

export interface InitAnswers {
  /** 提示词分组 id */
  promptGroups: string[];
  /** 是否额外建立一个「读更多内容」的配置 */
  extraProfile?: { name: string; excludeGroups: string[]; includeUngrouped: boolean };
}

export const PINNED_VERSION = "0.1.0";

export function buildConfig(groups: GroupInfo[], a: InitAnswers): Config {
  const live = groups.filter((g) => !g.deleted);
  const known = new Set(live.map((g) => g.id));
  for (const id of [...a.promptGroups, ...(a.extraProfile?.excludeGroups ?? [])]) {
    if (!known.has(id)) throw new Error(`分组 ${id} 不存在或已删除`);
  }
  const config: Config = {
    version: 1,
    groups: Object.fromEntries(live.map((g) => [g.id, g.name])),
    promptGroups: a.promptGroups,
    defaultProfile: "prompts-only",
    profiles: {
      "prompts-only": { read: { mode: "allow", groups: ["@prompts"], includeUngrouped: false }, write: false },
    },
  };
  if (a.extraProfile) {
    config.profiles[a.extraProfile.name] = {
      read: { mode: "deny", groups: a.extraProfile.excludeGroups, includeUngrouped: a.extraProfile.includeUngrouped },
      write: false,
    };
  }
  return config;
}

export interface CheckReport {
  renamed: { id: string; old: string; now: string }[];
  deleted: { id: string; name: string }[];
  added: { id: string; name: string; visibleIn: string[] }[];
}

/** 比较配置和当前分组：改名、被删除、新增（以及新分组在哪些配置里默认可见） */
export function checkConfig(config: Config, groups: GroupInfo[]): CheckReport {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const report: CheckReport = { renamed: [], deleted: [], added: [] };
  for (const [id, name] of Object.entries(config.groups)) {
    const g = byId.get(id);
    if (!g || g.deleted) report.deleted.push({ id, name });
    else if (g.name !== name) report.renamed.push({ id, old: name, now: g.name });
  }
  for (const g of groups) {
    if (g.deleted || id(config, g.id)) continue;
    const visibleIn = Object.entries(config.profiles)
      .filter(([, p]) => p.read.mode === "deny" && !p.read.groups.includes(g.id))
      .map(([n]) => n);
    report.added.push({ id: g.id, name: g.name, visibleIn });
  }
  return report;
}

function id(config: Config, gid: string): boolean {
  return gid in config.groups;
}

/** 给每个客户端生成可以直接复制的配置片段（固定版本号，评审 SEC-11） */
export function clientSnippets(profile: string): string {
  const pkg = `jqzs-mcp@${PINNED_VERSION}`;
  return [
    `【Claude 桌面版】编辑 ~/Library/Application Support/Claude/claude_desktop_config.json：`,
    JSON.stringify({ mcpServers: { jqzs: { command: "npx", args: ["-y", pkg, "--profile", profile] } } }, null, 2),
    ``,
    `【Claude Code】claude mcp add jqzs -- npx -y ${pkg} --profile ${profile}`,
    `【Codex / ChatGPT 桌面端】codex mcp add jqzs -- npx -y ${pkg} --profile ${profile}`,
    `【Cursor】编辑 ~/.cursor/mcp.json，内容同 Claude 桌面版`,
    `【Hermes 等其他客户端】新增 stdio 服务器：命令 npx，参数 -y ${pkg} --profile ${profile}`,
  ].join("\n");
}
