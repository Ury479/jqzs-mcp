# AGENTS.md — jqzs-mcp

给在这个仓库里工作的 AI Agent（Claude Code、Codex、Cursor……）看的规则。修 bug 后把经验追加到最后的「踩坑记录」里。

## 项目一句话
用 TypeScript 写的 MCP Server，读写「剪切助手」的本地 SQLite（`~/.clipboard/db.sqlite`），给 AI 客户端提供检索、整理剪贴历史的能力。文档在 `docs/`，先读 `docs/02-PRD.md` 和 `docs/04-项目文档.md`。

## 常用命令
```bash
npm install
npm test             # 先生成 test/fixtures/sample.sqlite（假数据），再跑 vitest
npm run typecheck
npm run dev          # 测试模式：连 fixture 库 + test/fixtures/config.json，profile=all-read
npm run build && npx @modelcontextprotocol/inspector -e JQZS_TEST_MODE=1 -e JQZS_DB_PATH=test/fixtures/sample.sqlite -e JQZS_CONFIG_PATH=test/fixtures/config.json node dist/index.js --profile prompts-only
```
- 真实库保护闸在 `src/db/paths.ts`：`REDACTION_READY` 已在 G2 通过后设为 true。**脱敏或输出网关出现任何回归时，第一时间改回 false**
- 首次在真机运行：`npx tsx src/index.ts init` 生成配置；索引在 `~/.jqzs-mcp/index.sqlite`，密钥在钥匙串（service=jqzs-mcp）
- 环境变量 `JQZS_DB_PATH`、`JQZS_CONFIG_PATH` 只在 `JQZS_TEST_MODE=1` 时生效

## 铁律（违反就是 bug）
1. **测试和调试绝不连接真实的 `~/.clipboard/db.sqlite`**，只用 `test/fixtures/*.sqlite`，或者通过 `JQZS_DB_PATH` 指向一个副本
2. **读连接必须用 `mode=ro`**，写连接只能在 `WriteService` 里打开。**读事务也要短**：源库是 rollback journal 模式，读的时候持有共享锁，会推迟剪切助手提交写入（评审 C13）
3. 写事务必须用 `BEGIN IMMEDIATE`，加上 `busy_timeout=3000`，事务里不做任何 I/O 或计算；拿不到锁就抛 `DB_BUSY`，**不允许重试循环强写**
4. 每次写操作前，**先把修改前的值写进 oplog**，再改源库；两步在同一个逻辑流程里，oplog 写失败就中止
5. `post.id` 一律按**字符串**处理（15 位整数，虽然没有超过 JS 安全整数上限，但统一按字符串处理可以避免精度隐患，也方便以后格式变化）；SQL 绑定时用 `BigInt`
6. 时间格式和源库保持一致：`YYYY-MM-DD HH:mm:ss.SSS +00:00`
7. 永远不读 `contentType=1` 的 `content`（图片 base64，单条可能有几十 MB）；SQL 里要显式列出字段，**禁止写 `SELECT *`**
8. 删除只能是软删除：`status=1` + 更新 `editTime`（和 App 自己的删除完全一致）。**不要用 `isDelete`**，App 不认它。禁止 `DELETE FROM`
8.1 所有读查询都必须带 `status = 0`；打标签、移动分组时不要改 `editTime`（App 按它排序）
9. 不修改源库的表结构，不在源库里建表、建索引；索引放在侧车库 `~/.jqzs-mcp/index.sqlite`
10. 启动时校验 `settings.json.database_version` 和表结构，不匹配就进入只读模式

11. **所有返回给 AI 的文本必须先经过 `redact()`**，包括摘要、全文、Prompt 和错误信息；新增输出路径时必须补测试
12. 侧车索引只存脱敏后的文本；密钥只放钥匙串，禁止写进文件或日志

13. **接入真实 AI 客户端之前，脱敏和统一输出网关必须已经完成并通过测试**；S1 阶段只允许连 fixture 库
14. 错误信息只返回固定错误码和固定文案，不回显用户参数、SQL 或堆栈

