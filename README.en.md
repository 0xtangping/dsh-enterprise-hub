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

> Turn single-user **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** into a self-hosted multi-tenant **Enterprise AI Hub**: one MIT plugin for **Lark/Feishu OAuth, organization RBAC, requirement-lifecycle Skill Packs, per-user Docker sandboxes, encrypted credential isolation, and local Agent connectivity** — achieving end-to-end alignment across the entire requirement lifecycle.

<p align="center">
  <img src="assets/demo.png" alt="DSH Enterprise Hub — Multi-Tenant Enterprise AI Hub & Requirement-Lifecycle Skill Packs" width="100%">
</p>

## Why an "Enterprise AI Hub"

Out-of-the-box DSH is built for individual developers (no organization sign-in, shared host directories and global API keys). In real enterprise AI adoption, the hardest bottleneck is rarely model access itself — it is **multi-layer misalignment across the organization**:

- **Context misalignment slows handoffs**: Everyone holds a different slice of business and codebase context. When an incident fires, tickets bounce from frontend → backend → operations, burning time re-aligning context at every hop.
- **Unstandardized skills cause uneven delivery**: Personal prompts and skills stay scattered on individual machines without team-level curation, so the same requirement produces wildly different quality across engineers.
- **Fragmented models & harnesses create capability gaps**: Different people run different models, harnesses, and toolchains, leaving no consistent quality baseline.
- **Cross-department silos amplify the gap**: As adoption expands across **Engineering, Product, QA, and Operations**, every team using its own isolated AI magnifies knowledge drift and conflicting definitions.

That is why **`dsh-enterprise-hub`** is designed as an **Enterprise AI Hub** rather than just a multi-tenant shell — adding a complete governance layer directly inside DSH with zero external database or heavyweight infrastructure, driven by YAML as a single source of truth to unify shared context, curated skills, models, and permissions across the **entire requirement lifecycle**.

## 🎯 Core Highlight: End-to-End Requirement-Lifecycle Alignment via One Hub

`dsh-enterprise-hub` converges scattered individual AI usage into governed organizational capabilities through **Web Hub Skill Packs + Local Workflow Distribution + Department Policies**:

- **Web Hub · Requirement-Lifecycle Skill Packs (`skillPacks`)**: Centrally define and curate stage packs in `access-policy.yaml` (e.g., **Business Research → PRD Pre-Review → Release Check → Incident Analysis → Data Analytics → Smart BI**). Each pack binds curated instructions, underlying Skills, credential gates, whitelist checks, and shared-repo sync rules — automatically synchronized between frontend UI and backend enforcement.
- **Local Agents · Workflow Onboarding & Skill Distribution (`workflows` + `/.well-known/skills`)**: Admins declare standardized team engineering/review/delivery workflows in `extensions.yaml`. Users open **Personal Settings → Workflows**, enter their local paths, and copy a ready-to-run setup prompt for local agents (Codex / Claude Code / DSH). Combined with personal API Tokens (**Tokens** tab) and `POST /api/v1/chat`, local agents query the hub under the employee's real department permissions.
- **Shared Context Foundation · Role-Aware Alignment**: Combine global security guardrails, a single shared knowledge/code foundation, and department-level prompts (technical implementation details for engineering vs. plain business language for non-technical teams) so every department collaborates on the same source of truth.

<p align="center">
  <img src="assets/demo-settings.png" alt="DSH Enterprise Hub — Personal Settings & Workflows Management (Account / Tokens / Workflows / Whitelist)" width="100%">
</p>

## ✨ Features

- **Feishu & Lark OAuth**: One-line `oauth.platform: feishu | lark` switching plus custom OpenAPI endpoints; automatic department hierarchy sync and optional top-level department Fail-Close allowlist.
- **Dual-Workspace Isolation**:
  - **Shared Read-Only Workspace** (`sharedWorkspacePath`): Organization-wide read-only search over shared knowledge/code repositories with strict write blocking.
  - **Independent Private Workspace** (`independentWorkspaceRoot`): Per-user isolated directories, cumulative upload quotas, and executable Magic Header upload defense.
