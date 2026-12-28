<div align="center">

# 🚀 Plankaro — Planka Platform Ops & Delivery

**Production-grade Planka deployment + Insights workflow for BAC Professionalz**  
*Build on Dev. Verify. Promote safely. Protect Production.*

[![Branch Model](https://img.shields.io/badge/branches-main%20%7C%20dev-blue?style=for-the-badge)](#-branch--release-model)
[![Deploy](https://img.shields.io/badge/deploy-manual%20%26%20approved-success?style=for-the-badge)](#-cicd--deployment-workflow)
[![Safety](https://img.shields.io/badge/safety-no%20direct%20main%2Fdev%20changes-critical?style=for-the-badge)](#-golden-rules)

</div>

---

## 📌 What is Plankaro?

**Plankaro** is the operations and delivery repository for the BAC Planka platform. It contains the code/config snapshots and deployment assets used to run:

- 🗂️ **Planka** — the main kanban/project management app
- 📊 **Planka Insights** — read-only analytics/chatbot service for Planka data
- ⚙️ **Automation scripts** — digest/reminder/move/archive/backup jobs (environment-controlled)
- 🚢 **Deployment workflows** — CI checks + manual, approval-gated delivery to Dev and Prod

> 🔒 This repo intentionally excludes sensitive/runtime data: `.env`, secrets/keys/passwords, DB data, uploads, logs, and `node_modules`.

---

## 🌍 Environments

| Environment | Purpose | Host | URL / Access | Data |
|---|---|---|---|---|
| 🧪 **Development** | Testing / validation before production | Proxmox VM `192.168.2.86` | `http://192.168.2.86:1337` (LAN) | **Dummy/test DB (separate)** |
| 🏭 **Production** | Live user environment | AWS EC2 `3.110.44.129` | `https://planka.bacprofessionalz.com` | **Real DB (separate)** |

### 🧱 Critical Environment Rule

> **Dev and Production use completely separate PostgreSQL databases/data. NEVER mix them.**  
> ✅ Schema/code changes are deployed to each environment separately.  
> ❌ No DB dump/copy/restore between Dev and Prod.  
> ❌ No “quick fix” directly on servers without the repo workflow.

---

## 🧭 Branch & Release Model

| Branch | Role | Who can change it? |
|---|---|---|
| `main` | 🏭 Production baseline (always deployable) | Only via PR from `dev` (after approval) |
| `dev` | 🧪 Integration/testing baseline | Only via PR from feature/fix branch |
| `feature/*` / `fix/*` / `docs/*` | 🛠️ Short-lived work branch | Created from `dev` |

```mermaid
flowchart LR
    A[🛠️ feature/fix/docs branch] -->|PR| B[🧪 dev]
    B -->|CI checks| C{✅ Checks pass?}
    C -- No --> A
    C -- Yes --> D[Merge to dev]
    D --> E[🚀 Manual Dev Deploy]
    E --> F[🔎 Verify on Dev]
    F -->|PR dev → main| G[🏭 main]
    G -->|CI checks| H{✅ Checks pass?}
    H -- No --> A
    H -- Yes --> I[Merge to main]
    I --> J[🔐 Manual Prod Deploy<br/>Approval + Backup]
    J --> K[✅ Verify on Prod]
```

---

## ⚙️ CI/CD & Deployment Workflow

### 1) 🧪 Dev Delivery (safe testing first)

1. Create a branch from `dev`.
2. Make changes and push the branch.
3. Open PR **`branch → dev`**.
4. Wait for GitHub Actions **checks** to pass.
5. Merge PR to `dev` (after approval).
6. Run **Deploy Dev (Manual / Self-hosted)** workflow:
   - `target_ref=dev`
   - `run_backup=no` (normally)
   - `run_deploy_script=yes`
7. Verify Dev app + Insights + logs.

### 2) 🏭 Production Promotion (only after Dev verification)

1. Open PR **`dev → main`**.
2. Wait for CI checks to pass.
3. Merge PR to `main` (after approval).
4. Run **Deploy Production (Manual Approval)** workflow:
   - `target_ref=main`
   - `run_backup=yes` ✅
   - `run_deploy_script=yes`
5. Approve the production environment gate.
6. Verify Prod health, UI, Insights, timers/services.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as 👩‍💻 Developer
    participant GH as GitHub (plankaro)
    participant CI as GitHub Actions CI
    participant D as 🧪 Dev VM (192.168.2.86)
    participant P as 🏭 Prod EC2 (AWS)

    Dev->>GH: Push feature/fix branch
    Dev->>GH: Open PR (branch → dev)
    GH->>CI: Run checks
    CI-->>GH: ✅ Pass
    Dev->>GH: Merge PR to dev
    Dev->>GH: Run "Deploy Dev" (manual)
    GH->>D: Self-hosted deploy (target_ref=dev)
    D-->>Dev: Dev updated & verified

    Dev->>GH: Open PR (dev → main)
    GH->>CI: Run checks
    CI-->>GH: ✅ Pass
    Dev->>GH: Merge PR to main
    Dev->>GH: Run "Deploy Production" (manual)
    GH-->>Dev: 🔐 Approval required + backup enabled
    Dev->>GH: Approve production deploy
    GH->>P: Deploy main (backup + install)
    P-->>Dev: Prod updated & verified
```

---

## 🏗️ Runtime Architecture (High Level)

```mermaid
flowchart TB
    subgraph USERS[👥 Users / Admins]
        U1[Browser Users]
        U2[Admin / Ops]
    end

    subgraph GH[🐙 GitHub]
        REPO[(plankaro repo)]
        GHA[GitHub Actions\nCI + Manual Deploy]
    end

    subgraph DEV[🧪 Dev Environment - Proxmox VM]
        DNG[Planka Web/UI :1337]
        DINS[Insights Service :8090]
        DDB[(PostgreSQL\nplanka DB\nDUMMY / TEST DATA)]
        DCRON[Timers/Scripts\n(email flags = 0\n timers disabled)]
        DRUN[Self-hosted Runner]
    end

    subgraph PROD[🏭 Production - AWS EC2]
        PCF[Cloudflare Tunnel / HTTPS]
        PNG[Planka Web/UI :1337]
        PINS[Insights Service :8090\nlocalhost bind]
        PDB[(PostgreSQL\nplanka DB\nREAL DATA)]
        PCRON[Timers/Scripts\n(email flags = 1\n selected timers enabled)]
    end

    U1 -->|HTTPS| PCF --> PNG
    U2 -->|LAN HTTP| DNG

    PNG --> PDB
    PNG -->|/insights proxy| PINS
    PINS -->|read-only analytics views| PDB
    PCRON --> PDB

    DNG --> DDB
    DNG -->|/insights proxy| DINS
    DINS -->|read-only analytics views| DDB
    DCRON -. manual/testing only .-> DDB

    REPO --> GHA
    GHA -->|Deploy Dev| DRUN --> DNG
    GHA -->|Deploy Prod\napproval + backup| PNG

    DDB x-.-x PDB
```

> ❌ The Dev DB and Prod DB are **not connected**. No data sync between them.

---

## 🤖 Planka Insights (Chatbot / Analytics) Flow

```mermaid
flowchart LR
    A[👤 User clicks card / asks question] --> B[🧩 Planka Insights Panel]
    B --> C[🔌 /insights/api/ask]
    C --> D[🧠 Insights Service]
    D --> E{Intent / Query type}
    E -->|Card lookup / analytics| F[(Analytics Views\nv_cards, v_comments_effective,\nv_trello_card_members, etc.)]
    F --> G[(PostgreSQL - local env DB)]
    G --> D
    D --> H[📋 Structured answer / table / details]
    H --> B
```

**Design notes:**
- Insights uses **read-only** DB access patterns.
- Analytics views are created by SQL files in `planka-insights/sql/` and applied by the installer.
- Dev and Prod each run Insights against **their own** local DB.

---

## 📧 Automation & Email Safety Flags

Automation scripts support environment-controlled email flags (fail-safe default = **disabled**).

| Flag | Dev (default) | Prod (default) | Purpose |
|---|---:|---:|---|
| `EMAIL_ENABLED_DAILY_DIGEST` | `0` | `1` | Daily digest email |
| `EMAIL_ENABLED_STALE_REMINDER` | `0` | `1` | Stale reminder email |
| `EMAIL_ENABLED_DUE_REMINDER` | `0` | `1` | Due reminder email (only when configured) |

**Safety behavior:**
- 🧪 Dev deploy sets flags to `0` and keeps Planka timers disabled.
- 🏭 Prod deploy sets flags to `1` (unless explicitly overridden).
- Scripts exit with a clear “email disabled” message when flag is off.

---

## 🔐 Golden Rules (Must Follow)

- 🚫 **Never commit/push directly to `main` or `dev`.** Always use a branch + PR.
- 🚫 **Never mix Dev and Prod databases/data.** They are separate by design.
- ✅ **Always test on Dev first**, then promote the same change to Prod.
- 🛑 **Ask for explicit approval** before any server/DB change or deploy (Dev or Prod).
- 📦 **Prod deploy requires backup** (`run_backup=yes`) and manual approval.
- 🧩 **One change at a time** → verify → report → rollback plan.
- 🔑 **No secrets in chat/logs/docs** (passwords, keys, tokens, `.env` values).

---

## 🗂️ Repo Map (Quick Guide)

```text
.
├── README.md                         # You are here 📘
├── .github/workflows/                # CI + manual deploy workflows
├── deploy/
│   ├── scripts/                      # Installer/automation scripts
│   └── systemd/                      # Service/timer units
├── planka-app/                       # Planka app snapshot/assets
├── planka-insights/                  # Insights service, SQL views, panel, tests
│   ├── app/                          # Node.js insights backend
│   ├── panel/                        # UI panel assets
│   ├── sql/                          # Analytics schema/views SQL
│   └── tests/                        # Self tests / checks
└── docs / project notes              # Operational/project documentation (where present)
```

---

## ✅ Quick Pre-Deploy Checklist

- [ ] Change made on a branch from `dev` (not directly on `dev`/`main`)
- [ ] PR opened to `dev` and CI checks passed
- [ ] Dev deploy approved and executed
- [ ] Dev verification completed (UI + service + logs)
- [ ] PR `dev → main` opened and CI checks passed
- [ ] Prod deploy approved with **backup enabled**
- [ ] Prod verification completed (UI + health + no new errors)

---

## 🆘 Rollback Mindset

- Prefer **revert PR / redeploy known-good ref** over manual server edits.
- For schema/view fixes, use idempotent SQL (`CREATE OR REPLACE VIEW`, rebuild-safe ordering).
- If an emergency hotfix is ever applied (explicit approval only), backport it to the repo immediately.

---

<div align="center">

**Built for safe changes, clean promotions, and production confidence.** 🛡️

</div>
