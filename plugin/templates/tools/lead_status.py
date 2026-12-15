#!/usr/bin/env python3
"""One-screen summary for a lead session starting up or restoring after a clear.

Reads tmp/ops/status.json (agents, sign-off) and tmp/ops/backlog.json and
compares them with what is live: background sessions (on both accounts when
agents run on a second one), git worktrees, the shared queue locks and open
PRs. Read-only. Run from anywhere inside the repo:

    python3 <tools>/lead_status.py

Lanes (optional): `lanes` in backlog.json (else in .claude/foreman.json) is a
list of {id, label, cap, minReady, owns}. A lane owns paths, so two agents in
different lanes rarely touch the same file; `cap` is its agents at once;
`minReady` (default 2, 0 for a lane called flex) is how many ready briefs the
lead keeps in it so a freed slot never waits for one. Without lanes there is
one queue and no lane logic.
"""
import json
import os
import subprocess
import sys

STATUS_ORDER = ("inbox", "defined", "ready", "in_progress", "review", "blocked", "done")
# The lead keeps this many ready briefs in each lane (the lane's `minReady`),
# so a freed slot never waits for a brief.
MIN_READY = 2
# A dependency in one of these states is done or on its way without the owner;
# one still defined, in review or blocked is not.
COMING = ("done", "running", "in_progress", "ready")
# Without `lanes` the whole backlog is one lane with this id, and its minReady is the agent limit.
IMPLICIT_LANE = "all"
DEFAULT_AGENT_CAP = 4
# A status.json entry in one of these states holds no slot (parked is CLAUDE.md's rule; the rest are the
# lead's closed records).
NO_SLOT_STATES = ("parked", "stopped", "merged", "superseded", "removed")


def sh(*args):
    try:
        return subprocess.run(args, capture_output=True, text=True, check=False).stdout.strip()
    except OSError:
        return ""


def repo_paths(root):
    """The main checkout and each of its worktrees, resolved: where this repo's sessions run.
    `-w` worktrees sit inside the main checkout, but `git worktree add` can put one anywhere."""
    paths = [root]
    for line in sh("git", "-C", root, "worktree", "list", "--porcelain").splitlines():
        if line.startswith("worktree "):
            paths.append(line[9:])
    return sorted({os.path.realpath(p) for p in paths})


def in_repo(cwd, paths):
    """Whether a session working in `cwd` is this repo's. `claude agents --json --all` and
    ~/.claude/sessions list every session on the machine, other repos' included. A session
    without a cwd counts, as in the panel: a missed stall costs more than one stray wake."""
    if not cwd:
        return True
    cwd = os.path.realpath(cwd)
    return any(cwd == p or cwd.startswith(p.rstrip(os.sep) + os.sep) for p in paths)


def norm_status(value):
    return str(value or "inbox").strip().lower().replace("-", "_").replace(" ", "_")


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def load_config(root):
    config = {}
    for rel in (".claude/foreman.json", "tmp/ops/config.json"):
        layer = load_json(os.path.join(root, rel), {})
        if isinstance(layer, dict):
            config.update(layer)
    return config


def lock_names(config):
    raw = config.get("locks", [{"name": "check"}])
    if isinstance(raw, dict):
        return list(raw)
    return [x if isinstance(x, str) else x.get("name") for x in raw if isinstance(x, (str, dict))]


def lane_defs(data, config=None):
    """The lanes in display order: backlog.json `lanes`, else `lanes` in the
    config, else none."""
    raw = (data or {}).get("lanes") or (config or {}).get("lanes") or []
    lanes = []
    for lane in raw if isinstance(raw, list) else []:
        if isinstance(lane, dict) and lane.get("id"):
            cap = lane.get("cap")
            min_ready = lane.get("minReady")
            lanes.append({
                "id": lane["id"], "label": lane.get("label") or lane["id"],
                "cap": cap if isinstance(cap, int) else 1,
                "owns": lane.get("owns") or [],
                # A lane called flex takes a slot only when another has nothing ready.
                "minReady": min_ready if isinstance(min_ready, int) else (0 if lane["id"] == "flex" else MIN_READY),
            })
    return lanes


