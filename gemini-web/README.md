# gemini-web

Drive gemini.google.com from the terminal with Playwright. It uses a local persistent
browser profile (`~/.gemini-web-profile/`) that you sign in to once. No passwords are
stored in code or git.

## Install

    cd ~/code/gemini-web-cli
    npm install
    mkdir -p ~/.local/bin && cp gemini-web.sh ~/.local/bin/gemini-web && chmod +x ~/.local/bin/gemini-web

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

If `--model` names a mode the menu does not offer, the current mode is kept and a note
saying which mode was active is printed to stderr.

Every prompt appends one line to `~/.gemini-web-cli/usage.jsonl`:
`{ timestamp, mode, activeMode, promptChars, responseChars, durationMs, ok }`.
`gemini-web status` counts Pro prompts in the last 4 hours and Thinking prompts today
against 25 and 300.

Exit codes: 0 ok, 1 error, 2 usage error, 3 not signed in, 4 timed out.

## Test

    npm test
