/**
 * 命令行子命令：
 *   jqzs-mcp init           交互式生成 ~/.jqzs-mcp/config.json
 *   jqzs-mcp config check   检查分组的新增、改名、删除
 * 这两个命令只在你的终端里运行，输出只给你看，不经过任何 AI。
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { existsSync, mkdirSync, writeFileSync, copyFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { SourceDb } from "../db/source.js";
import { resolveDbPath } from "../db/paths.js";
import { defaultConfigPath, loadConfig } from "../policy.js";
import { buildConfig, checkConfig, clientSnippets, type GroupInfo } from "./config-tools.js";

function pick(input: string, groups: GroupInfo[]): string[] {
  const nums = input.split(/[,，\s]+/).filter(Boolean).map(Number);
  return [...new Set(nums.filter((n) => n >= 1 && n <= groups.length).map((n) => groups[n - 1]!.id))];
}

export async function runInit(): Promise<void> {
  const db = new SourceDb(resolveDbPath(process.env));
  const groups = db.allGroups().filter((g) => !g.deleted);
  const ungrouped = db.ungroupedCount();
  db.close();

  const rl = createInterface({ input: stdin, output: stdout });
  console.log("\n你在剪切助手里的分组（只读取名称和条数，不读内容）：\n");
  groups.forEach((g, i) => console.log(`  [${i + 1}] ${g.name}（${g.count} 条）`));
  console.log(`  —— 未分组的记录：${ungrouped} 条\n`);

  const p = await rl.question("1) 哪些分组是「提示词分组」？它们会变成 AI 客户端里的 / 斜杠命令。\n   输入编号，用逗号分隔（直接回车 = 不设置）：");
  const promptGroups = pick(p, groups);

  const more = await rl.question("\n2) 默认配置 prompts-only 只能读提示词分组。要不要再建一个能读更多内容的配置？(y/N)：");
  let extra: { name: string; excludeGroups: string[]; includeUngrouped: boolean } | undefined;
  if (/^y/i.test(more.trim())) {
    const ex = await rl.question("   这个配置要【排除】哪些分组？（例如私人聊天）输入编号，用逗号分隔：");
    const ug = await rl.question("   是否包含未分组的记录？(y/N)：");
    extra = { name: "work", excludeGroups: pick(ex, groups), includeUngrouped: /^y/i.test(ug.trim()) };
  }

  const config = buildConfig(groups, { promptGroups, extraProfile: extra });
  const path = defaultConfigPath();
  if (existsSync(path)) {
    const ow = await rl.question(`\n${path} 已存在，覆盖吗？旧文件会备份成 config.json.bak (y/N)：`);
    if (!/^y/i.test(ow.trim())) { console.log("已取消，没有修改任何文件。"); rl.close(); return; }
    copyFileSync(path, `${path}.bak`);
  }
  rl.close();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);

  console.log(`\n✅ 已写入 ${path}`);
  console.log(`   提示词分组：${promptGroups.length ? promptGroups.map((id) => config.groups[id]).join("、") : "（未设置）"}`);
  for (const name of Object.keys(config.profiles)) {
    console.log(`\n===== 使用配置「${name}」接入客户端 =====\n${clientSnippets(name)}`);
  }
  console.log("\n提示：新建的分组在「排除名单」模式的配置里默认可见。以后可以运行 `npx jqzs-mcp config check` 检查。");
}

export function runConfigCheck(): void {
  const db = new SourceDb(resolveDbPath(process.env));
  const groups = db.allGroups();
  db.close();
  const r = checkConfig(loadConfig(defaultConfigPath()), groups);
  if (!r.renamed.length && !r.deleted.length && !r.added.length) { console.log("✅ 配置和当前分组一致。"); return; }
  for (const x of r.renamed) console.log(`✏️  分组改名：${x.old} → ${x.now}（权限按 id 生效，不受影响，可以更新备注）`);
  for (const x of r.deleted) console.log(`🗑  分组已删除：${x.name}（配置里的引用会被自动忽略）`);
  for (const x of r.added)
    console.log(`🆕 新分组：${x.name}（${x.visibleIn.length ? `在这些配置里默认可见：${x.visibleIn.join("、")}` : "所有配置里默认不可见"}）`);
}
