# CLAUDE.md — web-image-bridge

Node.js + TypeScript (ESM, `module: NodeNext`). Drives Gemini / ChatGPT web image generation
through the user's local Chromium browser with `playwright-core`; exposed as CLI, MCP stdio server, and Skill.

## Commands

```powershell
npm install
npm run build                 # tsc -> dist/
npm run typecheck
npm test                      # router, quota wording, visibility, client-config unit tests (mock providers, no browser)
node scripts/setup.mjs        # the end-user menu (install.bat starts it)
node dist/cli.js status       # browser discovery, no browser launch
node dist/cli.js status --check
node dist/cli.js login -P gemini
node dist/cli.js gen -p "test prompt"              # auto routing; add -P gemini --no-fallback to pin a platform
node dist/cli.js inspect -P chatgpt   # selector hit report + debug artifacts
node dist/cli.js stop                 # close the shared browser
npm run dev:cli -- status     # run from source via tsx
```

MCP smoke test (run after every change to the MCP surface):

```powershell
npm run smoke:mcp             # initialize + tools/list; fails on any non-JSON-RPC stdout byte or schema drift
npm run smoke:mcp -- --auth   # also calls check_web_image_auth for real (opens the shared browser)
```

Interactive: `npx @modelcontextprotocol/inspector node dist/mcp-server.js`.

## Layout

- `src/browser/session.ts` — browser resolution (env → Windows default ProgId → probe), profile per browser id, stealth args, `openSession` (connect over CDP, one tab per task), shared warm connection for MCP.
- `src/browser/visibility.ts` — display modes (`headless` default, `offscreen`, `minimized`, `visible`), env precedence, launch switches, normal UA for headless.
- `src/browser/broker.ts` — finds or starts the shared browser: run file `~/.web-image-bridge/run/browser-<id>.json`, launch lock, `stopSharedBrowser`.
- `src/browser/keeper.ts` — detached process that spawns the browser natively with `--remote-debugging-port=0`, publishes the port (headless: checks the UA after launch and restarts once when the remembered one is missing or outdated), closes it after `BROWSER_IDLE_MS` with no task lock held. The browser is its non-detached child (dies with it via the libuv job object).
- `src/browser/downloads.ts` — `armDownload()`: browser downloads via this process's own CDP session into `run/downloads`.
- `src/browser/queue.ts` — per-provider serial lock, in-process and cross-process (`run/locks/<key>.lock`, stale when the pid is dead). `lockKeyFor()` → provider, or one global key with `WIB_SERIAL=1`.
- `src/providers/base.ts` — full pipeline (open → login check → mode → upload → type → submit → wait/stabilize → download → save), error codes, debug artifacts. Driven entirely by `config/selectors.json`.
- `src/providers/{gemini,chatgpt}.ts` — site-specific overrides only.
- `src/providers/router.ts` — platform order, fallback and cooldown rules; pure (the caller injects `run`), covered by `test/router.test.ts`. `src/providers/quota-state.ts` — `~/.web-image-bridge/quota-state.json`.
- `src/providers/quota.ts` — quota detection: HTTP 429 on generation POSTs + limit messages on the page, recovery-time extraction.
- `src/runner.ts` — shared glue for CLI and MCP: `generate`, `checkLogin`, `authReport`, `makePreview` (canvas-scaled JPEG, no screenshot).
- `src/errors.ts` — `describeError()` / `formatErrorReport()`: Chinese reason + recovery commands (absolute `node …\dist\cli.js …`) + debug dir. Used by MCP tool errors and CLI stderr.
- `src/mcp-server.ts` — tools `check_web_image_auth`, `generate_web_image`; graceful shutdown (stdin end/close, SIGINT/SIGTERM/SIGHUP).
- `src/utils/settings.ts` — `~/.web-image-bridge/settings.json` (preferred platform, prompt polish), written by `config` / the setup menu; env vars win.
- `src/providers/polish.ts` — prompt polishing: wraps the prompt so the web model expands it and draws in one message (no API). The MCP server tells the client AI the saved choice; `polish_prompt` overrides it per call.
- `install.bat` → `scripts/setup.mjs` — end-user menu (install, login, polish, connect clients, update, uninstall). Node built-ins only: it runs before `npm ci`. `scripts/lib/clients.mjs` edits client configs.
- `src/utils/logger.ts` — stderr + file logging. `src/utils/image.ts` — validation, naming, dedupe.

