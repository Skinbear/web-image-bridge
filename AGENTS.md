# AGENTS.md — web-image-bridge

Node.js + TypeScript (ESM, `module: NodeNext`). Drives ChatGPT / Gemini / Muse web image generation and Muse
video generation through the user's local Chromium browser with `playwright-core`; exposed as CLI, MCP stdio server,
Skill, and as the studio: a local page (library, image and video workbench, channel settings) that also opens from the
sidebars of DeepSeek Harness and Claude Desktop.

## Commands

```powershell
npm install
npm run build                 # scripts/build.mjs: tsc + esbuild (studio page) -> dist/
npm run typecheck
npm test                      # isolated unit and script tests, no browser
npm run smoke:browser         # after build, local fixtures in a temporary headless profile
node scripts/setup.mjs        # the end-user menu (install.bat starts it)
node dist/cli.js status       # browser discovery, no browser launch
node dist/cli.js status --check
node dist/cli.js login -P gemini
node dist/cli.js gen -p "test prompt"              # auto routing; add -P gemini --no-fallback to pin a platform
node dist/cli.js video -p "test prompt" -d 4       # Muse only, 1 to 5 minutes
node dist/cli.js inspect -P chatgpt   # selector hit report + debug artifacts
node dist/cli.js studio               # open the studio in the default browser (starts its service)
node dist/cli.js stop                 # close the shared browsers and the studio service
npm run dev:cli -- status     # run from source via tsx
```

MCP smoke test (run after every change to the MCP surface):

```powershell
npm run smoke:mcp             # initialize + tools/list; fails on any non-JSON-RPC stdout byte or schema drift
npm run smoke:mcp -- --auth   # also calls check_web_image_auth for real (opens the shared browser)
```

Interactive: `npx @modelcontextprotocol/inspector node dist/mcp-server.js`.

## Layout

