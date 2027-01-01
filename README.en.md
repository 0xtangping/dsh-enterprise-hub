<h1 align="center">DSH Enterprise Hub</h1>

<p align="center">
  <a href="./README.md">简体中文</a> | English
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-enterprise-hub"><img alt="npm" src="https://img.shields.io/npm/v/dsh-enterprise-hub?color=4d6bfe&label=npm"></a>
  <a href="https://www.npmjs.com/package/dsh-enterprise-hub"><img alt="downloads" src="https://img.shields.io/npm/dm/dsh-enterprise-hub?color=4d6bfe"></a>
  <a href="https://github.com/0xtangping/dsh-enterprise-hub/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/0xtangping/dsh-enterprise-hub"></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-green.svg"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D22.0.0-339933">
</p>

<p align="center">
  <b>One MIT plugin to turn single-user <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness (DSH)</a> into a self-hosted multi-tenant Enterprise AI Hub</b><br/>
  Lark / Feishu OAuth · Org RBAC · 9 Lifecycle Skills Included · Per-User Docker Sandboxes · Local Agent Connectivity
</p>

<p align="center">
  <a href="#-30-second-overview-vanilla-dsh-vs-enterprise-hub">30-Sec Overview</a> ·
  <a href="#-what-each-role-gets">By Role</a> ·
  <a href="#-quick-start">Quick Start</a> ·
  <a href="#-team-production-deployment">Production</a> ·
  <a href="#-architecture--security">Architecture</a> ·
  <a href="#-faq">FAQ</a>
</p>

<p align="center">
  <img src="assets/demo.png" alt="DSH Enterprise Hub — Multi-Tenant Enterprise AI Hub & Requirement-Lifecycle Skill Packs" width="100%">
</p>

## ⚡ 30-Second Overview: Vanilla DSH vs. Enterprise Hub

| Area | Vanilla DSH (Single-User) | With `dsh-enterprise-hub` (Enterprise Hub) |
| :--- | :--- | :--- |
| **Auth & Org RBAC** | Local single-user, no org login | **Lark (International) & Feishu (CN) OAuth** with automatic org/department sync & Fail-Close allowlists |
| **Workspace Isolation** | Direct host directory access | **Dual workspaces**: shared read-only knowledge/code base + private writable per-user workspace (optional Docker sandbox) |
| **Team Skills** | Prompts scattered on laptops | **9 bundled lifecycle skills** + visual hot-editable Skill Packs & department matrix — zero restart |
| **API Keys & Billing** | Shared global key | Per-user encrypted API keys (AES-256-GCM), dynamic model catalog & quota indicator |
| **Local Agent Sync** | Disconnected from Web hub | **Personal API Tokens + Workflows + `/.well-known/skills`** let Codex / Claude Code / DSH query the hub under real org RBAC |
| **DSH Compatibility** | — | **`v0.4` dual-compatible** with DSH `0.4.0-rc.2` and `0.3.x`, safely enabling body search, turn outline, unread badges & `Cmd+/` shortcuts |

## 👥 What Each Role Gets

Out of the box, the plugin ships [**9 sanitized enterprise lifecycle skills**](./skills/README.md) wired into 6 default Skill Packs (**Business Research → PRD Draft → PRD Pre-Review → Test Case → Release Check → Incident Analysis**):

| Role | Skill Packs / Entry | How They Use It | Output |
| :--- | :--- | :--- | :--- |
| **Business / Ops** | `Business Research` / `PRD Draft` | Ask questions in plain language or paste rough requests / Lark docs | Plain-language rules grounded in real code, or a structured PRD draft with decision checklist |
| **Product Managers** | `PRD Draft` / `PRD Pre-Review` | Paste a requirement description or Lark/Feishu doc link | Catch P0/P1 logic gaps, conflicting rules & missing rollback paths before dev kickoff |
| **QA Engineers** | `Test Case` / `Incident Analysis` | Provide a PRD doc or error logs/symptoms | 16-column standard test cases anchored to real state machines & regressions, or root-cause traces |
| **Engineers** | `Release Check` / `Incident Analysis` + Local Workflows | Pre-release branch, P0 risk & SQL gate on Web; copy workflow setup prompt in **Settings → Workflows** for local agents | Consistent pre-release guardrails + two-lens (Logic + Risk) fresh-context code review locally |
| **Admins** | `Settings → Skill Packs / Workflows / Whitelist` | Visually edit packs, bind host/bundled skills, configure department matrices & gated MCP allowlists | **Hot-reloaded without restart**, preserving GitOps YAML with one-click export & reset |

<p align="center">
  <img src="assets/demo-settings.png" alt="DSH Enterprise Hub — Personal Settings & Admin Console (Account / Tokens / Workflows / Skill Packs / Whitelist)" width="100%">
