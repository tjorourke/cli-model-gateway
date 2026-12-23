#!/usr/bin/env python3
"""Verify native clients on the gateway host. Default to read-only history."""
import argparse
import datetime as dt
import json
import os
from pathlib import Path
import random
import re
import sqlite3
import subprocess
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import build_opener, ProxyHandler

ROOT = Path.home() / ".config" / "agentgateway"
SQL = """
SELECT started_at, user_agent_name, http_status,
       json_extract(attributes_json, '$."agw.ai.original_model"'),
       gen_ai_provider_name, gen_ai_response_model, input_tokens, output_tokens,
       json_extract(attributes_json, '$."gen_ai.response.finish_reasons"'),
       trace_id, json_extract(attributes_json, '$.endpoint'),
       json_extract(attributes_json, '$."http.host"'),
       json_extract(attributes_json, '$."http.path"')
FROM request_logs
WHERE started_at >= ? AND user_agent_name IN ('claude-cli','opencode','codex_exec','curl')
  AND gen_ai_request_model IS NOT NULL
ORDER BY started_at DESC LIMIT 100
"""
ROUTE = re.compile(r'(?:(?:oauth-tools-|tools-|responses-)?(?:low|medium|high|super-high)|grok|pin-(?:claude-(?:primary|secondary)|gcp(?:-gemini)?|or))')
MODEL = re.compile(r'(?:(?:anthropic|google|openai|x-ai)/)?(?:claude|gemini|grok|gpt|codex)[a-z0-9.-]{1,40}')
PROVIDERS = {'anthropic', 'custom', 'openrouter', 'gcp.vertex_ai'}
ANTHROPIC_API = 'api.anthropic.com'


def direct(endpoint):
    """A gateway-owned Claude account goes straight to the Anthropic API, never via a local hop."""
    return endpoint in (ANTHROPIC_API, ANTHROPIC_API + ':443')


def history(db, start):
    return [r for r in db.execute(SQL, (start.isoformat(),)) if ROUTE.fullmatch(r[3] or '')]


def summarize(row):
    when, client, status, route, provider, model, inp, out, finish, trace, endpoint, *_ = row
    backend = provider if provider in PROVIDERS else '-'
    served = model if MODEL.fullmatch(model or '') else '-'
    tid = trace if re.fullmatch('[a-f0-9]{32}', trace or '') else '-'
    print(when[:19], client, status, route, backend, served, f'in={inp} out={out}',
          'direct' if direct(endpoint) else '', 'tool' if 'tool_use' in (finish or '') else '', tid)


def get(url):
    with build_opener(ProxyHandler({})).open(url, timeout=5) as response:
        return response.read()


def traced(trace):
    if not re.fullmatch('[a-f0-9]{32}', trace or ''):
        return False
    try:
        data = json.loads(get(f'http://localhost:16686/api/traces/{trace}'))['data']
        return any(t.get('traceID') == trace and t.get('spans') for t in data)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False


def counters():
    """Sum cumulative usage by provider. Never emit arbitrary labels or payloads."""
    totals = {}
    try:
        metrics = get('http://localhost:15020/metrics').decode()
        for line in metrics.splitlines():
            if not line.startswith('agentgateway_gen_ai_client_token_usage_sum{'):
                continue
            labels, value = line.rsplit('}', 1)
            for provider in PROVIDERS:
                if f'="{provider}"' in labels:
                    totals[provider] = totals.get(provider, 0) + float(value.split()[0])
    except (OSError, ValueError, IndexError):
        return {}
    return totals


def execute(args, cwd, env):
    result = subprocess.run(args, cwd=cwd, env=env, timeout=180, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True)
    return result.stdout.decode(errors='replace')


def tiers(url, cwd, env):
    passed = True
    for tier in ('low', 'medium', 'grok', 'auto'):
        body = json.dumps(dict(model=tier, messages=[dict(role='user', content='Reply only OK')]))
        try:
            text = execute(['curl', '-q', '-s', '--max-time', '165', '-H', 'Content-Type: application/json',
                            '-d', body, '-w', '\n%{response_code}\n%header{x-subscription-router-tier}',
                            url + '/v1/chat/completions'], cwd, env)
            payload, code, header = text.rsplit('\n', 2)
            selected = header if header in ('low', 'medium', 'high', 'super-high') else '-'
            ok = code == '200' and bool(json.loads(payload)['choices'][0]['message']['content'].strip())
            print(tier, 'HTTP', int(code), 'tier header', selected, 'PASS' if ok else 'FAIL')
            passed &= ok and (tier != 'auto' or selected != '-')
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, IndexError, TypeError, AttributeError):
            print(tier, 'FAIL')
            passed = False
    return passed


