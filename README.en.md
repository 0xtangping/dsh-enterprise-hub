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

> Turn single-user **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/dsh)** into a self-hosted multi-tenant enterprise AI workspace: one MIT plugin for **Lark/Feishu OAuth, organization RBAC, requirement-lifecycle Skill Packs, per-user Docker sandboxes, encrypted credential isolation, and local Agent connectivity** — aligning AI understanding across your entire company.

<p align="center">
  <img src="assets/demo.png" alt="DSH Enterprise Hub — Multi-Tenant Enterprise Workspace & Requirement-Lifecycle Skill Packs" width="100%">
</p>

## What It Is

Out-of-the-box DSH is designed for individual developers: no organization sign-in, shared host directories and global API keys, and fragmented personal prompts across teams.

**`dsh-enterprise-hub`** adds a complete multi-tenant and governance layer directly inside DSH — with zero external database or heavyweight infrastructure required, driven by YAML as a single source of truth.

## 🎯 Core Highlight: Skill Packs + Workflows for Enterprise AI Alignment

The hardest part of enterprise AI adoption is **cognitive fragmentation** — product, engineering, QA, and operations each run inconsistent prompts, while local IDE agents drift away from shared organizational rules and codebases.

`dsh-enterprise-hub` unifies scattered individual habits into governed organizational workflows:

- **Web Hub · Requirement-Lifecycle Skill Packs (`skillPacks`)**: Define standardized stage packs in `access-policy.yaml` (e.g., **Business Research → PRD Pre-Review → Release Check → Incident Analysis → Data Analytics → Smart BI**). Each pack binds curated instructions, underlying Skills, credential gates, whitelist checks, and shared-repo sync rules — automatically synchronized between frontend UI and backend enforcement.
- **Local Agents · Workflow Onboarding & Skill Distribution (`workflows` + `/.well-known/skills`)**: Admins declare standardized team engineering/review/delivery workflows in `extensions.yaml`. Users open **Personal Settings → Workflows**, enter their local paths, and copy a ready-to-run setup prompt for local agents (Codex / Claude Code / DSH). Combined with personal API Tokens (**Tokens** tab) and `POST /api/v1/chat`, local agents query the hub under the employee's real department permissions.
- **Role-Aware Context Alignment**: Combine global security guardrails with department-level prompts (technical implementation details for engineering vs. plain business language for non-technical teams) on top of the same source of truth.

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
- **Opt-In Enterprise Extensions (disabled by default)**:
  - **Model Directory & Quota** (`providerDirectory` / `billingQuota`): Pin/hide providers, dynamic `/v1/models` filtering & recommended badges per user key, NewAPI/OneAPI balance widget;
  - **Gated MCP Governance** (`gatedMcp`): Whitelist-controlled Streamable HTTP MCP servers with real-time tool-level enforcement and in-app admin whitelist UI;
  - **Open API & Local Synergy** (`tokenOnboarding` / `wellKnownSkills` / `workflows`): Personal API Tokens, async HTTP Chat API with interactive continuation, `/.well-known/skills` static distribution, and workflow onboarding;
  - **Concurrent Shared Repo Sync** (`gitSync`): Automatically syncs shared read-only Git repositories before matching skill-pack sessions;
  - **Safe Restart Preflight**: Validates local plugin build artifacts and `dsh web --dump-config` before allowing admin-triggered restarts, preventing broken startups or fallback to the native token screen.

## 🚀 Quick Start

### Prerequisites

- Node.js `>= 22.0.0`
- Installed DeepSeek Harness (`@deepseek-ai/dsh`)
- A Feishu or Lark self-built app (`LARK_APP_ID` and `LARK_APP_SECRET`)
- Docker (required when `tenantDockerRuntime` is enabled)

### 1. Install

- **CLI (recommended for `dsh web`)**:

```bash
dsh plugin --profile web add dsh-enterprise-hub
```

- **Web UI**: Open **Plugins → Add Plugin**, search `dsh-enterprise-hub`, install and enable.

<details>
<summary>Build from source & prepare sandbox base image (optional)</summary>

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

### 2. Configure Feishu / Lark App

1. Add redirect URL: `https://<your-domain>/api/auth/lark/callback` (local dev: `http://127.0.0.1:3080/api/auth/lark/callback`).
2. For department policies, grant contact scopes: `contact:user.department:readonly`, `contact:department.base:readonly`.
3. Store `LARK_APP_ID` and `LARK_APP_SECRET` in DSH credentials.

### 3. Configure & Restart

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

Restart `dsh web`, and visitors will be redirected to your Feishu / Lark sign-in flow.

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
| `gitSync` | `enabled: false` | Concurrent pre-session Git sync for shared read-only repositories |
| `tenantDockerRuntime` | `enabled: true` | Resource caps, read-only Skills mount, `extraEnv`, `extraSkillHelperFiles`, and `larkCliProxy` |

Full examples: [cordis.patch.example.yml](./cordis.patch.example.yml) · [config/access-policy.example.yaml](./config/access-policy.example.yaml).

## 🗺 Roadmap

`v0.2` ships the core multi-tenant platform, requirement-lifecycle Skill Packs, Workflow distribution, and Docker sandboxes. Upcoming priorities:

- [ ] **Enterprise Co-Creation for Skill Packs & Workflows**: Platform / department / personal scopes with review publishing and hot config reload
- [ ] **ACL-Aware Code & Non-Code Knowledge Base**: Unified indexing for code repos, docs, wikis, and SOPs inheriting organization permissions
- [ ] **Three-Tier Enterprise Memory Layer**: Scoped personal, department, and organization memory with permission-aware recall
- [ ] **More Enterprise Identity Providers**: WeCom, DingTalk, and generic OIDC / SSO adapters
- [ ] **Three-State MCP Governance & HITL Approval**: Upgrade `gatedMcp` to Allow / Human-Approval / Deny for safe write-operation loops

## 🩹 FAQ

<details>
<summary>Are Skill Packs and Workflows bundled, or do we configure our own?</summary>

**You configure your own.** This plugin provides the multi-tenant governance engine, UI integration, policy gates, and distribution framework — not company-specific business skills. Follow [config/example](./config/example) and [config/access-policy.example.yaml](./config/access-policy.example.yaml) to define your team's `skillPacks` in `access-policy.yaml` and `workflows` in `extensions.yaml`; frontend entry points and backend checks stay automatically in sync.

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

pnpm inside DSH skips package versions published within the last 24 hours by default. Pin the exact version when testing a fresh release, e.g., `dsh plugin --profile web add dsh-enterprise-hub@0.2.0`.

</details>

<details>
<summary>How can I test locally without configuring a Feishu/Lark app?</summary>

On loopback (`127.0.0.1` / `localhost`) only, temporarily enable `oauth.allowMockAuth: true` with `oauth.mockUsers`, then visit `/api/auth/lark/login?mock=<user>`. **Always keep `allowMockAuth: false` in production.**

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
