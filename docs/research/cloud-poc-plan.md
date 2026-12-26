# Tokamaq Cloud — Step-by-Step POC Plan

> Goal: Ship a working, secure **Tokamaq Cloud POC** ASAP where a user signs up on a simple landing page, gets an isolated workspace provisioned automatically, signs into the app with **no manual server URL**, and verifies live data, file uploads, and triggered tasks — while keeping most plugins out of scope until the core platform loop works.

---

## Architecture at a Glance

```text
  Simple Landing Page + Control Plane (Railway)
  ├── WorkOS AuthKit (Cloud login; self-hosters keep swappable auth primitive)
  ├── Provisioner (SurrealDB Earth scoped DB/user + Fly Machine microVM)
  ├── Storage Broker (presigned R2 URLs locked to ws_<id>/...; master key never leaves Control Plane)
  └── Trigger Dispatcher (tiny due-time + retry poster; wakes sleeping nodes; swappable via plugin contract)
          │
          ▼  (App discovers wss://<ws>.tokamaq.app after WorkOS login)
  Isolated Workspace Node (1 Fly Machine microVM per workspace, auto-stop when idle)
  ├── tokamaq-server (--no-default-features, per-plugin QuickJS, SSRF IP guard)
  ├── Scoped SurrealDB Earth credentials (DB-scoped user only)
  └── Brokered R2 storage (zero master R2 keys on the node)
```

**POC scope cut (to ship ASAP):**

- Ignore most existing plugins for now; verify the platform end-to-end with **1–2 minimal plugins** (live query + mutation + file upload + one scheduled/webhook trigger).
- No public third-party plugin marketplace UI isolation yet (iframe UI sandbox comes after POC).
- No billing UI yet — just wire the per-workspace isolation + usage hooks (Earth DB, R2 prefix, active time) so metering drops in cleanly later.

---

## Linear Structure (Project, Milestones & Tickets)

In Linear (team **TKM**):

- **Project:** `Tokamaq Cloud POC`
- **Project Document:** This step-by-step plan
- **4 Milestones** with ordered tickets linked via `blockedBy`:

---

### Milestone 1 — Cloud Infrastructure & Accounts

_Unblocks everything. Codex can handle Cloudflare R2 directly; Railway can deploy via MCP._

- [ ] **M1.1 — Provision Cloudflare R2 bucket & scoped credentials** _(delegate to Codex)_
  - Create dev R2 bucket (e.g. `tokamaq-cloud-poc`), CORS rules for browser uploads, and API credentials stored outside the repo.
  - Set up a separate download hostname (e.g. `files.<domain>`) so user uploads never share the app origin.
- [ ] **M1.2 — Provision SurrealDB Earth instance & verify programmatic DB/user creation**
  - Create one SurrealDB Earth instance (region close to Railway/Fly).
  - Verify Control Plane can run `DEFINE DATABASE` + `DEFINE USER ... ON DATABASE` and confirm a DB-scoped user is denied access to a sibling DB.
- [ ] **M1.3 — Configure WorkOS AuthKit (Dev environment)**
  - Enable AuthKit for web callback (`http://localhost:3000/auth/workos/callback` + Railway URL) and native PKCE redirect for the desktop app.
- [ ] **M1.4 — Provision Fly.io app & API token for workspace microVMs**
  - Create Fly app for workspace nodes, verify creating/auto-stopping/waking a Machine running the existing `tokamaq-server` GHCR image.

---

### Milestone 2 — Cloud-Ready `tokamaq-server` (off fresh `origin/main`)

_Make the existing single-workspace Rust server stateless, cloud-backed, and hardened — keeping local/self-hosted mode working._

- [ ] **M2.1 — Pluggable `AuthProvider` primitive (`packages/server/src/identity.rs`, `websocket/`)**
  - Accept short-lived workspace JWTs signed by the Control Plane (verified via JWKS URL — zero WorkOS lock-in inside `tokamaq-server`).
  - Keep existing local/token/form auth intact for self-hosting.
  - Add **durable, revocable automation grants** so scheduled/webhook triggers can invoke allowed functions when no user is online.
