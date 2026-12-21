# agent-loop

`scripts/agent-loop` is one front door to `claude`, `codex` and `opencode`. It runs a prompt through them in order and moves to the next one when a CLI hits a quota or rate limit, has expired auth, is missing, exits non-zero or times out. The `opencode` step sends the request to a tier on the gateway from this repo, and the gateway chooses the backend that serves it.

It is a single Python 3 file with no third-party dependencies.

## Prerequisites

- `claude`, `codex` and `opencode` installed and signed in. A missing CLI is skipped, so you can start with fewer.
- Python 3.
- The gateway from this repo running. The OpenAI-compatible proxy listens on `http://127.0.0.1:18790/v1`.

## Installing

```sh
cp scripts/agent-loop ~/.local/bin/agent-loop
chmod +x ~/.local/bin/agent-loop
```

Make sure `~/.local/bin` is on your `PATH`. Then check the setup:

```sh
agent-loop tiers
```

This prints the gateway status, the tiers it serves, the failover order, the binaries found and the Claude profiles.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENT_LOOP_GATEWAY_URL` | `http://127.0.0.1:18790` | Gateway base URL. `/v1` is added by the script. |
| `AGENT_LOOP_AGENTIC_SPEND_URL` | unset | Optional Agentic Spend base URL for headroom ranking. Unset or empty disables it and no request is made. `AGENT_LOOP_SPEND_URL` is still read as an older name. |
| `AGENT_LOOP_OPENCODE_MODEL` | detected | Model passed to `opencode`, as `provider/tier`. Without it the provider is taken from your opencode config, preferring `agentgateway`. |
| `AGENT_LOOP_CLAUDE_PROFILE` | unset | Claude profile to try first. Same values as `--claude-profile`. |

Other optional variables: `AGENT_LOOP_CONFIG` (path of the config file), `AGENT_LOOP_GATEWAY_CONFIG` (a gateway config file to read tier names from when the gateway is down), `AGENT_LOOP_TIERS` (comma-separated tier list), `AGENT_LOOP_OTLP_ENDPOINT` (or the standard `OTEL_EXPORTER_OTLP_*` variables, for advisor traces) and `AGENT_LOOP_NOTIFY_URL` (webhook for `--plan-preview`; nothing is posted unless it is set).

State is kept in `~/.local/state/agent-loop`.

## Config file

Instead of exporting variables in your shell, you can keep per-machine settings in `~/.config/agent-loop/config.env`. It is optional. Set `AGENT_LOOP_CONFIG` to read a different file.

```sh
# ~/.config/agent-loop/config.env
AGENT_LOOP_GATEWAY_URL=http://127.0.0.1:18790
# Optional: enable headroom ranking from Agentic Spend
AGENT_LOOP_AGENTIC_SPEND_URL=http://127.0.0.1:<port>
```

Rules:

- One `KEY=VALUE` per line. Blank lines and lines starting with `#` are ignored. An `export ` prefix is allowed, and a value may be wrapped in matching single or double quotes. Whitespace around the key and value is trimmed.
- The file is read as data and never executed, so `$(...)` and backticks are not expanded.
- Only `AGENT_LOOP_*` and `OTEL_EXPORTER_OTLP_*` keys are used. Other keys are ignored.
- Variables already set in the real environment win, including ones set to an empty string. So `AGENT_LOOP_AGENTIC_SPEND_URL="" agent-loop ...` disables Agentic Spend for one run even if the file sets it.
- A line that is not valid is skipped, with a warning on stderr that gives the line number but not the value.

Without the file, the defaults are the local gateway and no Agentic Spend.

## Multiple Claude accounts

`~/.claude` is the default profile. To add another account:

```sh
CLAUDE_CONFIG_DIR=~/.claude-work claude
```

Sign in with the other account when prompted. Use any name after `~/.claude-`. Check each account the same way, with `CLAUDE_CONFIG_DIR=~/.claude-work claude` and then `/status`.

So that shared instructions still load, add this line to `~/.claude-work/CLAUDE.md`:

```
@~/.claude/CLAUDE.md
```

agent-loop looks at `~/.claude` first and then every `~/.claude-*` directory, sorted by name. A directory counts only when it is signed in. Two directories signed in to the same account are treated as one, and the first one found is kept. Only account metadata is read, never credentials.

Profile labels come from the directory suffix, so `~/.claude-work` is `work` and `~/.claude-secondary` is `secondary`. `~/.claude` is labelled `personal` or `work` when its organisation type is known (`claude_max` and `claude_pro` are personal, `claude_team` and `claude_enterprise` are work), otherwise `default`.

## Headroom routing and failover

The default order is `claude` then `codex` then `opencode`. With `--profile work` it is `claude`, `opencode`, `codex`. The `claude` step expands to one step per signed-in profile, for example:

