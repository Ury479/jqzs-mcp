# 03 MCP 接口文档（Tools / Prompts / Resources）

> 协议：MCP（`@modelcontextprotocol/sdk`）｜ 传输方式：stdio / Streamable HTTP
> 通用约定：所有 id 都是**字符串**，`post.id` 是 15 位整数，统一按字符串传递，避免精度隐患；时间统一用 ISO 8601。

## 0. Server instructions（发给客户端的使用说明）
```
本服务器连接用户本机的「剪切助手」剪贴板历史。
- 当用户提到「我的提示词 / 剪切助手 / 我之前复制的 / 上次那段」时，先调用 search_clips。
- 只拿到摘要时，不要假装知道全文；需要全文时调用 get_clip。
- 写操作（move_to_group / set_tags / delete_clips）完成后，必须把返回的 op_id 告诉用户，方便撤销。
- delete_clips 必须先预览，得到用户的明确同意后，才能带 confirm_token 再调用一次。不要替用户确认。
```

## 1. Tools

### 1.1 `search_clips`（只读）
annotations: `readOnlyHint: true`

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| query | string | 否 | 关键词；≥3 字走 FTS5 trigram，<3 字回退到 LIKE |
| group | string | 否 | 分组名，例如 `AI提示词`；`全部` 表示不限 |
| source_app | string | 否 | 来源 App 名，例如 `ChatGPT`、`Google Chrome` |
| tags | string[] | 否 | 必须全部包含这些标签（AND） |
| types | ("text"\|"link")[] | 否 | 默认两种都要 |
| since / until | string(ISO) | 否 | 按 createTime 过滤 |
| sort | "relevance"\|"newest" | 否 | 有 query 时默认 relevance，否则 newest |
| limit | int 1–20 | 否 | 默认 10 |
| cursor | string | 否 | 分页游标 |

返回：
```json
{
  "items": [{
    "id": "100000000000001",
    "type": "text",
    "headline": "你是一名资深产品经理，请帮我写 PRD…",
    "snippet": "…先做竞品调研，再输出【产品】需求文档…",
    "length": 1834,
    "group": "AI提示词",
    "tags": ["视频"],
    "source_app": "Claude",
    "created_at": "2026-11-19T12:50:51.276Z"
  }],
  "next_cursor": "eyJvIjoxMH0=",
  "total_estimate": 37
}
```
排序：relevance = `-bm25()` × 时间衰减（半衰期 30 天）×（属于提示词分组时 × 1.5）。注意 FTS5 的 `bm25()` 越小越相关，必须先取负数再加权，否则排序会反过来。

### 1.2 `get_clip`（只读）
| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| id | string | 是 | |
| format | "markdown"\|"text" | 否 | 默认 markdown。V1 **不提供 raw**：原始 HTML 里的属性、注释可能绕过脱敏（SEC-04） |
| offset | int | 否 | 读超长内容时的起始字符位置 |
| max_chars | int ≤ 20000 | 否 | 默认 20000 |

返回：`{ id, type, content, truncated, total_length, next_offset, group, tags, source_app, created_at, updated_at }`

### 1.3 `list_groups` / `list_sources` / `list_tags`（只读）
无参数。返回 `[{ name, id?, count }]`，按 count 降序。`list_groups` 只返回 `status=0` 的分组（`status=1` 是已删除的分组，例如 App 自动生成后又被删掉的「未命名XXXX」），按 `sorted` 升序排列，和 App 界面一致。

> 注意：`tags` 只存在于数据库里，剪切助手的界面不会显示它，它只服务于 MCP 检索。

### 1.4 `move_to_group`（写）
annotations: `destructiveHint: false, idempotentHint: true`

| 参数 | 类型 | 必填 |
|---|---|---|
| ids | string[] (1–50) | 是 |
| group | string（已有分组名） | 是 |

返回：`{ op_id, affected, skipped: [{id, reason}] }`

### 1.5 `set_tags`（写）
| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| ids | string[] (1–50) | 是 | |
| add | string[] | 否 | |
| remove | string[] | 否 | add 和 remove 至少填一个 |

标签规则：去掉首尾空格，去掉开头的 `#`，每个标签 ≤ 20 字，每条记录最多 10 个标签。返回：`{ op_id, affected }`

### 1.6 `delete_clips`（写，两步）
annotations: `destructiveHint: true`

**第 1 步**（不带 confirm_token）：
```json
{ "ids": ["…", "…"] }
→ { "preview": [{ "id", "headline", "group", "created_at" }],
    "confirm_token": "dct_8f3a…", "expires_at": "…+5min",
    "message": "将软删除 2 条记录。请向用户展示预览，获得同意后带 confirm_token 再调用一次。" }
```
**第 2 步**：`{ "ids": [...同一组], "confirm_token": "dct_8f3a…" }` → `{ op_id, affected }`

- 删除的实现是 `UPDATE post SET status=1, editTime=?, updateTime=? WHERE id IN (...)`，和剪切助手自己的删除完全一致；撤销就是把 status 改回 0
- 如果客户端声明支持 `elicitation`，Server 会直接弹出确认框，不需要 token
- token 和 ids 的哈希绑定，ids 变了就失效；一个 token 只能用一次

