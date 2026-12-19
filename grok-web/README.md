# grok-web

Drive grok.com from the terminal with Playwright. It uses a local persistent browser
profile that you sign in to once. No passwords or tokens are stored in code or git, and
prompt/reply text is never logged.

## Install

    cd ~/code/cli-model-gateway/grok-web
    npm ci --omit=dev
    mkdir -p ~/.local/bin && ln -sf "$PWD/grok-web.sh" ~/.local/bin/grok-web

`grok-web.sh` runs the `bin/grok-web.js` in its own directory and follows symlinks,
so link it instead of copying it. `~/.local/bin` must be on PATH. Playwright is pinned to the same version as gemini-web,
so the already-downloaded Playwright Chromium is reused (installed Google Chrome is preferred).

## Commands

    grok-web login                      # headed browser: sign in, clear any Cloudflare check, press Enter
    grok-web "Explain BGP in 3 lines"
    echo "Summarise this" | grok-web --json
    grok-web --model expert "Hello"     # best effort; keeps the current model if not offered
    grok-web status [--json]            # profile, auth state, daemon, usage count
    grok-web daemon start|stop|status   # warm background browser

Options: `--json`, `--model <name>`, `--timeout <sec>` (default 120), `--headed`, `--no-daemon`.

Normal prompts start and reuse a warm headless browser (socket `~/.grok-web-cli/daemon.sock`,
mode 0600) that exits after 30 idle minutes (`GROK_WEB_DAEMON_IDLE_MS`). `--headed` and
`--no-daemon` run one-shot instead.

With `--json`, stdout is one JSON object:

    {"ok":true,"response":"...","model":"...","durationMs":1234}
    {"ok":false,"error":"relogin_required","reason":"cloudflare_challenge"}

`error` is one of `relogin_required`, `timeout`, `usage`, `error`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | ok |
| 1 | error |
| 2 | usage error |
| 4 | timed out waiting for the reply |
| 41 | re-login required: signed out, or a Cloudflare check is in the way. Run `grok-web login` |

## State directory

`~/.grok-web-cli` (mode 0700; override with `GROK_WEB_HOME`):

- `profile/` - the browser profile (0700)
- `auth-state.json` - alert state, below (0600)
- `usage.jsonl` - one line per prompt: timestamp, model, character counts, duration, ok
- `daemon.sock`, `daemon.pid`, `daemon.log`

## auth-state.json (for an alerter)

Written atomically (temp file + rename), mode 0600.

When a prompt or login finds a sign-in page, a login prompt, or a Cloudflare challenge:

    {"status":"relogin_required","reason":"cloudflare_challenge","since":"2026-12-19T10:00:00.000Z","notified":false}

`reason` is `signed_out`, `cloudflare_challenge`, or `no_profile` (never logged in on this
machine). While the state stays `relogin_required`, later failures update `reason` but keep
`since` and `notified`. So an alerter can: read the file, and if `status` is
`relogin_required` and `notified` is `false`, send one alert and set `notified` to `true`.

After any successful reply (or a successful `grok-web login`) it is reset to:

    {"status":"ok","lastOk":"2026-12-19T11:00:00.000Z"}

Timeouts and other errors do not change the file.

## Unverified

The model button, the model menu items, the assistant reply element and the reply body were
confirmed on live grok.com on 19 Dec 2026 (marked `VERIFIED` in `src/selectors.js`). The other
selectors (prompt box, send button, stop button, reply action row, login prompt, popups) and the
sign-in / Cloudflare detection patterns have not been checked against the live site. They are
in `src/selectors.js` and `src/detect.js`, marked `UNVERIFIED against live grok.com`.
Try `grok-web --headed "hi"` and correct them if a step fails.

## Test

    npm test

No browser or network is used; tests run against a temporary `GROK_WEB_HOME`.
