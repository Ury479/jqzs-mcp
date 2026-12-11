/**
 * 检测视图：把原文还原成「攻击者无法用变形绕过」的形式，同时记住每个字符来自原文的哪一段。
 * 在视图上匹配规则，再把命中范围映射回原文去打码（评审 SEC-03）。
 *
 * 处理（全部是单遍、有界的）：
 * - 删除零宽字符、双向控制字符、软连字符等不可见字符
 * - HTML 实体 &#119; &#x77; &amp; → 对应字符
 * - URL 百分号编码 %3D → =（只解码可打印 ASCII）
 * - NFKC 归一化（全角 → 半角）
 * - 常见同形字（西里尔 / 希腊字母）→ 拉丁字母
 */

const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/u;

/** 只收录容易冒充 ASCII 字母的字符，目的是检测，不是排版 */
const CONFUSABLES: Record<string, string> = {
  а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", ѕ: "s", і: "i", ј: "j", ԁ: "d", ԛ: "q", ԝ: "w", ӏ: "l",
  А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", Х: "X", Ѕ: "S", І: "I", Ј: "J",
  α: "a", ο: "o", ρ: "p", ν: "v", τ: "t", ι: "i", κ: "k", ε: "e", υ: "u",
  Α: "A", Β: "B", Ε: "E", Ζ: "Z", Η: "H", Ι: "I", Κ: "K", Μ: "M", Ν: "N", Ο: "O", Ρ: "P", Τ: "T", Υ: "Y", Χ: "X",
};

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", equals: "=", colon: ":", lowbar: "_", period: ".", sol: "/" };

export interface View {
  /** 检测用文本 */
  text: string;
  /** text[i] 对应原文 [start[i], end[i]) */
  start: number[];
  end: number[];
}

/** 构造检测视图。dropWhitespace=true 时连空白也删掉，用来识别「pass\nword = xxx」这类拆分写法。 */
export function buildView(src: string, dropWhitespace = false): View {
  const text: string[] = [];
  const start: number[] = [];
  const end: number[] = [];
  const push = (s: string, a: number, b: number) => {
    // 按 UTF-16 码元记录，保证 text 的下标和 start/end 一一对应（emoji 等代理对也不会错位）
    for (let k = 0; k < s.length; k++) {
      const ch = s[k]!;
      if (dropWhitespace && /\s/.test(ch)) continue;
      text.push(ch);
      start.push(a);
      end.push(b);
    }
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    // HTML 实体
    if (c === "&") {
      const m = /^&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/.exec(src.slice(i, i + 12));
      if (m) {
        const body = m[1]!;
        let decoded: string | undefined;
        if (body[0] === "#") {
          const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
          if (cp > 0 && cp <= 0x10ffff) decoded = String.fromCodePoint(cp);
        } else decoded = NAMED_ENTITIES[body.toLowerCase()];
        if (decoded !== undefined) {
          push(normChar(decoded), i, i + m[0].length);
          i += m[0].length;
          continue;
        }
      }
    }
    // URL 百分号编码（只解可打印 ASCII，避免误伤「50%_off」这类正常文本）
    if (c === "%" && i + 2 < src.length) {
      const hex = src.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        const code = parseInt(hex, 16);
        if (code >= 0x20 && code <= 0x7e) {
          push(String.fromCharCode(code), i, i + 3);
          i += 3;
          continue;
        }
      }
    }
    // 代理对按一个字符处理
    const cp = src.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const len = ch.length;
    if (!INVISIBLE.test(ch)) push(normChar(ch), i, i + len);
    i += len;
  }
  return { text: text.join(""), start, end };
}

function normChar(ch: string): string {
  const conf = CONFUSABLES[ch];
  if (conf) return conf;
  const n = ch.normalize("NFKC");
  return [...n].map((x) => CONFUSABLES[x] ?? x).join("");
}

/** 把视图上的 [a, b) 映射回原文范围 */
export function toSource(view: View, a: number, b: number): [number, number] {
  return [view.start[a]!, view.end[b - 1]!];
}