## Hard rules

1. **Never write to stdout** outside the CLI's `out()` helper. The MCP server uses stdout for JSON-RPC: `guardStdout()` (first statement of `mcp-server.ts`) sends `console.*` and any `process.stdout.write` to stderr and returns the only stream that reaches fd 1, which is passed to `StdioServerTransport`. Still use `createLogger()`; `npm run smoke:mcp` catches leaks.
2. Paths: always `path.join` / `os.homedir()`; never hardcode `/` or `\\` separators (Windows paths in `session.ts` candidate lists are built with `path.join`).
3. All file I/O with `'utf-8'`; strip BOM when reading JSON.
4. Use `playwright-core` only (no bundled browsers). Do not add `playwright` or call `npx playwright install`.
5. Profile dir is `~/.web-image-bridge/profiles/<browserId>` — never point at the user's real browser profile.
6. Never automate typing passwords or solving captchas; login is always manual in a visible window, ended by closing the window.
7. `login` must launch the browser as a plain child process (`launchNativeForLogin`), never via Playwright/CDP — Google rejects sign-in in automation-controlled browsers. The generation browser is also a plain process (keeper) that clients attach to with `connectOverCDP`: never switch back to `launchPersistentContext` (one process per profile → parallel runs fail with a profile lock, and Playwright adds `--enable-automation` / `--no-sandbox`).
8. Shared browser etiquette: a client closes only the pages it opened (`Session.close`), never `Browser.close` — that kills it for every other process. Match new pages by CDP target id (`openTaskPage`), never "the last page". Every task gets its own window (a tab sharing a window is throttled once covered), except in `minimized` mode. Off-screen windows must be created with `background: true` and `--no-startup-window`, or they steal the user's focus. Never use Playwright's `download.path()`: the download dir is browser-global and belongs to whichever client connected last (ENOENT once it exits) — use `armDownload()` (`src/browser/downloads.ts`), which re-points it at `run/downloads` right before the click. Edge needs `--edge-skip-compat-layer-relaunch` (first run of a profile otherwise never opens the DevTools port); the keeper retries the launch once.
9. Every use of the shared browser runs under a task lock (`runExclusive`) — generate, checkLogin, inspect, preview. The keeper treats "no lock held" as idle and closes the browser, even with tabs open (so a crashed process's tabs never keep it alive).
10. Generation and `status` must stay silent: default `headless`, never open a window on screen; only `login`, `inspect` and `SHOW_BROWSER=1` are visible. One profile = one browser process, so its mode is shared: `ensureSharedBrowser` restarts an idle browser in the wrong mode, never one that another task holds a lock for (run file removed first, then locks checked).
11. A routed task runs in ONE session under its own `task-<pid>-<n>` lock plus the per-provider locks. Only `AUTH_REQUIRED`, `QUOTA_EXCEEDED` and `CAPTCHA_REQUIRED` switch platform; never add `TIMEOUT` / `REFUSED` / `DOWNLOAD_FAILED` (duplicate images, prompt shopping).
12. Test with a separate home by patching `os.homedir()`, not `USERPROFILE` (Edge then fails to open its DevTools port). Fresh Edge profiles sign in to the Windows account and sync — delete them afterwards.
13. MCP shutdown stops the shared browser only if this process used it (`sharedBrowserUsedHere()`) and no other pid holds a lock — DeepSeek Harness starts a short-lived probe process first, which must not kill the browser.

14. This repository is public. Never commit user names, e-mail addresses, absolute personal paths, or anything from `~/.web-image-bridge` (profiles, debug dumps, logs); use placeholders such as `D:\web-image-bridge`.
15. No "download and execute" one-liner for installation: Windows Defender blocks that pattern as ClickFix malware. `install.bat` stays UTF-8 without BOM with CRLF (`-text` in `.gitattributes`), and its last line starts Node and exits on ONE line, because "update" replaces the file while it runs.
16. `clients.mjs` touches only the `web-image-bridge` entry, backs the file up first, and refuses files it cannot parse. Test setup changes with a fake `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` and `WIB_DESKTOP` (fine as long as no browser is started, see 12).

## Selector maintenance

- All DOM knowledge lives in `config/selectors.json`. Each field is an **ordered candidate list**; first visible match wins. Keep English **and** Chinese UI variants (e.g. `描述你的图片`, `描述新图像`, `发送`, `停止`, `下载`).
- When a site changes: run `inspect`, read `~/.web-image-bridge/debug/<stamp>-inspect-<provider>/dom.html` and `selectors-report.json`, then add new candidates at the **top** of the list rather than deleting old ones.
- Prefer stable hooks: `data-testid`, `aria-label`, custom element tags (`model-response`, `generated-image`), over generated class names.
- `generatedImage` is **first-match-wins** (the first selector yielding any image is used, no union) — put the most specific selector first so generic fallbacks never pull in user uploads. Use `excludeAncestors` / `imageSrcExclude` to drop thumbnails, avatars, galleries.
- Busy indicators are checked with Playwright visibility, which treats `opacity:0` as visible: never use always-present placeholders (Gemini's `generated-image .loader` stayed "visible" after completion). Positive `doneIndicators` are matched by presence; `timeouts.busyStaleMs` accepts images that stay unchanged while a stale busy indicator lingers.
- Upload pending/preview checks compare against the count **before** upload and are scoped to the composer (`input-area-v2` / `form`) — never use a page-global `[role='progressbar']` (Gemini has an idle one).
- Image sources are layered: DOM detection → network capture (`networkImagePatterns`); bytes: native download (`nativeDownload` + `downloadContainer`, 2 attempts, failure reason logged) → full-size rewrite → captured body → cookie fetch → single captured provider image (nativeDownload providers only) → screenshot (saves debug artifacts). Exclude gallery/avatars with `imageSrcExclude`.
- ChatGPT `/images/` keeps its URL after submit and shows the user's OLD images (estuary `#md` thumbnails) next to a progress tile — never take results from that grid. `chatgpt.ts` follows the new `/c/<id>` conversation (new sidebar link, or conversation id seen in requests) and waits there; captures from `/images` are cleared. Conversation ids are time-ordered (first 8 hex = per-second counter): a candidate must be unknown before submit AND newer than every pre-submit id; the lazily loaded sidebar history is awaited before submit.
- Quota fields are case-insensitive regexes: `quotaExceededTexts` decide alone; `quotaWeakTexts` ("稍后再试", "try again later") only next to `quotaContextTexts`; `quotaIgnoreTexts` are limits that do not stop image generation. Text already in the user's prompt never counts. `quotaHttpPatterns` are matched against POST requests only (polling endpoints get 429 on their own). Add new wording together with a case in `test/quota.test.ts`.
- `loggedOutStrongIndicators` are checked even when the prompt box is visible (ChatGPT guest mode): only add signals that never appear on a signed-in page.
- Network-capture fallback is only allowed after a busy indicator was seen (or 60 s elapsed).
- Gemini: `excludeAncestors` must not contain layout wrappers (`side-navigation-v2` wraps the whole page). Full-size download = `downloadSteps` (image overflow menu → download item). Aspect ratio uses the real `宽高比` menu (`aspectRatioControl`), prompt template only as fallback.
- `WIB_DEBUG=1` saves screenshot + DOM + `meta.json` (DOM images, captured network images) even on success; failures always save them.
- Timeouts per provider live under `timeouts`; `stableMs` is how long the image set must stay unchanged with no busy indicator before download.

## Error codes

ProviderError: `AUTH_REQUIRED`, `CAPTCHA_REQUIRED`, `QUOTA_EXCEEDED` (with `retryHint`), `PROMPT_NOT_FOUND`, `SUBMIT_FAILED`, `UPLOAD_FAILED`, `TIMEOUT`, `REFUSED`, `NO_IMAGES`, `DOWNLOAD_FAILED`.
RouteError (several platforms tried): `ALL_QUOTAS_EXCEEDED`, `ALL_AUTH_REQUIRED`, `ALL_PROVIDERS_UNAVAILABLE` (mixed reasons); `FALLBACK_FAILED` is reported under the last platform's own code.
Derived in `errors.ts` from other failures: `BROWSER_BUSY`, `BROWSER_NOT_FOUND`, `INVALID_INPUT`, `INTERNAL_ERROR`.
`CAPTCHA_REQUIRED` comes from `captchaIndicators` / `captchaUrlPatterns` / `captchaTitlePatterns` (visible-only checks; checked while waiting for the prompt and on any failure). Never try to solve it.
Surfaced as `[CODE] 中文原因 + 恢复方法 + 调试目录` (no stack). Keep `errors.ts`, `templates/SKILL.md` and README in sync.
