/**
 * 脱敏引擎（评审 SEC-03、SEC-04、SEC-14）
 *
 * 原则：
 * - 宁可多遮，不可漏遮。识别不了、处理超预算的内容整段屏蔽（fail closed）
 * - 所有正则都是线性的：没有嵌套量词、没有可回溯的交替重复；另有性能测试兜底
 * - V1 不提供关闭开关，也不支持用户自定义正则
 * - 只做「有界」解码：HTML 实体、URL 编码在视图里解一次；Base64 只解一层，不递归
 */
import { buildView, toSource, type View } from "./view.js";

export type SecretKind =
  | "private_key" | "jwt" | "api_key" | "bearer" | "password" | "phone" | "id_card" | "bank_card" | "encoded_secret" | "unchecked";

interface Hit { start: number; end: number; kind: SecretKind }

/** 单次脱敏处理的最大字符数；超出部分不输出（SEC-22、AT-088） */
export const MAX_REDACT_CHARS = 200_000;

// ---------- 规则 ----------

/** 在普通视图上匹配的规则（g 标志；全部线性） */
const TOKEN_RULES: { kind: SecretKind; re: RegExp }[] = [
  { kind: "jwt", re: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: "api_key", re: /sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g }, // OpenAI / Anthropic
  { kind: "api_key", re: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g }, // GitHub
  { kind: "api_key", re: /github_pat_[A-Za-z0-9_]{40,}/g },
  { kind: "api_key", re: /(?:AKIA|ASIA)[0-9A-Z]{16}/g }, // AWS
  { kind: "api_key", re: /LTAI[0-9A-Za-z]{12,30}/g }, // 阿里云
  { kind: "api_key", re: /AIza[0-9A-Za-z_-]{35}/g }, // Google
  { kind: "api_key", re: /xox[abprs]-[0-9A-Za-z-]{10,}/g }, // Slack
  { kind: "api_key", re: /(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/g }, // Stripe
  { kind: "bearer", re: /[Bb]earer[ \t]+[A-Za-z0-9._~+/=-]{16,}/g },
  { kind: "phone", re: /(?<![0-9])1[3-9][0-9][ -]?[0-9]{4}[ -]?[0-9]{4}(?![0-9])/g },
];

/** 键值对：在「去掉空白」的视图上匹配，专门对付 pass\nword = xxx 这类拆分。只遮值，保留键名方便阅读 */
const KV_KEYS =
  "password|passwd|passphrase|pwd|pass|secret|token|apikey|api_key|api-key|accesskey|access_key|access-key|secretkey|secret_key|privatekey|private_key|clientsecret|client_secret|authorization|auth|密码|口令|密钥|令牌|秘钥";
const KV_RE = new RegExp(`(?:${KV_KEYS})["']?[:=：＝]["']?([\\x21-\\x7e]{3,256})`, "gi");
const KV_VALUE_STOP = /["'<>,;)\]}`]/;

const ID_CARD_RE = /(?<![0-9])[1-9][0-9]{16}[0-9Xx](?![0-9])/g;
const BANK_CARD_RE = /(?<![0-9])[0-9]{4}(?:[ -]?[0-9]{4}){2,3}(?:[ -]?[0-9]{1,3})?(?![0-9])/g;
const B64_RE = /[A-Za-z0-9+/_-]{16,}={0,2}/g;
const PEM_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;

// ---------- 校验位 ----------

export function validIdCard(s: string): boolean {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const map = "10X98765432";
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * w[i]!;
  return map[sum % 11] === s[17]!.toUpperCase();
}

export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return digits.length >= 16 && digits.length <= 19 && sum % 10 === 0;
}

// ---------- 检测 ----------

function scanView(view: View, hits: Hit[]): void {
  const t = view.text;
  for (const { kind, re } of TOKEN_RULES) {
    re.lastIndex = 0;
    for (let m = re.exec(t); m; m = re.exec(t)) {
      const [a, b] = toSource(view, m.index, m.index + m[0].length);
      hits.push({ start: a, end: b, kind });
    }
  }
  ID_CARD_RE.lastIndex = 0;
  for (let m = ID_CARD_RE.exec(t); m; m = ID_CARD_RE.exec(t)) {
    if (validIdCard(m[0])) { const [a, b] = toSource(view, m.index, m.index + m[0].length); hits.push({ start: a, end: b, kind: "id_card" }); }
  }
  BANK_CARD_RE.lastIndex = 0;
  for (let m = BANK_CARD_RE.exec(t); m; m = BANK_CARD_RE.exec(t)) {
    if (luhn(m[0].replace(/[ -]/g, ""))) { const [a, b] = toSource(view, m.index, m.index + m[0].length); hits.push({ start: a, end: b, kind: "bank_card" }); }
  }
  // PEM 私钥：先找开头，再在有限范围内找结尾（避免回溯）；找不到结尾就遮到开头后 8000 字
  PEM_BEGIN.lastIndex = 0;
  for (let m = PEM_BEGIN.exec(t); m; m = PEM_BEGIN.exec(t)) {
    const endIdx = t.indexOf("PRIVATE KEY-----", m.index + m[0].length);
    const stop = endIdx >= 0 && endIdx - m.index < 8000 ? t.indexOf("-----", endIdx) + 5 : Math.min(t.length, m.index + 8000);
    const [a, b] = toSource(view, m.index, Math.max(stop, m.index + m[0].length));
    hits.push({ start: a, end: b, kind: "private_key" });
  }
}

function scanKeyValue(view: View, hits: Hit[]): void {
  const t = view.text;
  KV_RE.lastIndex = 0;
  for (let m = KV_RE.exec(t); m; m = KV_RE.exec(t)) {
    let value = m[1]!;
    const stop = value.search(KV_VALUE_STOP);
    if (stop >= 0) value = value.slice(0, stop);
    if (value.length < 3) continue;
    const vStart = m.index + m[0].length - m[1]!.length;
    const [a, b] = toSource(view, vStart, vStart + value.length);
    hits.push({ start: a, end: b, kind: "password" });
  }
}

/** 检测一段文本（不含 Base64 解码）。返回原文上的命中范围 */
function detectPlain(src: string): Hit[] {
  const hits: Hit[] = [];
  scanView(buildView(src, false), hits);
  scanKeyValue(buildView(src, true), hits);
  return hits;
}

/** Base64 只解一层：解出来是可打印文本且含秘密，就把整段编码遮掉（AT-013） */
function detectEncoded(src: string, hits: Hit[]): void {
  B64_RE.lastIndex = 0;
  let budget = 200; // 最多尝试解码 200 段
  for (let m = B64_RE.exec(src); m; m = B64_RE.exec(src)) {
    const tok = m[0];
    // 超出解码预算或单段过长：检查不了就直接遮掉（fail closed），防止用大量垃圾编码耗尽预算
    if (budget-- <= 0 || tok.length > 4096) {
      if (looksEncoded(tok)) hits.push({ start: m.index, end: m.index + tok.length, kind: "unchecked" });
      continue;
    }
    let decoded: string;
    try {
      decoded = Buffer.from(tok.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    } catch {
      continue;
    }
    if (!decoded || /[\u0000-\u0008\u000e-\u001f�]/.test(decoded)) continue; // 不是文本
    if (detectPlain(decoded).length > 0) hits.push({ start: m.index, end: m.index + tok.length, kind: "encoded_secret" });
  }
}

/** 粗判一段字符串像不像编码数据（同时含大小写和数字），避免把长单词也遮掉 */
function looksEncoded(tok: string): boolean {
  return /[a-z]/.test(tok) && /[A-Z]/.test(tok) && /[0-9]/.test(tok);
}

function mergeHits(hits: Hit[]): Hit[] {
  const sorted = [...hits].sort((x, y) => x.start - y.start || y.end - x.end);
  const out: Hit[] = [];
  for (const h of sorted) {
    const last = out[out.length - 1];
    if (last && h.start <= last.end) {
      if (h.end > last.end) last.end = h.end;
    } else out.push({ ...h });
  }
  return out;
}

export interface RedactResult {
  text: string;
  count: number;
  kinds: SecretKind[];
  /** 输入超过处理上限，超出部分已丢弃 */
  truncated: boolean;
}

/**
 * 对一段文本脱敏。任何异常都 fail closed：返回整段屏蔽，绝不返回原文。
 */
export function redact(input: string): RedactResult {
  try {
    const truncated = input.length > MAX_REDACT_CHARS;
    const src = truncated ? input.slice(0, MAX_REDACT_CHARS) : input;
    const raw = detectPlain(src);
    detectEncoded(src, raw);
    const hits = mergeHits(raw);
    if (hits.length === 0) return { text: src, count: 0, kinds: [], truncated };
    let out = "";
    let pos = 0;
    hits.forEach((h, i) => {
      out += src.slice(pos, h.start) + `[已脱敏:${h.kind}#${i + 1}]`;
      pos = h.end;
    });
    out += src.slice(pos);
    return { text: out, count: hits.length, kinds: [...new Set(hits.map((h) => h.kind))], truncated };
  } catch {
    return { text: "[已脱敏:unchecked#1]", count: 1, kinds: ["unchecked"], truncated: false };
  }
}

/** 只要文本 */
export function redactText(input: string): string {
  return redact(input).text;
}
