#!/usr/bin/env python3
"""Tells the heartbeat whether the lead needs waking (heartbeat.md beside this file).

Prints one line: `NOTIFY <why>` only for events the lead must act on, otherwise
`QUIET`. The heartbeat messages the lead only on NOTIFY.

Why: every wake costs the lead a turn at its full context (about 1.40 USD of
list-price usage at 400k tokens) and produces a message the owner sees. So the
lead is woken for what it must act on, and for nothing it already knows:

- an agent listed in tmp/ops/status.json (`agents[]`, matched on sessionName) that is
  done, stopped or has no process AND has no report tmp/ops/reports/<sessionName>.md
  modified after its `startedAt`: it died or hit a usage limit without reporting.
  Once per agent per episode (`reported` in the state file). A finished agent whose
  report is filed, and an agent not in status.json, never wake the lead; entries whose
  own `state` there is stopped/merged/superseded/removed are the lead's closed
  records and are skipped. An entry without `startedAt` falls back to the session's
  own creation time in `claude agents --json` (createdAt/startedAt); failing that it
  counts as reported. status.json unreadable: NOTIFY `cannot verify agents` once per
  episode, never silence.
- stalls, usage thresholds, a red main check, briefs low, a free slot (below).
- `wakeOn` in .claude/foreman.json: a list of {"path": <repo-relative file>, "pattern":
  <Python regex>}. NOTIFY with the matching lines (up to 3 per file, each cut to 160
  characters) appended since the last check. A byte offset per path is kept in `wake`
  in the state file; a file that shrank was rotated, so it is read from the start; a
  file that already exists at its first check stores its end (no backlog flood); one that
  is absent at a check stores offset 0, so events written before the next check still wake.
- NEEDS_LEAD_MAX_QUIET_MIN minutes (default 360) without a wake: a routine check.

Not wake reasons any more: backlog status changes and open PRs (the lead edits the
backlog itself, agents report new PRs and the lead merges them), and an agent changing
state while its report is filed, except that it frees a slot (free slot, below).

With agentsAccount set (.claude/foreman.json) agents run on a second account
(claude-agents.sh): each account's background service lists only its own
sessions, so both lists are read.

Only this repo's background sessions count: both lists and the session
registry hold every session on the machine, other repos' agents and
heartbeats and interactive sessions (the lead, the owner's own) included. A
session counts when its cwd is the main checkout or one of its worktrees
(lead_status.in_repo) and, in the lists, when it has a state (interactive
sessions have none).

Stalls: with one report per stop a quiet agent
is normal, so a stuck one is found here, from the session registry
(~/.claude/sessions/<pid>.json: status busy/idle, statusUpdatedAt in ms) and the
agent process's children (`ps`): NOTIFY when a live background agent has been
idle STALL_IDLE_MIN (20) minutes with no command running (a `zsh -c` child is a
command; caffeinate is not), or one command has run STALL_CMD_MIN (150) minutes
(the queue's own limits are 45 and 120). Once per episode: the keys in the state
file's `stalls`. A finished agent is stopped by the lead, so it never trips this.

Ready briefs (a slot must never wait for a brief): lead_status.pipeline_alerts
counts each lane with a minReady (default 2; the lane called flex has none).
Under it, NOTIFY `briefs low: <lane> ...` when the lane first goes low or drops
further (`pipeline` in the state file), and the line rides along on every later
NOTIFY while the lane stays low. `pipeline empty: <lane> ...` means nothing
defined is left to brief: the lead tells the owner. Without `lanes` the one lane
is `all` (free slot, below).

Usage thresholds (the lead tells the owner): from
tmp/ops/usage/<account>.json (NEEDS_LEAD_USAGE overrides the folder), NOTIFY
`usage <account> <window> <N>%, resets <when>` when a weekly window crosses 80%
or 95%, or a 5-hour window crosses 90%. Once per crossing per window period
(`usage` in the state file; a resetsAt more than 30 min away from the stored one
is a new period and re-arms it). Readings over 2 h old are ignored.

Free slot (the pipeline must never run dry): the limit is lead_status.agent_limit (`agentLimit`
in status.json, else `agentCap` in the config, else 4). Running agents are the status.json
entries with a live session on either account (an entry without a sessionName counts while
listed); entries whose own `state` is parked/stopped/merged/superseded/removed hold no slot. An
alive agent whose report is filed counts as running until the lead stops it. With running < limit:
NOTIFY `slot free: <running> of <limit> running; next ready: <id> (<n> ready)`, at every check
while the slot stays free and something is ready (the lead can act); with nothing ready,
`...; nothing ready, <m> defined to brief` or `...; pipeline empty: tell the owner`, once when
the slot opens and again when the free count rises (`slots` in the state file). Ready means status
ready, not blocked, every dependsOn done or merged. Without `lanes`, briefs low counts the whole
backlog as one lane, `all`, with the limit as its minimum.

Open-PR gate (optional, the owner's rule): `openPrLimit` and `openPrResume` in the config, absent
means no gate and no gh call. The count is every open PR of the repo, drafts included (gh; NEEDS_LEAD_PRS
replaces it in tests). Closed when the count reaches the limit, open again only below resumeBelow
(`prGate` in the state file keeps the state between checks). While closed no `slot free` line is sent
(only fix rounds go on). It holds back starts, not PRs: agents already running still open theirs, so
the count can pass the limit by up to the agents running when it closed. NOTIFY `PR gate open: ...`
once when it reopens. A count gh cannot give is
NOTIFY `cannot read open PRs (gh failed)` once per episode and the gate keeps its state, never 0.

State lives in tmp/ops/heartbeat_state.json. Inputs can be replaced for
tests: NEEDS_LEAD_AGENTS and NEEDS_LEAD_AGENTS2 (JSON files instead of
`claude agents --json --all` on the main and the agents' account),
NEEDS_LEAD_STATUS (status.json), NEEDS_LEAD_REPORTS (the reports folder), NEEDS_LEAD_BACKLOG, NEEDS_LEAD_STATE, NEEDS_LEAD_NOW
(epoch seconds), NEEDS_LEAD_CONFIG (a config JSON file instead of
.claude/foreman.json), NEEDS_LEAD_SESSIONS (a registry folder), NEEDS_LEAD_PS (a file
with `ps -A -o pid=,ppid=,etime=,command=` output; setting either skips the
pid-alive check).
"""
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True  # a __pycache__ here would dirty the checkout and turn the suite cache off
sys.path.insert(0, HERE)
from lead_status import (agent_limit, gate_state, in_repo, open_pr_count, pipeline, pipeline_alerts,  # noqa: E402
                         pr_gate_settings, ready_items, repo_paths, running_agents,
                         to_brief_count)  # one rule for both tools