</p>

## 🚀 Quick Start

> [!TIP]
> **Zero-risk local trial**: Try it locally with no Feishu/Lark app, no Docker, and no YAML. Uninstall anytime with `dsh plugin --profile web remove dsh-enterprise-hub` to return to vanilla DSH cleanly.

### Prerequisites by Stage

| Stage | Required | Not Needed Yet |
| :--- | :--- | :--- |
| **1. 1-Minute Local Trial** | Node.js `>= 22` + `@deepseek-ai/dsh` | ❌ Lark/Feishu App ❌ Docker ❌ YAML |
| **2. Small Team with OAuth** | + Lark / Feishu custom web app | ❌ Docker (disable sandbox or use admin role) |
| **3. Production Server** | + Docker sandbox + Nginx HTTPS | ❌ External DB / Redis |

### 1. Install the Plugin

```bash
dsh plugin --profile web add dsh-enterprise-hub
```

> [!NOTE]
> **GUI install**: Open DSH Web → **Plugins → Add Plugin**, search `dsh-enterprise-hub`, and enable it.
> To install a version published within the last 24 hours (bypassing pnpm's cooldown), specify the version explicitly: `dsh plugin --profile web add dsh-enterprise-hub@0.4.1`.

<details>
<summary>Advanced: Build from source / Docker tenant sandbox image</summary>

```bash
git clone https://github.com/0xtangping/dsh-enterprise-hub.git
cd dsh-enterprise-hub
npm install
npm run build

# Build tenant sandbox base image (only needed when tenantDockerRuntime is enabled)
docker build -t dsh-tenant-base:latest ./docker
```

Extend `dsh-tenant-base:latest` with a second-layer Dockerfile to bundle internal CLIs without modifying plugin source:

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

### 2. 1-Minute Local Trial (Zero Config)

Restart `dsh web` and open `http://127.0.0.1:3080` to reach the **Initial Setup Wizard** (strictly limited to localhost loopback on fresh unconfigured installs; automatically fail-closed in production):

1. Click **Enter as Local Trial Admin** — lands in the workspace immediately with 6 pre-wired lifecycle Skill Packs;
2. Open **Personal Settings → Skill Packs / Workflows** (bottom-left avatar) to test visual hot management;
3. Reuses your host DSH models with no Docker or extra keys required.

### 3. Connect Lark / Feishu OAuth

Create a custom enterprise app in [Lark Developer Console](https://open.larksuite.com/app) or [Feishu Open Platform](https://open.feishu.cn/app):
1. Copy `App ID` and `App Secret`;
2. Enable **Web App** capability;
3. Add redirect URL `https://<your-domain>/api/auth/lark/callback` (or `http://127.0.0.1:3080/api/auth/lark/callback` locally);
4. Enable read-only email/department scopes as needed (see [FAQ](#-faq)) and **publish an app version**.

Paste `App ID` / `App Secret` into the setup wizard to hot-activate OAuth without restarting, then copy your `<tenantKey>:<openId>` from **Personal Settings → Account** into `administratorUsers`.

> [!IMPORTANT]
> `oauth.platform` defaults to `lark` (international). For Feishu China, choose **Feishu** in the wizard or set `oauth.platform: feishu`.

## 🏢 Team Production Deployment

Recommended host: Linux server with 4 vCPU / 8 GB RAM+, Node.js 22+, Docker, and Nginx.

1. Copy [config/example](./config/example) to `~/.dsh/enterprise-hub` and reference it in `~/.dsh/profiles/web/cordis.patch.yml`:
   ```yaml
   - id: enterprise-hub
     config:
       configDir: ~/.dsh/enterprise-hub
   ```
2. Prepare shared read-only repos (`~/dsh-shared-workspace`), tenant workspaces (`~/dsh-tenant-workspaces`), and the `dsh-tenant-base:latest` Docker image;
3. Run `dsh web --host 127.0.0.1 --port 3080` under `systemd` behind an Nginx HTTPS + WebSocket reverse proxy, and set `publicBaseUrl: https://<your-domain>` in `base.yaml`.

<details>
<summary>Expand full production templates (configDir layout / systemd / Nginx / config reference)</summary>

```text
~/.dsh/enterprise-hub/
├── base.yaml            # OAuth, workspaces, admins, primary credential, Docker sandbox
├── branding.yaml        # Brand name, logo (supports logoFile: ./logo.svg), help modal
├── logo.svg             # Custom SVG mark
├── access-policy.yaml   # Department allowlist, guardrails, models, lifecycle skill packs
├── prompts/             # Optional markdown prompts
├── credentials.yaml     # Extra per-user credentials
├── templates/           # Optional credential config templates
├── models.yaml          # providerDirectory & billingQuota
└── extensions.yaml      # gatedMcp / wellKnownSkills / workflows / tokenOnboarding / gitSync
```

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

Full reference: [cordis.patch.example.yml](./cordis.patch.example.yml) · [config/access-policy.example.yaml](./config/access-policy.example.yaml).

</details>

## 🗂 Architecture & Security

```mermaid
flowchart LR
    U["Employee Browser (Web)"] --> G["DSH Enterprise Hub Control Plane"]
    LA["Local IDE / CLI Agent"] -->|"Personal Token + Chat API / Skills"| G
    G -->|"OAuth + Org Sync"| L["Lark / Feishu Open Platform"]
    G --> P["YAML Policy Engine<br/>RBAC · Skill Packs · Credentials · Gated MCP"]
    P --> S["Per-User Docker Sandbox"]
    S -->|"Read-only Bind"| R["Shared Knowledge / Code Base"]
    S -->|"Writable + Quota"| W["Private Tenant Workspace"]
    S -->|"Restricted Proxy"| C["Host lark-cli / External MCP"]
```

> [!WARNING]
> **Production security baseline**: Always keep `oauth.allowMockAuth: false`. With no `administratorUsers`, no account gets admin privileges (Fail-Close). Enabling `allowedRootDepartments` rejects unlisted root departments by default.

<details>
<summary>Security boundaries detail (CSRF / Sandbox / AES-256-GCM / Safe Restart)</summary>

- **Fail-Close defaults**: Strict Origin/CSRF and session verification on HTTP & WebSocket; shared workspace is read-only for non-admins; uploads validate extensions, cumulative quotas, and executable magic headers.
- **Container & credential isolation**: Tenant containers run with `CapDrop: ALL`, `no-new-privileges:true`, and CPU/memory/PID caps; personal credentials are encrypted at rest with AES-256-GCM and injected per tenant; ordinary-user search is locked to `title/prompt/response` with subagents stripped.
- **Pre-flight restart gate**: Admin-triggered restarts validate local plugin build output and `dsh web --dump-config` before exiting.

</details>

## 🗺 Roadmap

`v0.4` delivers DSH `0.4.0-rc.2` / `0.3.x` dual compatibility, 9 bundled lifecycle skills, visual hot-managed Skill Packs & Workflows, and safe ordinary-user enhancements (body search, turn outline, unread badges, shortcuts):

- [x] **Visual hot-managed Skill Packs & Workflows** (zero restart, GitOps-safe runtime override layer)
- [x] **DSH 0.4 dual compatibility & safe ordinary-user features** (body search, turn outline, unread status, `Cmd+/`)
- [ ] **Department/personal skill & workflow co-creation with review publishing**
- [ ] **ACL-aware unified code & document knowledge base**
- [ ] **Three-tier enterprise memory (personal / department / org)**
- [ ] **Additional enterprise IdPs (WeCom / DingTalk / generic OIDC)**
- [ ] **Three-state MCP governance (`allow / confirm / deny`) & HITL approval**

## 🩹 FAQ

<details>
<summary>Which Lark / Feishu permissions are needed? Why is department sync empty?</summary>

| Feature | Required Read-Only Scope | API Called |
| :--- | :--- | :--- |
| **Basic OAuth Login** (required) | Enable **Web App** capability | `authen/v2/oauth/token`, `authen/v1/user_info` |
| **Email display & allowlist** | `contact:user.email:readonly` | `authen/v1/user_info` |
| **Department RBAC & allowlist** | `contact:user.department:readonly`, `contact:department.base:readonly` | `contact/v3/users/:id`, `contact/v3/departments/*` |

Make sure the app's **Contacts visibility scope** covers target departments and that you **publish a new app version** after every permission or redirect URL change.

</details>

<details>
<summary>Do bundled skills conflict with our private company skills?</summary>

No. Host skills in `~/.agents/skills/` always take precedence over bundled `hub-*` skills across Web, Docker sandboxes, and `/.well-known/skills`. Set `bundledSkills: false` in `base.yaml` to disable bundled fallbacks completely.

</details>

<details>
<summary>Why doesn't <code>dsh plugin add</code> install a newly published npm version immediately?</summary>

DSH's embedded pnpm skips versions published less than 24 hours ago by default. Specify the exact version instead: `dsh plugin --profile web add dsh-enterprise-hub@0.4.1`.

</details>

## 💬 Community & Feedback

- **Issues & feature requests**: [GitHub Issues](https://github.com/0xtangping/dsh-enterprise-hub/issues)
- **WeChat group / enterprise rollout discussion** (add note `DSH Enterprise`):

<p align="center">
  <img src="assets/contact-qr.png" alt="WeChat QR" width="180">
</p>

## 🛠 Development & Testing

```bash
npm install
npm run build
npm test
```

## 📄 License

[MIT](./LICENSE)