- **Per-User Docker Sandboxes**: Dedicated containers for non-admin users mounting read-only shared folders, authorized Skills, and writable personal storage, with CPU/memory/PID limits, optional host `lark-cli` proxy, and templated environment variables.
- **YAML-Driven RBAC (SSOT)**: Centrally govern department admission, global safety prompts, allowed model catalogs, and skill pack access in `access-policy.yaml`.
- **Encrypted Per-User Credentials (AES-256-GCM)**:
  - Personal primary LLM API Key binding with optional mandatory login gate;
  - Unlimited `extraCredentials` (analytics platforms / internal CLIs) with keyless config template rendering, online pre-save verification probes, and per-tenant subprocess env isolation.
- **Zero-Restart Admin Console (`v0.3`)**: Administrators can manage Skill Packs, bind local or bundled Skills via checkboxes, configure bottom-up hierarchical department permission matrices, and edit Workflows (auto-synced to `/.well-known/skills`) directly inside **Personal Settings** — persisted to an isolated runtime override store (zero GitOps YAML conflicts) with one-click YAML export and reset.
- **Opt-In Enterprise Extensions (disabled by default)**:
  - **Model Directory & Quota** (`providerDirectory` / `billingQuota`): Pin/hide providers, dynamic `/v1/models` filtering & recommended badges per user key, NewAPI/OneAPI balance widget;
  - **Gated MCP Governance** (`gatedMcp`): Whitelist-controlled Streamable HTTP MCP servers with real-time tool-level enforcement and in-app admin whitelist UI;
  - **Open API & Local Synergy** (`tokenOnboarding` / `wellKnownSkills` / `workflows`): Personal API Tokens, async HTTP Chat API with interactive continuation, `/.well-known/skills` static distribution, and workflow onboarding;
  - **Concurrent Shared Repo Sync** (`gitSync`): Automatically syncs shared read-only Git repositories before matching skill-pack sessions;
  - **Safe Restart Preflight**: Validates local plugin build artifacts and `dsh web --dump-config` before allowing admin-triggered restarts, preventing broken startups or fallback to the native token screen.

## 🚀 Quick Start

### Progressive Dependencies (Try First, Add Only What You Need)

| Mode | Required | Not Needed |
| :--- | :--- | :--- |
| **1-Minute Local Trial** | Node.js `>= 22` + `@deepseek-ai/dsh` only | ❌ Feishu/Lark App ❌ Docker ❌ Hand-written YAML |
| **Lightweight Team / Personal OAuth** | + Feishu / Lark Custom App | ❌ Docker (disable sandbox or use admin role) |
| **Full Enterprise Production Server** | + Docker Sandbox + Nginx HTTPS | ❌ External DB / Redis |

### 1. Install (One-Command Rollback Anytime)

- **CLI (recommended for `dsh web`)**:

```bash
dsh plugin --profile web add dsh-enterprise-hub
```

- **Web UI**: Open **Plugins → Add Plugin**, search `dsh-enterprise-hub`, install and enable.
- **Zero-risk Uninstall**: To restore vanilla DSH anytime without touching your sessions or settings, run `dsh plugin --profile web remove dsh-enterprise-hub` and restart `dsh web`.

<details>
<summary>Build from source & prepare sandbox base image (only when enabling Docker sandbox)</summary>

```bash
git clone https://github.com/0xtangping/dsh-enterprise-hub.git
cd dsh-enterprise-hub
npm install
npm run build

# Build tenant sandbox base image (needed for tenantDockerRuntime)
docker build -t dsh-tenant-base:latest ./docker
```

To install internal CLIs into tenant sandboxes without forking this repo, extend the base image with a second-layer Dockerfile:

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

### 2. Path A: 1-Minute Local Trial (Zero Config, No OAuth App, No Docker)

Restart `dsh web` right after installing. When Feishu / Lark OAuth credentials are not configured yet, `dsh web` prints a loopback-only **`setup (首次配置引导)`** URL containing a one-time `Setup Token` (strictly limited to direct `127.0.0.1` access; rejected behind proxies or remote hosts):

