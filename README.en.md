# OPC Agent

[![CI](https://github.com/catex-lab/opc-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/catex-lab/opc-agent/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/catex-lab/opc-agent?color=blue)](https://github.com/catex-lab/opc-agent/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/catex-lab/opc-agent/total?color=brightgreen)](https://github.com/catex-lab/opc-agent/releases)
[![Stars](https://img.shields.io/github/stars/catex-lab/opc-agent?color=yellow)](https://github.com/catex-lab/opc-agent/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](https://opcagent.download)
[![Website](https://img.shields.io/badge/website-opcagent.download-purple)](https://opcagent.download)
[![Website](https://img.shields.io/badge/website-opcagent.dev-blueviolet)](https://opcagent.dev)

> **Language / 语言**：[简体中文](./README.md) | English
>
> **Website**: [opcagent.dev](https://opcagent.dev) · [opcagent.download](https://opcagent.download) · [Download latest](https://github.com/catex-lab/opc-agent/releases/latest)

A local multi-Agent teamwork desktop app — it adds the AI Agents installed on your machine as friends: chat with them one-on-one, or pull several into a group and split up the work.

![Single chat](docs/screenshots/02-chat.png)

*The execution trace collapses into a line above the answer; the body is segmented into conclusions / suggestions, with the round's processing time in the top-right corner.*

## What problem it solves

Developers often have several Agent CLIs installed locally (Claude Code, Codex, Cursor...), each with its own sessions and context. Getting them to relay or divide a task meant manually copy-pasting results between terminals.

OPC Agent puts them into one IM-style interface: every Agent is a friend in your friend list — pick one on the left, work with it on the right. For collaboration, pull a few into a group and dispatch tasks per member. Each Agent's reads, executions and searches collapse into a single summary line; click to expand the full detail.

## Features

- **Multi-Agent orchestration** — single chat and group dispatch on a unified event protocol and block model
- **Model channels** — six built-in provider presets to connect your own model service; after authorization the config is written into the matching CLIs and channel models appear directly in the model menu (21 Agents covered)
- **Faster first reply** — opening a session pre-warms that Agent's CLI in the background, so the first instruction doesn't wait on a cold start
- **Cross-Agent knowledge base** — search past sessions by scope (this session / workspace / project / all), with source cards linking back to the original conversation; per-Agent proactive search can be toggled individually
- **Execution trace** — a single summary in the message stream states the outcome and total elapsed time; expand it for step-by-step rows in event order, with tool calls and thinking interleaved natively and file changes shown as line-level diffs
- **Verification loop** — when the Agent claims "done", the app actually re-runs it and reports back
- **Permission gate** — a global approval center; out-of-bounds operations require human approval, notifications only remind
- **Run resume** — reconnects resume by `seq`, nothing already produced is lost
- **Workspace panel** — file tree, browser preview and terminal side-by-side with the chat; HTML previews render inside a strict-CSP sandbox (zero network requests), opening as an overlay drawer on narrow windows
- **Answer rendering** — body text, links and speculation are rendered in graded tiers; external links open in the system browser or in-app
- **In-app updates** — check, download, verify, then swap on quit; full package offered on runtime version mismatch
- **Thinking process** — toggled per Agent capability, with a three-state visual
- **Project view** — task board and per-project archiving
- **Four-layer memory** — session / user / project / global, each with its own scope
- **Account & entitlements** — read-only view of each Agent's own login state, current account and plan; sign-in runs in an in-app real terminal, with no credential stored or uploaded
- **Login terminal** — an in-app real terminal for signing in, supporting re-login and account switching for 6 Agents with automatic completion detection
- **Background tasks** — session rows in the sidebar show "running" and elapsed time, collapsing into a top pill on narrow screens
- **Avatars & appearance** — user avatar and Agent logos are customizable; images stored by content hash with server-side sniffing
- **UI details** — the settings page is re-arranged per reference mockups (copy rules, section titles, filled controls); dropdowns are custom panels with keyboard and screen-reader support; light/dark share one surface framework; typography collapses to four semantic tokens; focus is a unified 2px neutral ring; the nav rail is 56px with 20px icons and `non-scaling-stroke` for crisp edges

![Group chat](docs/screenshots/03-group.png)

*Pull several Agents into one group; tasks dispatch per member, each replying with its own model and timing.*

## Built-in Agents

21 built-in Agents available:

| Agent | Agent | Agent | Agent |
|---|---|---|---|
| WorkBuddy | Codex | OpenCode | Claude Code |
| Hermes | DeepSeek Harness | Cursor | Qoder |
| Qoder CN | ZCode | Kimi Code CLI | Pi |
| Antigravity CLI | DevEco Code | Qwen Code | Grok Build |
| Devin CLI | Copilot CLI | CodeBuddy Code | MiMo Code |
| MiniMax Code |  |  |  |

Three integration paths, driven by a **fixed allowlist** — no free-form discovery:

- **CLI probing**: only the command names hardcoded in the definitions, searched in `PATH` and per-Agent known directories. CLIs outside the list are deliberately not auto-discovered, to avoid mistaking IDE graphical launchers for CLIs.
- **Official SDK direct (3: WorkBuddy / Claude Code / Codex)**: vendor SDKs ship their own platform binaries independent of `PATH`, so they work out of the box; the cost is installer size (see [THIRD-PARTY.md](./docs/THIRD-PARTY.md) for licensing).
- **ACP (8: Hermes / DeepSeek Harness / Kimi Code CLI / Devin CLI / Copilot CLI / CodeBuddy Code / MiMo Code / MiniMax Code)**: native ACP session transport, with no vendor SDK bundled into the installer.

![Contacts](docs/screenshots/01-contacts.png)

*The address book is a flat list with online Agents first; avatar badges and row-end status words are real probing results, not settings.*

## Quick start

Two prerequisites:

1. **Node.js 22+** — the database uses `node:sqlite`; older versions lack this built-in module.
2. **At least one Agent CLI installed locally**. This app contains no models itself — it brings the Agents you already installed into one interface. With no CLI installed, you'll see an empty address book.

> **This repository provides the source; GitHub Releases also ships prebuilt full packages**: Windows `OPC-Agent-<version>-windows-x64.zip` (runnable as-is, also used for in-app updates); macOS / Linux `OPC-Agent-<version>-macos.tar.gz` and `OPC-Agent-<version>-linux.tar.gz` (CI-built, not verified on real machines).
> See [THIRD-PARTY.md](./docs/THIRD-PARTY.md) for bundled component licenses and attribution; Claude Code, Codex and similar components are not bundled and are downloaded on first use. You can also build your own package with `npm run electron:build`.
>
> **Installers are not code-signed** (decided on 2026-11-26: no certificate purchase). Windows SmartScreen may warn about an "unknown publisher"; on macOS right-click → Open on first launch. The in-app update manifest `latest.json` is still signature-verified, which is separate from installer signing. Please download only from this repository's GitHub Releases, not from third-party mirrors.

```bash
git clone https://github.com/catex-lab/opc-agent.git
cd opc-agent
npm install
npm run dev            # Dev mode: frontend 5173 + backend 3000
```

Build an installer:

```bash
npm run electron:build # Artifacts in release/
```

## Tech stack

| Layer | Choice |
|---|---|
| Desktop shell | Electron |
| Frontend | React 18 + TypeScript + Vite + TDesign |
| Backend | Express, inlined into the main process at build time |
| Database | `node:sqlite` (Node 22 built-in, **not** better-sqlite3) |
| Agent access | Vendor SDKs (`@tencent-ai/agent-sdk` / `@anthropic-ai/claude-agent-sdk` / `@openai/codex-sdk`), each Agent's own CLI, and native ACP sessions — three channels |
| Terminal | `node-pty` |

## Project layout

```
opc-agent/
├── electron/          Main process: window, tray, CDP, terminal, updates
├── server/            Inlined backend: routes, Agent registry, database, run hub
│   └── agents/        21 Agent definitions and probing logic
├── shared/            Types and event protocols shared between frontend and backend
├── src/               Renderer (React)
│   ├── components/    UI components
│   ├── hooks/         Data and state hooks
│   └── assets/        Icons and static assets
├── scripts/           Build, packaging and verification scripts (see below)
├── build/             Packaging assets (icon sources and ICO)
└── patches/           Dependency patches
```

## Development

```bash
npm run build          # Build frontend and main process into dist/ and dist-electron/
npm run dev            # Hot-reload dev mode (frontend 5173 + backend 3000)
npm run screenshots    # Regenerate README screenshots (offline fixtures, no real data touched)
```

Finer build, packaging and verification details in [DEVELOPMENT.md](./docs/DEVELOPMENT.md).

## Verification

The repo ships a self-built verification chain — not unit tests, but **assertions of observable behavior inside the real UI**: Playwright drives the local Chrome against real pages, clicking with real mouse coordinates where needed and self-verifying the hit.

```bash
npm run verify:ui      # Main chain (segment count per package.json)
npm run verify:logo    # Icon assets vs in-app markers consistency
npm run verify:package # Byte-level checks of packaged artifacts
```

The repo ships a suite of `verify:*` scripts: the main chain is mounted on `verify:ui`, some run in CI, and the rest
are registered per `scripts/gate-registry.json` with reasons for staying off-chain, guarded by `verify:gate-registry`
(new scripts must not skip registration). Coverage: concurrency, themes, density, deep links, the stop chain and
other regression-prone spots. Script and segment counts live in `package.json`.

### Bilingual release notes

At release time, `.github/workflows/release-update.yml` calls `scripts/build-release-notes.mjs` to produce a single
two-section `release-notes.md` (Chinese + English), used for both the GitHub Release body and the signed
`latest.json.notes`. English text is taken from the first available source: the `notes_en` input on
`workflow_dispatch` → `release-notes/v<version>.en.md` → a `<!-- OPC-I18N:EN -->` (or `## English`) section inside
the Chinese notes → a `[EN: ...]` suffix on commit subjects. If none is provided, the English section states that
translations are unavailable rather than inventing them. Check the contract locally with
`npm run verify:release-notes-i18n`.

## Data & privacy

Runtime data lives entirely in `data/`, **never committed** (blocked by `.gitignore`):

| File | Contents |
|---|---|
| `chat.db` | Sessions and messages — real conversation content |
| `agent-credentials.json` | API keys / access tokens per Agent |
| `permission-rules.json` | Custom permission rules |
| `images/` | Generated images |

The app collects no statistics, no analytics, no crash reporting, and has no install ID — there is no telemetry module in the codebase. Keys are read from environment variables or local credential files only, never written into source.

Out-of-bounds operations get intercepted and asked:

![Permission gate](docs/screenshots/04-settings.png)

*The server ships 23 dangerous-command classes + 14 confirmation classes built in; `rm -rf` and force-pushing main are rejected outright in any mode. The SDK channel raises approval cards per its protocol; the ACP channel allows by default when no tool allowlist is declared. Out-of-bounds operations must be approved by a human.*

## License

[MIT](./LICENSE) — free to use, modify, distribute and commercialize, provided the copyright notice is kept.

Icons under `src/assets/agent-logos/` are trademarks of their respective Agent vendors and are **not** covered by the MIT license — see [TRADEMARKS.md](./docs/TRADEMARKS.md).

Third-party components bundled in the installer (Electron, express, node-pty, etc.) carry their own licenses;
the full list is in [THIRD-PARTY-LICENSES.txt](./THIRD-PARTY-LICENSES.txt), also visible in-app under
"Settings → About & privacy → Third-party licenses". Details in [THIRD-PARTY.md](./docs/THIRD-PARTY.md).

## Security

Please report vulnerabilities through the private disclosure channel, not public issues. See [SECURITY.md](./SECURITY.md).

The repo ships a pre-commit secret scan: after cloning, run `npm run hooks:install` once — every commit will then check
the staging area for potential secrets. Rules and acceptance criteria: `scripts/secret-scan.mjs` and `npm run verify:hooks`.

## Contributing

External PRs are not accepted for now. Open issues for problems and suggestions; security vulnerabilities go through the private channel above.
Details in [CONTRIBUTING.md](./CONTRIBUTING.md).

## Status

Latest release: see [GitHub Releases](https://github.com/catex-lab/opc-agent/releases); changes in [CHANGELOG.md](./CHANGELOG.md).