15. **代码里不写死任何分组名**（包括「AI提示词」）；分组一律按 id 引用，来源是用户的 `config.json`
16. 权限检查放在服务端的统一入口，所有读出口（search/get/list/Prompts/Resources）和写出口都必须经过；MCP 不提供修改配置的工具

17. **批准只能来自 Server 自己弹出的系统对话框**；任何返回给 AI 的内容里都不能包含可以「代表用户批准」的令牌或字段
18. V1 不实现 `unlock_secret` 和 HTTP 传输；相关代码不得出现在发布产物里

## 代码约定
- 工具的输入输出都用 zod 定义 schema；工具描述用中文，写清楚「什么时候调用」
- 一个工具一个文件（`src/tools/<name>.ts`）
- 错误统一抛 `JqzsError(code, message)`，错误码见 `docs/03-MCP接口文档.md` §4
- 不引入 ORM；直接用 better-sqlite3 + 手写 SQL

## 踩坑记录（修 bug 后在这里追加）
格式：`- YYYY-MM-DD｜现象｜根因｜修复｜如何避免`

- 2026-12-11｜（Spike 前已知）`post.title` 不是标题｜剪切助手把类型名（文本/图片/链接/文件）存在 title 里｜标题从正文第一行生成｜不要用 title 做检索或展示
- 2026-12-11｜已修好的测试又坏了｜在两个地方各存一份代码（云端工作区 + 仓库），用旧副本强制覆盖了仓库里的修复｜重新修复｜**仓库是唯一准版本**；改文件前先从仓库读最新内容，不要用缓存的副本覆盖
- 2026-12-11｜新复制的记录搜不到｜增量同步只看 updateTime 水位，比水位旧的新记录（时钟回拨、测试数据）被永久跳过｜一致性校验改为同时「删多余、补遗漏」，强制同步时也执行｜同步逻辑不能假设时间单调递增
- 2026-12-11｜4 MiB 嵌套 HTML 处理 12.7 秒｜turndown 解析深层嵌套 DOM 代价不可控｜标签 >5000 个时直接线性去标签；单条处理失败不影响整批同步｜所有解析器都要有输入规模上限和失败兜底
- 2026-12-11｜LIKE 转义测试失败｜测试预期写错：注入样本里的 `delete_clips` 本来就含下划线，按字面匹配应该命中｜改测试，不改代码｜测试失败时先判断是代码错还是预期错；fixture 内容变动后要回头检查所有关键词测试
- 2026-12-11｜`npm install` 报 ETARGET｜`npm view a b c version` 一次查多个包，输出没有包名，把 zod 的版本号错当成 vitest 的｜每个包单独查，或用 `npm view <pkg>@latest version`｜依赖版本写进 package.json 前逐个核对
- 2026-12-11｜冒烟测试脚本报 `timeout: command not found`｜macOS 没有 GNU `timeout`｜改用 `(printf ...; sleep 2) | node ...` 让 stdin 自然结束｜脚本要兼容 macOS 的 BSD 工具
- 2026-12-11｜发布前隐私检查误报「CLEAN」｜zsh 把 `grep --include=*.md` 里的 `*.md` 当成文件通配符，报错后 `|| echo CLEAN` 照样输出了 CLEAN｜改用 `git grep`，并检查退出码（1 才表示没有匹配）｜检查命令不要用 `|| echo OK` 这种写法吞掉错误；在 zsh 里给通配符加引号
- 2026-12-11｜验证外部写入的可见性｜担心 App 有内存缓存｜实测：App 运行中直接 UPDATE，⌘E 呼出后立即可见；写入前备份、测完逐字段 diff 恢复｜以后做任何真实库写入测试都走「备份 → 写 → 验证 → 恢复 → diff」五步
- 2026-12-11｜原方案用 `isDelete=1` 做软删除｜源码分析发现 App 只认 `status=1`，`isDelete` 根本不用｜改成 `status=1`｜改字段前先查 App 源码怎么用它，不要凭字段名猜
- 2026-12-11｜（Spike 前已知）约 40% 的文本记录是 HTML｜剪切助手把富文本原样存了下来｜入索引前用 turndown 转成 Markdown｜检索和摘要都基于清洗后的文本
