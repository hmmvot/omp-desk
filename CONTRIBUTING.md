# Contributing to OMP Desk

Thanks for your interest in OMP Desk, a VS Code extension for running [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`) sessions. Bug reports, feature requests and pull requests are welcome.

## Platform

OMP Desk is **Windows-only** (x64 and arm64). It depends on Windows ConPTY, PowerShell and named pipes, so it cannot be developed, tested or run on macOS or Linux. The extension does not bundle OMP; install `omp` separately and make sure it is on `PATH` and authenticated.

## Development setup

Requirements:

- Windows 10 or 11
- [Node.js](https://nodejs.org/) 24 (the tests run TypeScript directly through Node's built-in type stripping; CI uses the same version)
- VS Code 1.110 or newer
- OMP (`omp`) installed and logged in

```powershell
git clone https://github.com/hmmvot/omp-desk.git
cd omp-desk
npm ci
```

## Commands

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Type-check the whole project (`tsc`, no emit), then `node scripts/check-imports.mjs`: the import direction between the `src/` layers and import cycles ([ADR-0065](docs/decisions/0065-enforce-one-import-direction-between-source-layers.md)) |
| `npm test` | Run every `src/**/*.test.ts` file and the `scripts/*.test.mjs` files with the Node test runner |
| `npm run build` | Bundle the extension host, Webviews, host-control module and PTY broker into `out/` and `media/` |
| `npm run watch` | Rebuild on change |
| `npm run vsix` | Package a VSIX for the current platform with `vsce` into `out/` |
| `npm run vsix:x64`, `npm run vsix:arm64`, `npm run vsix:all` | Package per-architecture release VSIX files into `out/` (each contains only its own `node-pty` prebuilds); see [docs/publishing.md](docs/publishing.md) |
| `node scripts/check-privacy.mjs` | The privacy gate: fails when personal information (names of unrelated private projects, local paths, account names) is in the tracked tree (`--tree <ref>`), in the commits about to be pushed (`--range <revs>`, messages, changed paths and added lines) or in a VSIX (`--vsix <file>`). It reads its rules from a local denylist kept outside Git (`--denylist <file>`) and prints `file:line rule N`, never the matched text |

Before opening a pull request, run `npm run typecheck`, `npm test` and `npm run build`. Before any `git push` or release, run the privacy gate over what is about to leave your machine; it is a blocking step ([docs/publishing.md](docs/publishing.md#privacy-gate)).

## Trying a change

1. Run `npm run build`, then `npm run vsix`.
2. Install the VSIX into a throwaway VS Code profile, not your everyday one:
   `code --user-data-dir <scratch-dir>\data --extensions-dir <scratch-dir>\ext --install-extension out\<file>.vsix`, then start VS Code with the same two flags.
3. Open the **OMP Desk** view in the Activity Bar, add a folder and start a session.

The extension writes a log to the **OMP Desk** channel of the Output panel and can print a diagnostics summary with **OMP Desk: Show Diagnostics**. The channel is a VS Code log channel (`LogOutputChannel`): it adds its own time and level, writes to its file continuously (`<logs>/<session>/window<N>/exthost/hmmvot.omp-desk/OMP Desk.log`, whether or not the Output panel is open) and shows Info and above by default. Code logs through the `Logger` interface of `src/shared/logger.ts` (`log.error`, `log.warn`, `log.info`, `log.debug`, `log.trace`; there is no plain-string log function): `error` for a failure that broke a user action, `warn` for degraded-but-continuing, `info` for lifecycle and summaries, `debug` for high-frequency diagnostics (per-spawn timings, hand-over steps, lookups, bridge and focus traces). Do not put a timestamp or the level in a message. To see Debug, use the gear in the Output panel's toolbar or **Developer: Set Log Level…** → **OMP Desk**, or start a test window with `-DeskLogLevel debug` (below). A test that reads log lines uses `recordingLogger` (`LoggedLine` carries the level) or `silentLogger`.

### Test environments with their own OMP state

`scripts/test-vscode.ps1` starts a throwaway VS Code that has its own OMP state as well. That lets you try states your everyday OMP is not in, for example a first start with no provider login:

```powershell
./scripts/test-vscode.ps1 -Name nologin -Vsix ./out/omp-desk-win32-x64-<version>.vsix -Folder <project folder>
./scripts/test-vscode.ps1 -Name nologin -Reset    # back to an OMP with no logins, settings or sessions
```

The window never appears on your screen and cannot take the foreground or keyboard focus: the script starts it on a separate hidden Windows desktop, which no click, shortcut or focus change of yours reaches either. Drive it through the DevTools port (`-RemoteDebuggingPort`; key events, DOM evaluation, webview targets and `Page.captureScreenshot` work there) and close it with `-Stop`, for example `./scripts/test-vscode.ps1 -Name nologin -Stop`. Send `Emulation.setFocusEmulationEnabled` first: a window on the hidden desktop is never the focused one, and without it a screenshot was observed to return a stale frame. Programs started from that window, such as OMP or a browser OMP opens, run on the hidden desktop too. This is the only way the script starts VS Code.

`-Stop` ends the whole environment, not only its windows: every process whose command line names `<root>\<name>` (the `Code.exe` windows and helpers, the `bun.exe` or `Code.exe` Chat brokers, which are detached by design and outlive the window, and the OMP processes, whose `--cwd` is a folder of the environment) and everything those started (ConPTY consoles, tools), whatever the image name. It ends them all at once, looks again, and repeats until a look finds nothing, so a broker or OMP that was starting meanwhile is caught too; a process that cannot be ended makes the script fail with its name. It needs no VS Code install.

Each `-Name` keeps VS Code data, extensions and an OMP directory under `%LOCALAPPDATA%\omp-desk-test\<name>`. The script points OMP's default profile there with `PI_CODING_AGENT_DIR`. It is the default profile that OMP Desk launches sessions in; `OMP_PROFILE` would not work, because Desk always passes an explicit `--profile`. `PI_CODING_AGENT_DIR` does not move everything OMP reads from `~` (the user-level agents it hands to subagents in `~/.omp/agent/agents`, `~/.omp/plugins`, `~/.claude`, `~/.codex`, `~/.gemini`): add `-IsolateHome` to start the window with its own home folder (`<name>\home`, as `USERPROFILE` and `HOME`), so the window reads nothing of yours. The end-to-end suite and the README screenshots always pass it.

The launched VS Code also does not inherit the provider API keys from your environment, so it sees only what was logged in inside the test environment. Pass `-KeepProviderKeys` to keep them.

`-DeskLogLevel <error|warn|info|debug|trace>` starts the window with that level for the OMP Desk log (VS Code's `--log=hmmvot.omp-desk:<level>`); without it the log is at VS Code's own level, Info. The end-to-end suite passes `debug`, because its scenarios read `window timing:` lines; `E2E_DESK_LOG_LEVEL=default` (or another level) in the environment of `npm run test:e2e` overrides that.

A new environment starts with settings that skip VS Code's first-run prompts (workspace trust, AI sign-in, welcome page). Keep the root inside your user profile: OMP Desk refuses to start sessions when its storage sits under a folder other users can modify, such as a folder created directly under `C:\`. `-RemoteDebuggingPort` opens a DevTools port for automated UI checks. `-ResetVsCode` also clears VS Code and OMP Desk storage; stop the window first. Run `Get-Help ./scripts/test-vscode.ps1 -Detailed` for every option.

A VS Code that has downloaded an update and waits for "Restart to Update" keeps its installer running with the `vscode-updating` mutex held, and any `Code.exe` started meanwhile waits 30 s for it and exits with no window and no log. The script checks that mutex before launching and stops with a message that says so; finish the update, or point `-VsCodeDir` at another VS Code install folder (one with `Code.exe` and `bin\code.cmd`) that has no update pending.

### End-to-end tests (Playwright over CDP)

`npm run test:e2e` runs [Playwright Test](https://playwright.dev/) against a real VS Code with the real extension and the installed `omp`, on the same hidden Windows desktop as `scripts/test-vscode.ps1` (the only launcher the suite uses; no test window can appear on your screen). It needs Windows, `code.cmd` on `PATH`, an installed `omp` and `npm ci`; Playwright's own browsers are not used or downloaded.

What a run does: it packages the working tree into `out/e2e-results/omp-desk-e2e-<target>.vsix` (rebuilt only when a source file is newer; `E2E_VSIX=<path>` pins a VSIX, `E2E_REBUILD=1` forces a rebuild), starts a local OpenAI-compatible mock model server (`test/e2e/fixtures/mock-openai-server.ts`), writes an isolated OMP agent directory that names it as the only provider (`models.yml`, `config.yml`; no provider key), starts a fresh `e2e-run-*` environment under `%LOCALAPPDATA%\omp-desk-test`, attaches with `chromium.connectOverCDP` and runs `test/e2e/scenarios/*.spec.ts` in order on one worker: wiring smoke test, a session held by another window, Kill then immediate resume, `/context` rendering, latency budgets. Afterwards it stops the environment (VS Code, the Chat brokers and OMP, see `-Stop` above), fails the run if any process still names the environment's folder, and deletes the profile. Nothing a run starts is meant to outlive it; see "Nothing is left running" below.

- A foreground watchdog (`test/e2e/foreground-watchdog.ps1`, a 50 ms sampling loop) runs on your desktop for the whole run. Setup waits until it samples before VS Code starts; teardown requires its fresh report (a stale report, an early exit or a timeout fails the run). It fails the run, killing the window, if a test VS Code window is seen as foreground or visible there. This is sampled detection, not proof that no transient event ever happened; the windows live on another desktop, so it is a safety net.
- A side-effect guard fingerprints the state the suite must never change, before and after: `~/.omp/agent/config.yml`, your VS Code `settings.json`, and `~/.omp/plugins` (the content of every top-level file, the names of every top-level entry, and the `package.json` of every installed package, so installs, removals, upgrades and toggles show; package sources and `cache` are not fingerprinted). It detects, it does not sandbox. The window itself no longer reads your OMP profile: `PI_CODING_AGENT_DIR` moves only the agent directory (OMP finds the user-level agents it hands to subagents in `~/.omp/agent/agents`, and reads `~/.claude`, `~/.codex` and `~/.gemini`), so the launcher also gives every test window its own home folder (`<base>/home`, `test-vscode.ps1 -IsolateHome`: `USERPROFILE` and `HOME` for VS Code, OMP and OMP Desk). `scenarios/01-own-profile.spec.ts` and the README screenshot run check it through the Agents editor's source filter, which must list exactly the agents the run wrote into that home folder and OMP's bundled ones. A difference in the fingerprints fails the run and names the changed lines; nothing is restored, because the cause may be your own concurrent OMP or VS Code saving settings, and then you rerun. A change event that leaves the content identical is only reported.
- Setup and teardown release every resource they acquired even when one step fails, evaluate both guards regardless, and report all problems together with the first one.
- Artifacts are under `out/e2e-results/` (Git-ignored): `report.json`, `watchdog.json`, `latency.jsonl`, `mcp/` (anything an MCP server writes), and for each failed test `artifacts/<test>/trace.zip` (open with `npx playwright show-trace`), `window-N.png`, `desk-log-window<N>.log` (the extension's own log of every window) and `error-context.md`. The files can contain local paths and window content; do not publish them.
- Development loop: `E2E_KEEP_ENV=1 npm run test:e2e -- 20-kill` keeps VS Code running; only a run that also sets `E2E_KEEP_ENV=1` attaches to it (a plain run stops it, deletes its profile and replaces it), and combining it with `E2E_VSIX` or `E2E_REBUILD=1` is refused because the kept window already has an extension installed; end it with `npm run test:e2e:stop`. A kept environment is the only one a run leaves on purpose, and the only one the guards below never touch. Run one suite at a time. Waits are generous because the machine is often busy; only the latency budgets in `40-latency.spec.ts` are strict.
- `node test/e2e/tools/mcp-probe.mjs <playwright|devtools> <cdp-port>` drives the window through Playwright MCP or Chrome DevTools MCP over stdio (nothing is registered in any MCP configuration); its own output goes to `out/e2e-results/mcp/`; ADR-0064 summarizes what it showed.
- Window layout: the profile starts in the maintainer's everyday layout, committed in `test/e2e/fixtures/user-layout/` and applied by `test/e2e/support/layout.ts`: settings merged into the profile's `settings.json` before the first start (Dark Modern, compact density, custom title bar with the command center and the compact menu, Activity Bar at the top of the left side bar, no secondary side bar), workbench state written into the new profile's `state.vscdb` before the first start (OMP Desk as the only pinned Activity Bar icon, the Context view directly under Sessions), and the Context view expanded through the UI by `Desk.ready`. `E2E_LAYOUT=minimal` runs the bare first-run layout instead. A locator that names a workbench part must work in both: with the Activity Bar at the top, OMP Desk's icon is inside the side bar (`ACTIVITY_BAR_ENTRY`).
- Nothing is left running: a Chat broker is detached by design (it outlives VS Code, which is what the full-exit and updater scenarios test), so a window that is only closed leaves a broker and its OMP behind. A run therefore ends its environment by path (`-Stop` above), then fails if `test/e2e/support/stale-environments.ts` still finds a process naming the environment's folder. When the run itself does not get to its teardown: Ctrl+C, a closed console or an exit before teardown stop the environment from an exit/signal handler (`test/e2e/support/interrupt.ts`); a kill that cannot be handled (a job limit, Task Manager's End task, End process tree) is caught by `test/e2e/reaper.ps1`, which waits for the run's process and stops the environment named in `reap-environment.json` of the results folder when that process is gone (it is started through `cmd /c start` because Node ends its own children, such as the foreground watchdog, together with itself; the run deletes the file once it has stopped the environment, which ends the reaper within seconds); and if even that did not happen (the machine restarted, the reaper was killed), the next run stops the processes of every `e2e-run-*` environment whose `run-owner.json` names a run that no longer exists (its pid with its start time, since pids are reused) before it deletes the folders. An environment from a run that predates `run-owner.json` is stopped by that sweep only after six hours. `E2E_KEEP_ENV=1` environments are marked in `run-owner.json` and exempt.
- Shared checkouts: a run starts by stopping the processes of the `e2e-run-*` environments of its root whose run is gone (above), then deletes the folders that no running process names and whose run is gone (a folder without `run-owner.json`: older than 15 minutes). When the processes cannot be read nothing is stopped or deleted, so another agent's or worktree's live run and its window survive your run. A run still writes `run-state.json` and the watchdog report into its results folder, so two runs that share the defaults overwrite each other's and one fails on a missing watchdog report: `E2E_RESULTS_DIR=<folder>` gives a run its own, and `E2E_ROOT=<folder>` its own root. Keep the root short: the staged PTY runtime fails to load (`error code 206`) when the path to it is long.
- Writing scenarios: the Sessions list is virtualised and every scenario leaves a session behind, so a row outside the few lines its pane shows is not in the DOM: `desk.newChatSession` scrolls to the New Session row itself, and a row of another session is found with `desk.revealSessionRow`. That includes the row looked up in a window that reloaded, reopened or was killed and reopened: Desk scrolls the list only to the row of the session whose editor is active, and VS Code restores no editor after a kill. Setup that goes through the Command Palette or Quick Open uses `runPaletteCommand` and `quickOpenFile` of `test/e2e/support/quick-input.ts` (the title bar takes the focus off the Chat page first, and an attempt the page's focus restore spoiled is made again). A keyboard action whose effect arrives through VS Code (Copy, a command) is waited for before the next key.
- The CPU-saturated variants in `10-other-window.spec.ts` and `40-latency.spec.ts` load the machine on purpose, so they are skipped unless `OMP_DESK_E2E_CPU_LOAD=1` is set; set it only on a machine nobody is working on.

### README screenshots

`npm run readme:screenshots` regenerates `media/readme/chat.png`, `sessions.png`, `chat-agents.png`, `terminal.png`, `models.png`, `omp-settings.png` and `chat-features.png`. It runs the end-to-end harness (hidden desktop, the layout above) on the README scene in `test/e2e/readme/`: a workspace named `omp-vscode` that holds a copy of `src/webview/lib/attachments.ts` taken from the current tree (so the lines and names the replies cite are always real) in a git repository of its own, a scripted model (`scripted-model-server.ts`; the conversations are `scripts.ts`), a model called Demo Model and the scene's own OMP profile: a config with a few roles, two neutral agents (`docs-writer`, `test-runner`) in the window's own home folder and no credentials. Every run therefore shows the same sessions, tool rows, TODO list, subagent, queued message, roles and agents, and no real model, account, agent or local path is involved. Before the Models and OMP Settings images are taken, the Agents editor's source filter must list exactly the scene's two agents and OMP's bundled ones (`test/e2e/support/profile-guard.ts`); a window that read your own profile fails the run there. The window is 1760 × 900 CSS pixels at device scale 1 (`sessions.png` is the side bar at scale 2); `chat-features.png` is taken last in a 1100 × 1010 window with one Chat, no other editor and no side bar, because the Marketplace shows README images about 900 px wide and a 1760 px frame would be read at half size. It shows a drawn mermaid diagram, links to a file line and two code symbols, a running turn with a queued follow-up, and a draft with an image chip and a code block. `E2E_README_ONLY=features` captures only that image (about two minutes). The images are written over the committed ones. A run takes about ten minutes and uses its own environment root and results folder (`out/readme-results/`), so it does not touch a suite run's state; keep to one test window at a time all the same. Run it at BelowNormal priority, view every image before committing, and check that none shows a local path, an account name or any project other than this one.

### Adopting a new OMP release

Desk reads OMP's own source (settings registry, panel definitions, magic keywords, internal modules, the HTML `ask` form parser) and its RPC and session-file formats, and records what it was written against. After you install a new OMP, with `bun` installed globally and the new release in `~/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent`:

1. Run the five live tests at low priority (`node --test src/omp/config-schema.live.test.ts src/omp/magic-keywords.live.test.ts src/omp/resolution.live.test.ts src/omp/settings-worker.live.test.ts src/omp/html-form.live.test.ts`; CI skips them because OMP is not installed there). A failing schema test names the difference; the visibility-rules probe and the followed-role probe compare Desk's rules with OMP's own predicates; the HTML form test runs `src/omp/html-form-recorder.ts` under OMP's own Bun, which calls OMP's `parseHtmlForm`, `defaultFormData` and `fieldError` on the forms of `src/omp/html-form-corpus.ts`, and compares the result with `src/omp/fixtures/omp-html-form.json`. Like the settings tests, the HTML form test looks for Bun at `~/.bun/bin/bun.exe` and for the package at the global folder above, and is skipped when either is missing; `OMP_SETTINGS_TEST_BUN` and `OMP_SETTINGS_TEST_PACKAGE_ROOT` name them elsewhere.
2. Review every difference the recordings show against what Desk does with it (new, renamed and removed settings, option lists, conditions; for the form, a changed tag, label rule, "Other" rule or message against `src/webview/lib/html-form/`), then re-record: `UPDATE_OMP_SCHEMA_FIXTURE=1`, `UPDATE_OMP_MAGIC_KEYWORDS_FIXTURE=1` and `UPDATE_OMP_HTML_FORM_FIXTURE=1` rewrite `src/omp/fixtures/omp-schema.json`, `omp-magic-keywords.json` and `omp-html-form.json`, and `VERIFIED_OMP_VERSION` in `src/omp/config-schema.ts` takes the release (a test pins it to the recording's version).
3. Compare the two releases beyond the settings, with the packages' `CHANGELOG.md` as a map and a source diff of what Desk consumes: the RPC wire (`modes/rpc/wire`, `rpc-mode.ts`), session entry and message shapes (`session/session-entries.ts`, `pi-ai` content types), slash command registry, tool result `details`, internal URL schemes, CLI flags, environment variables and every OMP module path Desk imports. Fix what differs, and say in `CHANGELOG.md` what changed.

## Documentation and design conventions

Project documentation lives in [`docs/`](docs/README.md): current architecture, product requirements, design documents and architecture decision records (ADRs). Start with [docs/README.md](docs/README.md); it defines the templates and naming conventions.

- Propose a design document before a major change and an ADR before a lasting technical choice.
- Update the affected documentation in the same pull request as the code.
- Write documentation in English.

[AGENTS.md](AGENTS.md) holds the same guidance for AI coding agents working in this repository.

## Pull requests

- Keep a pull request to one topic and describe the user-visible effect.
- Add or update focused tests for behavior you change.
- Add a line to the `Unreleased` section of [CHANGELOG.md](CHANGELOG.md) for user-visible changes.
- Do not commit personal data: absolute local paths, user names, e-mail addresses or tokens.
- CodeQL (`.github/workflows/codeql.yml`) analyses every push to `main` and every pull request. It skips the tests and their harness (`.github/codeql/codeql-config.yml`), which build page scripts from their own constants; an alert therefore points at code that ships or packages the extension.

## Licensing

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE). If you add or update bundled third-party code, update [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) as well.

## Reporting security issues

Do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md).