import ops_config  # noqa: E402

ROOT = ops_config.main_checkout()
REPO_PATHS = repo_paths(ROOT)
OPS = os.path.join(ROOT, 'tmp', 'ops')
AGENTS_CLAUDE = os.path.join(HERE, 'claude-agents.sh')


def load_config():
    path = os.environ.get('NEEDS_LEAD_CONFIG')
    if path:
        try:
            with open(path) as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}
    return ops_config.load(ROOT)


CONFIG = load_config()
# Sessions that never need the lead: the heartbeat itself and its probes.
IGNORED = (CONFIG.get('heartbeatName') or 'ops-heartbeat', 'ops-probe')
STALL_IDLE_MIN = 20
STALL_CMD_MIN = 150


def etime_seconds(text):
    """ps etime ([[dd-]hh:]mm:ss) to seconds."""
    days, _, rest = text.partition('-') if '-' in text else ('0', '', text)
    parts = [int(x) for x in rest.split(':')]
    while len(parts) < 3:
        parts.insert(0, 0)
    return int(days) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]


def process_table():
    path = os.environ.get('NEEDS_LEAD_PS')
    try:
        if path:
            text = open(path).read()
        else:
            text = subprocess.run(['ps', '-A', '-o', 'pid=,ppid=,etime=,command='],
                                  capture_output=True, text=True, timeout=20).stdout
    except Exception:
        return []
    rows = []
    for ln in text.splitlines():
        f = ln.split(None, 3)
        if len(f) == 4 and f[0].isdigit() and f[1].isdigit():
            try:
                rows.append((int(f[0]), int(f[1]), etime_seconds(f[2]), f[3]))
            except ValueError:
                pass
    return rows


def is_command(cmd):
    """A shell started with -c: a command the agent is running (not caffeinate)."""
    argv = cmd.split()
    return len(argv) >= 2 and os.path.basename(argv[0]) in ('zsh', 'bash', 'sh') and argv[1] == '-c'


USAGE_STALE_S = 2 * 3600
THRESHOLDS = {'five_hour': (90,), 'seven_day': (80, 95)}