1. Click the setup link in your terminal; if you installed via the Web UI or run `dsh web` in the background, run `cat ~/.dsh/enterprise_hub_setup_token` in a local shell to read the `0600` token and unlock the page.
2. Click **"Enter as Local Trial Admin"** to open the workspace immediately:
   - **6 requirement-lifecycle Skill Packs** (Business Research / PRD Draft / Requirement Pre-Review / Test Case / Release Check / Incident Analysis) are preloaded out of the box and wired to the 9 bundled skills;
   - Open **Personal Settings → Skill Packs / Workflows** to try live visual editing and the multi-level department permission matrix;
   - No per-user API key gate and no Docker required — reuses your host models and is automatically revoked the moment real OAuth credentials are configured.

### 3. Path B: Connect Feishu / Lark (Lightweight Personal / Small Team)

Complete these 4 steps in the [Feishu Open Platform](https://open.feishu.cn/app) (China) or [Lark Developer Console](https://open.larksuite.com/app) (Global):

1. **Create App**: Create an **Enterprise Custom App** and copy its `App ID` and `App Secret`.
2. **Enable Web App**: Under **Add Features**, enable **Web App**.
3. **Set Redirect URL**: Under **Security Settings → Redirect URLs**, add `https://<your-domain>/api/auth/lark/callback` (local dev: `http://127.0.0.1:3080/api/auth/lark/callback`).
4. **Grant Scopes & Publish a Version**: Grant email/contact read scopes as needed (see the full scope table & troubleshooting in [FAQ · Feishu / Lark App Scopes](#-faq)), then **create and publish a version** under **Version Management & Release** (unpublished apps fail OAuth).

**Save Credentials & Promote Your First Admin**:
- **Supply credentials (any of 3 ways, highest precedence first)**:
  1. **First-Run Setup Page** (recommended — select Feishu or Lark, submit `App ID` / `App Secret`, writes `~/.dsh/.credentials.yaml` at `0600` and **hot-reloads without restart**);
  2. **`~/.dsh/.env`** (`LARK_APP_ID=...` and `LARK_APP_SECRET=...`) or process / `systemd` `EnvironmentFile` variables;
  3. **Manual `~/.dsh/.credentials.yaml`** (`version: 1` + `refs:` layout with `chmod 600`).
- **Promote yourself to Admin**: After signing in with Feishu / Lark, open **Personal Settings → Account** and click **Copy** next to your **Account ID (`<tenantKey>:<openId>`)**, add it to `administratorUsers`, and restart (admins run on host workspaces and do not require Docker).
- **Lightweight no-Docker mode (optional)**: To skip Docker sandboxes and per-user LLM key gates locally, set `tenantDockerRuntime: { enabled: false }` and `primaryCredential: { required: false }` under `enterprise-hub.config` in `~/.dsh/profiles/web/cordis.patch.yml`.

> ⚠️ **Feishu (China) Users**: `oauth.platform` defaults to `lark` (Global). Select **Feishu** in the setup wizard or set `oauth.platform: feishu` explicitly.

### 4. Configure Policies & Modules (Optional, Team GitOps Governance)

**Option A: Modular `configDir` (recommended for GitOps)**

Copy [config/example](./config/example) to a dedicated directory (e.g. `~/.dsh/enterprise-hub`) and reference it in `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- id: enterprise-hub
  config:
    configDir: ~/.dsh/enterprise-hub
    # Optional inline overrides (take precedence over configDir):
    # oauth:
    #   allowMockAuth: true
```

```text
~/.dsh/enterprise-hub/
├── base.yaml            # OAuth, workspaces, admins, primary credential, Docker sandbox
├── branding.yaml        # Brand name, logo (supports logoFile: ./logo.svg), help modal
├── logo.svg             # Custom SVG mark
├── access-policy.yaml   # Department allowlist, guardrails, models, requirement-lifecycle skill packs
├── prompts/             # Optional markdown prompts
├── credentials.yaml     # Extra per-user credentials
├── templates/           # Optional credential config templates
├── models.yaml          # providerDirectory & billingQuota
└── extensions.yaml      # gatedMcp / wellKnownSkills / workflows / tokenOnboarding / gitSync
```

<details>
<summary>Option B: Minimal inline configuration</summary>

See [cordis.patch.example.yml](./cordis.patch.example.yml) for the full reference:

```yaml
- id: enterprise-hub
  config:
    branding:
      appName: "My Team AI"
      supportContact: "IT Admin"
    oauth:
      platform: lark # or feishu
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

Restart `dsh web`, and visitors will be redirected to your Feishu / Lark sign-in flow (for quick local trials without building the Docker sandbox image or binding a per-user LLM key, set `tenantDockerRuntime.enabled: false` and `primaryCredential.required: false` in `base.yaml`).

### 5. Deploy to a Team Server (Production)

To host the hub for your whole team on a Linux server (4 vCPU / 8 GB RAM+ with Node.js 22+, Docker, and Nginx):

1. **Prepare workspaces and the tenant sandbox image**:
   ```bash
   mkdir -p ~/dsh-shared-workspace ~/dsh-tenant-workspaces
   # Clone your shared read-only docs/code repos into ~/dsh-shared-workspace
   # Build the base sandbox image when tenantDockerRuntime is enabled:
   docker build -t dsh-tenant-base:latest ~/.dsh/profiles/web/node_modules/dsh-enterprise-hub/docker
   ```
2. **Run `dsh web` under `systemd`** (bind to `127.0.0.1:3080` behind a reverse proxy; `Restart=always` also enables seamless admin-triggered restarts):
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
3. **Configure Nginx HTTPS + WebSocket reverse proxy** (and set `publicBaseUrl: https://ai.example.com` in `base.yaml`):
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
4. **Finalize OAuth callback & admin**:
   * Set the Feishu/Lark redirect URL to `https://ai.example.com/api/auth/lark/callback`;
   * Sign in once, add your `<tenantKey>:<openId>` to `administratorUsers` in `base.yaml`, and run `sudo systemctl restart dsh-web`.

## 🗂 Architecture

```mermaid
flowchart LR
    U[Browser Web UI] --> G[DSH Enterprise Hub Control Layer]
    LA[Local IDE / CLI Agents] -->|Personal Token + Chat API / Skills| G
    G -->|OAuth + Org Sync| L[Feishu / Lark Open Platform]
    G --> P[YAML Policy Engine<br/>RBAC · Skill Packs · Credentials · Gated MCP]
    P --> S[Per-User Docker Sandbox]
    S -->|Read-Only Mount| R[Shared Knowledge / Code Repos]
    S -->|Writable Mount + Quota| W[Private User Workspace]
    S -->|Restricted Proxy| C[Host lark-cli / External MCP]
```

## ⚠️ Security Boundaries

- **Fail-Close Defaults**: No default administrators when `administratorUsers` is unset; `allowMockAuth` defaults to `false`; optional top-level department allowlist rejects unmatched users.
- **Transport & Write Protection**: HTTP/WebSocket session + cross-site Origin/CSRF enforcement; strict read-only shared workspace; upload extension, quota, and executable Magic Header validation.
- **Sandbox & Credential Isolation**: Tenant containers enforce `CapDrop: ALL`, `no-new-privileges:true`, and CPU/memory/PID caps; per-user secrets are encrypted at rest with AES-256-GCM.
- **Safe Restart Guard**: Admin-triggered restarts run a preflight check on local plugin build artifacts and `dsh web --dump-config` before exiting, blocking unsafe restarts with actionable error messages.

## 🧩 Configuration Reference

| Section | Default | Description |
| :--- | :--- | :--- |
| `branding` | Generic defaults | `appName`, `logoSvg`, `supportContact`, `emailPlaceholder`, and customizable `help` modal |
| `oauth` | `platform: lark`, `allowMockAuth: false` | Feishu/Lark endpoints, custom on-prem URLs, and loopback dev `mockUsers` |
| `primaryCredential` | `enabled: true`, `required: true`, `ref: LLM_API_KEY` | Primary LLM API key env ref, mandatory login gate, and copy customization |
| `extraCredentials` | `[]` | Additional encrypted per-user credentials with `configFile` templates and `verify` probes |
| `providerDirectory` | Empty | `pinnedProviders`, `hiddenProviders`, and `dynamicCatalog` per user key |
| `billingQuota` | `enabled: false` | Sidebar quota indicator compatible with NewAPI / OneAPI `/v1/dashboard/billing/*` |
| `gatedMcp` | `enabled: false` | Whitelist-governed Streamable HTTP MCP with real-time admin management UI |
| `workflows` | `[]` | Personal Settings "Workflows" tab with guided setup commands for local agents |
| `tokenOnboarding` | `enabled: true` | Personal API Token management, skill install command templates, and example prompts |
| `wellKnownSkills` | `enabled: false` | Whitelisted static skill distribution via `/.well-known/skills` |
| `bundledSkills` | `true` | Enable the 9 bundled open-source lifecycle skills as fallback (`false` if your company exclusively maintains its own private skills) |
| `gitSync` | `enabled: false` | Concurrent pre-session Git sync for shared read-only repositories |
| `tenantDockerRuntime` | `enabled: true` | Resource caps, read-only Skills mount, `extraEnv`, `extraSkillHelperFiles`, and `larkCliProxy` |

Full examples: [cordis.patch.example.yml](./cordis.patch.example.yml) · [config/access-policy.example.yaml](./config/access-policy.example.yaml).

## 🗺 Roadmap

`v0.3` ships the multi-tenant enterprise hub, 9 bundled lifecycle skills, zero-restart Admin Console for Skill Packs & Workflows, and Docker sandboxes. Upcoming priorities:

- [x] **Visual Hot-Reload Management for Skill Packs & Workflows**: Admin UI for skill pack CRUD, department matrices, and workflow editing without breaking GitOps YAML
- [ ] **Multi-Role Skill Pack & Workflow Co-Creation**: Department/personal submission, review workflow, and versioned publishing
- [ ] **ACL-Aware Code & Non-Code Knowledge Base**: Unified indexing for code repos, docs, wikis, and SOPs inheriting organization permissions
- [ ] **Three-Tier Enterprise Memory Layer**: Scoped personal, department, and organization memory with permission-aware recall
- [ ] **More Enterprise Identity Providers**: WeCom, DingTalk, and generic OIDC / SSO adapters
- [ ] **Three-State MCP Governance & HITL Approval**: Upgrade `gatedMcp` to Allow / Human-Approval / Deny for safe write-operation loops

## 🩹 FAQ

<details>
<summary>Which Feishu / Lark custom app scopes are required? Why does department sync fail?</summary>

Grant only the read-only scopes you need (no write scopes are required):

| Use Case | Required Scopes | OpenAPI Endpoints Called | Impact if Omitted |
| :--- | :--- | :--- | :--- |
| **Basic OAuth sign-in** (required) | Enable **Web App** capability (default login scope included) | `authen/v2/oauth/token`<br>`authen/v1/user_info` | Users cannot sign in |
| **Email display & email-based whitelists** (recommended) | `contact:user.email:readonly` | `authen/v1/user_info` (`email` field) | Email omitted on profile; whitelists must use `open_id` |
| **Department allowlist & per-dept policies** (optional) | `contact:user.department:readonly`<br>`contact:department.base:readonly` | `contact/v3/users/:id`<br>`contact/v3/departments/:id`<br>`contact/v3/departments/parent` | Department resolves to `-`; triggers Fail-Close block (HTTP 503) when `allowedRootDepartments` is set |

**Two most common gotchas**:
1. **Contact visibility scope**: Even with scopes granted, ensure your app's **Availability / Contact visibility scope** covers the target departments, or lookups still return empty.
2. **Unpublished changes**: After changing redirect URLs, scopes, or visibility, always **create and publish a new app version** in the developer console.

</details>

<details>
<summary>Are Skill Packs and Workflows bundled? Will they conflict with our company's private skills?</summary>

**Yes — 9 sanitized lifecycle skills work out of the box as soon as you install the plugin (no extra download step needed), using a strict "Private Override > Open-Source Fallback" layering model.**

- **Works immediately on install**: See [`skills/`](./skills/README.md) (`dsh-hub-client`, `hub-business-research`, `hub-prd-draft`, `hub-requirement-prereview`, `hub-test-case`, `hub-backend-workflow`, `hub-junit-runner`, `hub-release-check`, `hub-incident-analysis`) paired with [config/example](./config/example). Running `npx skills add 0xtangping/dsh-enterprise-hub -g -y` is completely optional (only for standalone local trials without the hub or pulling a local copy to customize).
- **Zero-conflict dual-track development**: Built-in skills use the `hub-*` / `dsh-hub-client` namespace and register at bundled fallback priority across the DSH host, tenant Docker sandboxes, and `/.well-known/skills`. Your existing private skills need zero renaming, placing a same-named skill in your company directory overrides the default, and teams maintaining their own full skill set can set `bundledSkills: false` in `base.yaml` to turn off bundled skills completely.

</details>

<details>
<summary>How are models, Skill Packs, and prompts isolated across departments?</summary>

Everything is governed by `access-policy.yaml` as a single source of truth: Fail-Close top-level department allowlists, per-department model catalogs and role prompts, plus pack-level credential and whitelist gates.

</details>

<details>
<summary>How do local IDE / CLI agents (Codex / Claude Code / DSH) connect to the hub?</summary>

Enable `tokenOnboarding`, `wellKnownSkills`, and `workflows` in `extensions.yaml`. Employees generate a personal API Token under **Personal Settings → Tokens**, copy their onboarding prompt under **Workflows**, sync team skills via `/.well-known/skills`, and query `POST /api/v1/chat` with their own department permissions.

</details>

<details>
<summary>How do we install internal CLIs or Python packages inside tenant Docker sandboxes?</summary>

Extend the base image with a second-layer Dockerfile (`FROM dsh-tenant-base:latest`) and reference your custom image in config — no need to fork or modify plugin source code.

</details>

<details>
<summary>Why doesn't <code>dsh plugin add</code> install a newly published npm version right away?</summary>

pnpm inside DSH skips package versions published within the last 24 hours by default. Pin the exact version when testing a fresh release, e.g., `dsh plugin --profile web add dsh-enterprise-hub@0.3.0`.

</details>

<details>
<summary>How can I test locally without configuring a Feishu/Lark app?</summary>

- **Quick single-user trial**: When OAuth is unconfigured, open the loopback setup link (or read the token via `cat ~/.dsh/enterprise_hub_setup_token`) and click **"Enter as Local Trial Admin"**.
- **Multi-role testing (admin / ordinary / departments)**: On loopback (`127.0.0.1` / `localhost`) only, temporarily enable `oauth.allowMockAuth: true` with `oauth.mockUsers`, then visit `/api/auth/lark/login?mock=<user>`. **Always keep `allowMockAuth: false` in production.**

</details>

<details>
<summary>How do I customize the company name, logo, and help modal?</summary>

Add `branding.yaml` and `logo.svg` in your `configDir` with `appName`, `logoFile: ./logo.svg`, `supportContact`, and `help` — no code changes needed.

</details>

<details>
<summary>Why did the admin restart button block my restart?</summary>

The built-in preflight check refuses to exit the running process if a linked plugin is missing its build output (`lib/index.js`) or `dsh web --dump-config` detects a broken configuration, protecting you from being locked out on the native token screen.

</details>

## 💬 Community & Contact

- **Issues & Feature Requests**: Open an issue on [GitHub Issues](https://github.com/0xtangping/dsh-enterprise-hub/issues).
- **Enterprise AI Adoption Discussion**: Scan the WeChat QR code below to connect on enterprise multi-tenant AI architecture and deployment practices (please note `DSH Enterprise` when adding):

<p align="center">
  <img src="assets/contact-qr.png" alt="WeChat QR Code" width="180">
</p>

## 🛠 Development & Tests

```bash
npm install
npm run build
npm test
```

## License

[MIT](./LICENSE)