- [ ] **M2.2 — Remote SurrealDB SDK adapter (`packages/server/src/data/`)**
  - Add `Storage::Remote(SurrealConfig)` using the official `surrealdb` Rust SDK behind the existing `Database` / `Transaction` API.
  - Pass `tests/data.rs` and `tests/service.rs` conformance suites; keep `Memory`/`Disk` for local dev.
  - Move `members.json` and `plugin-machines.json` into `tokamaq.host` tables in SurrealDB (no stateful JSON files on node disk).
- [ ] **M2.3 — Brokered R2 file storage (`packages/server/src/storage/`)**
  - Add R2/brokered byte-store backend alongside local `Folder` behind the existing `/storage/uploads` and `/storage/files` contract.
  - Node never holds master R2 keys — requests short-lived workspace-scoped presigned URLs from the Control Plane broker.
- [ ] **M2.4 — Outbound HTTP SSRF guard (`packages/server/src/actions/http.rs`)**
  - Resolve DNS before connecting and hard-block private/loopback/link-local/metadata/mesh IP ranges (`127/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `::1`, `fc00::/7`, `fdaa::/16`).
  - Enforce manifest domain allowlists on outbound plugin HTTP requests.
- [ ] **M2.5 — Inbound signed trigger endpoint (`/triggers/run`)**
  - Accept signed trigger deliveries from any scheduler backend (Tokamaq Cloud, Hatchet, local cron) and dispatch using a durable automation grant.

---

### Milestone 3 — Control Plane & Simple Landing Page (Railway)

_Thin, single service deployed on Railway (reworkable later)._

- [ ] **M3.1 — Simple landing page + WorkOS AuthKit sign-up/sign-in**
  - Minimal landing page ("Create your Tokamaq workspace") → WorkOS AuthKit login → workspace dashboard showing status & "Open in App".
- [ ] **M3.2 — Workspace Provisioner API**
  - On first workspace creation:
    1. Create scoped SurrealDB DB + DB-scoped user on Earth.
    2. Spawn dedicated Fly Machine with `tokamaq-server` image, scoped DB creds, JWKS URL, and `auto_stop_machines`.
    3. Store `{ workspace_id, machine_id, url, owner_id, org_id }` in Control Plane DB.
- [ ] **M3.3 — Workspace Discovery & Session Exchange API**
  - `GET /me/workspaces` — returns the signed-in user's workspaces and node URLs.
  - `POST /workspaces/:id/session` — verifies WorkOS session + membership, mints short-lived workspace JWT.
- [ ] **M3.4 — R2 Storage Broker API**
  - Authenticated by workspace node token → returns presigned PUT/GET URLs strictly locked to `ws_<id>/<file_id>` + max size, and records byte usage.
- [ ] **M3.5 — Minimal Trigger / Scheduler Dispatcher + `scheduler` contract**
  - Small table `(workspace_id, due_at, target, idempotency_key, attempts)` + dispatcher loop that POSTs signed triggers to `/triggers/run` (waking sleeping Fly Machines) with retry backoff.
  - Define the swappable `scheduler` plugin contract + default `tokamaq-cloud-scheduler` adapter (so Hatchet / local-cron can swap in later).
- [ ] **M3.6 — Deploy Landing Page + Control Plane to Railway**

---

### Milestone 4 — Zero-Config App Connection & End-to-End POC Verification

_Prove the whole platform loop with 2 isolated test users._

- [ ] **M4.1 — Zero-config WorkOS login & workspace auto-discovery in `app/`**
  - Primary flow: "Sign in to Tokamaq" (WorkOS AuthKit / desktop PKCE) → fetches `/me/workspaces` → connects directly to the user's node with zero manual URLs.
  - Secondary link: "Connect to self-hosted server" (preserves existing manual URL flow).
- [ ] **M4.2 — Minimal POC plugin verification (1–2 plugins only)**
  - Run a minimal plugin testing: live query + mutation across 2 browser sessions, R2 file upload/download, and one scheduled/webhook trigger waking a sleeping node.
- [ ] **M4.3 — Tenant isolation & security verification**
  - Create **User A (Workspace A)** and **User B (Workspace B)**:
    - Confirm A's DB credentials fail against B's DB.
    - Confirm A's node cannot obtain or access R2 URLs under `ws_b/`.
    - Confirm SSRF attempt to `169.254.169.254` / `localhost` / private IPs is blocked.
    - Confirm crashing/OOMing a plugin in Workspace A has zero impact on Workspace B.