def window_kind(w):
    key = f"{w.get('id') or ''} {w.get('label') or ''}".lower()
    if 'five_hour' in key or key.strip().startswith(('5 hour', '5-hour')):
        return 'five_hour'
    if 'seven_day' in key or 'week' in key:
        return 'seven_day'
    return None


def to_s(v):
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v / 1000 if v > 1e11 else v
    try:
        return datetime.fromisoformat(str(v).replace('Z', '+00:00')).timestamp()
    except ValueError:
        return None


def usage_alerts(now, fired):
    """([messages], new fired state). fired: {"account kind": {"resets": s, "level": N}}."""
    folder = os.environ.get('NEEDS_LEAD_USAGE', os.path.join(OPS, 'usage'))
    msgs, state = [], {}
    for account in ('main', 'agents'):
        keep = {k: v for k, v in fired.items() if k.startswith(account + ' ')}
        try:
            with open(os.path.join(folder, f'{account}.json')) as f:
                doc = json.load(f)
        except Exception:
            state.update(keep)
            continue
        read = to_s(doc.get('readAt') or doc.get('updatedAt'))
        if read is None or now - read > USAGE_STALE_S:
            state.update(keep)
            continue
        for w in doc.get('windows') or []:
            kind, pct, resets = window_kind(w), w.get('percentUsed'), to_s(w.get('resetsAt'))
            if kind is None or isinstance(pct, bool) or not isinstance(pct, (int, float)) or resets is None:
                continue
            key = f'{account} {kind}'
            old = fired.get(key)
            level = old['level'] if old and abs(old['resets'] - resets) <= 1800 else 0
            crossed = [t for t in THRESHOLDS[kind] if pct >= t and t > level]
            if crossed:
                level = max(crossed)
                when = datetime.fromtimestamp(resets)
                day = '' if when.date() == datetime.fromtimestamp(now).date() else when.strftime('%a ')
                msgs.append(f"usage {account} {w.get('label') or kind} {pct:.0f}%, resets {day}{when:%H:%M}")
            state[key] = {'resets': resets, 'level': level}
    return msgs, state


def stalls(now):
    """{episode key: message} for live background agents that look stuck."""
    folder = os.environ.get('NEEDS_LEAD_SESSIONS', os.path.expanduser('~/.claude/sessions'))
    faked = bool(os.environ.get('NEEDS_LEAD_SESSIONS') or os.environ.get('NEEDS_LEAD_PS'))
    table = process_table()
    out = {}
    try:
        names = os.listdir(folder)
    except OSError:
        return out
    for fn in names:
        if not fn.endswith('.json'):
            continue
        try:
            with open(os.path.join(folder, fn)) as f:
                s = json.load(f)
            pid, name = int(s['pid']), s['name']
        except Exception:
            continue
        if s.get('kind') not in ('bg', 'background') or name.startswith(IGNORED) or not in_repo(s.get('cwd'), REPO_PATHS):
            continue
        if not faked:
            try:
                os.kill(pid, 0)
            except OSError:
                continue
        cmds = [r for r in table if r[1] == pid and is_command(r[3])]
        since = s.get('statusUpdatedAt') or s.get('updatedAt')
        if s.get('status') == 'idle' and since and not cmds:
            idle = (now - since / 1000) / 60
            if idle >= STALL_IDLE_MIN:
                out[f'idle {name} {since}'] = f'{name} idle {int(idle)} min, nothing running'
        for c in cmds:
            if c[2] >= STALL_CMD_MIN * 60:
                out[f'cmd {name} {c[0]}'] = f'{name}: one command running {c[2] // 60} min'
    return out


def load_json(env, command, default):
    path = os.environ.get(env)
    try:
        if path:
            with open(path) as f:
                return json.load(f)
        # The main account's list must not inherit a caller's CLAUDE_CONFIG_DIR.
        env = {k: v for k, v in os.environ.items() if k != 'CLAUDE_CONFIG_DIR'}
        out = subprocess.run(command, capture_output=True, text=True, timeout=60, env=env)
        return json.loads(out.stdout or 'null') or default
    except Exception:
        return default


def load_backlog():
    try:
        with open(os.environ.get('NEEDS_LEAD_BACKLOG', os.path.join(OPS, 'backlog.json'))) as f:
            return json.load(f)
    except Exception:
        return {'items': []}


