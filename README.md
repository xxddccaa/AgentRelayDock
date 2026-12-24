# AgentRelayDock

**A transparent, human-gated engineering cockpit for persistent AI coding agents and cross-model 8+2 relays.**

**English | [简体中文](docs/readme/README.zh.md)**

[Docs](docs/agent-relay-dock/README.md) · [User Guide](docs/agent-relay-dock/02-user-guide-and-management-bot.md) · [Architecture](docs/agent-relay-dock/03-architecture-and-glossary.md) · [Self-Hosting](docs/self-hosting/SELF_HOSTING.md) · [CLI & Daemon](docs/cli/CLI_AND_DAEMON.md) · [Contributing](CONTRIBUTING.md) · [License](LICENSE) · [Notice](NOTICE)

> **AgentRelayDock** is an independent public project evolved from the **Multica** source foundation. It preserves Multica's Issue, Project, Squad, and multi-surface collaboration capabilities while adding a transparent execution workbench, a server-persisted 8+2 cross-AI relay with B1/B2 governance, multi-task queue orchestration, and local self-development tooling. Historical forks are kept as reference only; see [Origin & License](#origin-attribution-and-license).

---

## What is AgentRelayDock?

Running multiple coding agents across scattered terminal tabs breaks down quickly: execution turns into a black box, sessions lose context on restart, and humans spend their day copying diffs between tools instead of reviewing real outcomes.

AgentRelayDock brings AI coding agents and human teammates into a single workspace where every run, session receipt, decision, review verdict, and diff stays attached to the same issue — running on machines and credentials you control.

It builds on Multica's existing core with three transparent control planes:

1. **See inside and steer in flight (P1)** — inspect live steps, tool calls, daemon-verified session continuity, and working directories directly on the issue page, and intervene without restarting from scratch.
2. **Automate coding–review loops with clear red lines (P2)** — let a server-persisted 8+2 state machine drive implementation and cross-model review while keeping high-impact decisions strictly human-gated.
3. **Orchestrate parallel work across repos (P3)** — queue, monitor, digest, and ship multiple isolated sandboxes or worktrees from one board and CLI bridge.

---

## Core Features

### P1 — Transparent Workbench

- **Live tool stream & execution transcript** — inspect timestamped tool calls, commands, errors, and live `workflow_step` progress directly inside the issue.
- **Verified session continuity** — displays a redacted `session_id`, relative working directory, branch, and real `session_mode` (`Resumed` vs `Fresh`) backed by the daemon's `task_context_receipt` rather than guesswork.
- **In-flight Steer & rerun controls** — send guidance into an active run (**Steer**) without waiting for the next run, stop stuck executions, or rerun with **Continue** (same session) or **Fresh session**.
- **Privacy by default** — paths and holder details are redacted for `restricted` private projects.

### P2 — 8+2 Cross-AI Relay & B1/B2 Gates

- **Persisted 8+2 state machine** — drives `Coding ↔ Review` rounds on the server (`issue_relay_run` / `issue_relay_decision`). Rounds 1–8 resume existing agent sessions; round 9 forces a fresh-session full re-review; round 10 performs final adjudication.
- **B1 Lead auto-decision (with human override)** — scoped, reversible trade-offs inside the current module are escalated to the bound Lead Agent to decide against repository specs and recorded with an audit trail. Humans can **Override** any B1 decision at any time.
- **B2 human red-line gate** — architecture, security, destructive, or out-of-scope decisions pause the relay, raise an Inbox alert, and wait for explicit human approval before continuing.
- **Post-approval full-test gate & delivery card** — after `APPROVE`, the relay enters `full_testing`, automatically returns to coding on failure, and surfaces a delivery card with structured diff stats and a collapsible unified diff preview on pass.
- **Role-decoupled agents** — roles (Lead / Coder / Reviewer) bind to Agents, not hardcoded CLIs. Mix `claude`, `codex`, `agy`, or any other supported daemon runtime freely.
- **Resilience & cost guardrails** — transient network and rate-limit failures auto-retry without consuming relay rounds, alongside optional relay budget guardrails.

### P3 — Queue, Parallel Slots, Morning Digest & Health Panel

- **Ordered Relay Queue** — view the active running head and queued relays in the overview dialog, reorder priority (move to top, up, or down), or skip an item to release dependent relays. Also controllable via Management MCP tools.
- **Multi-slot parallel development** — configure per-agent **Parallel tasks** concurrency limits and use one-click **Clone parallel slot** (prefilling runtime, model, and prompt) alongside isolated sandboxes or git worktrees to run multiple issues concurrently.
- **Morning Digest view** — switch the relay overview to **Digest** (`12h` / `24h` / `7d` / `All` windows) for a summary of approved deliveries, reworked runs (`R>1`), pending B2 redlines, failed/paused alerts, pending sign-offs, and cost/token totals, with one-click **Copy Markdown** (mirrored by `dock-bridge.mjs digest`).
- **Dock Health control panel** — collapsible panel showing runtime online/offline ratios, heartbeats, active task counts, orphaned/B2 counts, and local directory locks (holder, waiting queue, and restricted-task redaction).
- **Pipeline DAG & batch sign-off** — visualize issue dependency stages with cycle detection, and confirm deliveries in batch to mark approved relays Done.

