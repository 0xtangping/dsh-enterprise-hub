<h1 align="center">DSH Enterprise Hub</h1>

<p align="center">
  简体中文 | <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-enterprise-hub"><img alt="npm" src="https://img.shields.io/npm/v/dsh-enterprise-hub?color=4d6bfe&label=npm"></a>
  <a href="https://www.npmjs.com/package/dsh-enterprise-hub"><img alt="downloads" src="https://img.shields.io/npm/dm/dsh-enterprise-hub?color=4d6bfe"></a>
  <a href="https://github.com/0xtangping/dsh-enterprise-hub/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/0xtangping/dsh-enterprise-hub"></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-green.svg"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D22.0.0-339933">
</p>

> 把单人版 **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/dsh)** 变成全团队、全公司共用的多租户 AI 工作台：一个 MIT 插件，补齐**飞书/Lark 登录、组织 RBAC、需求全生命周期技能包管控、每用户 Docker 沙箱、个人凭据隔离与本地 Agent 互联**，实现企业级 AI 认知对齐。

<!-- 截图位：将脱敏后的登录页或主工作台截图放入 assets/demo.png 后取消注释
<p align="center">
  <img src="assets/demo.png" alt="DSH Enterprise Hub" width="100%">
</p>
-->

## 这是什么

原版 DSH 面向个人开发者：没有组织登录、所有人共享同一宿主机目录和全局 API Key，不同岗位也各自用着零散的提示词与本地技能，很难在团队和企业里统一落地。

**`dsh-enterprise-hub`** 直接在 DSH 内部补齐企业多租户与治理层——无需额外数据库或重型中间件，全部策略通过 YAML 单一事实源管理，装上即可从“个人工具”平滑升级为**可管、可控、全员认知一致的企业 AI 中台**。

## 🎯 核心亮点：技能包管控需求全生命周期，实现企业 AI 认知对齐

企业落地 AI 最大的难点往往不是模型能力，而是**认知割裂**——产品、研发、测试、运营、运维各用各的提示词，本地 IDE 与团队知识库口径打架，导致需求漏边界、代码改完和现行逻辑冲突。

`dsh-enterprise-hub` 通过**技能包 + 部门策略 + 双向分发**把分散的个人用法收口为统一的组织能力：

- **覆盖需求全生命周期的技能包编排（`skillPacks`）**：在 `access-policy.yaml` 中集中定义各阶段标准技能包（如**业务调研 → 需求预审 → 开发工作流 → 上线核验 → 故障排查 → 数据分析**），每个技能包统一绑定专属指令约束、底层 Skills 集合、凭据门禁、白名单门禁及共享库同步策略，前端入口与后端校验自动一致。
- **同源底座、分角色语境对齐**：全局安全红线 Prompt + 按部门差异化提示词（例如研发看底层实现与调用链，业务岗位自动切换为通俗业务语言），让不同岗位围绕同一份事实底座高效协作。
- **云端工作台 ↔ 本地 Agent 双向对齐**：通过 `/.well-known/skills` 将团队标准技能与工作流（`workflows`）分发给全员本机 Agent（Codex / Claude Code / DSH），同时提供个人 API Token 与 `POST /api/v1/chat`，让本地 Agent 在写需求文档或改代码时，随时按当前员工的真实部门权限向中台核实系统口径，打通端到端闭环。

## ✨ 全功能特性

- **飞书（国内版）& Lark（国际版）OAuth 登录**：支持 `oauth.platform: feishu | lark` 一键切换与私有化 OpenAPI 域名；自动同步部门层级，支持一级部门 Fail-Close 准入白名单。
- **双工作区隔离**：
  - **共享只读工作区**（`sharedWorkspacePath`）：全员只读检索团队共享知识库与代码库，严格拦截一切写入。
  - **独立私有工作区**（`independentWorkspaceRoot`）：按用户隔离目录、上传累计配额管控与可执行文件头（Magic Header）上传防线。
