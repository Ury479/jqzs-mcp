/**
 * 数据库路径解析与真实库保护闸（docs/08 门禁 G1/G2，AGENTS 铁律 1、13，评审 SEC-19）
 * - 脱敏网关完成前（REDACTION_READY=false），禁止连接真实的 ~/.clipboard/db.sqlite
 * - JQZS_DB_PATH 只在 JQZS_TEST_MODE=1 时生效
 */
import { realpathSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { JqzsError } from "../errors.js";

/** S2 完成脱敏网关并通过 G2 门禁后才能改成 true */
export const REDACTION_READY = false;

export function realDbPath(home = homedir()): string {
  return join(home, ".clipboard", "db.sqlite");
}

function same(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

export function resolveDbPath(env: NodeJS.ProcessEnv, home = homedir(), redactionReady = REDACTION_READY): string {
  const testMode = env.JQZS_TEST_MODE === "1";
  const path = testMode && env.JQZS_DB_PATH ? resolve(env.JQZS_DB_PATH) : realDbPath(home);
  if (same(path, realDbPath(home)) && !redactionReady) throw new JqzsError("REAL_DB_LOCKED");
  if (!existsSync(path)) throw new JqzsError("DB_UNAVAILABLE");
  return path;
}
