# gemini-web

Drive gemini.google.com from the terminal with Playwright. It uses a local persistent
browser profile (`~/.gemini-web-profile/`) that you sign in to once. No passwords are
stored in code or git.

## Install

    cd ~/code/cli-model-gateway/gemini-web
    npm ci --omit=dev
    mkdir -p ~/.local/bin && ln -sf "$PWD/gemini-web.sh" ~/.local/bin/gemini-web

`gemini-web.sh` runs the `bin/gemini-web.js` in its own directory and follows symlinks,
so link it instead of copying it.

`~/.local/bin` must be on PATH.

## Use

    gemini-web login                    # opens Google Chrome; sign in, then press Enter
    gemini-web "Explain BGP in 3 lines"
    echo "Summarise this" | gemini-web --model thinking
    gemini-web --file report.pdf "Summarise the attached file"
    gemini-web --json "Hello"
    gemini-web status

Options: `--model fast|thinking|pro`, `--file <path>` (repeatable), `--json`,
`--headed`, `--timeout <sec>` (default 120).

`--json` prints `{ prompt, model, activeMode, response, durationMs, timestamp }`. `activeMode`
is the mode label read from the page, or null when it could not be read; `model` falls
back to the requested name in that case, so check `activeMode` to know which mode answered.

If `--model` names a mode the menu does not offer, the current mode is kept and a note
saying which mode was active is printed to stderr.

Every prompt appends one line to `~/.gemini-web-cli/usage.jsonl`:
`{ timestamp, mode, activeMode, promptChars, responseChars, durationMs, ok }`.
`gemini-web status` counts Pro prompts in the last 4 hours and Thinking prompts today
against 25 and 300. The state directory is created with mode 0700 and `usage.jsonl` and
`daemon.log` with mode 0600.

The prompt box is cleared, and checked to be empty, before each prompt is typed. The warm
daemon runs one prompt at a time: a queued prompt whose client has disconnected is
skipped, and a prompt is never run a second time once it has been submitted (not after a
browser error, and not by the client after a dropped connection). `daemon stop` only
signals the PID in the pid file if `ps` shows it is running `gemini-web.js daemon run`.

Exit codes: 0 ok, 1 error, 2 usage error, 3 not signed in, 4 timed out.

## Test

    npm test
