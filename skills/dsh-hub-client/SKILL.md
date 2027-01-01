---
name: dsh-hub-client
description: >
  Remote fact-checker client for DSH Enterprise Hub (POST /api/v1/chat).
  ONLY use when the user explicitly asks to consult or query the enterprise AI hub.
  NEVER auto-trigger during routine coding, PRD writing, or general Q&A.
license: MIT
---

# DSH 企业中台互联客户端（`dsh-hub-client`）

仅当用户明确要求向 **DSH 企业中台**核实现行系统规则、跨模块业务口径或执行需求预审时，调用本技能通过个人 API Token 访问中台 HTTP 接口。

## Step 0：调用前强制门禁（Explicit-Only Gate）

> 单次深度核查耗时通常为 **1～10 分钟**，属于高成本远程查询。

- **仅在用户明确要求时调用**：禁止在日常写代码、写文档或普通问答中擅自触发。
- **缺口提示**：若本地缺少跨仓上下文但用户未明确要求查中台，可基于现有信息作答，并在末尾提示「如需核实企业现行系统口径，可让我调用 DSH 企业中台」。

## 场景与 `--pack` 选择

| 使用场景 | 推荐 `--pack` | 发问前先提炼的内容 |
| :--- | :--- | :--- |
| 写 PRD 前摸底 / 本地查不到的跨模块逻辑 / 运营查业务口径 | `business-research` | 明确目标模块、业务场景与需要核实的具体规则清单 |
| 从粗粒度业务/运营诉求起草标准 PRD 初稿 | `prd-draft` | 附上原始需求链接或业务诉求描述，说明目标用户与关键约束 |
| 已有需求文档或方案，检查逻辑矛盾与规则漏洞 | `requirement-prereview` | 附上文档链接或完整方案摘要，说明重点关注的风险点 |
| 基于 PRD 文档或需求说明生成 16 列标准测试用例初稿 | `test-case` | 附上 PRD 链接或核心需求描述，说明重点关注的端侧与回归面 |
| 通用咨询或指定技能包无权限时 | （省略 `--pack`） | 直接清晰描述背景与需要确认的缺口 |

> 若指定 `--pack` 返回 `403 skill-pack-forbidden`，脚本会自动去掉 `--pack` 降级重试一次。

## 首次配置与安全红线

读取优先级：环境变量 `DSH_HUB_URL` / `DSH_HUB_TOKEN` → `~/.dsh-hub-client/config.json`。

首次保存凭据（自动设置 `0600` 文件权限）：

```bash
node scripts/client.mjs config --url "<BASE_URL>" --token "<TOKEN>"
```

**安全红线**：严禁在对话回复、文档或日志中回显明文令牌。

## 会话复用与防重发规范

1. **优先复用 `--session`**：围绕同一需求或同一业务域连续追问时，复用上次返回的 `sessionId`，显著降低重复阅读成本；仅在无关新话题时新开会话。
2. **禁止盲目重发 `chat`**：提交成功后服务端已在后台执行（同时向 `stderr` 输出 `taskId` 与 `sessionId`）。若本地命令中断或超时，请用 `poll "<TASK_ID>"` 续查，或先 `cancel "<TASK_ID>"` 释放并发名额后再重提。
3. **聚焦单次提问粒度**：按单模块或明确规则清单发问，避免单条问题同时覆盖过多大仓库导致超时。

## 常用命令

```bash
# 1. 发起对话并自动轮询结果（默认走共享只读工作区）
node scripts/client.mjs chat --pack business-research "<提炼后的具体问题>"

# 指定有权限的工作区（不能与 --session 同时传入）
node scripts/client.mjs chat --workspace shared "<具体问题>"

# 从标准输入传入长文本
node scripts/client.mjs chat --pack requirement-prereview < prd.md

# 2. 多轮续问（复用同一会话）
node scripts/client.mjs chat --session "<SESSION_ID>" "<补充追问>"

# 3. 处理 waiting_confirmation（待确认问题）
# 能从上下文确定的直接带 --session 回复；需业务拍板的先请示用户再带 --session 续接

# 4. 轮询已有任务 / 单次查询状态
node scripts/client.mjs poll "<TASK_ID>"
node scripts/client.mjs poll "<TASK_ID>" --once

# 5. 取消任务
node scripts/client.mjs cancel "<TASK_ID>"

# 6. 只读查看历史会话（不触发推理、不修改原会话）
node scripts/client.mjs history "<SESSION_ID>" --limit 20
```
