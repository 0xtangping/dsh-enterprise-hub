<h1 align="center">DSH Enterprise Hub · DSH 企业中台</h1>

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

> **DSH 企业中台** —— 把单人版 **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** 升级为全公司共用的企业级多租户 AI 中台：一个 MIT 插件，补齐**飞书/Lark 登录、组织 RBAC、需求全生命周期技能包、每用户 Docker 沙箱、个人凭据隔离与本地 Agent 互联**，以中台形态实现需求全生命周期的全链路对齐。

<p align="center">
  <img src="assets/demo.png" alt="DSH 企业中台（DSH Enterprise Hub）— 企业多租户 AI 中台与需求全生命周期技能包" width="100%">
</p>

## 为什么叫「DSH 企业中台」

原版 DSH 面向个人开发者（无组织登录、所有人共享宿主机目录和全局 API Key）。但在真实企业落地 AI 时，最大的障碍从来不是“有没有接入模型”，而是**信息与能力的多重不对齐**：

- **上下文不对齐，信息流转变慢**：每个人掌握的业务与代码上下文各不相同；一个故障报出来，前端转后端、后端转运营，大量时间消耗在反复还原和对齐上下文。
- **Skill 未统一沉淀，交付水平参差**：个人提示词与 Skill 散落在各自电脑里，缺乏团队级沉淀，同一个需求由不同人来做，实现质量差异极大。
- **模型与 Harness 不一致，AI 能力参差**：每个人使用的模型、Harness 与工具链各不相同，导致 AI 的输出基线与能力边界难以统一。
- **跨部门各自为战，差异被成倍放大**：当范围扩展到**研发、产品、测试、运营**等部门，大家各用各的 AI，认知断层和口径冲突会被进一步放大。

因此，**`dsh-enterprise-hub`** 不只是给 DSH 套一层多租户外壳，而是以**「企业中台」**的形态在 DSH 内部补齐统一治理层——无需额外数据库或重型中间件，通过 YAML 单一事实源统一收口共享上下文底座、标准 Skill 资产、模型策略与组织权限，**实现需求全生命周期的全链路对齐**。

## 🎯 核心亮点：以中台形态，打通需求全生命周期全链路对齐

`dsh-enterprise-hub` 通过**云端中台技能包 + 本地工作流分发 + 部门策略**，把分散的个人 AI 用法收口为统一的组织级能力：

- **云端中台 · 需求全生命周期技能包（`skillPacks`）**：在 `access-policy.yaml` 中集中编排并沉淀各阶段标准技能包（如**业务调研 → 需求预审 → 上线预审 → 故障分析 → 数据分析 → 智能问数**），每个技能包统一绑定专属指令约束、底层 Skills 集合、凭据门禁、白名单门禁及共享库同步策略，前端入口与后端校验自动一致。
- **本地 Agent · 工作流管理与技能分发（`workflows` + `/.well-known/skills`）**：管理员在 `extensions.yaml` 中声明团队标准研发/评审/交付工作流，员工在 **「个人设置 → 工作流管理」** 填入个人路径即可一键复制配置提示词给本机 Agent（Codex / Claude Code / DSH）；配合 **「令牌管理」** 签发的个人 API Token 与 `POST /api/v1/chat`，本地 Agent 干活时自动以当前员工的真实部门权限反查中台口径，打通云端与本机闭环。
- **同源上下文底座 · 分角色语境对齐**：全局安全红线 Prompt + 统一共享知识/代码底座 + 按部门差异化提示词（研发看底层实现与调用链，业务岗位自动切换为通俗业务语言），让跨部门围绕同一份事实底座高效协作。

<p align="center">
  <img src="assets/demo-settings.png" alt="DSH Enterprise Hub — 个人设置与工作流管理（账号管理 / 令牌管理 / 工作流管理 / 白名单管理）" width="100%">