def pipeline_check(backlog, old, limit=None):
    """(fresh, standing, state): fresh lines for lanes newly low, lower than at the
    last run or newly empty; standing lines for lanes still low as before; state
    {lane: [ready, empty]} for the low lanes."""
    data = backlog if isinstance(backlog, dict) else {}
    depth, alerts = pipeline(data, CONFIG), pipeline_alerts(data, CONFIG, limit)
    state, fresh, standing = {}, [], []
    for lane, line in sorted(alerts.items()):
        ready, empty = depth[lane][0], depth[lane][1] == 0
        state[lane] = [ready, empty]
        before = old.get(lane)
        worse = not isinstance(before, list) or ready < before[0] or (empty and not before[1])
        (fresh if worse else standing).append(line)
    return fresh, standing, state


CLOSED_STATES = ('stopped', 'merged', 'superseded', 'removed')


def load_status():
    """status.json as a dict, {} when missing or unreadable (agents_unreported reports that)."""
    try:
        with open(os.environ.get('NEEDS_LEAD_STATUS', os.path.join(OPS, 'status.json'))) as f:
            doc = json.load(f)
        return doc if isinstance(doc, dict) else {}
    except Exception:
        return {}


def live_sessions():
    """{name or id: session} of this repo's background sessions, on both accounts."""
    live = load_json('NEEDS_LEAD_AGENTS', ['claude', 'agents', '--json', '--all'], [])
    if CONFIG.get('agentsAccount') or os.environ.get('NEEDS_LEAD_AGENTS2'):
        live += load_json('NEEDS_LEAD_AGENTS2', [AGENTS_CLAUDE, 'agents', '--json', '--all'], [])
    by_name = {}
    for a in live:
        if isinstance(a, dict) and a.get('state') and in_repo(a.get('cwd'), REPO_PATHS):
            by_name[a.get('name') or a.get('id')] = a
    return by_name


def read_open_prs():
    """Open PR count (drafts included), None when it cannot be read. NEEDS_LEAD_PRS (a JSON list file) stands in
    for gh in tests."""
    path = os.environ.get('NEEDS_LEAD_PRS')
    if path is None:
        return open_pr_count()
    try:
        with open(path) as f:
            data = json.load(f)
        return len(data) if isinstance(data, list) else None
    except Exception:
        return None


def gate_check(status, old):
    """(messages, state, closed): the open-PR gate (see the docstring). No `openPrLimit` in the config: no
    gate, no gh call. The state {'state', 'open', 'unread'} is kept under `prGate`; the first previous state
    may come from status.json's own prGate."""
    settings = pr_gate_settings(CONFIG)
    if settings is None:
        return [], {}, False
    recorded = status.get('prGate') if isinstance(status.get('prGate'), dict) else {}
    prev = (old or {}).get('state') or recorded.get('state')
    n = read_open_prs()
    new = gate_state(settings, n, prev)
    msgs = []
    if n is None:
        if not (old or {}).get('unread'):
            msgs.append(f'cannot read open PRs (gh failed): the PR gate stays {new}')
    elif prev == 'closed' and new == 'open':
        msgs.append(f'PR gate open: {n} open PRs, below {settings[1]}: new work may start')
    return msgs, {'state': new, 'open': n, 'unread': n is None}, new == 'closed'


def slots_check(backlog, status, sessions, old, gate_closed=False):
    """(line or None, state): a free slot the lead can fill (see the docstring). state is
    {'free': <free slots>}, kept under `slots`. With a slot free and something ready the line
    repeats at every check; with nothing ready it comes when the slot opens and when the number
    of free slots rises, then stays quiet."""
    if gate_closed:
        return None, {'free': 0}  # fix rounds only; free is 0 so the slot line comes again when the gate opens
    limit = agent_limit(status, CONFIG)
    listed = status.get('agents') if isinstance(status.get('agents'), list) else []
    running = len(running_agents(listed, sessions, IGNORED))
    free = limit - running
    if free <= 0:
        return None, {'free': 0}
    data = backlog if isinstance(backlog, dict) else {}
    ready, defined = ready_items(data), to_brief_count(data)
    head = f'slot free: {running} of {limit} running; '
    before = (old or {}).get('free', 0)
    before = before if isinstance(before, int) else 0
    if ready:
        return f'{head}next ready: {ready[0].get("id")} ({len(ready)} ready)', {'free': free}
    line = None
    if free > before:
        line = f'{head}nothing ready, {defined} defined to brief' if defined else f'{head}pipeline empty: tell the owner'
    return line, {'free': free}
WAKE_LINES, WAKE_CUT = 3, 160


