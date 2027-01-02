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

<p align="center">
  <b>一个 MIT 插件，把单人版 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness (DSH)</a> 升级为全公司共用的多租户 AI 中台</b><br/>
  飞书 / Lark 登录 · 部门权限隔离 · 9 个开箱全生命周期技能 · 每用户 Docker 沙箱 · 本地 Agent 互联
</p>

<p align="center">
  <a href="#-为什么叫dsh-企业中台">为什么叫 DSH 企业中台</a> ·
  <a href="#-核心亮点以中台形态打通需求全生命周期全链路对齐">核心亮点</a> ·
  <a href="#-按角色看能做什么">按角色怎么用</a> ·
  <a href="#-快速上手">1 分钟尝鲜</a> ·
  <a href="#-团队生产部署">生产部署</a> ·
  <a href="#-架构与安全边界">架构与安全</a> ·
  <a href="#-常见问题">常见问题</a>
</p>

<p align="center">
  <img src="assets/demo.png" alt="DSH 企业中台（DSH Enterprise Hub）— 企业多租户 AI 中台与需求全生命周期技能包" width="100%">
</p>

## 💡 为什么叫「DSH 企业中台」

原版 DSH 面向个人开发者（无组织登录、所有人共享宿主机目录和全局 API Key）。但在真实企业落地 AI 时，最大的障碍从来不是“有没有接入模型”，而是**信息与能力的多重不对齐**：

- **上下文不对齐，信息流转变慢**：每个人掌握的业务与代码上下文各不相同；一个故障报出来，前端转后端、后端转运营，大量时间消耗在反复还原和对齐上下文。
- **Skill 未统一沉淀，交付水平参差**：个人提示词与 Skill 散落在各自电脑里，缺乏团队级沉淀，同一个需求由不同人来做，实现质量差异极大。
- **模型与 Harness 不一致，AI 能力参差**：每个人使用的模型、Harness 与工具链各不相同，导致 AI 的输出基线与能力边界难以统一。
- **跨部门各自为战，差异被成倍放大**：当范围扩展到**研发、产品、测试、运营**等部门，大家各用各的 AI，认知断层和口径冲突会被进一步放大。

因此，**`dsh-enterprise-hub`** 不只是给 DSH 套一层多租户外壳，而是以**「企业中台」**的形态在 DSH 内部补齐统一治理层——无需额外数据库或重型中间件，通过 YAML 单一事实源统一收口共享上下文底座、标准 Skill 资产、模型策略与组织权限，**实现需求全生命周期的全链路对齐**。

## 🎯 核心亮点：以中台形态，打通需求全生命周期全链路对齐

`dsh-enterprise-hub` 把团队的**共享知识、标准玩法和权限边界**统一沉淀在一个中台里，让网页端和每个人的本机 AI 工具协同运转：

- **网页端即点即用 · 覆盖需求全生命周期**：内置并支持可视化编排各阶段标准技能包（**业务调研 → 需求初稿 → 需求预审 → 测试用例 → 上线预审 → 故障分析**，也可按需扩展数据分析/智能问数）。管理员在页面上随时增改、免重启生效，新人不用背提示词，点一下就能按团队标准稳定输出。
- **本机 AI 互联 · 云端与本地打通**：研发平时习惯用的本机 Agent（Codex / Claude Code / DSH），在个人设置里一键复制配置即可接入中台——自动同步团队最新技能规范，写代码、做评审时还能直接以本人权限向中台查询最新业务规则，告别两边各干各的。
- **同一份事实底座 · 不同角色说不同“人话”**：所有部门共用同一套只读知识库与代码库，系统按部门自动切换表达方式——研发看到精准的实现细节与排查路径，产品和运营看到通俗易懂的业务规则，同时自动守住不泄露密钥与内部敏感信息的安全底线。

## 👥 按角色看能做什么

开箱内置 [**9 个脱敏全生命周期技能**](./skills/README.md)，通过 6 个云端技能包串联起「**业务调研 → 需求初稿 → 需求预审 → 测试用例 → 上线预审 → 故障分析**」，不同岗位进入后自动看到匹配自己角色的语言风格与工具边界：

