"""Tests for needs_lead.py: it runs as a subprocess against fixtures in a temp dir.

Run: make test-tools (python3 -B -m unittest discover -s test -p 'test_*.py'; -B keeps __pycache__ out of the tree).
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone

HERE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'plugin', 'templates', 'tools')
SCRIPT = os.path.join(HERE, 'needs_lead.py')
START = '2026-12-01T10:00:00Z'
START_S = int(datetime(2026, 12, 1, 10, tzinfo=timezone.utc).timestamp())  # START in epoch seconds
NOW = START_S + 3600


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = self.tmp.name
        os.makedirs(os.path.join(self.d, 'reports'))
        os.makedirs(os.path.join(self.d, 'usage'))
        os.makedirs(os.path.join(self.d, 'sessions'))
        for name in ('ps.txt', 'checks.jsonl'):
            with open(os.path.join(self.d, name), 'w'):
                pass
        self.now = NOW
        self.config = {}
        self.max_quiet = None
        self.write('backlog.json', {'items': []})
        self.set_prs(0)
        self.set_agents([])
        self.set_status([])
        self.run_nl()  # first check-in primes the state file

    def tearDown(self):
        self.tmp.cleanup()

    def p(self, *parts):
        return os.path.join(self.d, *parts)

    def write(self, name, doc):
        with open(self.p(name), 'w') as f:
            json.dump(doc, f)

    def set_prs(self, n):
        """The open PRs the check reads; None makes the read fail, as a gh error does."""
        self.write('prs.json', None if n is None else [{'number': i} for i in range(n)])

    def set_agents(self, agents):
        self.write('agents.json', agents)

    def set_status(self, agents):
        self.write('status.json', {'agents': agents})

    def report(self, name, mtime):
        path = self.p('reports', f'{name}.md')
        with open(path, 'w') as f:
            f.write('report')
        os.utime(path, (mtime, mtime))

    def run_nl(self):
        # agentCap 0: no slot to fill and no ready briefs wanted, so the older tests see only their own reason.
        # A test sets a key to None to leave it out.
        self.write('config.json', {k: v for k, v in {'agentCap': 0, **self.config}.items() if v is not None})
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE='1',
                   NEEDS_LEAD_CONFIG=self.p('config.json'), NEEDS_LEAD_STATE=self.p('state.json'),
                   NEEDS_LEAD_NOW=str(self.now), NEEDS_LEAD_AGENTS=self.p('agents.json'),
                   NEEDS_LEAD_STATUS=self.p('status.json'), NEEDS_LEAD_REPORTS=self.p('reports'),
                   NEEDS_LEAD_BACKLOG=self.p('backlog.json'), NEEDS_LEAD_USAGE=self.p('usage'),
                   NEEDS_LEAD_SESSIONS=self.p('sessions'), NEEDS_LEAD_PS=self.p('ps.txt'),
                   NEEDS_LEAD_MAIN_CMD='/usr/bin/true', NEEDS_LEAD_CHECKS=self.p('checks.jsonl'),
                   NEEDS_LEAD_MAIN_SHA='', NEEDS_LEAD_LOCKS=self.p('locks'), NEEDS_LEAD_PRS=self.p('prs.json'))
        env.pop('NEEDS_LEAD_AGENTS2', None)
        if self.max_quiet is None:
            env.pop('NEEDS_LEAD_MAX_QUIET_MIN', None)
        else:
            env['NEEDS_LEAD_MAX_QUIET_MIN'] = str(self.max_quiet)
        out = subprocess.run([sys.executable, '-I', SCRIPT], capture_output=True, text=True, env=env, check=True)
        return out.stdout.strip()


class Agents(Harness):
    entry = {'sessionName': 'job', 'startedAt': START, 'state': 'working'}

    def test_done_with_fresh_report_is_quiet(self):
        self.set_status([self.entry])
        self.set_agents([{'name': 'job', 'state': 'done'}])
        self.report('job', START_S + 600)
        self.assertEqual(self.run_nl(), 'QUIET')

    def test_done_without_report_notifies_once(self):
        self.set_status([self.entry])
        self.set_agents([{'name': 'job', 'state': 'done'}])
        first = self.run_nl()
        self.assertTrue(first.startswith('NOTIFY job done'), first)
        self.assertEqual(self.run_nl(), 'QUIET')

    def test_stale_report_notifies(self):
        self.set_status([self.entry])
        self.set_agents([{'name': 'job', 'state': 'stopped'}])
        self.report('job', START_S - 600)
        self.assertTrue(self.run_nl().startswith('NOTIFY job stopped'))

    def test_no_process_notifies(self):
        self.set_status([self.entry])
        self.set_agents([{'name': 'job', 'state': 'working'}])  # working but no pid
        self.assertIn('job working (no process)', self.run_nl())

    def test_running_agent_is_quiet(self):
        self.set_status([self.entry])
        self.set_agents([{'name': 'job', 'state': 'working', 'pid': 4242}])
        self.assertEqual(self.run_nl(), 'QUIET')

    def test_agent_not_in_status_never_wakes(self):
        self.set_agents([{'name': 'stranger', 'state': 'done'}])
        self.assertEqual(self.run_nl(), 'QUIET')

    def test_unreadable_status_notifies_once(self):
        os.remove(self.p('status.json'))
        first = self.run_nl()
        self.assertIn('cannot verify agents', first)
        self.assertEqual(self.run_nl(), 'QUIET')

    def test_no_started_at_counts_as_reported(self):
        self.set_status([{'sessionName': 'job'}])
        self.set_agents([{'name': 'job', 'state': 'done'}])
        self.assertEqual(self.run_nl(), 'QUIET')

    def test_started_at_from_the_session_list(self):
        self.set_status([{'sessionName': 'job'}])
        self.set_agents([{'name': 'job', 'state': 'done', 'createdAt': START}])
        self.assertIn('NOTIFY job done', self.run_nl())

    def test_backlog_change_alone_is_quiet(self):
        self.write('backlog.json', {'items': [{'id': 'x', 'status': 'ready'}]})
        self.assertEqual(self.run_nl(), 'QUIET')
        self.write('backlog.json', {'items': [{'id': 'x', 'status': 'in_progress'}]})
        self.assertEqual(self.run_nl(), 'QUIET')


class WakeOn(Harness):
    def setUp(self):
        super().setUp()
        self.log = self.p('jobs.log')
        self.config = {'wakeOn': [{'path': self.log, 'pattern': '^DONE |^FAILED '}]}

    def append(self, text):
        with open(self.log, 'a') as f:
            f.write(text)

    def test_first_sight_stores_the_end(self):
        self.append('DONE old tmp/x\n')
        self.assertEqual(self.run_nl(), 'QUIET')  # primes the offset
        self.assertEqual(self.run_nl(), 'QUIET')  # and the old line never wakes

    def test_file_created_between_checks_is_read_from_its_start(self):
        self.assertEqual(self.run_nl(), 'QUIET')  # log absent: baseline is offset 0
        self.append('DONE first tmp/x\n')
        out = self.run_nl()
        self.assertTrue(out.startswith('NOTIFY'), out)
        self.assertIn('DONE first tmp/x', out)

    def test_matching_line_notifies_a_nonmatching_does_not(self):
        self.append('start\n')
        self.run_nl()
        self.append('progress 50%\n')
        self.assertEqual(self.run_nl(), 'QUIET')
        self.append('DONE build tmp/summary.md\n')
        self.assertEqual(self.run_nl(), f'NOTIFY {self.log}: DONE build tmp/summary.md')
        self.assertEqual(self.run_nl(), 'QUIET')

    def test_lines_are_capped(self):
        self.append('seed\n')
        self.run_nl()
        self.append(''.join(f'DONE j{i} ' + 'x' * 300 + '\n' for i in range(5)))
        out = self.run_nl()
        self.assertEqual(out.count('DONE j'), 3)
        self.assertNotIn('x' * 161, out)

    def test_truncated_file_is_read_from_the_start(self):
        self.append('a long line to make the offset big, big, big\n')
        self.run_nl()
        with open(self.log, 'w') as f:
            f.write('FAILED job tmp/s.md\n')  # shorter than before: rotated
        self.assertIn('FAILED job tmp/s.md', self.run_nl())

    def test_half_written_line_waits(self):
        self.append('seed\n')
        self.run_nl()
        self.append('DONE half')
        self.assertEqual(self.run_nl(), 'QUIET')
        self.append(' done tmp/s.md\n')
        self.assertIn('DONE half done tmp/s.md', self.run_nl())


def item(id, status='ready', **kw):
    return {'id': id, 'status': status, **kw}


class Slots(Harness):
    """A free slot wakes the lead (see the needs_lead.py docstring)."""

    def setUp(self):
        super().setUp()
        self.config = {'agentCap': 2}

    def run_with(self, running, items, limit=None):
        """running: names of live agents listed in status.json."""
        entries = [{'sessionName': n, 'startedAt': START, 'state': 'working'} for n in running]
        self.write('status.json', {'agents': entries, **({'agentLimit': limit} if limit is not None else {})})
        self.set_agents([{'name': n, 'state': 'working', 'pid': 100 + i} for i, n in enumerate(running)])
        self.write('backlog.json', {'items': items})
        return self.run_nl()

    def test_no_lanes_ready_below_limit_is_briefs_low(self):
        out = self.run_with(['a', 'b'], [item('x'), item('y', 'defined')])
        self.assertEqual(out, 'NOTIFY briefs low: all 1 ready (min 2), 1 defined to brief')

    def test_briefs_low_minimum_is_the_status_limit(self):
        out = self.run_with(['a', 'b', 'c'], [item('x'), item('y'), item('d', 'defined')], limit=3)  # config cap is 2
        self.assertEqual(out, 'NOTIFY briefs low: all 2 ready (min 3), 1 defined to brief')

    def test_free_slot_with_ready_item_names_it(self):
        out = self.run_with(['a'], [item('x', rank=2), item('y', rank=1), item('z', 'defined')])
        self.assertIn('NOTIFY slot free: 1 of 2 running; next ready: y (2 ready)', out)

    def test_ready_repeats_at_every_check(self):
        items = [item('x'), item('y')]
        self.run_with(['a'], items)
        self.assertIn('slot free: 1 of 2 running; next ready: x', self.run_with(['a'], items))

    def test_nothing_ready_once_then_quiet_then_again_when_a_slot_frees(self):
        items = [item('d', 'defined'), item('w', 'in_progress')]
        self.assertIn('slot free: 1 of 2 running; nothing ready, 1 defined to brief', self.run_with(['a'], items))
        self.assertNotIn('slot free', self.run_with(['a'], items))
        self.assertIn('slot free: 0 of 2 running; nothing ready, 1 defined', self.run_with([], items))

    def test_slot_closing_and_reopening_notifies_again(self):
        items = [item('d', 'defined')]
        self.run_with(['a'], items)
        self.assertNotIn('slot free', self.run_with(['a', 'b'], items))
        self.assertIn('slot free', self.run_with(['a'], items))

    def test_empty_pipeline_says_so(self):
        out = self.run_with(['a'], [item('w', 'done')])
        self.assertIn('slot free: 1 of 2 running; pipeline empty: tell the owner', out)

    def test_parked_agent_holds_no_slot(self):
        self.write('status.json', {'agents': [{'sessionName': 'a', 'startedAt': START, 'state': 'working'},
                                              {'sessionName': 'p', 'startedAt': START, 'state': 'parked'}]})
        self.set_agents([{'name': 'a', 'state': 'working', 'pid': 1}, {'name': 'p', 'state': 'working', 'pid': 2}])
        self.write('backlog.json', {'items': [item('x')]})
        self.assertIn('slot free: 1 of 2 running', self.run_nl())

    def test_full_slots_are_quiet(self):
        self.assertNotIn('slot free', self.run_with(['a', 'b'], [item('x')]))

    def test_dependency_must_be_done_or_merged(self):
        out = self.run_with(['a'], [item('x'), item('y', dependsOn=['x']), item('z', 'blocked'),
                                    item('n', 'needs_judgment')])
        self.assertIn('next ready: x (1 ready)', out)

    def test_limit_falls_back_from_status_to_config_to_four(self):
        items = [item('x')]
        self.assertIn('0 of 3 running', self.run_with([], items, limit=3))
        self.assertIn('0 of 2 running', self.run_with([], items))  # no agentLimit: the config's cap
        self.config = {'agentCap': None}
        self.assertIn('0 of 4 running', self.run_with([], items))  # neither: 4, not "no limit" and not 0

    def test_lanes_keep_their_own_rule(self):
        self.config = {'agentCap': 0, 'lanes': [{'id': 'core', 'minReady': 2}]}
        # a ready item whose dependency is only ready counts under a lane (COMING)
        self.assertEqual(self.run_with([], [item('x'), item('y', dependsOn=['x'])]), 'QUIET')
        out = self.run_with([], [])
        self.assertEqual(out, 'NOTIFY pipeline empty: core 0 ready, nothing defined to brief: tell the owner')


class Gate(Slots):
    """The open-PR gate: closed at the limit, open again only below resumeBelow."""

    def setUp(self):
        super().setUp()
        self.config = {'agentCap': 2, 'openPrLimit': 10, 'openPrResume': 5}
        self.items = [item('x')]

    def at(self, prs, running=('a',)):
        self.set_prs(prs)
        return self.run_with(list(running), self.items)

    def test_closed_at_the_limit_no_slot_line(self):
        self.assertNotIn('slot free', self.at(10))

    def test_still_closed_at_five(self):
        self.at(10)
        out = self.at(5)
        self.assertNotIn('slot free', out)
        self.assertNotIn('PR gate open', out)

    def test_open_below_five_notifies_once_then_slot_lines_resume(self):
        self.at(10)
        out = self.at(4)
        self.assertIn('PR gate open: 4 open PRs, below 5', out)
        self.assertIn('slot free: 1 of 2 running; next ready: x', out)
        again = self.at(4)
        self.assertNotIn('PR gate open', again)
        self.assertIn('slot free', again)

    def test_between_the_marks_keeps_the_open_state(self):
        self.assertIn('slot free', self.at(3))
        self.assertIn('slot free', self.at(9))  # below the limit, never closed: still open

    def test_no_settings_no_gate(self):
        self.config = {'agentCap': 2}
        self.assertIn('slot free', self.at(20))

    def test_unreadable_count_is_not_zero(self):
        self.at(10)
        out = self.at(None)
        self.assertIn('cannot read open PRs', out)
        self.assertNotIn('slot free', out)  # a zero count would have reopened the gate
        self.assertNotIn('PR gate open', out)
        self.assertNotIn('cannot read open PRs', self.at(None))  # once per episode
        self.assertNotIn('slot free', self.at(7))  # back to a count: still closed above 5

    def test_unreadable_count_with_no_history_keeps_work_flowing_but_says_so(self):
        out = self.at(None)
        self.assertIn('cannot read open PRs', out)

    def test_status_json_gate_state_seeds_the_first_check(self):
        self.write('status.json', {'agents': [], 'prGate': {'state': 'closed'}})
        self.set_prs(7)
        self.write('backlog.json', {'items': self.items})
        self.assertNotIn('slot free', self.run_nl())


class Quiet(Harness):
    def test_under_360_minutes_is_quiet(self):
        self.now += 359 * 60
        self.assertEqual(self.run_nl(), 'QUIET')

    def test_after_360_minutes_is_a_routine_check(self):
        self.now += 361 * 60
        self.assertIn('routine check', self.run_nl())


if __name__ == '__main__':
    unittest.main()