def agents_unreported(old_reported):
    """([messages], episode keys): status.json agents that are done, stopped or without a
    process and have no report newer than their startedAt (see the docstring)."""
    status_path = os.environ.get('NEEDS_LEAD_STATUS', os.path.join(OPS, 'status.json'))
    reports = os.environ.get('NEEDS_LEAD_REPORTS', os.path.join(OPS, 'reports'))
    try:
        with open(status_path) as f:
            listed = json.load(f)['agents']
        if not isinstance(listed, list):
            raise ValueError('agents is not a list')
    except Exception:
        key = 'status.json unreadable'
        return ([] if key in old_reported else ['cannot verify agents: tmp/ops/status.json unreadable']), [key]
    by_name = live_sessions()
    msgs, keys = [], []
    for e in listed:
        name = e.get('sessionName') if isinstance(e, dict) else None
        if not name or name.startswith(IGNORED) or str(e.get('state', '')).lower() in CLOSED_STATES:
            continue
        a = by_name.get(name)
        if a is not None and a.get('state') not in ('done', 'stopped') and a.get('pid'):
            continue  # alive
        started = to_s(e.get('startedAt')) if e.get('startedAt') else None
        if started is None and a is not None:
            started = to_s(a.get('createdAt') or a.get('startedAt')) if (a.get('createdAt') or a.get('startedAt')) else None
        if started is None:
            continue  # nothing to compare a report against: treated as reported
        try:
            reported = os.path.getmtime(os.path.join(reports, f'{name}.md')) > started
        except OSError:
            reported = False
        if reported:
            continue
        key = f'unreported {name} {e.get("startedAt")}'
        keys.append(key)
        if key not in old_reported:
            state = (a.get('state') if a else None) or 'no session'
            msgs.append(f'{name} {state}{"" if a and a.get("pid") else " (no process)"} with no report filed since it started')
    return msgs, keys


def wake_on(old_offsets):
    """([messages], new offsets) for the `wakeOn` files (see the docstring)."""
    msgs, offsets = [], {}
    for w in CONFIG.get('wakeOn') or []:
        path, pattern = (w or {}).get('path'), (w or {}).get('pattern')
        if not path or not pattern:
            continue
        try:
            rx = re.compile(pattern)
        except re.error:
            msgs.append(f'wakeOn {path}: invalid pattern')
            continue
        full = os.path.join(ROOT, path)
        try:
            size = os.path.getsize(full)
        except OSError:
            offsets[path] = 0  # absent now: whatever creates it is read from its first byte
            continue
        before = old_offsets.get(path)
        if not isinstance(before, int):
            offsets[path] = size  # first sight: no backlog flood
            continue
        start = 0 if size < before else before
        with open(full, 'rb') as f:
            f.seek(start)
            data = f.read(size - start)
        end = data.rfind(b'\n') + 1  # a half-written last line waits for the next check
        offsets[path] = start + end
        hits = [ln[:WAKE_CUT] for ln in data[:end].decode('utf-8', 'replace').splitlines() if rx.search(ln)]
        if hits:
            msgs.append(f'{path}: ' + ' | '.join(hits[:WAKE_LINES]))
    return msgs, offsets


