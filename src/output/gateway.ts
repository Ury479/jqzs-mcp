/**
 * 统一输出网关（评审 SEC-13、C08；AGENTS 铁律 11）
 * 所有返回给 AI 的数据都必须经过这里：递归遍历，每个字符串都过脱敏。
 * 只有「格式固定、不可能含秘密」的字段可以跳过，而且会按格式校验，不符合格式同样走脱敏。
 */
import { redactText } from "../redact/index.js";

/** 可跳过脱敏的字段及其必须满足的格式 */
const SAFE_FIELDS: Record<string, RegExp> = {
  id: /^\d{1,20}$/,
  group_id: /^(\d{1,20}|ungrouped)$/,
  type: /^(text|link)$/,
  created_at: /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/,
  updated_at: /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/,
  next_cursor: /^[A-Za-z0-9_-]{10,400}$/,
  profile: /^[A-Za-z0-9_-]{1,32}$/,
  code: /^[A-Z_]{2,40}$/,
};

/** 双向控制字符和零宽字符：可以把「已拒绝」伪装成「已批准」，一律去掉（AT-007） */
const DISPLAY_CONTROLS = /[​-‏‪-‮⁠-⁩﻿]/g;

function cleanString(s: string, key: string | undefined): string {
  const rule = key ? SAFE_FIELDS[key] : undefined;
  if (rule && rule.test(s)) return s;
  return redactText(s).replace(DISPLAY_CONTROLS, "");
}

export function safeOutput<T>(value: T, key?: string, depth = 0): T {
  if (depth > 20) return null as T; // 防止异常深的结构
  if (typeof value === "string") return cleanString(value, key) as T;
  if (Array.isArray(value)) return value.map((v) => safeOutput(v, key, depth + 1)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = safeOutput(v, k, depth + 1);
    return out as T;
  }
  return value;
}
