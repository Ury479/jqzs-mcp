/**
 * 把剪切助手存下来的富文本（HTML）转成 Markdown，并生成标题和摘要。
 * 注意：S1 阶段还没有脱敏；S2 会在这里之前插入统一输出网关（评审 SEC-04：先对全文脱敏，再截取摘要和分页）。
 */
import TurndownService from "turndown";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
// 不保留图片、脚本、样式（防止把 base64 图片或隐藏内容带出去）
turndown.remove(["script", "style", "img", "iframe", "noscript"] as never);

const HTML_HINT = /^\s*(<meta[^>]*>)?\s*<(?:!doctype|html|body|div|p|span|meta|h[1-6]|ul|ol|table|pre|br)\b/i;

/** 单条正文最多处理的字符数（评审 SEC-22：输出上限不等于处理上限，这里先限制处理量） */
export const MAX_PROCESS_CHARS = 200_000;

const MAX_TAGS = 5_000;

function countUpTo(s: string, ch: string, limit: number): number {
  let n = 0;
  for (let i = s.indexOf(ch); i >= 0 && n < limit; i = s.indexOf(ch, i + 1)) n++;
  return n;
}

/** 线性的去标签：先删注释，再把标签换成空格 */
function stripTags(s: string): string {
  return s.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]{0,2000}>/g, " ");
}

export function toMarkdown(raw: string): string {
  const input = raw.length > MAX_PROCESS_CHARS ? raw.slice(0, MAX_PROCESS_CHARS) : raw;
  let md: string;
  // 标签过多的 HTML（例如极深嵌套）解析代价不可控，直接走线性去标签（SEC-22、AT-088）
  const tagCount = HTML_HINT.test(input) ? countUpTo(input, "<", MAX_TAGS + 1) : 0;
  if (tagCount > MAX_TAGS) {
    md = stripTags(input);
  } else if (HTML_HINT.test(input)) {
    try {
      md = turndown.turndown(input);
    } catch {
      // 极深嵌套等异常 HTML：退回到线性的去标签处理，绝不因为一条坏数据卡住整个服务
      md = stripTags(input);
    }
  } else md = input;
  return md.replace(/\u0000/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** 标题：正文第一行非空内容的前 40 个字（post.title 只是类型名，不能用，见 AGENTS 踩坑记录） */
export function headline(md: string): string {
  const first = md.split("\n").map((l) => l.replace(/^[#>*\-\s]+/, "").trim()).find((l) => l.length > 0) ?? "";
  return [...first].slice(0, 40).join("") + ([...first].length > 40 ? "…" : "");
}

/** 摘要：命中关键词时取关键词附近的片段，否则取开头 */
export function snippet(md: string, query?: string, width = 200): string {
  const flat = md.replace(/\s+/g, " ");
  const chars = [...flat];
  let start = 0;
  if (query) {
    const idx = flat.toLowerCase().indexOf(query.toLowerCase());
    if (idx >= 0) start = Math.max(0, [...flat.slice(0, idx)].length - Math.floor(width / 3));
  }
  const out = chars.slice(start, start + width).join("");
  return (start > 0 ? "…" : "") + out + (start + width < chars.length ? "…" : "");
}