</p>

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
- **管理后台免重启热治理（`v0.3`）**：管理员在 **「个人设置 → 技能包管理 / 工作流管理」** 中可直接可视化维护技能包定义、勾选绑定宿主机或插件内置 Skills、配置按组织多层级部门自底向上继承的权限矩阵、编辑工作流并实时同步至 `/.well-known/skills`；改动落盘至独立运行时覆写层（零破坏 GitOps YAML），并支持一键导出 YAML 与恢复默认。
- **按需开启的企业扩展（默认关闭，随用随开）**：
  - **模型目录与额度**（`providerDirectory` / `billingQuota`）：模型置顶/隐藏、按用户 Key 动态拉取 `/v1/models` 过滤及推荐角标、兼容 NewAPI / OneAPI 剩余额度展示；
  - **受控 MCP 治理**（`gatedMcp`）：白名单管控 Streamable HTTP MCP 服务及工具级实时拦截，管理员可在页面实时增删白名单；
  - **对外开放与本地协同**（`tokenOnboarding` / `wellKnownSkills` / `workflows`）：个人 API Token 管理、异步 HTTP Chat API（支持交互确认续接）、标准技能静态分发与本地工作流引导；
  - **共享库并发同步**（`gitSync`）：命中对应技能包时，会话前自动并发拉取共享只读库最新分支；
  - **安全重启预检**：管理员点击页面重启按钮前自动校验本地插件产物与 `dsh web --dump-config` 配置树，防止配置异常导致服务无法启动或退回原生页。

## 🚀 快速上手

### 按需依赖一览（先体验，再按需叠加）

| 使用场景 | 必需环境 | 暂不需要 |
| :--- | :--- | :--- |
| **本机 1 分钟尝鲜** | 仅 Node.js `>= 22` + `@deepseek-ai/dsh` | ❌ 飞书应用 ❌ Docker ❌ 手写 YAML |
| **接入飞书 / Lark 轻量自用或小团队** | + 飞书 / Lark 企业自建应用 | ❌ Docker（关闭沙箱或用管理员身份即可） |
| **企业全功能生产服务器** | + Docker 沙箱 + Nginx HTTPS | ❌ 外部数据库 / Redis |

### 1. 安装插件（随时可 1 条命令无痛卸载还原原版 DSH）

- **命令行安装（推荐，`dsh web`）**：

```bash
dsh plugin --profile web add dsh-enterprise-hub
```

- **图形界面安装**：打开 DSH Web 的 **插件 → 添加插件**，搜索 `dsh-enterprise-hub` 点击安装并启用。
- **无痛回退 / 卸载**：如需随时恢复原版 DSH，执行 `dsh plugin --profile web remove dsh-enterprise-hub` 并重启 `dsh web` 即可，不会破坏原有对话与配置。

<details>
<summary>从源码构建与沙箱镜像准备（仅启用 Docker 沙箱时需要）</summary>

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

### 2. 动线 A：个人本机 1 分钟体验（零配置、免飞书、免 Docker）

装完插件直接重启 `dsh web`。未配置飞书 / Lark 凭据时，启动终端会自动打印带一次性本机口令的 **`setup (首次配置引导)`** 链接（仅限本机 `127.0.0.1` 直连，外网/反代自动拒绝）：

1. 直接点击终端打印的引导链接；若从图形界面或后台启动看不到终端，可在本机终端执行 `cat ~/.dsh/enterprise_hub_setup_token` 获取一次性口令，粘贴到引导页解锁。
2. 点击 **「以本机体验管理员先逛逛」**，立即进入主工作台：
   - 对话栏已默认预置 **6 个需求全生命周期技能包**（业务调研 / 需求初稿 / 需求预审 / 测试用例 / 上线预审 / 故障分析），直接绑定插件内置的 9 个脱敏技能，开箱就能提问；
   - 点击左下角头像进入 **「个人设置 → 技能包管理 / 工作流管理」**，可直接体验可视化编辑、勾选内置技能与多层级部门权限矩阵；
   - 无需绑定额外个人 API Key，也无需安装 Docker，复用宿主已有模型即可体验；待后续配好飞书 / Lark OAuth 后，体验会话会自动失效。

### 3. 动线 B：接入飞书 / Lark（轻量自用 / 小团队）

