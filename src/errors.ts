/**
 * 统一错误：只返回固定错误码 + 固定文案（AGENTS 铁律 14，评审 SEC-13）。
 * 绝不把用户参数、SQL、堆栈或剪贴内容拼进错误信息。
 */
export const ERROR_MESSAGES = {
  NOT_CONFIGURED: "还没有权限配置。请先在终端运行 `npx jqzs-mcp init`。",
  PROFILE_NOT_FOUND: "启动参数里指定的 profile 不存在，请检查客户端配置里的 --profile。",
  CONFIG_INVALID: "权限配置文件格式不正确，请重新运行 `npx jqzs-mcp init`。",
  PERMISSION_DENIED: "当前 profile 没有权限访问这项内容。如需开放，请用户自己修改配置文件。",
  NOT_FOUND: "找不到这条记录，或者它不在当前 profile 的可见范围内。",
  SCHEMA_MISMATCH: "剪切助手的数据库结构和预期不一致（可能是 App 升级了），已停止读取内容。",
  REAL_DB_LOCKED: "脱敏功能尚未完成，当前开发版本禁止连接真实的剪切助手数据库。",
  DB_UNAVAILABLE: "无法打开数据库文件。",
  INVALID_INPUT: "参数不合法。",
  INVALID_CURSOR: "分页游标无效或已过期，请重新搜索。",
  INDEX_UNENCRYPTED: "检索索引的加密自检没有通过，已停止使用索引。",
  KEYCHAIN_UNAVAILABLE: "无法访问 macOS 钥匙串，检索索引不可用。",
  INTERNAL: "服务内部错误。",
} as const;

export type ErrorCode = keyof typeof ERROR_MESSAGES;

export class JqzsError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.code = code;
    this.name = "JqzsError";
  }
}

/** 把任意异常转成可以安全返回给客户端的结构。未知异常一律变成 INTERNAL。 */
export function toSafeError(err: unknown): { code: ErrorCode; message: string } {
  if (err instanceof JqzsError) return { code: err.code, message: err.message };
  return { code: "INTERNAL", message: ERROR_MESSAGES.INTERNAL };
}