```
claude[personal] -> claude[work] -> codex -> opencode
```

All Claude profiles are tried before the other CLIs. They are ordered by remaining headroom:

1. When `AGENT_LOOP_AGENTIC_SPEND_URL` is set and reachable, the most recent usage from Agentic Spend is used.
2. Otherwise, or for an account Agentic Spend has no reading for, the local `cc-usage-live` readings under `~/.claude` are used when they are fresh.
3. Accounts with unknown headroom go after accounts with known headroom. Ties keep discovery order.

If Agentic Spend is unreachable the script carries on with the local readings and then discovery order. It never stops because of it.

The `opencode` step calls the gateway tier you pick (default `medium`). The gateway can route that tier to backends such as `gemini-web` and `grok-web`, according to its own config. `--tier` chooses the tier, including `grok` where the gateway offers it. agent-loop does not call `gemini-web` or `grok-web` directly.

## Interactive picker

When you start interactive mode by hand, agent-loop asks what to launch. It appears only when all of these hold:

- interactive mode: `agent-loop -i`, or `agent-loop` with no prompt on a terminal;
- stdin and stdout are both terminals;
- none of `--tier`, `--prefer`, `--claude-profile` (or `AGENT_LOOP_CLAUDE_PROFILE`), `--no-picker`, `--advisor`, a prompt (argument, `--prompt` or `--prompt-file`) or a session resume.

One-shot prompts, pipes and scripts never see it. If the terminal cannot be switched to key-by-key input, the picker is skipped and interactive mode starts as usual.

The steps:

1. **Tier.** `medium` is preselected. `low`, `high`, `super-high` and `grok` are offered when the gateway serves them (all are offered when the tier list is not known).
2. **Client.** The first entry is `Auto`, the client agent-loop would pick, with its headroom, for example `Auto: claude[personal] (85% headroom)` or `(headroom unknown)`. Then each discovered Claude profile as `claude[<label>]`, `codex` (with its 5h and 7d usage when Agentic Spend reports it) and `opencode (gateway)`, which sends the request through the gateway. Choosing a Claude profile is the same as `--claude-profile <label>`: that profile goes first and the others remain as failover. Choosing codex or opencode is the same as `--prefer`.
3. **Model.** Shown only when the client is Claude, or Auto resolves to Claude. `tier default` keeps the usual tier-to-model mapping. The other entries are the Claude CLI aliases `sonnet`, `opus` and `fable`. The choice is passed to claude as `--model` for that session.

The chosen tier, client and model are printed on one line before launch.

Keys: up and down arrows move, Enter selects, `1` to `9` select that entry at once, and `q`, Esc or Ctrl-C cancel (agent-loop exits with status 130 and launches nothing).

Skip the picker with `--no-picker`, or by giving any of the flags above.

The `claude` command line has no advisor flag. For a planner and reviewer pass use `agent-loop --advisor "prompt"` (or `agent-loop advisor "prompt"`). Inside a Claude session, `/model` switches model.

## Everyday commands

```sh
agent-loop tiers                      # gateway status, tiers, failover order (also: status, headroom)
agent-loop                            # on a terminal with no prompt: interactive mode
agent-loop -i                         # interactive mode, with the picker on a terminal
agent-loop -i --no-picker             # interactive mode, straight into the first working CLI
agent-loop "fix the failing test"     # one-shot prompt
agent-loop --tier high "review"       # choose a gateway tier
agent-loop --tier grok "summarise"    # a tier that routes to grok, if the gateway has one
agent-loop --prefer codex "refactor"  # try codex first
agent-loop --claude-profile work "x"  # try one Claude profile first
agent-loop advisor "add tests"        # same as --advisor
agent-loop sessions                   # recent sessions
agent-loop resume                     # continue the last session
agent-loop resume NAME "next step"    # continue a named session with a prompt
agent-loop help                       # short help; --help-all lists every flag
```

`--claude-profile` accepts a profile label, a directory suffix or the directory name (`work`, `secondary`, `.claude-work`). An unknown name stops with an error listing the available labels. If `CLAUDE_CONFIG_DIR` is already set in your environment, it is used as it is and profiles are not expanded.

`--advisor` runs three stages: a plan on the strongest tier, the implementation on `--tier`, and a review on the strongest tier. The plan and a stage journal are written to the working directory.

Sessions carry context across turns and across CLIs. When the next CLI cannot continue the previous one's native session, a rolling handoff of the earlier turns is passed in the prompt. Older sessions made before profile routing resume on `~/.claude`.

## Running the tests

```sh
python3 -m unittest discover -s scripts -p 'test_*.py' -v
```

The tests use a temporary home directory and stub binaries. They do not read your configs or contact real servers.