def live(db, url):
    host = urlsplit(url).hostname
    if not host or not re.fullmatch(r'https://[a-zA-Z0-9.-]+:8448', url):
        raise ValueError('Expected an HTTPS origin on port 8448')
    with tempfile.TemporaryDirectory(dir=ROOT, prefix='cli-check-') as home:
        cwd = Path(home) / 'sample'
        cwd.mkdir()
        env = dict(PATH=os.environ['PATH'], HOME=home, TERM='dumb', NO_COLOR='1')
        # Explicit virtual names keep even tool-free requests away from CLI-backed tiers.
        claude = ['claude', '-p', '--no-session-persistence', '--strict-mcp-config',
                  '--setting-sources', '', '--tools', 'Read', '--allowedTools', 'Read', '--model']
        anthropic = dict(ANTHROPIC_BASE_URL=url, ANTHROPIC_AUTH_TOKEN='gateway')
        opencode = {'provider': {'agw': {'npm': '@ai-sdk/openai-compatible', 'name': 'Gateway',
                    'options': {'baseURL': url + '/v1', 'apiKey': 'gateway'}, 'models': {'tools-medium': {}}}},
                    'small_model': 'agw/tools-medium', 'permission': {'*': 'deny', 'read': 'allow'}}
        provider = '{name="Gateway",base_url="' + url + '/v1",env_key="AGW_KEY",wire_api="responses"}'
        codex = ['codex', 'exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
                 '--sandbox', 'read-only', '-c', 'model_provider="agw"', '-c', 'model_providers.agw=' + provider,
                 '-m', 'responses-medium']
        cases = [
            ('claude-cli', 'oauth-tools-medium', claude + ['oauth-tools-medium'], anthropic, False, 'anthropic'),
            ('claude-cli', 'oauth-tools-medium', claude + ['oauth-tools-medium'], anthropic, True, 'anthropic'),
            ('claude-cli', 'pin-claude-primary', claude + ['pin-claude-primary'], anthropic, False, 'anthropic'),
            ('claude-cli', 'pin-claude-secondary', claude + ['pin-claude-secondary'], anthropic, False, 'anthropic'),
            ('claude-cli', 'pin-gcp', claude + ['pin-gcp'], anthropic, False, 'gcp.vertex_ai'),
            ('opencode', 'tools-medium', ['opencode', 'run', '-m', 'agw/tools-medium'],
             dict(OPENCODE_CONFIG_CONTENT=json.dumps(opencode)), True, 'gcp.vertex_ai'),
            ('codex_exec', 'responses-medium', codex, dict(AGW_KEY='gateway'), True, 'openrouter'),
        ]
        passed = True
        before = counters()
        for client, route, command, extra, tool, provider_name in cases:
            # The expected file contents are never part of the prompt.
            expected = f'read-{random.randrange(10**10)}' if tool else 'OK'
            (cwd / 'README.md').write_text(expected + '\n')
            prompt = 'Read README.md with a tool and return only its first line.' if tool else 'Reply only OK'
            start = dt.datetime.now(dt.timezone.utc)
            try:
                result = execute(command + [prompt], cwd, env | extra)
            except (OSError, subprocess.SubprocessError):
                print(client, route, 'FAIL client')
                passed = False
                continue
            path = {'claude-cli': '/v1/messages', 'opencode': '/v1/chat/completions', 'codex_exec': '/v1/responses'}[client]
            # The request log database is flushed in batches, about 20 seconds apart.
            for _ in range(60):
                rows = [r for r in history(db, start) if r[1:4] == (client, 200, route)
                        and r[11] in (host, host + ':8448') and (r[12] or '').split('?')[0] == path]
                matches = [r for r in rows if r[4] == provider_name and (r[4] != 'anthropic' or direct(r[10]))
                           and (r[6] or 0) > 0 and (r[7] or 0) > 0]
                if matches and any(traced(r[9]) for r in matches):
                    break
                time.sleep(1)
            else:
                print(client, route, 'FAIL missing matching usage record or Jaeger span')
                passed = False
            for row in rows:
                summarize(row)
            # No request may still go through the retired loopback injector on port 18782.
            ok = expected in result.splitlines() and bool(matches) and not any(
                (r[10] or '').endswith(':18782') for r in rows)
            print(client, route, 'file read' if tool else 'OK prompt', 'PASS' if ok else 'FAIL')
            passed &= ok
        after = counters()
        for provider in ('anthropic', 'gcp.vertex_ai', 'openrouter'):
            delta = after.get(provider, 0) - before.get(provider, 0)
            ok = bool(before) and delta > 0
            print(provider, 'aggregate token increase', delta if ok else 'unverified')
            passed &= ok
        return tiers(url, cwd, env) and passed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--minutes', type=int, default=30)
    parser.add_argument('--live', action='store_true', help='Send real requests to GATEWAY_URL and check Jaeger')
    args = parser.parse_args()
    with sqlite3.connect((ROOT / 'data.db').as_uri() + '?mode=ro', uri=True) as db:
        if args.live:
            return 0 if live(db, os.environ.get('GATEWAY_URL', '')) else 1
        for row in history(db, dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=args.minutes)):
            summarize(row)
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (sqlite3.Error, OSError, ValueError):
        raise SystemExit('Check the local request database, private runtime directory and GATEWAY_URL.')