- `src/browser/profiles.ts` — which browser belongs to a platform (rule 33): its id, its profile folder, whether its sign-in window has ever been open (`neverSignedIn`), and the marker of the optional Muse.
- `src/browser/session.ts` — browser resolution (env → Windows default ProgId → probe) and `browserFor(provider)`, stealth args, `openSession` (connect over CDP, one tab per task), one warm connection per platform for MCP and the studio.
- `src/browser/visibility.ts` — display modes (`headless` default, `offscreen`, `minimized`, `visible`), env precedence, launch switches, normal UA for headless.
- `src/browser/broker.ts` — finds or starts the shared browser of a platform: run file `~/.web-image-bridge/run/browser-<id>.json`, launch lock, `runningBrowsers`, `stopSharedBrowser`.
- `src/browser/keeper.ts` — detached process that spawns the browser natively with `--remote-debugging-port=0`, publishes the port (headless: checks the UA after launch and restarts once when the remembered one is missing or outdated), closes it after `BROWSER_IDLE_MS` with no task lock of its platform held. The browser is its non-detached child (dies with it via the libuv job object).
- `src/browser/cdp.ts` — `connect()`: the only way to attach to a running browser (rule 8).
- `src/browser/downloads.ts` — browser downloads into `run/downloads`: the keeper holds the folder (`setDownloadFolder`), `armDownload()` follows the download of one page.
- `src/browser/queue.ts` — per-provider serial lock, in-process and cross-process (`run/locks/<key>.lock`, stale when the pid is dead). `lockKeyFor()` → provider, or one global key with `WIB_SERIAL=1`. Videos have a lock of their own (`muse-video`), so they never hold up pictures; `loginLocks()` are all locks of a login. `locksOn(browserId)` are those that keep one browser busy: a key that names no platform (`all-providers`, the tasks of versions up to 0.9) counts for every browser.
- `src/utils/file-lock.ts` and `json.ts` — cross-process exclusion and atomic JSON writes shared by browser, quota and settings code.
- `src/providers/types.ts` — provider contracts and errors. `src/providers/config.ts` — per-provider selector validation and inspection groups.
- `src/providers/base.ts` — full pipeline (open → login check → mode → upload → type → submit → wait/stabilize → download → save), error codes, debug artifacts. Driven entirely by `config/selectors.json`.
- `src/providers/{gemini,chatgpt,muse}.ts` — site-specific overrides only. `muse.ts` makes pictures and videos (`GenerateOptions.kind`).
- `src/providers/router.ts` — platform order, fallback and cooldown rules; pure (the caller injects `run`), covered by `test/router.test.ts`. `src/providers/quota-state.ts` — `~/.web-image-bridge/quota-state.json`.
- `src/providers/quota.ts` — quota detection: HTTP 429 on generation POSTs + limit messages on the page, recovery-time extraction.
- `src/runner.ts` — shared glue for CLI and MCP: `generate` and `checkLogin` (each platform in its own browser, `withProviderPage`), `authReport`, `makePreview` (canvas-scaled JPEG, no screenshot; of a clip a frame near its start), `routingEnv` (leaves Muse out until the user has signed in to it).
- `src/errors.ts` — `describeError()` / `formatErrorReport()`: Chinese reason + recovery commands (absolute `node …\dist\cli.js …`) + debug dir. Used by MCP tool errors and CLI stderr.
- `src/mcp-server.ts` — tools `check_web_image_auth`, `generate_web_image`, `generate_web_video` (`src/utils/long-calls.ts`, rule 31), and `query_web_image_studio` / `update_web_image_studio` (`{op, params}`, passed on to the studio service); graceful shutdown (stdin end/close, SIGINT/SIGTERM/SIGHUP). Its instructions also tell Claude how to put the studio into its sidebar.
- `src/utils/settings.ts` — `~/.web-image-bridge/settings.json` (preferred and disabled platforms, fallback, prompt polish, output folder, timeout), written by `config` / the setup menu / the studio; env vars win.
- `src/studio/` — the studio without its page. `types.ts`: data and operations shared with the page. `studio.ts`: every operation with its parameter check. `service.ts`: HTTP on 127.0.0.1 (a player gets parts of a clip); `server.ts`: its process (one per user, detached, run file `run/studio.json`, ends after 10 idle minutes); `client.ts`: finds, starts or replaces it. `library.ts` (index of images and videos, `recordGenerated` is called after every generation), `jobs.ts` (queue per platform; four pictures and four videos at once), `channels.ts` (login state), `previews.ts` (scaled copies made in the shared browser, what the page waits for first; the rest of the list in the background), `store.ts` (JSON files under `~/.web-image-bridge/studio`), `shell.ts` (recycle bin, open folder / URL).
- `src/ui/` — the page (Preact, one bundle in a shadow root). `app.ts` holds its state, `parts.tsx` the shared controls, `workbench.tsx` / `composer.tsx` / `canvas.tsx` serve both workbenches (`kind`). `host.ts` / `claude-host.ts` are the only code that knows where it runs: HTTP (browser, DeepSeek Harness) or MCP calls (Claude). `scripts/build.mjs` makes `dist/ui/studio.js`, `index.html` and the single-file `claude.html`.
- `dsh-plugin/` — DeepSeek Harness plugin: `host.js` forwards `/web-image-bridge/*` to the service with its token, `client.js` adds the sidebar entry, the panel and the plugin's configuration page. Plain JavaScript, no build.
- Prompt polishing is for chats only and done by the AI in the chat: `promptRule()` (`settings.ts`) tells it what the saved choice means, in the tool description (sent again after a change), `status`, `config` and `--help`. The studio page and the command line always send the user's own words.
- `src/studio/updates.ts` — new versions: starts `scripts/setup.mjs check-update` (at most every 12 h by itself) and `update`, which do the work without a window and write `studio/update.json`; the page reads it as `state.update`. The check looks where the update comes from: the upstream branch of a git installation (`git fetch`, with the user's own access), else the ZIP. It compares `version` in `package.json`: raise it for every release, or nobody is told.
- `install.bat` → `scripts/setup.mjs` — end-user menu (install, studio, login, polish, connect clients, update, uninstall). Node built-ins only: it runs before `npm ci`. Install is repeatable and asks as little as possible: it connects every client it finds before the login, so a cancelled login loses nothing. Uninstall removes everything of ours by default (`--keep-data` keeps logins and settings); the user's pictures always stay. `scripts/lib/clients.mjs` edits client configs, `dsh-plugin.mjs` installs, repairs and removes the sidebar plugin with DeepSeek Harness's own `dsh plugin` command, `apps.mjs` finds, closes and starts the client programs and ends processes that run our `dist`.
- `README.md` — introduction, one-line install and usage only; options, rules, error codes and FAQ are in `docs/reference.md`. The pictures in `docs/images` show the real page with made-up data: never a user's own library. `test/muse-smoke.mjs` uses three of them as files that differ.
- `src/utils/logger.ts` — stderr + file logging. `src/utils/image.ts` — validation, naming, dedupe. `src/utils/video.ts` — the same for clips, size and length from their header.
- `test/*-smoke.mjs` — real browser, local pages, temporary home. `muse-smoke.mjs`: pictures and videos at the same time, in one process and in several.

## Hard rules

1. **Never write to stdout** outside the CLI's `out()` helper. The MCP server uses stdout for JSON-RPC: `guardStdout()` (first statement of `mcp-server.ts`) sends `console.*` and any `process.stdout.write` to stderr and returns the only stream that reaches fd 1, which is passed to `StdioServerTransport`. Still use `createLogger()`; `npm run smoke:mcp` catches leaks.
2. Paths: always `path.join` / `os.homedir()`; never hardcode `/` or `\\` separators (Windows paths in `session.ts` candidate lists are built with `path.join`).
3. All file I/O with `'utf-8'`; strip BOM when reading JSON.
4. Use `playwright-core` only (no bundled browsers). Do not add `playwright` or call `npx playwright install`.
5. Profile dir is `~/.web-image-bridge/profiles/<browserId>` — never point at the user's real browser profile, and never open the site of one platform in the profile of another.
6. Never automate typing passwords or solving captchas; login is always manual in a visible window, ended by closing the window.
7. `login` must launch the browser as a plain child process (`launchNativeForLogin`), never via Playwright/CDP — Google rejects sign-in in automation-controlled browsers. The generation browser is also a plain process (keeper) that clients attach to with `connectOverCDP`: never switch back to `launchPersistentContext` (one process per profile → parallel runs fail with a profile lock, and Playwright adds `--enable-automation` / `--no-sandbox`).
8. Shared browser etiquette: a client closes only the pages it opened (`Session.close`), never `Browser.close` — that kills it for every other process. Match new pages by CDP target id (`openTaskPage`), never "the last page". Every task gets its own window (a tab sharing a window is throttled once covered), except in `minimized` mode. Off-screen windows must be created with `background: true` and `--no-startup-window`, or they steal the user's focus. Attach with `connect()` (`cdp.ts`) only: Playwright waits for every open page, and one that never answers would lock a new process out. Edge has such a page (its downloads panel, prepared in the other windows when one downloads), so the keeper starts it with `--disable-features=msDownloadsHub`; never add a second `--disable-features`, only the last one counts. The download folder belongs to the whole browser and is reset when the connection that set it ends: the file of another task then lands in the user's own folder. So the keeper sets it for as long as the browser runs, no task calls `Browser.setDownloadBehavior` or Playwright's `download.path()`, and `armDownload()` listens to its own page. Edge needs `--edge-skip-compat-layer-relaunch` (first run of a profile otherwise never opens the DevTools port); the keeper retries the launch once.
9. Every use of a shared browser runs under a task lock (`runExclusive`) — generate, checkLogin, inspect, preview — whose key begins with its platform (`gemini`, `gemini-video`, `gemini-preview`). The keeper treats "no such lock held" as idle and closes the browser, even with tabs open (so a crashed process's tabs never keep it alive).
10. Generation and `status` must stay silent: default `headless`, never open a window on screen; only `login`, `inspect` and `SHOW_BROWSER=1` are visible. One profile = one browser process, so its mode is shared: `ensureSharedBrowser` restarts an idle browser in the wrong mode, never one that another task holds a lock for (run file removed first, then locks checked).
11. A routed task opens the browser of a platform when its turn comes, under the lock of that platform, never before. Only `AUTH_REQUIRED` (or `RESTART_REQUIRED` in its place), `QUOTA_EXCEEDED` and `CAPTCHA_REQUIRED` switch platform; never add `TIMEOUT` / `REFUSED` / `DOWNLOAD_FAILED` (duplicate images, prompt shopping). Videos never switch, and leave the quota memory of the pictures alone.
    A channel that the user has switched off (`disabledProviders` for pictures, `disabledVideoProviders` for videos) is refused everywhere, also when it is named: `checkSwitchedOn()` in `runner.ts`. All of a kind may be off; never fall back to one that is off.
12. Test with a separate home by patching `os.homedir()`, not `USERPROFILE` (Edge then fails to open its DevTools port). Fresh Edge profiles sign in to the Windows account and sync — delete them afterwards.
13. MCP shutdown stops only the shared browsers that this process used (`browsersUsedHere()`), and none that another pid holds a lock for — DeepSeek Harness starts a short-lived probe process first, which must not kill the browser.

14. This repository is public. Never commit user names, e-mail addresses, absolute personal paths, or anything from `~/.web-image-bridge` (profiles, debug dumps, logs); use placeholders such as `D:\web-image-bridge`.
15. The one-line install in the README is `git clone` (or `git pull` when it is there already) plus the local `install.bat`, and works in cmd.exe and in PowerShell: a test runs it in both. Never one that downloads a script and runs it from memory (PowerShell or curl piped into a shell): Windows Defender blocks that pattern as ClickFix malware. `install.bat` stays UTF-8 without BOM with CRLF (`-text` in `.gitattributes`), and its last line starts Node and exits on ONE line, because "update" replaces the file while it runs.
16. `clients.mjs` touches only the `web-image-bridge` entry, backs the file up first, and refuses files it cannot parse. Test setup changes with a fake `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` and `WIB_DESKTOP` (fine as long as no browser is started, see 12).

17. Studio service: 127.0.0.1 only, and every request needs the token (images: a key of their own). No cookies, no CORS headers, nothing that lets another page use it. Pages opened by the CLI get a one-time key after `#`.
18. The page in Claude's sidebar is a private artifact that Claude made from `dist/ui/claude.html`; updates of this program do not reach it. Operations and fields that a released page uses must keep working: add new ones, do not rename or remove. It has no network access, no downloads and no dialogs of the browser, and may make 30 tool calls a minute.
19. `READ_OPS` must not change anything of the user's: `query_web_image_studio` is marked read-only, so Claude runs it without asking. Everything else belongs in `WRITE_OPS`.
20. `src/studio/client.ts` and `dsh-plugin/host.js` run inside the DeepSeek Harness program: Node built-ins and the small helpers only, never `playwright-core`, `zod` or the SDK. Profiles there link to the `dsh-plugin` folder itself, so an update must not remove that folder first.
21. Page layout: container queries (`app`), not media queries, because the page lives in panels; check 400 px and 700 px, light and dark. Colours come from the `--dsw-alias-*` variables of DeepSeek Harness, with fallbacks for the other hosts.
22. Never show a chat model the polish setting alone: always with `promptRule()`. Told only "polish off", models write a long prompt of their own. The prompt goes out unchanged, never wrapped in a request to expand it (the web app shows that text as the user's message, and its history fills up with it); only the site's fixed lines (`aspectRatioPromptTemplate`, `freshStartPrompt`, `taskPrompt`) follow.
23. Results carry `markdown` from `imageMarkdown()` (`src/utils/image.ts`): forward slashes, no `/` before the drive letter, `<>` around it, `%` and `#` encoded. DeepSeek Harness shows nothing for other forms.
24. In the page an effect may report what it measured, never write back a value it was given (`Picture` in `canvas.tsx` once froze the page that way). `Host.image()` is called at every drawing: a failure must be remembered for a while, or the page asks without end.
25. An update replaces the service that started it. So it runs detached, its state is in the file, and the service counts as busy (is not replaced) until it has ended. Its helpers need `windowsHide`: a process without a console otherwise opens one for each of them. Never start it while a task lock is held, and never without the user's click or request.
26. The page asks for a small picture with `<img>`: one that is not ready is answered with 503 at once, and `Thumb` asks again. Never let such a request wait: a browser has six connections for one address, and pictures that hold them stop every click.
27. In the page only what changed is drawn again. Text being typed, messages and questions live in `values` (`app.ts`), not in the app state; new states keep the objects that are the same (`keepState`); lists use `memo` with props that stay equal. Animate only `transform` and `opacity`.
28. Every button that starts work shows it: return the promise from `onClick` (`Button` turns until it is settled, at least half a second), or pass `busy` when the service reports the work. A question that starts work gets it as `work`, so its own button turns.
29. `setup.mjs` closes a client program only after the user said yes, and never the one it runs in (`appState` → `inside`). Never run that part, or `uninstall` with this folder, as a test: use the stand-ins in `test/setup-menu.test.mjs`.
30. Muse is an addition: who has not signed in to it must not notice it. It is last in the automatic order and only takes part with its marker (`profiles.ts`), which goes away again when Muse has signed the user out. Its missing login is no fault in `status`, the setup menu or `check_web_image_auth`.
31. `generate_web_video` answers after 210 s at the latest (`LongCalls`), because Claude Desktop ends a call after about four minutes. `status: "running"` and the same arguments join the video that is being made: never start a second one, and never lose one that nobody has fetched yet.
32. Pictures and videos are apart in the page: a draft, a history, a canvas and a list of channels for each `kind`. What a platform makes is stated once, in `MAKES` (`router.ts`); `ChannelView.on` has a switch for each kind it makes (`enabled` is the one for pictures, for older pages), the login is shared. A new channel appears in the settings and workbenches of its kinds by itself: never write `muse` where "makes videos" is meant. No `kind` means picture: older pages and saved data do not know it. A clip can only be a reference for a video.
33. Each platform has a browser of its own (one program, one profile each), so that a Google login for ChatGPT never becomes one for Gemini, and a sign-out clears all cookies of its profile without touching the others. ChatGPT keeps the id without a suffix (`msedge`), the profile that all shared up to 0.9: its login survives the update, the others are signed in to once more. Signing in, signing out, checking and drawing hold up only their own channel; never make one wait for another. `neverSignedIn` answers without starting a browser. With `BROWSER_CDP_URL` there is one browser for all, as before.

## Selector maintenance

- All DOM knowledge lives in `config/selectors.json`. Each field is an **ordered candidate list**; first visible match wins. Keep English **and** Chinese UI variants (e.g. `描述你的图片`, `描述新图像`, `发送`, `停止`, `下载`).
- When a site changes: run `inspect`, read `~/.web-image-bridge/debug/<stamp>-inspect-<provider>/dom.html` and `selectors-report.json`, then add new candidates at the **top** of the list rather than deleting old ones.
- Prefer stable hooks: `data-testid`, `aria-label`, custom element tags (`model-response`, `generated-image`), over generated class names.
- `generatedImage` is **first-match-wins** (the first selector yielding any image is used, no union) — put the most specific selector first so generic fallbacks never pull in user uploads. Use `excludeAncestors` / `imageSrcExclude` to drop thumbnails, avatars, galleries.
- Busy indicators are checked with Playwright visibility, which treats `opacity:0` as visible: never use always-present placeholders (Gemini's `generated-image .loader` stayed "visible" after completion). Positive `doneIndicators` are matched by presence; `timeouts.busyStaleMs` accepts images that stay unchanged while a stale busy indicator lingers.
- `freshStartPrompt` (ChatGPT): with memory on, a new chat still knows earlier pictures and repeats their characters and clothes (2026-12-21). Temporary chats would avoid it, but "create image" is disabled there.
- Upload pending/preview checks compare against the count **before** upload and are scoped to the composer (`input-area-v2` / `form`) — never use a page-global `[role='progressbar']` (Gemini has an idle one).
- A composer can be there before the page reacts to it, or be drawn again: files added too early are gone without a trace (ChatGPT, 2026-12-23). `uploadReferences` adds them again after 10 s without any preview or spinner, three times at most. So `uploadPreview` and `uploadPendingIndicators` must show a file at once, or it is attached twice.
- Image sources are layered: DOM detection → network capture (`networkImagePatterns`); bytes: native download (`nativeDownload` + `downloadContainer`, 2 attempts, failure reason logged) → full-size rewrite → captured body → cookie fetch → single captured provider image (nativeDownload providers only) → screenshot (saves debug artifacts). Exclude gallery/avatars with `imageSrcExclude`.
- ChatGPT `/images/` keeps its URL after submit and shows the user's OLD images (estuary `#md` thumbnails) next to a progress tile — never take results from that grid. `chatgpt.ts` follows the new `/c/<id>` conversation (new sidebar link, or conversation id seen in requests) and waits there; captures from `/images` are cleared. Conversation ids are time-ordered (first 8 hex = per-second counter): a candidate must be unknown before submit AND newer than every pre-submit id; the lazily loaded sidebar history is awaited before submit.
- Quota fields are case-insensitive regexes: `quotaExceededTexts` decide alone; `quotaWeakTexts` ("稍后再试", "try again later") only next to `quotaContextTexts`; `quotaIgnoreTexts` are limits that do not stop image generation. Text already in the user's prompt never counts. `quotaHttpPatterns` are matched against POST requests only (polling endpoints get 429 on their own). Add new wording together with a case in `test/quota.test.ts`.
- `loggedOutStrongIndicators` are checked even when the prompt box is visible (ChatGPT guest mode): only add signals that never appear on a signed-in page.
- Network-capture fallback is only allowed after a busy indicator was seen (or 60 s elapsed).
- Gemini: `excludeAncestors` must not contain layout wrappers (`side-navigation-v2` wraps the whole page). Full-size download = `downloadSteps` (image overflow menu → download item). Aspect ratio uses the real `宽高比` menu (`aspectRatioControl`), prompt template only as fallback.
- `WIB_DEBUG=1` saves screenshot + DOM + `meta.json` (DOM images, captured network images) even on success; failures always save them.
- Gemini loads the composer's controls (model, aspect ratio) after the prompt box: 2–3 s for one page, 8–14 s on a slow connection or with several pages at once (2026-12-21). `timeouts.controlsMs` (30 s) is the wait; the studio opens the page once more after it, because nothing was sent yet. Never report a control that did not load as a model that does not exist.
- Muse (Meta's agent, 2026-12-22) has no picture or video page: each task opens a side chat of its own (`/thread/new`) and asks for it with `taskPrompt`. Labels are translated; `data-hatch-*`, `data-pel-click` and `data-testid` are not. Its answer ends long before a clip is there: only the status next to the avatar (`idleIndicators`, one for each chat) says that nothing more will come. Cards hold a small preview, the original comes from their context menu (`downloadSteps`) or the viewer (`viewerMedia`). The bridge deletes no chats. A dump of the page shows the user's own chats and tasks: private.
- Timeouts per provider live under `timeouts`; `stableMs` is how long the image set must stay unchanged with no busy indicator before download.

## Error codes

ProviderError: `AUTH_REQUIRED`, `RESTART_REQUIRED` (only in the MCP server: not signed in, but an update has replaced the program since this process started, see `utils/version.ts`; another login would not help), `CAPTCHA_REQUIRED`, `QUOTA_EXCEEDED` (with `retryHint`), `PROMPT_NOT_FOUND`, `PAGE_NOT_READY` (the model picker did not load), `SUBMIT_FAILED`, `UPLOAD_FAILED`, `TIMEOUT`, `REFUSED`, `NO_IMAGES`, `DOWNLOAD_FAILED`. `kind` tells pictures and videos apart, `reply` is what Muse said instead of a result; both only change the wording.
RouteError (several platforms tried): `ALL_QUOTAS_EXCEEDED`, `ALL_AUTH_REQUIRED`, `ALL_PROVIDERS_UNAVAILABLE` (mixed reasons); `FALLBACK_FAILED` is reported under the last platform's own code.
Derived in `errors.ts` from other failures: `BROWSER_BUSY`, `BROWSER_NOT_FOUND`, `INVALID_INPUT`, `INTERNAL_ERROR`.
Studio jobs only: `INTERRUPTED` (the service ended while the job ran). Codes that only the page knows (`NOT_CONNECTED`, `NOT_ALLOWED`, `OFFLINE`, `HTTP_<status>`) are explained by the page itself.
`CAPTCHA_REQUIRED` comes from `captchaIndicators` / `captchaUrlPatterns` / `captchaTitlePatterns` (visible-only checks; checked while waiting for the prompt and on any failure). Never try to solve it.
Surfaced as `[CODE] 中文原因 + 恢复方法 + 调试目录` (no stack). Keep `errors.ts`, `templates/SKILL.md` and `docs/reference.md` in sync.
