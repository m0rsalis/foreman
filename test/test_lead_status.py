"""Tests for lead_status.py's gh calls: the OPEN PRS block and the open-PR count.

A fake `gh` on PATH stands in for the real one. Like GitHub with two accounts, it answers `pr list`
only with the token of the account the folder names (git's credential.username), so a bare `gh`
call, which carries no token, fails here as it does on a machine signed in to two accounts.

Run: make test-tools (python3 -B -m unittest discover -s test -p 'test_*.py'; -B keeps __pycache__ out of the tree).
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'plugin', 'templates', 'tools')

FAKE_GH = """#!/bin/sh
if [ "$1 $2" = "auth token" ]; then
  [ "$4" = "dev-one" ] && echo tok-dev-one && exit 0
  exit 1
fi
if [ "$1 $2" = "pr list" ]; then
  if [ "$GH_TOKEN" != "tok-dev-one" ] || [ -n "$FAKE_GH_FAIL" ]; then
    echo "GraphQL: Could not resolve to a Repository" >&2
    exit 1
  fi
  cat "$FAKE_GH_PRS"
  exit 0
fi
exit 1
"""


class OpenPrs(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.d = self.tmp.name
        os.makedirs(os.path.join(d, 'bin'))
        gh = os.path.join(d, 'bin', 'gh')
        with open(gh, 'w') as f:
            f.write(FAKE_GH)
        os.chmod(gh, 0o755)
        claude = os.path.join(d, 'bin', 'claude')  # no background sessions
        with open(claude, 'w') as f:
            f.write('#!/bin/sh\necho "[]"\n')
        os.chmod(claude, 0o755)
        self.repo = os.path.join(d, 'repo')
        os.makedirs(os.path.join(self.repo, 'tmp', 'ops'))
        with open(os.path.join(self.repo, 'tmp', 'ops', 'status.json'), 'w') as f:
            json.dump({'agents': []}, f)
        subprocess.run(['git', 'init', '-q', self.repo], check=True)
        subprocess.run(['git', '-C', self.repo, 'config', 'credential.username', 'dev-one'], check=True)
        self.set_prs([{'number': 7, 'headRefName': 'feature/x', 'title': 'feat: example'}])

    def tearDown(self):
        self.tmp.cleanup()

    def set_prs(self, prs):
        with open(os.path.join(self.d, 'prs.json'), 'w') as f:
            json.dump(prs, f)

    def run_ls(self, code, fail=False):
        env = {k: v for k, v in os.environ.items() if k not in ('GH_TOKEN', 'GITHUB_TOKEN', 'FAKE_GH_FAIL')}
        # The machine's own git config may name an account per URL; only the test repo's config counts here.
        empty = os.path.join(self.d, 'empty.gitconfig')
        open(empty, 'w').close()
        env.update(GIT_CONFIG_GLOBAL=empty, GIT_CONFIG_NOSYSTEM='1', OPS_ROOT=self.repo)
        env.update(PATH=os.path.join(self.d, 'bin') + os.pathsep + env.get('PATH', ''),
                   FAKE_GH_PRS=os.path.join(self.d, 'prs.json'), PYTHONDONTWRITEBYTECODE='1')
        if fail:
            env['FAKE_GH_FAIL'] = '1'
        prog = f'import sys; sys.path.insert(0, {HERE!r}); import lead_status as l; {code}'
        out = subprocess.run([sys.executable, '-I', '-B', '-c', prog], cwd=self.repo, env=env,
                             capture_output=True, text=True, check=True)
        return out.stdout

    def open_prs_block(self, fail=False):
        """The OPEN PRS block of the whole lead_status run, so the test covers what main() prints."""
        out = self.run_ls('l.main()', fail=fail)
        return out[out.index('\nOPEN PRS'):]

    def test_listing_uses_the_folders_account(self):
        self.assertIn('#7 feature/x: feat: example', self.open_prs_block())

    def test_failed_read_is_not_none(self):
        block = self.open_prs_block(fail=True)
        self.assertIn('cannot read open PRs (gh failed)', block)
        self.assertNotIn('none', block)

    def test_empty_list_is_none(self):
        self.set_prs([])
        self.assertIn('  none', self.run_ls('l.print_open_prs()'))

    def test_count_uses_the_folders_account_and_failure_is_not_zero(self):
        self.assertEqual(self.run_ls('print(l.open_pr_count())').strip(), '1')
        self.assertEqual(self.run_ls('print(l.open_pr_count())', fail=True).strip(), 'None')


if __name__ == '__main__':
    unittest.main()
