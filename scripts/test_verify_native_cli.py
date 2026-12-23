"""Exercise the live verifier using synthetic records, with no network or clients."""
import contextlib
import datetime as dt
import io
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

live = runpy.run_path(str(Path(__file__).with_name('verify-native-cli.py')))['live']


class VerifyNativeCli(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.execute('''CREATE TABLE request_logs (
            started_at, user_agent_name, http_status, attributes_json, gen_ai_provider_name,
            gen_ai_response_model, input_tokens, output_tokens, trace_id, gen_ai_request_model)''')
        self.trace = 'a' * 32
        self.endpoint = 'api.anthropic.com:443'
        self.can_read = True
        self.auto_header = 'low'

    def execute(self, args, cwd, env):
        if args[0] == 'curl':
            return '{"choices":[{"message":{"content":"OK"}}]}\n200\n' + self.auto_header
        if args[0] == 'claude':
            client, route, path = 'claude-cli', args[-2], '/v1/messages?beta=true'
            provider = 'gcp.vertex_ai' if route == 'pin-gcp' else 'anthropic'
        elif args[0] == 'opencode':
            client, route, path, provider = 'opencode', 'tools-medium', '/v1/chat/completions', 'gcp.vertex_ai'
        else:
            client, route, path, provider = 'codex_exec', 'responses-medium', '/v1/responses', 'openrouter'
        attrs = {'agw.ai.original_model': route, 'endpoint': self.endpoint if provider == 'anthropic' else 'service',
                 'http.host': 'gateway.example', 'http.path': path, 'other': 'never-display'}
        self.db.execute('INSERT INTO request_logs VALUES (?,?,?,?,?,?,?,?,?,?)',
                        (dt.datetime.now(dt.timezone.utc).isoformat(), client, 200, json.dumps(attrs),
                         provider, 'claude-example', 10, 2, 'a' * 32, 'model'))
        expected = (cwd / 'README.md').read_text().strip()
        if expected != 'OK':
            self.assertNotIn(expected, args[-1])
        return 'never-display\n' + (expected if self.can_read else 'OK')

    def get(self, url):
        if '16686' in url:
            return json.dumps({'data': [{'traceID': self.trace, 'spans': [{}]}]}).encode()
        count = self.db.execute('SELECT COUNT(*) FROM request_logs').fetchone()[0]
        return '\n'.join(f'agentgateway_gen_ai_client_token_usage_sum{{gen_ai_provider_name="{p}"}} {count}'
                         for p in ('anthropic', 'gcp.vertex_ai', 'openrouter')).encode()

    def check(self):
        with tempfile.TemporaryDirectory() as root, contextlib.redirect_stdout(io.StringIO()) as out:
            with patch.dict(live.__globals__, ROOT=Path(root), execute=self.execute, get=self.get), patch('time.sleep'):
                result = live(self.db, 'https://gateway.example:8448')
            self.assertEqual(list(Path(root).iterdir()), [])
            self.assertNotIn('never-display', out.getvalue())
            return result

    def test_success(self):
        self.assertTrue(self.check())

    def test_missing_file_read(self):
        self.can_read = False
        self.assertFalse(self.check())

    def test_wrong_trace(self):
        self.trace = 'b' * 32
        self.assertFalse(self.check())

    def test_endpoint_without_port_counts_as_direct(self):
        self.endpoint = 'api.anthropic.com'
        self.assertTrue(self.check())

    def test_retired_injector_endpoint_fails(self):
        self.endpoint = 'host.docker.internal:18782'
        self.assertFalse(self.check())

    def test_retired_injector_row_alongside_direct_row_fails(self):
        original = self.execute

        def both(args, cwd, env):
            if args[0] == 'claude' and args[-2] == 'pin-claude-primary':
                self.endpoint = 'host.docker.internal:18782'
                original(args, cwd, env)
                self.endpoint = 'api.anthropic.com:443'
            return original(args, cwd, env)
        self.execute = both
        self.assertFalse(self.check())

    def test_other_anthropic_endpoint_fails(self):
        self.endpoint = 'api.anthropic.com.example:443'
        self.assertFalse(self.check())

    def test_missing_router_header(self):
        self.auto_header = ''
        self.assertFalse(self.check())


if __name__ == '__main__':
    unittest.main()
