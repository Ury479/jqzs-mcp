/**
 * 密钥管理（评审 SEC-20）
 * - 索引密钥：32 字节随机数，存 macOS 钥匙串（service=jqzs-mcp, account=index-key）
 * - 密钥不经过命令行参数、环境变量或日志
 * - 游标签名密钥由索引密钥派生（HKDF），不单独存储
 */
import { randomBytes, hkdfSync } from "node:crypto";
import { createRequire } from "node:module";
import { JqzsError } from "../errors.js";

export interface KeyProvider {
  indexKey(): Buffer;
}

export class KeychainKeyProvider implements KeyProvider {
  private cached?: Buffer;
  indexKey(): Buffer {
    if (this.cached) return this.cached;
    try {
      // 动态加载，测试环境不需要钥匙串
      const { Entry } = requireKeyring();
      const entry = new Entry("jqzs-mcp", "index-key");
      let hex = entry.getPassword();
      if (!hex || !/^[0-9a-f]{64}$/.test(hex)) {
        hex = randomBytes(32).toString("hex");
        entry.setPassword(hex);
      }
      this.cached = Buffer.from(hex, "hex");
      return this.cached;
    } catch {
      throw new JqzsError("KEYCHAIN_UNAVAILABLE");
    }
  }
}

/** 测试用：固定在内存里的密钥 */
export class StaticKeyProvider implements KeyProvider {
  constructor(private readonly key: Buffer = randomBytes(32)) {}
  indexKey(): Buffer {
    return this.key;
  }
}

export function deriveKey(master: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), `jqzs-mcp:${purpose}`, 32));
}

function requireKeyring(): { Entry: new (service: string, account: string) => { getPassword(): string | null; setPassword(p: string): void } } {
  return createRequire(import.meta.url)("@napi-rs/keyring");
}
