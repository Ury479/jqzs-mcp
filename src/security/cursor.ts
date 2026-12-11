/**
 * 带签名的分页游标（评审 SEC-17；用例 AT-055–059、AT-102）
 * 游标 = base64url(JSON{o, h, e}) + "." + HMAC
 * - o：偏移量（0–1000）
 * - h：查询条件 + profile 的摘要，换查询或换 profile 就失效
 * - e：过期时间（30 分钟）
 * 任何不合法、被篡改、过期、跨查询的游标一律拒绝，不触发查询。
 */
import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { JqzsError } from "../errors.js";

export const MAX_OFFSET = 1000;
const TTL_MS = 30 * 60 * 1000;

export function queryHash(profile: string, params: Record<string, unknown>): string {
  const canonical = JSON.stringify([profile, Object.keys(params).sort().map((k) => [k, params[k] ?? null])]);
  return createHash("sha256").update(canonical).digest("base64url").slice(0, 22);
}

export function signCursor(key: Buffer, offset: number, h: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ o: offset, h, e: now + TTL_MS })).toString("base64url");
  const mac = createHmac("sha256", key).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyCursor(key: Buffer, cursor: string, h: string, now = Date.now()): number {
  const fail = () => new JqzsError("INVALID_CURSOR");
  if (typeof cursor !== "string" || cursor.length > 400) throw fail();
  const parts = cursor.split(".");
  if (parts.length !== 2) throw fail();
  const [body, mac] = parts as [string, string];
  const expect = createHmac("sha256", key).update(body).digest();
  let got: Buffer;
  try {
    got = Buffer.from(mac, "base64url");
  } catch {
    throw fail();
  }
  if (got.length !== expect.length || !timingSafeEqual(got, expect)) throw fail();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw fail();
  }
  const o = (v as { o?: unknown }).o;
  if (
    typeof v !== "object" || v === null ||
    typeof o !== "number" || !Number.isInteger(o) || o < 0 || o > MAX_OFFSET ||
    (v as { h?: unknown }).h !== h ||
    typeof (v as { e?: unknown }).e !== "number" || ((v as { e: number }).e) < now
  ) throw fail();
  return o;
}
