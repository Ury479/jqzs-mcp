# jqzs-mcp · 剪切助手 MCP Server

<p align="center"><img src="assets/banner.svg" alt="jqzs-mcp：让 AI 检索剪贴历史与提示词，敏感信息先脱敏" width="100%"></p>

> 让 Claude、ChatGPT、Cursor、Hermes 等 AI 在对话框里直接检索和使用你在「剪切助手」里保存的剪贴历史和提示词。敏感信息会先脱敏，再交给 AI。

![status](https://img.shields.io/badge/status-开发中-orange) ![platform](https://img.shields.io/badge/platform-macOS-lightgrey) ![license](https://img.shields.io/badge/license-MIT-blue)

> [!IMPORTANT]
> 这是一个**非官方**的社区项目，基于程序员鱼皮团队出品的 Mac 剪贴板工具「剪切助手」开发，和官方（上海鱼鸢网络技术有限公司）**没有任何关系**。
> 它直接读写剪切助手的本地数据库，剪切助手升级后可能暂时不可用。

---

## 它解决什么问题？

<img src="assets/workflow.svg" alt="以前要 5 步，现在说一句话" width="100%">

| 以前 | 用了 jqzs-mcp 之后 |
|---|---|
| 想用一条以前写好的提示词：⌘E 呼出剪切助手 → 翻找 → 复制 → 切回 AI → 粘贴 | 在 AI 对话框里说一句「用我那条写 PRD 的提示词」，AI 自己找到并套用 |
| AI 不知道你昨天在别处复制过什么 | 「把我上周在 Chrome 里复制的竞品资料整理一下」，AI 直接去剪贴历史里找 |
| 剪贴历史越积越多，没时间整理 | 「把最近复制的提示词都归到『AI提示词』分组，再打上 #PRD 标签」 |
| 担心把密码、API Key 一起发给 AI | 发出去之前自动识别并打码，被识别出的敏感原文不会发给 AI |

## 功能一览

| 功能 | 说明 | 状态 |
|---|---|---|
| 🔍 **检索** | 按关键词、分组、来源 App、时间搜索；支持中文全文检索 | 🚧 V1 |
| 📄 **读取全文** | 网页复制下来的 HTML 自动转成干净的 Markdown | 🚧 V1 |
| ⚡ **提示词斜杠命令** | 指定分组里的每条提示词，在 Claude、Cursor 里输入 `/` 就能直接调出 | 🚧 V1 |
| 🗂 **整理** | 移动分组、打标签、删除 | 🚧 V1 |
| 🛡 **脱敏** | 自动识别 API Key、密码、Token、手机号、身份证号、银行卡号等，发给 AI 之前替换成 `[已脱敏:类型]` | 🚧 V1 |
| 🔐 **加密** | MCP 自己的本地索引加密存储，密钥放在 macOS 钥匙串里；HTTP 模式必须带访问令牌 | 🚧 V1 |
| ↩️ **可撤销** | 每次写操作都有编号，可以撤销（如果记录在此期间又被改过，会提示冲突，不会强行覆盖） | 🚧 V1 |

## 它是怎么工作的

<img src="assets/architecture.svg" alt="架构：AI 客户端 → jqzs-mcp（脱敏、加密索引、确认、日志）→ 剪切助手数据库，全部在本机" width="100%">

## 🛡 隐私与安全

**你的剪贴历史只在你的电脑上处理。** jqzs-mcp 不联网、不上传数据，也不收集任何统计信息。

不过要注意：AI 回答你时，它读到的内容会发给你所用的 AI 服务（Anthropic、OpenAI 等）。所以我们在**发出去之前**做了几道保护：

1. **脱敏（默认开启）**：识别到的敏感片段会被替换掉，例如：

   <img src="assets/redaction.svg" alt="脱敏前后对比" width="100%">

   ```
   原文：OPENAI_API_KEY=sk-proj-Ab3dEf...xyz
   AI 看到的：OPENAI_API_KEY=[已脱敏:api_key]
   ```
   需要原文时，AI 必须调用 `unlock_secret` 并说明理由，**由你亲自确认后**才会返回。
2. **加密**：jqzs-mcp 为了加快搜索，会在 `~/.jqzs-mcp/` 建一份索引。这份索引只保存**脱敏后**的文本，并用 macOS 钥匙串里的密钥加密。剪切助手自己的数据库不会被加密，也不会被改动结构。
3. **写操作保护**：

   <img src="assets/write-safety.svg" alt="删除流程：请求 → 预览 → 你确认 → 备份后软删除 → 可撤销" width="100%">

   - 删除前先给你看预览，你确认后才执行
   - 删除是「软删除」，效果和你在剪切助手里点删除一样，可以撤销
   - 每次写入前都会备份被改动的字段，写入后都会记日志
   - 一次最多操作 50 条记录
   - 剪切助手正在写数据库时，jqzs-mcp 会等待，不会强行写入
4. **最小暴露**：图片和文件类记录永远不会发给 AI；搜索结果默认只返回摘要，需要时再读全文。

## 支持的 AI 客户端

| 客户端 | 支持情况 |
|---|---|
| Claude 桌面版 / Claude Code | ✅ |
| Cursor / Trae / VS Code | ✅ |
| ChatGPT 桌面端 / Codex CLI | ✅ |
| Hermes / OpenClaw 等本地 Agent | ✅ |
| Gemini 桌面端 | ❓ 待验证 |
| ChatGPT 网页版、Grok Bot 等运行在云端的客户端 | ❌ 不支持（这些客户端连不到你电脑上的服务，本项目只做本地版） |

> 原则：只要客户端支持 **MCP 协议**并能连接本地服务器，就能用。

## 快速开始

### 1. 前提条件
- macOS，已安装并至少打开过一次剪切助手（数据在 `~/.clipboard/db.sqlite`）
- Node.js ≥ 20（终端里运行 `node -v` 检查）
- 剪切助手**不要登录云同步账号**（已知 App 自身的问题：登录后本地写入会被跳过）

### 2. 首次配置：选好 AI 能看哪些分组
每个人在剪切助手里的分组都不一样，所以第一次使用前运行：
```bash
npx jqzs-mcp init
```
它会列出你现有的分组（只读名称和条数，不读内容），问你：
- 哪些分组是**提示词分组**（会变成 `/` 斜杠命令）
- 每个 AI 客户端能看哪些分组、能不能帮你整理

**默认只开放提示词分组、只读。** 想让 AI 看更多内容，需要你自己在配置里打开，AI 无法替你修改。

### 3. 接入你的 AI 客户端

<details open>
<summary><b>Claude 桌面版</b></summary>

编辑 `~/Library/Application Support/Claude/claude_desktop_config.json`：
```json
{
  "mcpServers": {
    "jqzs": { "command": "npx", "args": ["-y", "jqzs-mcp"] }
  }
}
```
保存后完全退出 Claude，再重新打开。
</details>

<details>
<summary><b>Claude Code / Codex CLI</b></summary>

```bash
claude mcp add jqzs -- npx -y jqzs-mcp
codex mcp add jqzs -- npx -y jqzs-mcp
```
</details>

<details>
<summary><b>Cursor</b></summary>

编辑 `~/.cursor/mcp.json`，内容和 Claude 桌面版的配置一样。
</details>

<details>
<summary><b>Hermes 及其他支持 MCP 的客户端</b></summary>

在客户端的 MCP 设置里新增一个 stdio 服务器：命令填 `npx`，参数填 `-y jqzs-mcp`。

只支持 HTTP 的客户端，先启动 HTTP 模式：
```bash
npx -y jqzs-mcp --http --port 3927
# 地址：http://127.0.0.1:3927/mcp
# 访问令牌：首次启动时自动生成，保存在 ~/.jqzs-mcp/token
```
</details>

### 4. 试一下
在 AI 对话框里说：
```
帮我在剪切助手里找一下关于「竞品分析」的提示词
```

## 使用示例

| 你说 | AI 会做什么 |
|---|---|
| 「用我剪切助手里那条写周报的提示词，帮我写本周周报」 | 搜索 → 读取全文 → 按提示词写周报 |
| 「我昨天在 Chrome 里复制了几个链接，列出来」 | 按来源 App 和时间过滤 |
| 「把这三条归到『AI提示词』分组，打上 #写作」 | 移动分组 + 打标签，返回撤销编号 |
| 「删掉刚才那几条重复的」 | 先列出预览 → 等你确认 → 软删除 |
| 「撤销刚才的操作」 | 根据编号恢复原状 |

## 工具列表（给开发者看）

| 工具 | 类型 | 作用 |
|---|---|---|
| `search_clips` | 只读 | 检索剪贴历史 |
| `get_clip` | 只读 | 读取单条全文（已脱敏） |
| `list_groups` / `list_sources` / `list_tags` | 只读 | 查看分组、来源 App、标签及各自的数量 |
| `move_to_group` | 写 | 移动分组 |
| `set_tags` | 写 | 添加或移除标签 |
| `delete_clips` | 写 | 软删除（两步确认） |
| `undo_operation` / `list_operations` | 写 / 只读 | 撤销操作 / 查看操作记录 |
| `unlock_secret` | 只读 | 经你确认后返回被脱敏的原文 |

完整参数见 [docs/03-MCP接口文档.md](docs/03-MCP接口文档.md)。

## 常见问题

<details>
<summary><b>会不会把我的剪切助手数据搞坏？</b></summary>

jqzs-mcp 只会改动「分组、标签、是否删除」这几个字段，从来不改你复制的内容本身，也不改数据库结构。每次写入前都会备份，写入后都能撤销。
</details>

<details>
<summary><b>改动之后，剪切助手里能马上看到吗？</b></summary>

能。下次按 ⌘E 呼出剪切助手时就能看到，不需要重启。
</details>

<details>
<summary><b>标签在剪切助手里看不到？</b></summary>

对。剪切助手的界面目前不显示标签，所以标签只用于 AI 检索。
</details>

<details>
<summary><b>脱敏会不会误伤，或者漏掉？</b></summary>

可能会。脱敏基于规则匹配，不能保证 100% 识别。**非常敏感的内容，建议不要放进剪贴板历史**，或者在剪切助手里删掉。
</details>

## 路线图
- [x] 需求调研、竞品分析、数据库逆向
- [x] 第 1 轮设计安全评审（25 项发现，正在逐项修复）
- [ ] **V1**：检索、读取、提示词斜杠命令、整理、脱敏、加密索引、撤销
- [ ] **V2（差异化）**：
  - **语义检索**：不用记得原话，「那条让 AI 扮演面试官的提示词」也能找到
  - **提示词使用统计**：记录每条提示词被调用的次数和最近使用时间，常用的排在前面，长期不用的提醒你清理
- [ ] **V3**：按来源 App 排除、新增和编辑条目

## 参与开发
```bash
git clone https://github.com/Ury479/jqzs-mcp.git
cd jqzs-mcp && npm install && npm run dev
```
开始之前请先读 [AGENTS.md](AGENTS.md)（开发铁律），设计文档在 [docs/](docs/)。

安全评审记录见 [docs/06-安全评审记录.md](docs/06-安全评审记录.md)，GPT 原始报告见 [docs/07](docs/07-GPT安全评审报告.md)，修复进度见 [docs/08-安全修复追踪矩阵.md](docs/08-安全修复追踪矩阵.md)。发现安全问题？请参考 [docs/05-安全对抗测试指令.md](docs/05-安全对抗测试指令.md)，或者直接提 Issue。涉及密钥泄露的问题请不要公开，通过 GitHub Security Advisory 私下报告。

## License
[MIT](LICENSE) © Ury479