- **每用户 Docker 沙箱容器**：为非管理员自动分配独立容器，只读挂载共享区与授权 Skills、可写挂载个人目录，提供 CPU/内存/PID 限额、可选宿主机 `lark-cli` 代理与自定义环境变量/辅助脚本挂载。
- **YAML 驱动的 RBAC（单一事实源）**：通过 `access-policy.yaml` 统一治理部门准入、全局安全红线、分部门可用模型列表与技能包权限。
- **个人凭据加密隔离（AES-256-GCM）**：
  - 支持主模型网关个人 API Key 绑定与可选首次登录强制门禁；
  - 支持任意多个 `extraCredentials`（第三方数据分析/内部 CLI 凭据），自动写入容器内无密钥配置模板、保存前在线探针校验、子进程按租户隔离注入。
- **按需开启的企业扩展（默认关闭，随用随开）**：
  - **模型目录与额度**（`providerDirectory` / `billingQuota`）：模型置顶/隐藏、按用户 Key 动态拉取 `/v1/models` 过滤及推荐角标、兼容 NewAPI / OneAPI 剩余额度展示；
  - **受控 MCP 治理**（`gatedMcp`）：白名单管控 Streamable HTTP MCP 服务及工具级实时拦截，管理员可在页面实时增删白名单；
  - **对外开放与本地协同**（`tokenOnboarding` / `wellKnownSkills` / `workflows`）：个人 API Token 管理、异步 HTTP Chat API（支持交互确认续接）、标准技能静态分发与本地工作流引导；
  - **共享库并发同步**（`gitSync`）：命中对应技能包时，会话前自动并发拉取共享只读库最新分支；
  - **安全重启预检**：管理员点击页面重启按钮前自动校验本地插件产物与 `dsh web --dump-config` 配置树，防止配置异常导致服务无法启动或退回原生页。

## 🚀 快速上手

### 前置条件

- Node.js `>= 22.0.0`
- 已安装并初始化 DeepSeek Harness（`@deepseek-ai/dsh`）
- 飞书或 Lark 开放平台企业自建应用（获取 `LARK_APP_ID`、`LARK_APP_SECRET`）
- Docker（启用 `tenantDockerRuntime` 沙箱隔离时需要）

### 1. 安装插件

- **命令行安装（推荐，`dsh web`）**：

```bash
dsh plugin --profile web add dsh-enterprise-hub
```

- **图形界面安装**：打开 DSH Web 的 **插件 → 添加插件**，搜索 `dsh-enterprise-hub` 点击安装并启用。

<details>
<summary>从源码构建与沙箱镜像准备（可选）</summary>

```bash
git clone https://github.com/0xtangping/dsh-enterprise-hub.git
cd dsh-enterprise-hub
npm install
npm run build

# 构建租户沙箱基础镜像（启用 tenantDockerRuntime 时需要）
docker build -t dsh-tenant-base:latest ./docker
```

如需在沙箱内追加团队私有 CLI（如内部 Python wheel 或命令行工具），建议通过二层镜像扩展而无需改动插件源码：

```dockerfile
FROM dsh-tenant-base:latest
COPY my_internal_cli.whl /tmp/
RUN apk add --no-cache py3-pip && \
    python3 -m venv /opt/internal-venv && \
    /opt/internal-venv/bin/pip install --no-cache-dir /tmp/my_internal_cli.whl && \
    ln -sf /opt/internal-venv/bin/my-cli /usr/local/bin/my-cli && \
    chmod -R a+rX /opt/internal-venv && \
    rm -f /tmp/my_internal_cli.whl
```

</details>

### 2. 配置飞书 / Lark 自建应用

1. 在飞书或 Lark 开放平台配置网页重定向 URL：`https://<your-domain>/api/auth/lark/callback`（本机开发为 `http://127.0.0.1:3080/api/auth/lark/callback`）。
2. 如需启用部门准入与分部门策略，开通通讯录权限：`contact:user.department:readonly`、`contact:department.base:readonly`。
3. 在 DSH 凭据库中配置 `LARK_APP_ID` 与 `LARK_APP_SECRET`。