| 角色 | 勾选技能包 / 入口 | 怎么用 | 得到什么 |
| :--- | :--- | :--- | :--- |
| **业务 / 运营** | `业务调研` / `需求初稿` | 直接用自然语言问现行规则，或粘贴粗粒度诉求/飞书文档 | 业务人话版现行规则说明，或对齐现行系统的标准 PRD 初稿 + 待拍板清单 |
| **产品经理** | `需求初稿` / `需求预审` | 发需求描述或飞书/Lark 文档链接 | 拉评审前先挑出 P0/P1 逻辑漏洞、口径冲突与缺失的逆向流程 |
| **测试工程师** | `测试用例` / `故障分析` | 发 PRD 文档或粘贴报错/日志现象 | 锚定真实代码状态机与后台路径的 16 列标准测试用例，或快速定位故障断点 |
| **研发工程师** | `上线预审` / `故障分析` + 本地工作流 | 网页端做发版前五大 P0 & SQL 红线审查；在「个人设置 → 工作流管理」一键复制配置到本机 Agent | 云端严守上线防漏，本地 Agent 自动复用团队研发规范与双类五维独立评审 |
| **团队管理员** | `个人设置 → 技能包 / 工作流 / 白名单管理` | 在网页端可视化编排技能包、勾选技能、配多层级部门权限与受控 MCP 白名单 | **免重启热生效**，不破坏 GitOps YAML，支持一键导出 YAML 与恢复默认 |

<p align="center">
  <img src="assets/demo-settings.png" alt="DSH Enterprise Hub — 个人设置与管理台（账号管理 / 令牌管理 / 工作流管理 / 技能包管理 / 白名单管理）" width="100%">
</p>

## 🚀 快速上手

> [!TIP]
> **零心理负担尝鲜**：本机体验不需要飞书应用、不需要 Docker、不需要写 YAML；随时可执行 `dsh plugin --profile web remove dsh-enterprise-hub` 一键卸载，100% 无痛还原原版 DSH。

### 按需准备环境

| 使用阶段 | 必需环境 | 暂不需要 |
| :--- | :--- | :--- |
| **1. 本机 1 分钟尝鲜** | 仅 Node.js `>= 22` + `@deepseek-ai/dsh` | ❌ 飞书应用 ❌ Docker ❌ 手写 YAML |
| **2. 接入飞书 / Lark 轻量自用** | + 飞书 / Lark 企业自建应用 | ❌ Docker（关闭沙箱或用管理员身份即可） |
| **3. 团队生产服务器** | + Docker 沙箱 + Nginx HTTPS | ❌ 外部数据库 / Redis |

### 第 1 步：安装插件

```bash
dsh plugin --profile web add dsh-enterprise-hub
```

> [!NOTE]
> **图形界面安装**：也可在 DSH Web 的 **插件 → 添加插件** 中搜索 `dsh-enterprise-hub` 一键安装。
> 如需立刻安装刚发布不足 24 小时的最新 npm 版本（绕过 pnpm 默认冷却期），请显式带版本号：`dsh plugin --profile web add dsh-enterprise-hub@0.4.2`。

<details>
<summary>进阶：从源码构建 / 构建 Docker 租户沙箱镜像（仅启用 Docker 沙箱时需要）</summary>

```bash
git clone https://github.com/0xtangping/dsh-enterprise-hub.git
cd dsh-enterprise-hub
npm install
npm run build

# 构建租户沙箱基础镜像（启用 tenantDockerRuntime 时需要）
docker build -t dsh-tenant-base:latest ./docker
```

如需在沙箱内追加团队私有 CLI（如内部 Python wheel 或命令行工具），推荐二层镜像扩展，升级插件零冲突：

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

### 第 2 步：本机 1 分钟体验（免飞书、免 Docker）

装完重启 `dsh web`，浏览器打开 `http://127.0.0.1:3080` 会自动进入 **初次启动引导页**（仅本机 `127.0.0.1` 零配置初装时开放，公网/反代自动关闭）：

1. 点击 **「立即以本机体验管理员进入」**，1 秒进入工作台；
2. 输入框下方已预置 **6 个开箱技能包**（业务调研 / 需求初稿 / 需求预审 / 测试用例 / 上线预审 / 故障分析），复用宿主机已有模型直接提问；
3. 点击左下角头像进入 **「个人设置 → 技能包管理 / 工作流管理」**，可直接体验可视化热编辑与多层级部门权限矩阵。

