/**
 * 权限配置（评审 D2、SEC-02、SEC-07；PRD §4.5；接口文档 §3.5）
 * - 代码里不写死任何分组名（AGENTS 铁律 15）；分组一律按 id
 * - 没有配置文件 → 拒绝一切内容访问（fail closed）
 * - MCP 不提供任何修改配置的工具（铁律 16）
 */
import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { JqzsError } from "./errors.js";
import type { Scope } from "./db/source.js";

const GroupRef = z.string().regex(/^(\d{1,20}|@prompts)$/);

const ProfileSchema = z.object({
  read: z.object({
    mode: z.enum(["allow", "deny"]),
    groups: z.array(GroupRef).max(500),
    includeUngrouped: z.boolean().default(false),
  }),
  write: z.union([
    z.literal(false),
    z.object({
      tools: z.array(z.enum(["move_to_group", "set_tags", "delete_clips"])),
      moveTargets: z.array(GroupRef).default([]),
      approval: z.object({ set_tags: z.boolean().default(true) }).default({ set_tags: true }),
    }),
  ]),
});

export const ConfigSchema = z.object({
  version: z.literal(1),
  groups: z.record(z.string(), z.string()).default({}),
  promptGroups: z.array(z.string().regex(/^\d{1,20}$/)).default([]),
  defaultProfile: z.string(),
  profiles: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), ProfileSchema),
});

export type Config = z.infer<typeof ConfigSchema>;
export type Profile = z.infer<typeof ProfileSchema>;

export function defaultConfigPath(): string {
  return join(homedir(), ".jqzs-mcp", "config.json");
}

export function loadConfig(path: string): Config {
  if (!existsSync(path)) throw new JqzsError("NOT_CONFIGURED");
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new JqzsError("CONFIG_INVALID");
    return ConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    if (e instanceof JqzsError) throw e;
    throw new JqzsError("CONFIG_INVALID");
  }
}

export class Policy {
  readonly profileName: string;
  private readonly profile: Profile;
  private readonly promptGroups: string[];

  constructor(config: Config, profileName?: string) {
    const name = profileName ?? config.defaultProfile;
    const p = config.profiles[name];
    if (!p) throw new JqzsError("PROFILE_NOT_FOUND");
    this.profileName = name;
    this.profile = p;
    this.promptGroups = config.promptGroups;
  }

  private expand(refs: string[]): string[] {
    return [...new Set(refs.flatMap((r) => (r === "@prompts" ? this.promptGroups : [r])))];
  }

  /** 当前 profile 的可见范围，交给 source 层生成 SQL 条件 */
  readScope(): Scope {
    const { mode, groups, includeUngrouped } = this.profile.read;
    const ids = this.expand(groups);
    return mode === "allow"
      ? { allowGroupIds: ids, denyGroupIds: [], includeUngrouped }
      : { allowGroupIds: null, denyGroupIds: ids, includeUngrouped };
  }

  /** 调用方传入的分组过滤必须是可见范围的子集，否则直接拒绝（不静默忽略） */
  assertGroupsReadable(groupIds: string[]): void {
    const s = this.readScope();
    for (const g of groupIds) {
      const ok = s.allowGroupIds !== null ? s.allowGroupIds.includes(g) : !s.denyGroupIds.includes(g);
      if (!ok) throw new JqzsError("PERMISSION_DENIED");
    }
  }

  /** 提示词分组中当前 profile 能读到的部分（S4 阶段用于 MCP Prompts） */
  readablePromptGroups(): string[] {
    const s = this.readScope();
    return this.promptGroups.filter((g) =>
      s.allowGroupIds !== null ? s.allowGroupIds.includes(g) : !s.denyGroupIds.includes(g),
    );
  }

  canWrite(): boolean {
    return this.profile.write !== false;
  }
}