### 1.7 `undo_operation`（写）
| 参数 | 类型 | 必填 |
|---|---|---|
| op_id | string | 是 |

逐行比对：当前值等于这次操作写入的值时，才恢复修改前的值；否则跳过这一行，并在 `conflicts` 里说明原因。
返回：`{ op_id, restored, conflicts: [{id, reason}] }`

### 1.8 `list_operations`（只读）
参数：`limit`（默认 10）。返回：`[{ op_id, kind, affected, created_at, undone }]`

### 1.9 `unlock_secret`（只读，需要用户确认）
| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| id | string | 是 | 记录 id |
| index | int | 是 | `[已脱敏:类型#序号]` 里的序号 |
| reason | string | 是 | 为什么需要原文，会展示给用户，并写进审计日志 |

流程和 `delete_clips` 一样：先确认（elicitation 或 confirm_token），再返回 `{ value, kind }`。

> 脱敏规则对所有输出生效，包括 `search_clips` 的摘要、`get_clip` 的全文、Prompts 和 Resources。

## 2. Prompts
- 来源：`config.json` 里 `promptGroups` 指定的分组（按 id，可多个；没配置就不暴露任何 Prompt），并且只包含当前 profile 能读到的记录；记录本身 `status = 0`（所在分组的 `status` 也必须是 0）的文本记录。**不要用 `isDelete`**，App 不认这个字段（SEC-06）
- `name`：`p-<完整 id>`（后 6 位可能撞号，SEC-24）
- `title` / `description`：正文第一行的前 40 个字
- 参数：如果正文里有 `{{变量}}` 占位符，自动生成同名的 argument；取值时替换
- 列表变化时发送 `notifications/prompts/list_changed`（每 60 秒检查一次 `max(updateTime)`）

## 3. Resources
- `clip://{id}`：单条全文，内容和 `get_clip` 的 markdown 格式一致
- `clip-group://{name}`：分组内的条目清单

## 3.5 权限配置文件 `~/.jqzs-mcp/config.json`
由 `npx jqzs-mcp init` 生成，之后手动编辑或重新运行 init。示例（分组 id 和名称都是示例）：
```jsonc
{
  "version": 1,
  "groups": {                                  // 只是 id → 名称的备注，方便你看懂
    "100000000000101": "AI提示词",
    "100000000000102": "工作资料",
    "100000000000103": "私人"
  },
  "promptGroups": ["100000000000101"],         // 提示词分组，可以多个；它们会变成斜杠命令
  "defaultProfile": "prompts-only",
  "profiles": {
    "prompts-only": {                          // 默认：只读提示词分组
      "read":  { "mode": "allow", "groups": ["@prompts"], "includeUngrouped": false },
      "write": false
    },
    "work": {                                  // 例：除了「私人」都能读，不能写
      "read":  { "mode": "deny", "groups": ["100000000000103"], "includeUngrouped": true },
      "write": false
    },
    "organizer": {                             // 例：能整理，写操作范围受限
      "read":  { "mode": "deny", "groups": ["100000000000103"], "includeUngrouped": true },
      "write": {
        "tools": ["move_to_group", "set_tags", "delete_clips"],
        "moveTargets": ["100000000000102", "@prompts"]   // 移入 @prompts 一律弹窗确认
      }
    }
  }
}
```
- `@prompts` 是 `promptGroups` 的别名
- 客户端配置：`"args": ["-y", "jqzs-mcp@<固定版本>", "--profile", "work"]`
- **权限对所有出口生效**：search、get、list、Prompts、Resources 都只返回当前 profile 能看到的分组；`list_groups` 也只列出能看到的分组，不暴露其他分组的名称
- 配置里引用的分组已被删除（`status=1`）时自动忽略，并在 `config check` 里提示

## 4. 错误码
| code | 含义 | 处理建议 |
|---|---|---|
| `DB_BUSY` | 3 秒内一直拿不到写锁 | 稍后重试，不要强写 |
| `SCHEMA_MISMATCH` | 表结构或版本和预期不一致 | Server 自动切换成只读模式 |
| `GROUP_NOT_FOUND` | 目标分组不存在 | 先调用 list_groups |
| `REDACTION_LOCKED` | 尝试读取被脱敏的原文，但用户没有确认 | 向用户说明理由，重新请求确认 |
| `PERMISSION_DENIED` | 当前 profile 不能读这个分组，或不能用这个写工具 | 告诉用户需要在配置里开启，不要尝试绕过 |
| `TOKEN_INVALID` | confirm_token 过期、用过了或 ids 不匹配 | 重新走预览 |
| `LIMIT_EXCEEDED` | 一次超过 50 行 | 分批处理 |
| `UNDO_CONFLICT` | 记录在操作之后被改过 | 返回冲突行，交给用户决定 |

## 5. 客户端配置示例
**Claude 桌面版** `~/Library/Application Support/Claude/claude_desktop_config.json`
```json
{ "mcpServers": { "jqzs": { "command": "npx", "args": ["-y", "jqzs-mcp"] } } }
```
**Cursor** `~/.cursor/mcp.json`：内容和上面一样
**HTTP 模式**：`jqzs-mcp --http --port 3927` → `http://127.0.0.1:3927/mcp`，请求头 `Authorization: Bearer <~/.jqzs-mcp/token>`