### 3. 配置插件并重启

**方式 A：模块化配置目录（推荐，适合团队 GitOps 管理）**

复制 [config/example](./config/example) 到独立目录（如 `~/.dsh/enterprise-hub`），在 `~/.dsh/profiles/web/cordis.patch.yml` 中仅需写一行入口：

```yaml
- id: enterprise-hub
  config:
    configDir: ~/.dsh/enterprise-hub
    # 本机调试时可内联覆盖任意单项（内联字段优先级高于 configDir）
    # oauth:
    #   allowMockAuth: true
```

目录按职责拆分为独立文件，按需创建（未创建的文件自动跳过）：

```text
~/.dsh/enterprise-hub/
├── base.yaml            # OAuth、工作区、管理员、主凭据、Docker 沙箱
├── branding.yaml        # 品牌名称、Logo（支持 logoFile: ./logo.svg）与帮助弹窗
├── logo.svg             # 自定义 SVG 图标
├── access-policy.yaml   # 部门准入、全局红线、可用模型与需求全生命周期技能包
├── prompts/             # 可选：安全红线与分角色提示词 .md
├── credentials.yaml     # 扩展个人凭据 extraCredentials
├── templates/           # 可选：扩展凭据配置模板文件
├── models.yaml          # 模型目录治理（providerDirectory）与额度（billingQuota）
└── extensions.yaml      # 可选扩展（gatedMcp / wellKnownSkills / workflows / tokenOnboarding / gitSync）
```

<details>
<summary>方式 B：极简单文件内联配置</summary>

在 `~/.dsh/profiles/web/cordis.patch.yml` 中直接内联配置（完整字段参考 [cordis.patch.example.yml](./cordis.patch.example.yml)）：

```yaml
- id: enterprise-hub
  config:
    branding:
      appName: "My Team AI"
      supportContact: "IT 管理员"
    oauth:
      platform: feishu # 或 lark
    sharedWorkspacePath: ~/team-knowledge-base
    independentWorkspaceRoot: ~/dsh-tenant-workspaces
    accessPolicyPath: ~/.dsh/enterprise-hub-access-policy.yaml
    administratorUsers:
      - "<tenantKey>:<openId>"
    primaryCredential:
      enabled: true
      required: false # 设为 true 则首次登录强制绑定个人 API Key
      ref: LLM_API_KEY
```

</details>

配置完成后重启 `dsh web`，访问入口将自动重定向至飞书 / Lark 登录页。

## 🗂 架构一览

```mermaid
flowchart LR
    U[员工浏览器 Web] --> G[DSH Enterprise Hub 控制层]
    LA[本地 IDE / CLI Agent] -->|Personal Token + Chat API / Skills| G
    G -->|OAuth + 部门树同步| L[飞书 / Lark 开放平台]
    G --> P[YAML 策略引擎<br/>RBAC · 技能包 · 凭据隔离 · MCP 白名单]
    P --> S[每用户 Docker 沙箱容器]
    S -->|只读挂载| R[共享只读知识库 / 代码库]
    S -->|可写挂载 + 配额| W[用户独立私有工作区]
    S -->|受限本机代理| C[宿主机 lark-cli / 外部 MCP]
```

## ⚠️ 安全边界（必读）

- **默认 Fail-Close**：未配置 `administratorUsers` 时默认无管理员；生产环境强制关闭 `allowMockAuth`；可配置一级部门准入白名单，未命中一律拒绝登录。
- **传输与写入防线**：HTTP / WebSocket 双向校验登录态与跨站 Origin/CSRF；共享工作区对普通用户严格只读；上传接口强制校验扩展名、累计配额与可执行文件 Magic Header。
- **沙箱与凭据隔离**：租户容器启用 `CapDrop: ALL`、`no-new-privileges:true` 及 CPU/内存/PID 限额；用户个人凭据采用 AES-256-GCM 加密落盘，按用户隔离注入。
- **安全重启门禁**：管理员通过页面触发重启前，服务端先校验本地插件产物与 `dsh web --dump-config` 配置树（确认插件已启用且原生 Token 登录已关闭），不通过则阻止退出并展示具体原因。