---

## Quickstart: Local Install & Self-Dev Workflow

AgentRelayDock keeps toolchains, runtime state, databases, logs, and credentials **outside** the repository under `$HOME/.local/share/agentrelaydock/` (override with `DOCK_RUNTIME_HOME` or `AGENTRELAYDOCK_RUNTIME_HOME`).

### Prerequisites

- **OS:** macOS or Linux
- **Toolchain:** [Node.js](https://nodejs.org/) `>=22`, [pnpm](https://pnpm.io/) `10.28.2`, [Go](https://go.dev/) `1.26.9`, PostgreSQL 17 client/server binaries, `git`, `curl`, `make`, `tar`, and `lsof`
- **Agent CLI:** at least one [supported agent CLI](#supported-agent-clis) installed and signed in on the machine running the daemon (AgentRelayDock drives them; it does not ship models or accounts)

### 1. One-click idempotent local install

```bash
# Check toolchain and existing runtime state without writing
bash scripts/dock-install.sh --check-only

# Bootstrap isolated runtime home, PostgreSQL 17 cluster, env file, deps, and first release
bash scripts/dock-install.sh
# (equivalent Make target)
make dock-install
```

`scripts/dock-install.sh` skips any step whose artifact already exists, protects secret directories with mode `0700` and env files with `0600`, preserves proxy variables while bypassing `localhost,127.0.0.1,::1`, never prints secrets, and never invokes real AI CLIs.

### 2. Build, promote, and ship releases

The stable local runtime serves a **completed production build** from a release snapshot under the runtime home — never source-compiled on browser visits:

```bash
# Build a release from the current commit
make dock-build

# Drain active work, back up, migrate, swap, and health-check a release
make dock-promote ARGS="--drain-timeout 120"

# Inspect current/previous release, live component identities, and drift
make dock-status

# Rebase/merge clean sandboxes into main, optionally promote, and clean up
make dock-ship SLUGS="<slug1> <slug2>" ARGS="--yes --cleanup"
```

Related Make targets: `make dock-start`, `make dock-stop`, `make dock-rollback ARGS="--restore-db <backup>"`, `make sandbox-create SLUG=<name>`, `make sandbox-up SLUG=<name>`, `make sandbox-test SLUG=<name>`, `make sandbox-destroy SLUG=<name>`.

### 3. Operate relays & onboard external repos with `dock-bridge`

Load the runtime environment first so `dock-bridge.mjs` picks up your local profile and proxy exemptions:

```bash
source "$HOME/.local/share/agentrelaydock/activate.sh"

# Verify API reachability, credential, relay team, and project binding
node scripts/dock-bridge.mjs doctor

# Onboard an external repository (detect tech stack, optionally create a worktree, print 6-section brief)
node scripts/dock-bridge.mjs onboard --repo /path/to/repo --dry-run
node scripts/dock-bridge.mjs onboard --repo /path/to/repo --create-worktree feat-example

# Send a question or dispatch a task to an agent (optionally waiting for the finished run)
node scripts/dock-bridge.mjs ask --to <agent> --project <project> --title "<title>" --body "<task>" --wait

# Watch relay issue(s) until approved, blocked, failed, or orphaned
node scripts/dock-bridge.mjs watch --issue <REF> --notify-macos

# Summarize recent relay activity, alerts, pending B2/deliveries, and totals
node scripts/dock-bridge.mjs digest --since 12h
```

Additional `dock-bridge.mjs` subcommands: `bootstrap`, `rebind`, `relays`, `metrics`, and `resolve-b2` (requires `--confirm-human-approval`). Run `node scripts/dock-bridge.mjs --help` for full flags and exit codes.

### 4. Source checkout development

For iterating directly inside a checkout or worktree, see [CONTRIBUTING.md](CONTRIBUTING.md):

```bash
make up      # start managed environment (production web build by default)
make status  # inspect running services
make down    # stop services while preserving data
```

---

## Supported Agent CLIs

AgentRelayDock does not ship models. Its local daemon detects and drives the agent CLIs installed and authenticated on your machine:

| Provider | CLI | Provider | CLI |
| --- | --- | --- | --- |
| Claude Code | `claude` | OpenAI Codex | `codex` |
| Cursor Agent | `cursor-agent` | GitHub Copilot CLI | `copilot` |
| OpenCode | `opencode` | OpenClaw | `openclaw` |
| Hermes | `hermes` | Pi | `pi` |
| Antigravity | `agy` | CodeBuddy | `codebuddy` |
| DevEco Code | `deveco` | Grok | `grok` |
| Kimi | `kimi` | Kiro CLI | `kiro-cli` |
| Qoder CLI | `qodercli` | Qoder CN | `qoderclicn` |
| Qwen Code | `qwen` | QwenPaw | `qwenpaw` |
| Reasonix | `reasonix` | Trae CLI | `traecli` |
| DeepSeek Harness | `dsh` | Oh-My-Pi | `omp` |
| MiniMax Code | `mcode` | Dim | `dim` |
| Huawei Cloud CodeArts | `codearts` | ZeroClaw | `zeroclaw` |
| Muse Code | `muse` | Devin CLI | `devin` |
| Amp | `amp` | Factory Droid | `droid` |
| ZCode | `zcode` / ZCode Desktop | | |

Gemini CLI is not supported; it was removed from the built-in tools.

---

## Architecture

```
   Web (browser)        Desktop (Electron)        Mobile (Expo · deferred)
         │                      │                          │
         ▼                      │                          │
  ┌──────────────┐              │                          │
  │   Next.js    │              │                          │
  │ pages + API  │              │                          │
  │    proxy     │              │                          │
  └──────┬───────┘              │  HTTP(S) + WebSocket     │
         ▼                      ▼                          ▼
  ┌───────────────────────────────────────────────────────────┐   ┌───────────────┐
  │                Go backend  (Chi + WebSocket)              │──>│ PostgreSQL 17 │
  │         8+2 relay state machine · B1/B2 · queues          │   └───────────────┘
  └─────────────────────────────┬─────────────────────────────┘
                                │  runs over WebSocket
                        ┌───────┴────────┐
                        │  Agent daemon  │  runs next to your local repos/worktrees
                        └───────┬────────┘
                                │  spawns
              ┌─────────────────┴──────────────────┐
              │  Claude Code · Codex · agy · …     │
              └────────────────────────────────────┘
```

| Location | Responsibility |
| --- | --- |
| `server/` | Go backend (Chi router, sqlc, WebSocket), relay state machine, B1/B2 gates, queue & health APIs |
| `packages/core/` | Headless logic, API client, zod schemas, TanStack Query hooks, shared Zustand stores |
| `packages/ui/` | Shared UI primitives and semantic design tokens |
| `packages/views/` | Shared web/desktop pages, transparent workbench, relay overview, queue, digest, and health panels |
| `apps/web/` | Next.js 16 App Router frontend and API proxy |
| `apps/desktop/` | Electron desktop client sharing web UI packages |
| `apps/mobile/` | Independent Expo / React Native client (Android v1 deferred; see [apps/mobile/README.md](apps/mobile/README.md)) |
| `apps/docs/` | Fumadocs documentation site |
| `scripts/` | `dock-install.sh`, `dock-engine.sh`, `dock-bridge.mjs`, and verification checks |

---

## Documentation

| Topic | File |
| --- | --- |
| AgentRelayDock overview & navigation (zh-Hans) | [docs/agent-relay-dock/README.md](docs/agent-relay-dock/README.md) |
| Vision, alignment, and evaluation checklist (zh-Hans) | [docs/agent-relay-dock/01-vision-and-alignment.md](docs/agent-relay-dock/01-vision-and-alignment.md) |
| Getting started & Management Bot guide (zh-Hans) | [docs/agent-relay-dock/02-user-guide-and-management-bot.md](docs/agent-relay-dock/02-user-guide-and-management-bot.md) |
| Architecture, glossary, and state machine (zh-Hans) | [docs/agent-relay-dock/03-architecture-and-glossary.md](docs/agent-relay-dock/03-architecture-and-glossary.md) |
| Prompt injection & runtime wiring deep dive (zh-Hans) | [docs/agent-relay-dock/04-prompts-and-runtime-wiring.md](docs/agent-relay-dock/04-prompts-and-runtime-wiring.md) |
| Self-hosting guide | [docs/self-hosting/SELF_HOSTING.md](docs/self-hosting/SELF_HOSTING.md) |
| CLI & daemon guide | [docs/cli/CLI_AND_DAEMON.md](docs/cli/CLI_AND_DAEMON.md) · [docs/cli/CLI_INSTALL.md](docs/cli/CLI_INSTALL.md) |
| Contributing & worktree development | [CONTRIBUTING.md](CONTRIBUTING.md) |
| Mobile client setup | [apps/mobile/README.md](apps/mobile/README.md) |
| Agent & repository engineering rules | [AGENTS.md](AGENTS.md) |

---

## Origin, Attribution, and License

AgentRelayDock is an independent public project built on **Multica** (Copyright 2025–2026 Index Labs (Hong Kong) Limited). It does not maintain or push changes to the historical Multica fork.

Licensed under the terms in [LICENSE](LICENSE) (incorporating the Apache License, Version 2.0 together with the additional conditions inherited from the Multica License). Attribution notices are preserved in [NOTICE](NOTICE), which does not modify the license terms.