按以下 4 步在 [飞书开放平台](https://open.feishu.cn/app)（国内版）或 [Lark Developer Console](https://open.larksuite.com/app)（国际版）创建应用：

1. **创建应用**：新建 **企业自建应用**，在「凭证与基础信息」获取 `App ID` 与 `App Secret`。
2. **启用网页应用**：在「添加应用能力」中开启 **网页应用**。
3. **配置回调地址**：在「安全设置 → 重定向 URL」添加 `https://<your-domain>/api/auth/lark/callback`（本机开发为 `http://127.0.0.1:3080/api/auth/lark/callback`）。
4. **按需开通权限并发布版本**：在「权限管理」开通邮箱 / 通讯录权限（完整权限对照表与常见排查见下方 [常见问题 · 飞书 / Lark 权限清单](#-常见问题)），最后在「版本管理与发布」中**创建版本并发布上线**（未发布版本会导致授权失败）。

**填入凭据并升级为管理员（免翻日志）**：
- **写入凭据（3 选 1，优先级从高到低）**：
  1. 在首次引导页选择 **飞书（国内版）** 或 **Lark（国际版）**，直接粘贴 `App ID` / `App Secret` 保存（自动以 `0600` 权限写入 `~/.dsh/.credentials.yaml` 并**免重启热生效**）；
  2. 或写入 `~/.dsh/.env`（追加 `LARK_APP_ID=...` 与 `LARK_APP_SECRET=...`）或通过进程环境变量 / `systemd` `EnvironmentFile` 注入；
  3. 或手动维护 `~/.dsh/.credentials.yaml`（需包含 `version: 1` 与 `refs:`，且执行 `chmod 600 ~/.dsh/.credentials.yaml`）。
- **绑定首位管理员**：用飞书 / Lark 登录后，打开左下角 **「个人设置 → 账号管理」** 一键复制 **账号 ID（`<tenantKey>:<openId>`）**，填入 `administratorUsers` 并重启即可解锁管理后台（管理员默认走宿主机工作区，本机不装 Docker 也能直接使用）。
- **本机轻量模式（可选）**：若本机未准备 Docker 镜像且希望所有人都复用 DSH 原生模型配置，可在 `~/.dsh/profiles/web/cordis.patch.yml` 的 `enterprise-hub.config` 下追加 `tenantDockerRuntime: { enabled: false }` 与 `primaryCredential: { required: false }`。

> ⚠️ **国内飞书用户提醒**：插件默认 `oauth.platform` 为国际版 `lark`，国内飞书请在引导页选择「飞书（国内版）」或在配置中显式设置 `oauth.platform: feishu`。

### 4. 配置策略目录（可选，进阶团队 GitOps 治理）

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

配置完成后重启 `dsh web`，访问入口将自动重定向至飞书 / Lark 授权登录页（本机若暂未构建 Docker 沙箱镜像或不想强制个人 API Key 门禁，可在 `base.yaml` 中临时将 `tenantDockerRuntime.enabled` 与 `primaryCredential.required` 设为 `false`）。

### 5. 部署到团队服务器（生产上线）

在一台 Linux 服务器（建议 4C8G+，已安装 Node.js 22+、Docker、Nginx）上供全员访问，按以下 4 步上线：

1. **准备工作区与沙箱镜像**：
   ```bash
   mkdir -p ~/dsh-shared-workspace ~/dsh-tenant-workspaces
   # 将团队需要全员只读共享的知识库/代码库克隆进 ~/dsh-shared-workspace
   # 若启用了 tenantDockerRuntime，构建租户沙箱基础镜像（从已安装插件目录构建）：
   docker build -t dsh-tenant-base:latest ~/.dsh/profiles/web/node_modules/dsh-enterprise-hub/docker
   ```
2. **用 `systemd` 常驻托管 `dsh web`**（仅监听本机回环 `127.0.0.1:3080`，安全交由反向代理对外暴露；管理员在页面点「重启」时也会由 `systemd` 自动拉起）：
   ```ini
   # /etc/systemd/system/dsh-web.service
   [Unit]
   Description=DSH Enterprise Hub Web Service
   After=network-online.target docker.service

   [Service]
   Type=simple
   User=<运行账号>
   WorkingDirectory=/home/<运行账号>
   ExecStart=/usr/bin/env dsh web --host 127.0.0.1 --port 3080
   Restart=always
   RestartSec=3

   [Install]
   WantedBy=multi-user.target
   ```
   ```bash
   sudo systemctl daemon-reload && sudo systemctl enable --now dsh-web
   ```
3. **配置 Nginx HTTPS + WebSocket 反向代理**（务必透传 `Upgrade/Connection` 与 `X-Forwarded-*`，并在 `base.yaml` 中配置 `publicBaseUrl: https://ai.example.com`）：
   ```nginx
   server {
       listen 443 ssl http2;
       server_name ai.example.com;
       # ssl_certificate / ssl_certificate_key 按实际证书填写
       client_max_body_size 100m;

       location / {
           proxy_pass http://127.0.0.1:3080;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection "upgrade";
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-Host $host;
           proxy_set_header X-Forwarded-Proto $scheme;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_read_timeout 3600s;
       }
   }
   ```
4. **绑定管理员与飞书回调**：
   * 在飞书/Lark 开放平台将网页重定向 URL 配置为 `https://ai.example.com/api/auth/lark/callback`；
   * 自己先用飞书登录一次，在 `base.yaml` 的 `administratorUsers` 填入 `<tenantKey>:<openId>`（可在启动日志或 `~/.dsh/` 用户目录记录中查看），重启 `sudo systemctl restart dsh-web` 即可正式面向全员开放。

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
| `bundledSkills` | `true` | 是否启用插件内置的 9 个开源全生命周期技能兜底（企业已有全套独立私有技能集时可设为 `false`） |
| `gitSync` | `enabled: false` | 会话触发前自动并发同步共享只读 Git 仓库（支持分支兜底规则） |
| `tenantDockerRuntime` | `enabled: true` | 容器资源限额、Skills 只读挂载、`extraEnv`（支持 `{{sharedRoot}}`/`{{userRoot}}`）、`extraSkillHelperFiles` 与 `larkCliProxy` |

完整字段参考：[cordis.patch.example.yml](./cordis.patch.example.yml) · [config/access-policy.example.yaml](./config/access-policy.example.yaml)。

## 🗺 路线图（Roadmap）

当前 `v0.3` 已完成企业多租户底座、9 个开箱全生命周期内置技能、可视化技能包/工作流热管理台与安全沙箱闭环；后续重点演进方向：

- [x] **技能包与工作流可视化热管理**：管理员后台在线编排技能包、关联 Skills、部门权限矩阵与工作流，免重启热生效且不破坏 GitOps YAML
- [ ] **技能包与工作流部门/个人级共创与审核发布**：支持多级角色提报、审核上架与版本回溯
- [ ] **带 ACL 权限的代码与非代码知识库**：统一接入代码仓库与企业文档 / Wiki / SOP，按组织架构继承可见权限
- [ ] **企业三层记忆层**：个人长期记忆 / 部门共享记忆 / 企业制度与历史经验记忆按权限分层沉淀与召回
- [ ] **更多企业身份源适配**：支持企业微信 / 钉钉 / 通用 OIDC（SSO）登录与组织同步
- [ ] **MCP 工具级三态治理 & HITL 人工审批**：升级为「允许 / 审批确认 / 禁用」，让高风险写操作经人工确认后闭环执行

## 🩹 常见问题

<details>
<summary>飞书 / Lark 企业自建应用需要开通哪些权限？为什么提示「未能同步部门」？</summary>

按你的实际使用范围按需开通即可（所有权限均为只读，无需写权限）：

| 使用场景 | 需开通的权限 Scope | 对应调用的开放平台接口 | 不开的影响 |
| :--- | :--- | :--- | :--- |
| **基础授权登录**（必需） | 在「应用能力」启用 **网页应用**（默认自带登录权限） | `authen/v2/oauth/token`<br>`authen/v1/user_info` | 无法发起授权登录 |
| **展示邮箱 / 按邮箱配白名单**（推荐） | `contact:user.email:readonly` | `authen/v1/user_info`（`email` 字段） | 账号页不展示邮箱，仅能用 `open_id` 配白名单 |
| **部门准入白名单 / 分部门策略**（按需） | `contact:user.department:readonly`<br>`contact:department.base:readonly` | `contact/v3/users/:id`<br>`contact/v3/departments/:id`<br>`contact/v3/departments/parent` | 部门查询返回 `-`；开启 `allowedRootDepartments` 后会触发 Fail-Close 拦截（HTTP 503） |

**两个最高频排查点**：
1. **通讯录权限范围（可见范围）**：即使开通了上述 Scope，也必须在应用后台确保 **可用范围 / 通讯录权限范围** 覆盖目标部门，否则接口仍返回空部门；
2. **忘记发布版本**：每次修改重定向 URL、新增权限或调整可见范围后，都必须在「版本管理与发布」中 **创建版本并发布上线** 才会生效。

</details>

<details>
<summary>技能包（skillPacks）和工作流（workflows）是插件自带的吗？和公司私有 Skill 会冲突吗？</summary>

**装完插件即开箱内置 9 个脱敏全生命周期技能（无需额外敲下载命令），同时采用「企业私有优先 > 开源内置兜底」双层覆盖机制，零冲突。**

- **装插件即开箱可用**：插件自带 [`skills/`](./skills/README.md) 目录（涵盖 `dsh-hub-client`、`hub-business-research`、`hub-prd-draft`、`hub-requirement-prereview`、`hub-test-case`、`hub-backend-workflow`、`hub-junit-runner`、`hub-release-check`、`hub-incident-analysis`），配合 [config/example](./config/example) 启动即可直接使用，无需额外下载；仅当**未部署中台想单独试用**，或**想拉一份到本机做二次定制覆盖**时，才可选运行 `npx skills add 0xtangping/dsh-enterprise-hub -g -y`。
- **双线零冲突**：所有内置技能均以 `hub-*` / `dsh-hub-client` 命名；运行时在 DSH 宿主（原生 `bundled` 低优先级）、Docker 租户沙箱与 `/.well-known/skills` 三处均遵循 **「企业宿主机目录优先，缺失才兜底开源」**。企业既有私有技能完全无需改名；若公司已维护全套独立私有技能、不希望管理员会话里出现内置 `hub-*`，在 `base.yaml` 中设置 `bundledSkills: false` 即可一键关闭。

</details>

<details>
<summary>不同部门的员工看到的模型、技能包和回复风格怎么隔离？</summary>

全部通过 `access-policy.yaml` 单一事实源控制：支持配置一级部门准入白名单（Fail-Close，未命中直接拒绝登录）、按部门指定可用模型列表与专属角色提示词，并可在技能包维度叠加个人凭据门禁与白名单门禁。

</details>

<details>
<summary>本地 IDE / CLI Agent（Codex / Claude Code / DSH）如何接入企业中台？</summary>

三步打通：1）管理员在 `extensions.yaml` 启用 `tokenOnboarding`、`wellKnownSkills` 与 `workflows`；2）员工在 **「个人设置 → 令牌管理」** 生成个人 API Token，并在 **「工作流管理」** 一键复制配置提示词到本机 Agent；3）本地 Agent 通过 `/.well-known/skills` 同步团队标准技能，通过 `POST /api/v1/chat` 以员工自身部门权限向中台提问。

</details>

<details>
<summary>租户 Docker 沙箱里需要安装公司内部 CLI 或 Python 工具怎么办？</summary>

建议采用二层镜像扩展（`FROM dsh-tenant-base:latest`），把内部 wheel / CLI 装入自定义镜像并在配置中指定镜像名，无需修改插件源码，后续升级插件零冲突。

</details>

<details>
<summary>为什么 <code>dsh plugin add</code> 装不到刚发布的 npm 最新版本？</summary>

DSH 内置的 pnpm 默认会跳过发布不足 24 小时的最新包版本；如需立刻安装刚发布的版本，请在命令中显式指定版本号，例如：`dsh plugin --profile web add dsh-enterprise-hub@0.3.0`。

</details>

<details>
<summary>本机开发不想配飞书应用，如何快速调试？</summary>

- **单人快速体验**：未配置 OAuth 时，直接通过首次启动引导页（`setup (首次配置引导)` 链接或 `cat ~/.dsh/enterprise_hub_setup_token`）点击「立即以本机体验管理员进入」即可；
- **多角色调试（管理员 / 普通员工 / 不同部门）**：仅在**本机回环地址（127.0.0.1 / localhost）**测试时，可在配置中临时开启 `oauth.allowMockAuth: true` 并配置 `oauth.mockUsers`，访问 `/api/auth/lark/login?mock=<user>` 切换模拟身份。**生产环境务必保持 `allowMockAuth: false`。**

</details>

<details>
<summary>怎么自定义公司名称、Logo 和帮助文档？</summary>

在 `configDir` 中创建 `branding.yaml` 与 `logo.svg`，配置 `appName`、`logoFile: ./logo.svg`、`supportContact` 与 `help` 即可完全替换为企业自有品牌，无需修改插件代码。

</details>

<details>
<summary>为什么点击管理员“重启 DSH”按钮时提示预检失败并拒绝重启？</summary>

这是内置的安全保护机制：当本地插件缺少构建产物（`lib/index.js`）、`node_modules` 链接缺失，或 `dsh web --dump-config` 校验发现配置异常时，系统会主动阻止退出进程，防止重启失败或退回原生登录页。按弹窗红字提示修复后再次点击即可。

</details>

## 💬 交流与反馈

- **功能建议 / 问题反馈**：欢迎直接提交 [GitHub Issues](https://github.com/0xtangping/dsh-enterprise-hub/issues)。
- **企业 AI 落地交流**：如果你也在推进企业级 AI 中台、多租户架构或团队工作流落地，欢迎扫码加微信交流（添加时请备注「DSH企业落地」）：

<p align="center">
  <img src="assets/contact-qr.png" alt="微信交流二维码" width="180">
</p>

## 🛠 开发与测试

```bash
npm install
npm run build
npm test
```

## License

[MIT](./LICENSE)