def main_check(old):
    """The safety net under the suite cache (main_fullcheck.sh beside this
    file). Starts it, detached, when origin/<mainBranch> moved since the last
    main run in checks.jsonl, no main run is alive and the check queue is
    empty (no lock holder, no ticket). Off with `mainCheck: false` in the
    config, and only when a check is configured. Returns (alerts, state): one alert per
    red main run, `main check red at <sha> (<part> part)`. Starting a run is
    no alert. Test overrides: NEEDS_LEAD_MAIN_CMD (the command; without it a
    test that replaces NEEDS_LEAD_STATE never starts anything),
    NEEDS_LEAD_CHECKS, NEEDS_LEAD_MAIN_SHA, NEEDS_LEAD_LOCKS, NEEDS_LEAD_MAIN_PID."""
    cmd = os.environ.get('NEEDS_LEAD_MAIN_CMD')
    if cmd is None:
        if os.environ.get('NEEDS_LEAD_STATE') or CONFIG.get('mainCheck') is False or not ops_config.check_steps(CONFIG):
            return [], old
        cmd = os.path.join(HERE, 'main_fullcheck.sh')
    root = ROOT
    branch = CONFIG.get('mainBranch') or 'main'
    state = dict(old)
    runs = []
    try:
        with open(os.environ.get('NEEDS_LEAD_CHECKS', os.path.join(OPS, 'checks.jsonl'))) as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get('branch') == branch and r.get('commit'):
                    runs.append(r)
    except OSError:
        pass
    last = runs[-1] if runs else None
    alerts = []
    if last and last.get('result') != 'green' and last['commit'] not in state.get('red', []):
        alerts.append(f"{branch} check red at {last['commit']} ({last.get('part') or last.get('result')} part): "
                      'tmp/logs/main-check.log')
        state['red'] = (state.get('red', []) + [last['commit']])[-10:]
    pid_path = os.environ.get('NEEDS_LEAD_MAIN_PID', os.path.join(OPS, 'main-check.pid'))
    try:
        with open(pid_path) as f:
            os.kill(int(f.read().strip()), 0)
        return alerts, state  # a main run is alive (waiting in the queue or running)
    except (OSError, ValueError):
        pass
    head = os.environ.get('NEEDS_LEAD_MAIN_SHA')
    if head is None:
        try:
            out = subprocess.run(['git', '-C', root, 'ls-remote', 'origin', f'refs/heads/{branch}'],
                                 capture_output=True, text=True, timeout=30).stdout
            head = out.split()[0] if out.strip() else ''
        except Exception:
            head = ''
    if not head or (last and head.startswith(last['commit'])):
        return alerts, state
    locks = os.environ.get('NEEDS_LEAD_LOCKS') or os.path.join(root, CONFIG.get('locksDir') or 'tmp/agent-locks')
    queue = os.path.join(locks, 'locks', 'check.queue')
    if os.path.exists(os.path.join(locks, 'locks', 'check.lock')) or (os.path.isdir(queue) and os.listdir(queue)):
        return alerts, state
    # An argv list, no shell: main_fullcheck.sh beside this file, or a test's stand-in from
    # NEEDS_LEAD_MAIN_CMD, which only whoever runs this script can set.
    try:
        subprocess.Popen([cmd], cwd=root, start_new_session=True, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        state['started'] = head[:12]
    except OSError:
        pass
    return alerts, state


def main():
    state_path = os.environ.get('NEEDS_LEAD_STATE', os.path.join(OPS, 'heartbeat_state.json'))
    now = float(os.environ.get('NEEDS_LEAD_NOW', time.time()))
    max_quiet = float(os.environ.get('NEEDS_LEAD_MAX_QUIET_MIN', 360)) * 60
    try:
        with open(state_path) as f:
            old = json.load(f)
    except Exception:
        old = None
    backlog = load_backlog()
    stuck = stalls(now)
    seen = set((old or {}).get('stalls', []))
    fresh = [m for k, m in sorted(stuck.items()) if k not in seen]
    dead, dead_keys = agents_unreported((old or {}).get('reported', []))
    fresh += dead
    wake, wake_state = wake_on((old or {}).get('wake', {}))
    fresh += wake
    why = None
    if old is None:
        why = 'first check-in'
    elif now - old.get('notified', 0) >= max_quiet:
        why = f"no change for {int((now - old.get('notified', 0)) // 60)} min: routine check"
    alerts, usage_state = usage_alerts(now, (old or {}).get('usage', {}))
    fresh += alerts
    red, main_state = main_check((old or {}).get('main', {}))
    fresh += red
    if fresh:
        why = '; '.join(fresh + ([why] if why else []))
    # After the other reasons, so a wake's first words stay what changed.
    status = load_status()
    gate_msgs, gate_state_, gate_closed = gate_check(status, (old or {}).get('prGate', {}))
    if gate_msgs:
        why = '; '.join(([why] if why else []) + gate_msgs)
    slot_line, slots_state = slots_check(backlog, status, live_sessions(), (old or {}).get('slots', {}), gate_closed)
    if slot_line:
        why = '; '.join(([why] if why else []) + [slot_line])
    low_fresh, low_standing, pipeline_state = pipeline_check(
        backlog, (old or {}).get('pipeline', {}), agent_limit(status, CONFIG))
    if low_fresh or (why and low_standing):
        why = '; '.join(([why] if why else []) + low_fresh + low_standing)
    notified = now if why else (old or {}).get('notified', now)
    os.makedirs(os.path.dirname(state_path), exist_ok=True)
    with open(state_path, 'w') as f:
        json.dump({'notified': notified, 'stalls': sorted(stuck), 'reported': dead_keys, 'wake': wake_state, 'usage': usage_state,
                   'main': main_state, 'pipeline': pipeline_state, 'slots': slots_state, 'prGate': gate_state_}, f, indent=1)
    print(f'NOTIFY {why}' if why else 'QUIET')


if __name__ == '__main__':
    main()