def item_lane(item, lane_ids):
    """An item's lane id; one that names no known lane is flex (or the last lane)."""
    if not lane_ids:
        return None
    lane = item.get("lane")
    if lane in lane_ids:
        return lane
    return "flex" if "flex" in lane_ids else lane_ids[-1]


def agent_lane(agent, items, lane_ids):
    """An agent's lane: its own `lane`, else its in-progress item's lane, else flex."""
    if not lane_ids:
        return None
    fallback = "flex" if "flex" in lane_ids else lane_ids[-1]
    if agent.get("lane"):
        return agent["lane"] if agent["lane"] in lane_ids else fallback
    for i in items:
        if norm_status(i.get("status")) == "in_progress" and i.get("agent") == agent.get("name"):
            return item_lane(i, lane_ids)
    return fallback


def pr_gate_settings(config):
    """(limit, resumeBelow) from `openPrLimit` / `openPrResume` in the config, None when no limit is
    set: no setting, no gate. A missing or invalid resume falls back to the limit."""
    limit = (config or {}).get("openPrLimit")
    if not isinstance(limit, int) or isinstance(limit, bool) or limit <= 0:
        return None
    resume = (config or {}).get("openPrResume")
    if not isinstance(resume, int) or isinstance(resume, bool) or resume <= 0:
        resume = limit
    return limit, min(resume, limit)


def gate_state(settings, open_now, previous):
    """'open' or 'closed' (None without settings). Closed when the open count reaches the limit; reopens only
    when it is below resumeBelow, so between the two the previous state holds. A count that could not be
    read (None) keeps the previous state: it is never read as 0 PRs."""
    if settings is None:
        return None
    limit, resume = settings
    prev = previous if previous in ("open", "closed") else "open"
    if open_now is None:
        return prev
    if open_now >= limit:
        return "closed"
    if open_now < resume:
        return "open"
    return prev