### 第 3 步：接入飞书 / Lark 登录（小团队轻量使用）

在 [飞书开放平台](https://open.feishu.cn/app)（国内版）或 [Lark Developer Console](https://open.larksuite.com/app)（国际版）完成 4 步：
1. 新建 **企业自建应用**，拿到 `App ID` 和 `App Secret`；
2. 在「添加应用能力」中开启 **网页应用**；
3. 在「安全设置 → 重定向 URL」添加 `https://<your-domain>/api/auth/lark/callback`（本机为 `http://127.0.0.1:3080/api/auth/lark/callback`）；
4. 按需开通邮箱/通讯录只读权限（见下方 [常见问题](#-常见问题)），并在「版本管理与发布」中**发布版本**。

随后在首次引导页直接选择 **飞书（国内版）** 或 **Lark（国际版）**，粘贴 `App ID` / `App Secret` 保存即可**免重启热生效**；登录后打开左下角 **「个人设置 → 账号管理」** 复制 **账号 ID（`<tenantKey>:<openId>`）** 填入 `administratorUsers` 即成为管理员。

> [!IMPORTANT]
> 插件默认 `oauth.platform` 为国际版 `lark`。国内飞书用户请在引导页勾选「飞书（国内版）」，或在配置中设置 `oauth.platform: feishu`。

<details>
<summary>其他凭据写入方式 & 本机无 Docker 轻量配置</summary>

- **凭据写入优先级（从高到低）**：
  1. 引导页保存（自动以 `0600` 权限写入 `~/.dsh/.credentials.yaml` 并热生效）；
  2. 写入 `~/.dsh/.env`（`LARK_APP_ID=...` / `LARK_APP_SECRET=...`）或通过 `systemd` `EnvironmentFile` 注入；
  3. 手动维护 `~/.dsh/.credentials.yaml`（含 `version: 1` 与 `refs:`，并 `chmod 600`）。
- **本机无 Docker 轻量模式**：在 `~/.dsh/profiles/web/cordis.patch.yml` 的 `enterprise-hub.config` 下追加 `tenantDockerRuntime: { enabled: false }` 与 `primaryCredential: { required: false }`，全员即可复用宿主模型体验。

</details>

## 🏢 团队生产部署

适合 4 vCPU / 8 GB RAM 及以上的 Linux 服务器（Node.js 22+、Docker、Nginx），全部策略文件支持 GitOps 目录管理：

1. **启用模块化配置目录**：复制 [config/example](./config/example) 到 `~/.dsh/enterprise-hub`，在 `~/.dsh/profiles/web/cordis.patch.yml` 中仅需一行入口：
   ```yaml
   - id: enterprise-hub
     config:
       configDir: ~/.dsh/enterprise-hub
   ```
2. **准备目录与沙箱镜像**：创建共享只读库与租户目录，按需构建 `dsh-tenant-base:latest`；
3. **配置 `systemd` 常驻与 Nginx HTTPS + WebSocket 反代**，并在 `base.yaml` 中设置 `publicBaseUrl: https://<your-domain>`。

<details>
<summary>展开完整生产部署清单（configDir 目录结构 / 内联配置 / systemd / Nginx 示例）</summary>

**模块化配置目录结构（未创建的文件自动跳过）**：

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

**准备共享工作区与租户沙箱镜像**：

```bash
mkdir -p ~/dsh-shared-workspace ~/dsh-tenant-workspaces
# 将团队只读文档/代码仓库 clone 到 ~/dsh-shared-workspace
# 启用 tenantDockerRuntime 时构建租户沙箱基础镜像：
docker build -t dsh-tenant-base:latest ~/.dsh/profiles/web/node_modules/dsh-enterprise-hub/docker
```

**`systemd` 服务托管（`Restart=always` 支持管理台安全一键重启）**：

```ini
# /etc/systemd/system/dsh-web.service
[Unit]
Description=DSH Enterprise Hub Web Service
After=network-online.target docker.service

[Service]
Type=simple
User=<service-user>
WorkingDirectory=/home/<service-user>
ExecStart=/usr/bin/env dsh web --host 127.0.0.1 --port 3080
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now dsh-web
```

**Nginx HTTPS + WebSocket 反向代理**：

```nginx
server {
    listen 443 ssl http2;
    server_name ai.example.com;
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

**极简单文件内联配置参考**（完整字段见 [cordis.patch.example.yml](./cordis.patch.example.yml)）：

```yaml
- id: enterprise-hub
  config:
    branding:
      appName: "我的团队 AI"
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
      required: false
      ref: LLM_API_KEY
```

</details>

<details>
<summary>展开 13 项核心配置块速查表（branding / oauth / extraCredentials / gatedMcp / gitSync 等）</summary>

| 配置块 | 默认状态 | 说明 |
| :--- | :--- | :--- |
| `branding` | 默认通用文案 | 站点名称 `appName`、侧边栏/登录页 `logoSvg`、`supportContact`、`emailPlaceholder` 与定制帮助弹窗 `help` |
| `oauth` | `platform: lark`, `allowMockAuth: false` | 切换飞书/Lark 端点或私有化地址，支持本机开发 `mockUsers` |
| `primaryCredential` | `enabled: true`, `required: true`, `ref: LLM_API_KEY` | 主模型个人 API Key 隔离与登录门禁（直连 DeepSeek 官方改 `ref: DEEPSEEK_API_KEY`；接中转站填对应 `apiKeyEnv`；共享宿主全局 Key 设 `required: false`） |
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

</details>

## 🗂 架构与安全边界

```mermaid
flowchart LR
    U["员工浏览器 Web"] --> G["DSH Enterprise Hub 控制层"]
    LA["本地 IDE / CLI Agent"] -->|"Personal Token + Chat API / Skills"| G
    G -->|"OAuth + 部门树同步"| L["飞书 / Lark 开放平台"]
    G --> P["YAML 策略引擎<br/>RBAC · 技能包 · 凭据隔离 · MCP 白名单"]
    P --> S["每用户 Docker 沙箱容器"]
    S -->|"只读挂载"| R["共享只读知识库 / 代码库"]
    S -->|"可写挂载 + 配额"| W["用户独立私有工作区"]
    S -->|"受限本机代理"| C["宿主机 lark-cli / 外部 MCP"]
```

> [!WARNING]
> **生产环境安全底线**：务必保持 `oauth.allowMockAuth: false`；未配置 `administratorUsers` 时系统默认无管理员（Fail-Close）；开启 `allowedRootDepartments` 后未命中白名单的一级部门会被直接拒绝登录。

<details>
<summary>查看完整安全防线明细（传输校验 / 沙箱隔离 / 凭据加密 / 安全重启门禁）</summary>

- **默认 Fail-Close**：未配置 `administratorUsers` 时默认无管理员；生产环境强制关闭 `allowMockAuth`；支持一级部门准入白名单。
- **传输与写入防线**：HTTP / WebSocket 双向校验登录态与跨站 Origin/CSRF；共享工作区对普通用户严格只读；上传接口强制校验扩展名、累计配额与可执行文件 Magic Header。
- **沙箱与凭据隔离**：租户容器启用 `CapDrop: ALL`、`no-new-privileges:true` 及 CPU/内存/PID 限额；用户个人凭据采用 AES-256-GCM 加密落盘，按用户隔离注入；普通用户会话仅放行脱敏正文搜索（锁定 `title/prompt/response`、剔除 subagent）、轮次导览、未读红点与快捷键速查，严禁透出内部工具/思考链。
- **安全重启门禁**：管理员通过页面触发重启前，服务端先校验本地插件产物与 `dsh web --dump-config` 配置树，防止配置异常导致服务无法启动或退回原生页。

</details>

## 🗺 路线图（Roadmap）

当前 **`v0.4`** 已完成 DSH `0.4.0-rc.2` 与 `0.3.x` 双版本兼容、9 个开箱全生命周期内置技能、可视化技能包/工作流热管理台、普通用户安全增强（正文搜索/轮次导览/未读提醒/快捷键）与安全沙箱闭环；后续演进方向：

- [x] **技能包与工作流可视化热管理**：管理员后台在线编排技能包、关联 Skills、部门权限矩阵与工作流，免重启热生效且不破坏 GitOps YAML
- [x] **DSH 0.4 双版本兼容与普通用户安全体验升级**：兼容 0.3/0.4 协议与新插槽，安全放开正文搜索、轮次导览、未读红点与 `Cmd+/` 快捷键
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
<summary>怎么做模型接入？支持 DeepSeek 官方 Key 和自建中转站吗？</summary>

**都支持，且均支持按员工独立绑定个人 API Key（AES-256-GCM 加密隔离、互不串号），也支持全员共享宿主机统一 Key**，按团队现状三选一配置即可：

1. **直连 DeepSeek 官方 API Key**：在 `base.yaml` 中将 `primaryCredential.ref` 设为 `DEEPSEEK_API_KEY`（与 DSH 内置 `deepseek-official` 路由一致），并删除或关闭 `models.yaml` 中指向中转站的 `dynamicCatalog` / `billingQuota`；
2. **接入企业自建中转站（NewAPI / One-API / LiteLLM 等）**：将 `primaryCredential.ref` 设为与 `llm-pi-ai` 路由的 `apiKeyEnv` 一致的变量名（默认 `LLM_API_KEY`），可按需配合 `models.yaml` 实现按个人 Key 自动过滤可用模型与左下角额度展示；
3. **团队共享宿主机统一 Key**：将 `primaryCredential.required` 设为 `false`，全员登录后免填 Key，直接复用宿主机已配置的模型。

> 注意：DSH 自带的 **DeepSeek 账号扫码登录**（非 API Key）属于宿主机全局单账号态，不支持按人隔离，企业多租户部署请使用 API Key 路由。

</details>

<details>
<summary>内置的 9 个技能包和公司私有 Skill 会冲突吗？</summary>

**装完插件即开箱内置 9 个脱敏全生命周期技能（无需额外下载），同时采用「企业私有优先 > 开源内置兜底」双层覆盖机制，零冲突。**

- **装插件即开箱可用**：内置 [`skills/`](./skills/README.md) 覆盖 `dsh-hub-client`、`hub-business-research`、`hub-prd-draft`、`hub-requirement-prereview`、`hub-test-case`、`hub-backend-workflow`、`hub-junit-runner`、`hub-release-check`、`hub-incident-analysis`；如需单独安装到本机 Agent，可运行 `npx skills add 0xtangping/dsh-enterprise-hub -g -y`。
- **双线零冲突**：企业宿主机 `~/.agents/skills/` 中存在同名技能时永远优先使用私有版本；若公司已有全套私有技能，在 `base.yaml` 中设置 `bundledSkills: false` 即可一键关闭开源内置兜底。

</details>

<details>
<summary>不同部门看到的模型、技能包和回复风格怎么隔离？</summary>

全部通过 `access-policy.yaml` 单一事实源控制：支持一级部门准入白名单、按部门指定可用模型与专属角色提示词（研发看代码细节，业务看通俗业务语言），并可在技能包维度叠加个人凭据门禁与白名单门禁。

</details>

<details>
<summary>本地 IDE / CLI Agent（Codex / Claude Code / DSH）如何接入企业中台？</summary>

三步打通：1）管理员在 `extensions.yaml` 启用 `tokenOnboarding`、`wellKnownSkills` 与 `workflows`；2）员工在 **「个人设置 → 令牌管理」** 生成个人 API Token，并在 **「工作流管理」** 一键复制配置提示词到本机 Agent；3）本地 Agent 通过 `/.well-known/skills` 同步团队标准技能，通过 `POST /api/v1/chat` 以员工自身部门权限向中台提问。

</details>

<details>
<summary>为什么 <code>dsh plugin add</code> 装不到刚发布的 npm 最新版本？</summary>

DSH 内置的 pnpm 默认会跳过发布不足 24 小时的最新包版本；如需立刻安装刚发布的版本，请在命令中显式指定版本号，例如：`dsh plugin --profile web add dsh-enterprise-hub@0.4.2`。

</details>

<details>
<summary>本机开发不想配飞书应用，如何快速调试？</summary>

- **单人快速体验**：零配置初装且未配 OAuth 时，直接打开 `http://127.0.0.1:3080` 点击「立即体验」即可；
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

## 📄 License

[MIT](./LICENSE)