## 🧩 核心配置速查表

| 配置块 | 默认状态 | 说明 |
| :--- | :--- | :--- |
| `branding` | 默认通用文案 | 站点名称 `appName`、侧边栏/登录页 `logoSvg`、`supportContact`、`emailPlaceholder` 与定制帮助弹窗 `help` |
| `oauth` | `platform: lark`, `allowMockAuth: false` | 切换飞书/Lark 端点或私有化地址，支持本机开发 `mockUsers` |
| `primaryCredential` | `enabled: true`, `required: true`, `ref: LLM_API_KEY` | 主模型 API Key 环境变量名、首次登录门禁与错误提示 |
| `extraCredentials` | `[]` | 扩展个人凭据列表；支持 `configFile` 模板写入与 `verify` 在线鉴权探针 |
| `providerDirectory` | 空（不干预） | `pinnedProviders`、`hiddenProviders`、`dynamicCatalog`（按用户 Key 过滤模型、排序与推荐角标） |
| `billingQuota` | `enabled: false` | 左下角额度状态展示，兼容 NewAPI / OneAPI `/v1/dashboard/billing/*` |
| `gatedMcp` | `enabled: false` | 白名单管控的 Streamable HTTP MCP 服务；管理员可在「个人设置 → 白名单管理」实时维护成员 |
| `workflows` | `[]` | 个人设置「工作流管理」Tab，生成团队标准本地工作流一键配置指引 |
| `tokenOnboarding` | `enabled: true` | 个人 API Token 管理，支持自定义本地 Agent 安装指令与使用场景示例 |
| `wellKnownSkills` | `enabled: false` | 按白名单通过 `/.well-known/skills` 静态分发团队技能 |
| `gitSync` | `enabled: false` | 会话触发前自动并发同步共享只读 Git 仓库（支持分支兜底规则） |
| `tenantDockerRuntime` | `enabled: true` | 容器资源限额、Skills 只读挂载、`extraEnv`（支持 `{{sharedRoot}}`/`{{userRoot}}`）、`extraSkillHelperFiles` 与 `larkCliProxy` |

完整字段参考：[cordis.patch.example.yml](./cordis.patch.example.yml) · [config/access-policy.example.yaml](./config/access-policy.example.yaml)。

## 🩹 常见问题

<details>
<summary>本机开发不想配飞书应用，如何快速调试？</summary>

仅在**本机回环地址（127.0.0.1 / localhost）**测试时，可在配置中临时开启 `oauth.allowMockAuth: true` 并配置 `oauth.mockUsers`，访问 `/api/auth/lark/login?mock=<user>` 即可免飞书登录。**生产环境务必保持 `allowMockAuth: false`。**

</details>

<details>
<summary>怎么自定义公司名称、Logo 和帮助文档？</summary>

在 `configDir` 中创建 `branding.yaml` 与 `logo.svg`，配置 `appName`、`logoFile: ./logo.svg`、`supportContact` 与 `help` 即可完全替换为企业自有品牌，无需修改插件代码。

</details>

<details>
<summary>为什么点击管理员“重启 DSH”按钮时提示预检失败并拒绝重启？</summary>

这是内置的安全保护机制：当本地插件缺少构建产物（`lib/index.js`）、`node_modules` 链接缺失，或 `dsh web --dump-config` 校验发现配置异常时，系统会主动阻止退出进程，防止重启失败或退回原生登录页。按弹窗红字提示修复后再次点击即可。

</details>

## 🛠 开发与测试

```bash
npm install
npm run build
npm test
```

## License

[MIT](./LICENSE)