def gh_json(*args):
    """`gh <args>` parsed as JSON, None when gh fails or prints no JSON. Every gh call in these tools goes
    through here. Runs in the caller's directory, where the folder picks the GitHub account through git's
    credential.username (the owner's `gh` shell function does the same). A bare `gh` in a subprocess
    does not: it uses the globally active account, which may not see this repo, and then fails."""
    env = dict(os.environ)
    try:
        if not env.get("GH_TOKEN"):
            user = subprocess.run(["git", "config", "--get-urlmatch", "credential.username", "https://github.com"],
                                  capture_output=True, text=True, timeout=20).stdout.strip()
            if user:
                token = subprocess.run(["gh", "auth", "token", "--user", user],
                                       capture_output=True, text=True, timeout=20).stdout.strip()
                if token:
                    env["GH_TOKEN"] = token
        out = subprocess.run(["gh", *args], capture_output=True, text=True, timeout=60, env=env)
        if out.returncode != 0:
            return None
        return json.loads(out.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def open_prs(fields="number"):
    """This repo's open PRs (drafts included) as a list of dicts with `fields`; None when they cannot be
    read, which callers must never show as an empty list."""
    data = gh_json("pr", "list", "--state", "open", "--limit", "500", "--json", fields)
    return data if isinstance(data, list) else None


def open_pr_count():
    """How many PRs are open; None when unreadable (never 0, which would reopen the PR gate)."""
    prs = open_prs()
    return None if prs is None else len(prs)


def print_open_prs():
    """The OPEN PRS block. An unreadable list says so; only a list that was read and is empty is `none`."""
    print("\nOPEN PRS")
    prs = open_prs("number,title,headRefName")
    if prs is None:
        print("  cannot read open PRs (gh failed)")
    elif not prs:
        print("  none")
    for p in prs or []:
        print(f"  #{p.get('number')} {p.get('headRefName')}: {p.get('title')}")


def agent_limit(status, config=None):
    """How many agents may run: `agentLimit` in status.json (the owner's), else `agentCap` in the
    config, else 4. The one place this number is read; a missing or non-integer value falls through
    to the next source instead of switching the slot checks off."""
    for source, key in ((status, "agentLimit"), (config, "agentCap")):
        value = source.get(key) if isinstance(source, dict) else None
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            return value
    return DEFAULT_AGENT_CAP


def ready_items(data):
    """The backlog items a free slot can start now, in pick order (the owner's priority, then rank):
    status ready, not blocked, every dependency done or merged. A dependency id that names no item
    counts as done, as in `pipeline`."""
    items = [i for i in (data or {}).get("items", []) if isinstance(i, dict)]
    status = {i.get("id"): norm_status(i.get("status")) for i in items}
    out = [i for i in items
           if norm_status(i.get("status")) == "ready" and not i.get("blockedBy")
           and all(status.get(d, "done") in ("done", "merged") for d in i.get("dependsOn") or [])]
    out.sort(key=lambda i: (i["priority"] if isinstance(i.get("priority"), (int, float)) else float("inf"),
                            i.get("rank", 1_000_000)))
    return out


def to_brief_count(data):
    """Items the lead can brief next: status defined, not blocked. A status this code does not know
    (needs_judgment, say) counts as neither ready nor to brief."""
    return sum(1 for i in (data or {}).get("items", [])
               if isinstance(i, dict) and norm_status(i.get("status")) == "defined" and not i.get("blockedBy"))


def session_alive(session):
    """A background session from `claude agents --json --all` with a process that is not finished."""
    return bool(session) and session.get("state") not in ("done", "stopped") and bool(session.get("pid"))


def running_agents(listed, sessions, ignored=()):
    """The status.json entries that hold a slot: not in a NO_SLOT_STATES state, not the heartbeat or a
    probe, and, when the entry names a session, that session alive (on either account). An entry
    without a sessionName (an in-process agent) counts while it is listed."""
    out = []
    for e in listed if isinstance(listed, list) else []:
        if not isinstance(e, dict) or str(e.get("state", "")).lower() in NO_SLOT_STATES:
            continue
        name = e.get("sessionName")
        if name and name.startswith(tuple(ignored)):
            continue
        if name and not session_alive(sessions.get(name)):
            continue
        out.append(e)
    return out


def pipeline(data, config=None):
    """{lane: (ready, to_brief)} for the lanes with a minReady; {"all": (ready, to_brief)} without lanes.

    With lanes: ready is status ready, no blockedBy, every dependency in COMING (a slot can
    take it now or after work already queued); to_brief is status defined and no
    blockedBy, what the lead can brief next. Without lanes: the whole backlog is the
    one lane `all`, counted by ready_items and to_brief_count.
    """
    lanes = lane_defs(data, config)
    if not lanes:
        return {IMPLICIT_LANE: (len(ready_items(data)), to_brief_count(data))}
    items = [i for i in (data or {}).get("items", []) if isinstance(i, dict)]
    ids = [lane["id"] for lane in lanes]
    status = {i.get("id"): norm_status(i.get("status")) for i in items}
    out = {lane["id"]: [0, 0] for lane in lanes if lane["minReady"] > 0}
    for i in items:
        lane = item_lane(i, ids)
        if lane not in out or i.get("blockedBy"):
            continue
        st = norm_status(i.get("status"))
        if st == "ready" and all(status.get(d, "done") in COMING for d in i.get("dependsOn") or []):
            out[lane][0] += 1
        elif st == "defined":
            out[lane][1] += 1
    return {lane: tuple(v) for lane, v in out.items()}


def pipeline_alerts(data, config=None, limit=None):
    """{lane: line} for each lane under its minReady ready items. Without lanes the lane `all` has
    `limit` (agent_limit's value, which the caller passes; the config's cap or 4 when it does not)."""
    minimum = {lane["id"]: lane["minReady"] for lane in lane_defs(data, config)}
    if not minimum:
        minimum = {IMPLICIT_LANE: limit if limit is not None else agent_limit(None, config)}
    alerts = {}
    for lane, (ready, to_brief) in pipeline(data, config).items():
        if ready >= minimum[lane]:
            continue
        if to_brief:
            alerts[lane] = f"briefs low: {lane} {ready} ready (min {minimum[lane]}), {to_brief} defined to brief"
        else:
            alerts[lane] = f"pipeline empty: {lane} {ready} ready, nothing defined to brief: tell the owner"
    return alerts


def lane_summary(data, agents, config=None):
    """One line: each lane's agents against its cap, OVER when above it, its next
    item, and its ready count (LOW under its minReady). Empty without lanes."""
    lanes = lane_defs(data, config)
    if not lanes:
        return ""
    items = [i for i in (data or {}).get("items", []) if isinstance(i, dict)]
    ids = [lane["id"] for lane in lanes]
    rows, _ = order_backlog(items, ids)
    depth = pipeline(data, config)
    parts = []
    for lane in lanes:
        n = sum(1 for a in agents if agent_lane(a, items, ids) == lane["id"])
        nxt = next((i.get("id") for i, _, is_next in rows if is_next and item_lane(i, ids) == lane["id"]), None)
        ready = ""
        if lane["id"] in depth:
            r = depth[lane["id"]][0]
            ready = f" {r} ready" + (" LOW" if r < lane["minReady"] else "")
        parts.append(f"{lane['id']} {n}/{lane['cap']}" + (" OVER" if n > lane["cap"] else "")
                     + (f" (next {nxt})" if nxt else "") + ready)
    return "lanes: " + ", ".join(parts)


def order_backlog(items, lane_ids=None):
    """Open items in pick order, each with its unmet dependencies and the next marker.

    The owner's priority (1 = next) first, then the lead's rank; a dependency is
    met when its item is done; a lane's next item is the first ready one of that
    lane that waits for nothing (without lanes: the first ready one overall).
    """
    lane_ids = lane_ids or []
    done = {i.get("id") for i in items if norm_status(i.get("status")) == "done"}
    open_items = [i for i in items if norm_status(i.get("status")) != "done"]
    open_items.sort(key=lambda i: (i["priority"] if isinstance(i.get("priority"), (int, float)) else float("inf"),
                                   i.get("rank", 1_000_000)))
    rows = []
    found = set()
    for i in open_items:
        waits = [d for d in i.get("dependsOn") or [] if d not in done]
        lane = item_lane(i, lane_ids)
        is_next = lane not in found and norm_status(i.get("status")) == "ready" and not waits
        if is_next:
            found.add(lane)
        rows.append((i, waits, is_next))
    return rows, len(items) - len(open_items)


def load_backlog(root):
    """backlog.json as a dict, None when missing or unreadable."""
    data = load_json(os.path.join(root, "tmp", "ops", "backlog.json"), None)
    return data if isinstance(data, dict) else None


def print_backlog(data, config):
    if data is None:
        print("\nBACKLOG: no tmp/ops/backlog.json")
        return
    items = [i for i in data.get("items", []) if isinstance(i, dict)]
    lanes = lane_defs(data, config)
    ids = [lane["id"] for lane in lanes]
    rows, done = order_backlog(items, ids)
    counts = {}
    for i in items:
        s = norm_status(i.get("status"))
        counts[s] = counts.get(s, 0) + 1
    summary = ", ".join(f"{counts[s]} {s}" for s in STATUS_ORDER if counts.get(s) and s != "done") or "empty"
    print(f"\nBACKLOG ({summary})")
    groups = [(lane["label"].upper(), lane["id"]) for lane in lanes] or [(None, None)]
    for label, lane_id in groups:
        mine = [r for r in rows if item_lane(r[0], ids) == lane_id]
        if not mine:
            continue
        pad = "  "
        if label:
            nxt = next((i.get("id") for i, _, is_next in mine if is_next), None)
            print(f"  {label} ({len(mine)} open" + (f", next {nxt}" if nxt else "") + ")")
            pad = "    "
        for i, waits, is_next in mine:
            status = norm_status(i.get("status"))
            marks = [status]
            if isinstance(i.get("priority"), (int, float)):
                marks.append(f"P{i['priority']}")
            if is_next:
                marks.append("NEXT")
            if status == "in_progress" and i.get("agent"):
                marks.append(i["agent"])
            tags = " ".join(t for t in (i.get("track"), i.get("size")) if t)
            print(f"{pad}{i.get('id')} [{' '.join(marks)}] {tags}: {str(i.get('title', ''))[:90]}")
            if lanes and i.get("lane") and i["lane"] not in ids:
                print(f"{pad}    unknown lane {i['lane']!r}, shown under flex")
            if status == "blocked":
                print(f"{pad}    blocked: {i.get('blockedBy') or 'no reason given'}")
            elif waits:
                print(f"{pad}    waits {' '.join(waits)}")
            if i.get("brief") and status in ("ready", "defined"):
                print(f"{pad}    brief: {i['brief']}")
    if done:
        print(f"  {done} done")


def main():
    # OPS_ROOT: a stand-in checkout for the tests.
    root = os.environ.get("OPS_ROOT")
    if not root:
        common = sh("git", "rev-parse", "--path-format=absolute", "--git-common-dir")
        if not common:
            sys.exit("lead_status: not inside the repo")
        root = os.path.dirname(common) if os.path.basename(common) == ".git" else common
    config = load_config(root)
    owner = config.get("owner") or "the owner"
    heartbeat = config.get("heartbeatName") or "ops-heartbeat"
    tools = config.get("toolsDir") or "tools/foreman"
    status = load_json(os.path.join(root, "tmp", "ops", "status.json"), None)
    if not isinstance(status, dict):
        sys.exit(f"lead_status: cannot read {root}/tmp/ops/status.json (run /foreman:init)")

    worktrees = {}
    current = None
    for line in sh("git", "-C", root, "worktree", "list", "--porcelain").splitlines():
        if line.startswith("worktree "):
            current = line[9:]
            worktrees[current] = {}
        elif line.startswith("branch ") and current:
            worktrees[current]["branch"] = line[7:].replace("refs/heads/", "")

    # Background sessions (`claude --bg`) outlive the lead's clears; in-process
    # sub-agents (the Agent tool) do not. With agentsAccount set, agents run on
    # a second account whose background service lists only its own sessions, so
    # both lists are read; each session is tagged with the command that controls it.
    # Only this repo's sessions, by cwd: a name is no key, since another repo's agent or heartbeat
    # can carry the same one.
    sessions = {}
    paths = repo_paths(root)
    accounts = [("main", ["env", "-u", "CLAUDE_CONFIG_DIR", "claude"], "claude")]
    if config.get("agentsAccount"):
        wrapper = os.path.join(root, tools, "claude-agents.sh")
        accounts.append(("agents", [wrapper], f"{tools}/claude-agents.sh"))
    for account, cmd, cli in accounts:
        try:
            for s in json.loads(sh(*cmd, "agents", "--json", "--all") or "[]"):
                if s.get("kind") == "background" and in_repo(s.get("cwd"), paths):
                    s["account"], s["cli"] = account, cli
                    # An unnamed session has no name (None or empty): key it by id.
                    sessions[s.get("name") or s.get("id") or "(unnamed)"] = s
        except ValueError:
            pass

    cap = agent_limit(status, config)
    print(f"status.json updated {status.get('updated', '?')}; agent cap {cap}; owner {owner}")
    if status.get("priority"):
        print(f"priority: {status['priority']}")
    print("lead notes: tmp/ops/lead-notes.md")

    backlog = load_backlog(root)
    lane_ids = [lane["id"] for lane in lane_defs(backlog, config)]
    backlog_items = [i for i in (backlog or {}).get("items", []) if isinstance(i, dict)]
    agents = status.get("agents", [])
    print(f"\nAGENTS ({len(agents)} of {cap})")
    for a in agents:
        lane = f" lane={agent_lane(a, backlog_items, lane_ids)}" if lane_ids else ""
        wt = a.get("worktree")
        wt_abs = os.path.join(root, wt) if wt and not os.path.isabs(wt) else wt
        live = "worktree present" if wt_abs in worktrees else "no worktree found"
        if a.get("kind") == "bg":
            s = sessions.get(a.get("sessionName") or a.get("name"))
            state = f"{s.get('status')}/{s.get('state')}" if s else "not running"
            sid = (s or {}).get("sessionId") or a.get("sessionId")
            if (not s or s.get("state") in ("done", "stopped")) and sid:
                cli = (s or {}).get("cli") or ("claude" if not config.get("agentsAccount") else f"{tools}/claude-agents.sh")
                state += f" (revive: {cli} --bg --resume {sid} \"<message naming its worktree>\")"
            print(f"  {a.get('name')} [{a.get('model', '?')}, bg: {state}]{lane} branch={a.get('branch')} step={a.get('step')}")
        else:
            print(f"  {a.get('name')} [{a.get('model', '?')}, in-process, dies with a clear] id={a.get('agentId', '?')}{lane} branch={a.get('branch')} step={a.get('step')}")
        print(f"      {live}; next: {a.get('next')}")
    summary = lane_summary(backlog, agents, config)
    if summary:
        print(f"  {summary}")
    used = len(running_agents(agents, sessions, (heartbeat, "ops-probe")))
    free = max(cap - used, 0)
    settings = pr_gate_settings(config)
    open_now = open_pr_count() if settings else None
    recorded = (status.get("prGate") or {}).get("state") if isinstance(status.get("prGate"), dict) else None
    gate = gate_state(settings, open_now, recorded)
    advice = ""
    if free and gate == "closed":
        advice = "; gate closed: fix rounds only"
    elif free and ready_items(backlog):
        advice = f"; next: {ready_items(backlog)[0].get('id')}"
    print(f"  SLOTS {used} of {cap} used{f', {free} FREE' if free else ''}, "
          f"{len(ready_items(backlog))} ready, {to_brief_count(backlog)} to brief{advice}")
    if settings:
        count = f"{open_now} open" if open_now is not None else "cannot read open PRs"
        note = f" (status.json records {recorded}: the lead updates it)" if recorded and recorded != gate else ""
        print(f"  PRS {count} of {settings[0]}, resume below {settings[1]}, gate {gate}{note}")

    print("\nBACKGROUND SESSIONS of this repo (claude agents --json --all)")
    known = {a.get("sessionName") or a.get("name") for a in agents}
    for name, s in sessions.items():
        note = "" if name in known or name == heartbeat else "  (not in status.json)"
        acct = f" {s['account']} account" if config.get("agentsAccount") else ""
        print(f"  {name} {s.get('id')} {s.get('status')}/{s.get('state')}{acct} {os.path.basename(s.get('cwd') or '')}{note}")
    if not sessions:
        print("  none")
    if heartbeat not in sessions:
        print(f"  heartbeat '{heartbeat}' is not running: see {tools}/heartbeat.md")

    reports = os.path.join(root, "tmp", "ops", "reports")
    names = sorted(os.listdir(reports)) if os.path.isdir(reports) else []
    print("\nREPORTS (tmp/ops/reports)")
    print("\n".join(f"  {n}" for n in names) or "  none")

    print_backlog(backlog, config)

    locks = os.path.join(root, os.environ.get("OPS_AGENT_LOCKS") or config.get("locksDir") or "tmp/agent-locks")
    print("\nLOCKS")
    for name in lock_names(config):
        owner_pid = ""
        try:
            with open(os.path.join(locks, "locks", f"{name}.lock", "owner")) as f:
                owner_pid = f.read().strip()
        except OSError:
            pass
        try:
            waiting = len(os.listdir(os.path.join(locks, "locks", f"{name}.queue")))
        except OSError:
            waiting = 0
        print(f"  {name}: {'held by pid ' + owner_pid if owner_pid else 'free'}, {waiting} ticket(s)")

    print("\nWORKTREES")
    others = [(wt, info) for wt, info in worktrees.items() if wt != root]
    for wt, info in others:
        print(f"  {os.path.relpath(wt, root) if wt.startswith(root) else wt}  {info.get('branch', '(detached)')}")
    if not others:
        print("  none besides the main checkout")

    print(f"\nWAITING FOR {owner.upper()}")
    for s in status.get("signoff", []):
        print(f"  [{s.get('kind')}] {str(s.get('item', ''))[:110]}")
    if not status.get("signoff"):
        print("  nothing")

    print_open_prs()


if __name__ == "__main__":
    main()
