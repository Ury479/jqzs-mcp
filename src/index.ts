#!/usr/bin/env node
/**
 * 入口：解析参数 → 校验数据库路径 → 加载权限配置 → 启动 stdio。
 *
 * 真实库保护闸见 db/paths.ts。
 * - stdout 只给 MCP 协议用；任何日志写 stderr，且不包含剪贴内容
 */
import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SourceDb } from "./db/source.js";
import { resolveDbPath } from "./db/paths.js";
import { Policy, loadConfig, defaultConfigPath } from "./policy.js";
import { toSafeError } from "./errors.js";
import { buildServer } from "./server.js";
import { runInit, runConfigCheck } from "./cli/commands.js";
import { IndexStore } from "./index/store.js";
import { KeychainKeyProvider, deriveKey } from "./security/keys.js";

const VERSION = "0.1.0-dev";

function parseArgs(argv: string[]): { profile?: string } {
  const i = argv.indexOf("--profile");
  return { profile: i >= 0 ? argv[i + 1] : undefined };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "init") return runInit();
  if (argv[0] === "config" && argv[1] === "check") return runConfigCheck();
  const { profile } = parseArgs(argv);
  const testMode = process.env.JQZS_TEST_MODE === "1";
  const configPath = testMode && process.env.JQZS_CONFIG_PATH ? resolve(process.env.JQZS_CONFIG_PATH) : defaultConfigPath();
  const db = new SourceDb(resolveDbPath(process.env));
  const policy = new Policy(loadConfig(configPath), profile);
  // 运行数据目录：测试模式可以用 JQZS_HOME 指到临时目录
  const dataDir = testMode && process.env.JQZS_HOME ? resolve(process.env.JQZS_HOME) : join(homedir(), ".jqzs-mcp");
  const master = new KeychainKeyProvider().indexKey();
  const index = new IndexStore(join(dataDir, "index.sqlite"), deriveKey(master, "index"), db);
  index.sync(30_000, true); // 启动时先把索引追平
  const server = buildServer({ db, policy, index, cursorKey: deriveKey(master, "cursor"), version: VERSION });
  await server.connect(new StdioServerTransport());
  process.stderr.write(`jqzs-mcp ${VERSION} 已启动（profile=${policy.profileName}${testMode ? "，测试模式" : ""}）\n`);
}

main().catch((err) => {
  const e = toSafeError(err);
  process.stderr.write(`jqzs-mcp 启动失败：[${e.code}] ${e.message}\n`);
  process.exit(1);
});
