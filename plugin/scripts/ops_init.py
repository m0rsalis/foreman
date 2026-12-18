#!/usr/bin/env python3
"""Sets a git repository up for the lead-and-agents way of working.

    ops_init.py [--repo PATH] [--owner NAME] [--lead NAME] [--slug SLUG]
                [--project NAME] [--cap N] [--check CMD] [--locks check:120,db:30]
                [--lanes core:1:src/core+docs,ui:2,flex:1] [--agents-account | --no-agents-account]
                [--main-branch NAME] [--no-main-check] [--usage] [--compact-window TOKENS]
                [--merge-by agent|lead] [--merge-method merge|squash|rebase]
                [--pr-gate LIMIT[:RESUME]] [--pr-size LINES:FILES|default] [--tracker PATTERN] [--review-bot NAME]
                [--designer | --no-designer] [--tools-dir DIR] [--force PATH ...] [--dry-run] [--json]

Writes, in the checkout that holds PATH (default: the current directory):
  .claude/foreman.json             the settings (created once; flags given update their keys)
  .claude/agents/<slug>-*.md       three agent tiers: engineer (Opus), implementer (Sonnet), checker (Haiku);
                                   with --designer a fourth, designer (Opus: mockups and design documents)
  <tools-dir>/...                  queue, full check and its cache, main check, action runner, lead status,
                                   heartbeat filter, quiet runner, second-account wrapper, usage tools
  CLAUDE.md                        the rules, between foreman markers
  .claude/foreman-files.json       what the init wrote last (so a rerun knows what you edited)
and in the main checkout (where every worktree's agents meet):
  tmp/ops/                         status.json, backlog.json, lead-notes.md, briefs/, reports/ (only when missing)
  .gitignore                       tmp/ops/, tmp/agent-locks/, tmp/logs/, tmp/previews/ and more, unless already ignored
  .claude/settings.local.json      the permission entries background agents need (added, never removed)
  .claude/settings.json            autoCompactWindow and, with --usage, the status line (only keys that are missing);
                                   an env.CLAUDE_CODE_AUTO_COMPACT_WINDOW an earlier kit wrote is removed

Idempotent: a second run with the same inputs changes nothing. A file the
init wrote and nobody changed is updated when the kit's version of it
changes; a file someone edited is left alone, its new version goes to
tmp/ops/init-pending/<path>, and --force <path> overwrites it.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATES = os.path.join(KIT, "templates")
CONFIG = ".claude/foreman.json"
MANIFEST = ".claude/foreman-files.json"
BEGIN = "<!-- foreman:begin (managed by /foreman:init; edit freely, a rerun keeps your edits) -->"
END = "<!-- foreman:end -->"
BLOCK_KEY = "CLAUDE.md#foreman"
DEFAULT_TOOLS = "tools/foreman"
# Before 0.3.0 the kit was called ops-kit. A repo set up then has these names; the first run of
# this init adopts them in place (adopt_legacy) so the record's hashes still tell edited files from
# untouched ones and nothing is written twice (a second rules section, a second tools folder).
LEGACY_CONFIG = ".claude/ops-kit.json"
LEGACY_MANIFEST = ".claude/ops-kit-files.json"
LEGACY_TOOLS = "tools/ops-kit"
LEGACY_BEGIN = re.compile(r"<!-- ops-kit:begin[^\n]*?-->")
LEGACY_END = "<!-- ops-kit:end -->"
LEGACY_BLOCK_KEY = "CLAUDE.md#ops-kit"
TOOLS = [
    "queue.sh", "queue_lock.py", "queue_run.py", "fullcheck.sh", "steps_json.sh", "suite_cache.py", "main_fullcheck.sh",
    "run_action.sh", "lead_status.py", "needs_lead.py", "ops_config.py", "quiet.sh", "claude-agents.sh",
    "statusline.py", "usage_write.py", "usage_show.py", "README.md", "heartbeat.md",
]
TIERS = ["engineer", "implementer", "checker"]
DESIGNER = "designer"  # the optional fourth tier (`designer` in the config)
# Where a lead background job reports its end (`DONE|FAILED <job> <summary path>`): the lead runs no log
# monitors, the heartbeat's `wakeOn` reads this file instead (needs_lead.py, the CLAUDE.md section).
LEAD_JOBS_WAKE = {"path": "tmp/logs/lead-jobs.log", "pattern": "^DONE |^FAILED "}
SLUG = re.compile(r"^[a-z0-9][a-z0-9-]*$")
LOCK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
COMPACT_WINDOW = 300000
# The variable outranks autoCompactWindow, --autocompact and /autocompact, so with it set no task can
# get a bigger window. Kits before 0.4.0 wrote it; the init removes the value it wrote (step 5b).
COMPACT_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW"
MERGE_BY = ("agent", "lead")
MERGE_METHODS = ("merge", "squash", "rebase")


def git(cwd, *args):
    r = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, check=False)
    return r.stdout.strip() if r.returncode == 0 else None


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except FileNotFoundError:
        return None


def load_json(path):
    text = read(path)
    if text is None:
        return None
    return json.loads(text)


def dump_json(value):
    return json.dumps(value, indent=2, ensure_ascii=False) + "\n"


def detect_check(root):
    makefile = read(os.path.join(root, "Makefile")) or ""
    if re.search(r"^check\s*:", makefile, re.M):
        return "make check"
    if re.search(r"^test\s*:", makefile, re.M):
        return "make test"
    pkg = load_json(os.path.join(root, "package.json")) if os.path.exists(os.path.join(root, "package.json")) else None
    if isinstance(pkg, dict) and isinstance(pkg.get("scripts"), dict) and "test" in pkg["scripts"]:
        return "npm test"
    for marker, command in (("Cargo.toml", "cargo test"), ("go.mod", "go test ./..."), ("pyproject.toml", "python3 -m pytest")):
        if os.path.exists(os.path.join(root, marker)):
            return command
    return None


def parse_locks(text):
    out = []
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        name, _, minutes = part.partition(":")
        if not LOCK.match(name):
            raise SystemExit(f"ops_init: bad lock name {name!r}")
        out.append({"name": name, "timeoutMin": float(minutes) if minutes else 60})
    for lock in out:
        if lock["timeoutMin"] == int(lock["timeoutMin"]):
            lock["timeoutMin"] = int(lock["timeoutMin"])
    return out


def parse_lanes(text):
    """core:1:src/core+docs,ui:2,flex -> [{id, label, cap, owns}]; the cap defaults to 1, the paths to none."""
    out = []
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        name, _, rest = part.partition(":")
        cap, _, owns = rest.partition(":")
        if not LOCK.match(name):
            raise SystemExit(f"ops_init: bad lane id {name!r}")
        if cap and not cap.isdigit():
            raise SystemExit(f"ops_init: lane {name}: the cap must be a whole number, got {cap!r}")
        out.append({"id": name, "label": name[:1].upper() + name[1:], "cap": int(cap) if cap else 1,
                    "owns": [o for o in owns.split("+") if o]})
    if len({lane["id"] for lane in out}) != len(out):
        raise SystemExit("ops_init: a lane id is listed twice")
    return out


def main_branch(top):
    ref = git(top, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
    return ref.split("/", 1)[1] if ref and "/" in ref else "main"


def adopt_legacy(top, dry):
    """Renames a pre-0.3.0 (ops-kit) setup to Foreman's names and returns the notes to print.

    Acts only when the old config exists and the new one does not, so it runs once. The tools
    folder moves only when it is the old default and the new default is free; a custom toolsDir
    stays. The record's hashes carry over under the new paths, which keeps an edited file "kept".
    Returns (notes, config, files): with dry set nothing is touched and the adopted config and
    record come back for the caller to use in memory; otherwise they are on disk and come back None.
    """
    old_config_path = os.path.join(top, LEGACY_CONFIG)
    if not os.path.exists(old_config_path) or os.path.exists(os.path.join(top, CONFIG)):
        return [], None, None
    try:
        config = load_json(old_config_path) or {}
    except ValueError as e:
        raise SystemExit(f"ops_init: {LEGACY_CONFIG} is not valid JSON ({e}); fix it and run again")
    notes = [("adopted", CONFIG, f"from {LEGACY_CONFIG}")]
    old_tools, new_tools = os.path.join(top, LEGACY_TOOLS), os.path.join(top, DEFAULT_TOOLS)
    moved = str(config.get("toolsDir", LEGACY_TOOLS)).strip("/") == LEGACY_TOOLS and not os.path.exists(new_tools)
    if moved:
        config["toolsDir"] = DEFAULT_TOOLS
        if os.path.isdir(old_tools):
            notes.append(("adopted", DEFAULT_TOOLS + "/", f"moved from {LEGACY_TOOLS}/"))
    files = {}
    for rel, digest in ((load_json(os.path.join(top, LEGACY_MANIFEST)) or {}).get("files") or {}).items():
        if rel == LEGACY_BLOCK_KEY:
            rel = BLOCK_KEY
        elif moved and rel.startswith(LEGACY_TOOLS + "/"):
            rel = DEFAULT_TOOLS + rel[len(LEGACY_TOOLS):]
        files[rel] = digest
    claude_path = os.path.join(top, "CLAUDE.md")
    claude = read(claude_path)
    if claude is not None and LEGACY_BEGIN.search(claude) and LEGACY_END in claude:
        claude = LEGACY_BEGIN.sub(lambda _: BEGIN, claude, count=1).replace(LEGACY_END, END, 1)
        notes.append(("adopted", "CLAUDE.md", "section markers renamed"))
    else:
        claude = None
    if dry:
        notes.append(("adopted", "(dry run)", "a real run moves these first; until then the lines below show the tools and CLAUDE.md as new"))
        return notes, config, files
    if moved and os.path.isdir(old_tools):
        os.makedirs(os.path.dirname(new_tools), exist_ok=True)
        os.rename(old_tools, new_tools)
    for rel, text in ((CONFIG, dump_json(config)), (MANIFEST, dump_json({"kit": "foreman", "files": dict(sorted(files.items()))})),
                      ("CLAUDE.md", claude)):
        if text is not None:
            with open(os.path.join(top, rel), "w", encoding="utf-8") as f:
                f.write(text)
    os.remove(old_config_path)
    if os.path.exists(os.path.join(top, LEGACY_MANIFEST)):
        os.remove(os.path.join(top, LEGACY_MANIFEST))
    return notes, None, None


class Run:
    def __init__(self, top, main, dry, force):
        self.top = top
        self.main = main
        self.dry = dry
        self.force = {os.path.normpath(p) for p in force}
        self.results = []  # (action, path, note)
        manifest = load_json(os.path.join(top, MANIFEST)) or {}
        self.recorded = dict(manifest.get("files", {}))
        self.new_recorded = {}

    def note(self, action, path, note=""):
        self.results.append((action, path, note))

    def write(self, path, text, mode=None):
        if self.dry:
            return
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        if mode is not None:
            os.chmod(path, mode)

    def ensure_mode(self, path, mode):
        if mode is not None and not self.dry and os.path.exists(path) and (os.stat(path).st_mode & 0o777) != mode:
            os.chmod(path, mode)

    def pending(self, rel, text):
        self.write(os.path.join(self.main, "tmp", "ops", "init-pending", rel), text)

    def managed(self, rel, text, mode=None):
        """A file the init owns until someone edits it."""
        path = os.path.join(self.top, rel)
        current = read(path)
        if current == text:
            self.new_recorded[rel] = sha(text)
            self.ensure_mode(path, mode)
            self.note("unchanged", rel)
        elif current is None:
            self.write(path, text, mode)
            self.new_recorded[rel] = sha(text)
            self.note("created", rel)
        elif self.recorded.get(rel) == sha(current) or os.path.normpath(rel) in self.force:
            self.write(path, text, mode)
            self.new_recorded[rel] = sha(text)
            self.note("updated", rel, "forced" if self.recorded.get(rel) != sha(current) else "")
        else:
            if rel in self.recorded:
                self.new_recorded[rel] = self.recorded[rel]
            self.pending(rel, text)
            self.note("kept", rel, f"edited here; the kit's version is in tmp/ops/init-pending/{rel}")

    def claude_md(self, block):
        rel = "CLAUDE.md"
        path = os.path.join(self.top, rel)
        current = read(path)
        wrapped = f"{BEGIN}\n{block.rstrip()}\n{END}\n"
        if current is None:
            self.write(path, f"# {os.path.basename(self.top)}\n\n{wrapped}")
            self.new_recorded[BLOCK_KEY] = sha(block.rstrip())
            self.note("created", rel)
            return
        start, end = current.find(BEGIN), current.find(END)
        if start < 0 or end < start:
            sep = "" if current.endswith("\n\n") else ("\n" if current.endswith("\n") else "\n\n")
            self.write(path, f"{current}{sep}{wrapped}")
            self.new_recorded[BLOCK_KEY] = sha(block.rstrip())
            self.note("updated", rel, "foreman section added")
            return
        inner = current[start + len(BEGIN):end].strip("\n")
        if inner == block.rstrip():
            self.new_recorded[BLOCK_KEY] = sha(inner)
            self.note("unchanged", rel)
        elif self.recorded.get(BLOCK_KEY) == sha(inner) or rel in self.force:
            self.write(path, current[:start] + wrapped.rstrip("\n") + current[end + len(END):])
            self.new_recorded[BLOCK_KEY] = sha(block.rstrip())
            self.note("updated", rel, "foreman section")
        else:
            if BLOCK_KEY in self.recorded:
                self.new_recorded[BLOCK_KEY] = self.recorded[BLOCK_KEY]
            self.pending("CLAUDE.md.foreman-section.md", block)
            self.note("kept", rel, "foreman section edited here; the kit's version is in tmp/ops/init-pending/CLAUDE.md.foreman-section.md")

    def once(self, root, rel, text):
        """State that belongs to the lead: written only when missing."""
        path = os.path.join(root, rel)
        if os.path.exists(path):
            self.note("unchanged", rel)
            return
        self.write(path, text)
        self.note("created", rel)

    def folder(self, root, rel):
        path = os.path.join(root, rel)
        if os.path.isdir(path):
            self.note("unchanged", rel + "/")
            return
        if not self.dry:
            os.makedirs(path, exist_ok=True)
        self.note("created", rel + "/")


def render(text, values, is_json=False):
    def sub(m):
        key = m.group(1)
        if key not in values:
            raise SystemExit(f"ops_init: template placeholder {key} has no value")
        value = str(values[key])
        return json.dumps(value)[1:-1] if is_json else value
    return re.sub(r"\{\{([A-Z_]+)\}\}", sub, text)


def rule(name, values):
    return render(template(f"rules/{name}.md"), values).rstrip("\n")


def template(rel):
    with open(os.path.join(TEMPLATES, rel), encoding="utf-8") as f:
        return f.read()


def check_text(config):
    steps = config.get("fullCheck")
    if isinstance(steps, list) and steps:
        return ", then ".join(
            f"`{s.get('command')}`" + (f" under the `{s['lock']}` lock" if s.get("lock") else "") for s in steps if isinstance(s, dict)
        )
    if config.get("checkCommand"):
        return f"`{config['checkCommand']}`"
    return "not configured yet: set `checkCommand` in `.claude/foreman.json`"


def lanes_text(config):
    lanes = [lane for lane in config.get("lanes") or [] if isinstance(lane, dict) and lane.get("id")]
    if not lanes:
        return "No lanes are configured: one queue, the agent cap above is the only limit."
    out = []
    for lane in lanes:
        owns = ", ".join(f"`{o}`" for o in lane.get("owns") or [])
        out.append(f"`{lane['id']}` (cap {lane.get('cap', 1)}{'; owns ' + owns if owns else ''})")
    return "Lanes: " + ", ".join(out) + "."


# Does the PR's head equal the commit the full check named? The FULLCHECK line prints an abbreviated sha
# and `headRefOid` is all 40 characters, so comparing the two strings never matches. `git rev-parse`
# expands the short one, whatever its length. The merge skill carries the same command; a test runs the
# rendered one against a stand-in `gh`.
PR_HEAD_CHECK = '[ "$(gh pr view <n> --json headRefOid --jq .headRefOid)" = "$(git rev-parse <sha>)" ]'

# Four lines start `FULLCHECK: all green at <sha>`, and one vouches for that commit: the clean one.
# The other three ("+ uncommitted changes", ", but HEAD is now <sha>", ", but the working tree changed
# during the run") covered something other than the commit, and a prefix match accepts them. The texts
# that act on the line run this command on the log's last line instead. check_speed_test.sh runs the
# rendered command against the real output of every form.
CLEAN_GREEN = r"tail -n 1 <log> | grep -Eq '^FULLCHECK: all green at [0-9a-f]+ \([0-9]+ of [0-9]+ steps cached\)$'"
OTHER_GREENS = ("the other lines that start `FULLCHECK: all green at` are not clean: `+ uncommitted changes`, "
                "`, but HEAD is now <sha>` and `, but the working tree changed during the run` each covered something other than that commit")


# May the PR branch be force-deleted? Exit status 0 only when PR <n> is MERGED (with a `mergedAt`) and
# the branch's local tip IS the head the PR merged. A branch reused for a newer PR, or committed to
# after the merge, has moved past that head: `-D` would delete work that may exist nowhere else (with
# delete_branch_on_merge on, the remote copy is gone too). The `[ -n "$tip" ]` guard is not
# decoration: a missing branch and a PR that is not merged would both print nothing, and two empty
# strings compare equal. Any failure (no gh, no network) also means keep. A test runs the rendered
# command against a stand-in `gh` that applies the `--jq` filter to canned PR JSON.
BRANCH_DELETE_CHECK = ('tip="$(git rev-parse --verify -q refs/heads/<branch>)"; [ -n "$tip" ] && '
                       '[ "$(gh pr view <n> --json state,mergedAt,headRefOid --jq '
                       "'select(.state == \"MERGED\" and .mergedAt != null) | .headRefOid')\" = \"$tip\" ]")


def branch_cleanup(method, main):
    """The "delete the branches" wording of the CLAUDE.md section, from `mergeMethod`. A squash or
    rebase merge puts new commits on the main branch, so the PR branch never becomes their ancestor
    and `git branch -d` always refuses. The branch is then deleted with `-D`, but only when
    BRANCH_DELETE_CHECK succeeds: decided on the PR's state and the branch tip, never on ancestry (a
    CLOSED PR's branch, or one that moved past the merged head, may hold the only copy of the work).
    The `worktree-<task>` branch `claude --bg -w` made keeps `-d`, so a refusal there means commits
    that are not on the main branch."""
    if method == "merge":
        return ("`git branch -d <branch>` for the merged branch and `git branch -d worktree-<task>` (the branch `-w` made). "
                f"If either `-d` refuses, that branch holds commits that are not on `{main}`: look at them "
                f"(`git log origin/{main}..<branch>`) before forcing.")
    return (f"the PR branch with `git branch -D <branch>`, only when `{BRANCH_DELETE_CHECK}` succeeds: PR `<n>` shows "
            "`state` `MERGED` and a `mergedAt` that is not null, and the branch's local tip is the head that PR merged "
            "(`headRefOid`). A missing branch, a PR that is not merged, and a branch that moved past the merged head (reused "
            "for a newer PR, or committed to after the merge) all fail it: keep the branch and look at "
            f"`git log origin/{main}..<branch>` first, it may hold the only copy of that work. Run it right after the merge, "
            "before the branch can be reused, and in any later clean-up pass too. "
            f"(A {method} merge puts new commits on `{main}`, so the branch is never their ancestor and `-d` always refuses; "
            "never decide on ancestry, and keep the branch of a `CLOSED` PR.) The `worktree-<task>` branch `-w` made, when it "
            f"is not the PR branch, keeps `git branch -d`: if that refuses, it holds commits that are not on `{main}`, so "
            f"look at them (`git log origin/{main}..worktree-<task>`) before forcing.")


def merge_values(by, method):
    """The merge wording for the agent definitions and the CLAUDE.md section, from `mergeBy` and
    `mergeMethod`. With the lead merging (a review bot gates merges, say) agents stop at "PR ready";
    keeping that a setting leaves the agent files the kit's, so they still take kit updates."""
    cmd = f"gh pr merge <n> --{method}"
    if by == "agent":
        return {
            "PR_HEAD_CHECK": PR_HEAD_CHECK,
            "CLEAN_GREEN": CLEAN_GREEN,
            "OTHER_GREENS": OTHER_GREENS,
            "MERGE_CMD": cmd,
            "MERGE_EVENT": "merge",
            "MERGE_OWNER": "agents merge their own PRs, and",
            "MERGE_GATE": "every merge",
            "MERGE_ON_GREEN": f"Merge only on a clean green: the log's last line passes `{CLEAN_GREEN}` ({OTHER_GREENS}), "
                              "`<sha>` in it is your branch head (`[ \"$(git rev-parse <sha>)\" = \"$(git rev-parse HEAD)\" ]` succeeds; if not, you "
                              "committed after the check: rerun it), and `git merge-base --is-ancestor origin/main <sha>` holds, "
                              f"run right after `git fetch origin` (`{cmd}`; never force-push main).",
            "MERGE_LINE": "one line after each merge",
            "CHECKER_ROLE": "merging when green",
            "CHECKER_ON_GREEN": "merge its PR",
            "CHECKER_JOB": "check and merge a PR",
            "CHECKER_STEP": f"`git push`, `{cmd}`, confirm with `gh pr view <n> --json state`.",
            "CHECKER_RESULT": "merged or not",
        }
    return {
        "PR_HEAD_CHECK": PR_HEAD_CHECK,
        "CLEAN_GREEN": CLEAN_GREEN,
        "OTHER_GREENS": OTHER_GREENS,
        "MERGE_CMD": cmd,
        "MERGE_EVENT": "PR ready",
        "MERGE_OWNER": "the lead merges (an agent reports its PR ready and never merges it), and",
        "MERGE_GATE": "reporting a PR ready",
        "MERGE_ON_GREEN": f"Report the PR ready only on a clean green: the log's last line passes `{CLEAN_GREEN}` ({OTHER_GREENS}), "
                          "`<sha>` in it is your branch head (`[ \"$(git rev-parse <sha>)\" = \"$(git rev-parse HEAD)\" ]` succeeds; if not, you "
                          f"committed after the check: rerun it), pushed (the PR's head is `<sha>`: `{PR_HEAD_CHECK}` succeeds), and "
                          "`git merge-base --is-ancestor origin/main <sha>` holds, run right after `git fetch origin`. Never merge it yourself: "
                          "the lead merges. Never force-push main.",
        "MERGE_LINE": "one line when a PR is ready for the lead to merge",
        "CHECKER_ROLE": "reporting the PR ready when green",
        "CHECKER_ON_GREEN": "report its PR ready to the lead",
        "CHECKER_JOB": "check a PR for the lead to merge",
        "CHECKER_STEP": f"`git push`, then confirm the PR's head is `<sha>` with `{PR_HEAD_CHECK}` (`<sha>` is abbreviated "
                        "and `headRefOid` is all 40 characters, so the test expands `<sha>`: never compare the two strings). "
                        "If it fails, the PR's head is not the commit that was checked: report that instead of ready. "
                        "Never merge: the lead does.",
        "CHECKER_RESULT": "ready or not",
    }


def parse_pr_gate(text):
    """`10:5` -> (10, 5), `10` -> (10, 10). The open-PR gate closes at the limit and opens again
    only below the resume mark (lead_status.pr_gate_settings reads the same keys)."""
    m = re.match(r"^\s*(\d+)\s*(?::\s*(\d+))?\s*$", text or "")
    if not m or int(m.group(1)) <= 0:
        raise SystemExit(f"ops_init: --pr-gate {text!r} must be LIMIT or LIMIT:RESUME, positive integers")
    limit = int(m.group(1))
    resume = int(m.group(2)) if m.group(2) else limit
    if resume <= 0 or resume > limit:
        raise SystemExit(f"ops_init: --pr-gate resume {resume} must be between 1 and the limit {limit}")
    return limit, resume


PR_SIZE_DEFAULT = (400, 15)


def parse_pr_size(text):
    """`400:15` -> (400, 15): the guideline for one PR, in changed lines and authored files."""
    m = re.match(r"^\s*(\d+)\s*:\s*(\d+)\s*$", text or "")
    if not m or int(m.group(1)) <= 0 or int(m.group(2)) <= 0:
        raise SystemExit(f"ops_init: --pr-size {text!r} must be LINES:FILES (positive integers) or "
                         f"'default'; the rule follows `reviewBot` and cannot be switched off on its own")
    return int(m.group(1)), int(m.group(2))


def pr_size_settings(config):
    """(lines, files) from `prSize`, the defaults for an absent or malformed value."""
    size = config.get("prSize")
    if isinstance(size, dict):
        lines, files = size.get("lines"), size.get("files")
        if all(isinstance(v, int) and not isinstance(v, bool) and v > 0 for v in (lines, files)):
            return lines, files
    return PR_SIZE_DEFAULT


def optional_values(config):
    """The CLAUDE.md rules and agent-file sentences of the optional settings (`tracker`, `reviewBot`,
    `openPrLimit`). An empty rule drops its line from the section; an empty sentence leaves the agent
    file as it is without the setting, so a repo that sets none of them gets the text it had before."""
    tracker = str(config.get("tracker") or "").strip()
    bot = str(config.get("reviewBot") or "").strip()
    gate = config.get("openPrLimit")
    out = {"TRACKER": tracker, "REVIEW_BOT": bot, "TRACKER_AGENT": "", "REVIEW_AGENT": "",
           "TRACKER_RULE": "", "REVIEW_RULE": "", "PR_SIZE_RULE": "", "PR_GATE_RULE": "", "PR_LIMIT": "",
           "PR_RESUME": "", "PR_LINES": "", "PR_FILES": ""}
    if tracker:
        out["TRACKER_RULE"] = "tracker"
        out["TRACKER_AGENT"] = (" Each commit, the PR title and the PR body carry the tracker key your brief gives you "
                                f"(`{tracker}`), never a key seen anywhere else.")
    if bot:
        out["REVIEW_RULE"] = "review-bot"
        out["REVIEW_AGENT"] = (f" PRs here are reviewed by {bot} and the lead spends its reviews: open the PR as a draft "
                               f"when {bot} reviews a PR as it leaves draft, and never post {bot} commands yourself.")
    else:
        # Exactly one of the two PR-size rules: `review-bot` batches for a rate-limited bot, `pr-size` splits.
        out.update(PR_SIZE_RULE="pr-size", PR_LINES=pr_size_settings(config)[0], PR_FILES=pr_size_settings(config)[1])
    if isinstance(gate, int) and not isinstance(gate, bool) and gate > 0:
        resume = config.get("openPrResume")
        resume = resume if isinstance(resume, int) and not isinstance(resume, bool) and 0 < resume <= gate else gate
        out.update(PR_GATE_RULE="pr-gate", PR_LIMIT=gate, PR_RESUME=resume)
    return out


def permissions(tools, agents_merge=True):
    return [
        "Bash(claude --bg:*)",
        "Bash(claude agents:*)",
        "Bash(claude logs:*)",
        "Bash(claude stop:*)",
        "Bash(claude rm:*)",
        "SendMessage",
        "Bash(git fetch:*)",
        "Bash(git pull:*)",
        "Bash(git push:*)",
        "Bash(git switch:*)",
        "Bash(git checkout:*)",
        "Bash(git branch:*)",
        "Bash(git merge:*)",
        "Bash(git worktree:*)",
        "Bash(gh pr create:*)",
        # Only where agents merge (mergeBy "agent"); a lead that merges is asked each time.
        *(["Bash(gh pr merge:*)"] if agents_merge else []),
        "Bash(gh pr view:*)",
        "Bash(gh pr list:*)",
        f"Bash({tools}/queue.sh:*)",
        f"Bash({tools}/fullcheck.sh:*)",
        f"Bash({tools}/claude-agents.sh:*)",
        f"Bash({tools}/quiet.sh:*)",
        f"Bash({tools}/main_fullcheck.sh:*)",
        f"Bash(python3 {tools}/lead_status.py:*)",
        f"Bash(python3 {tools}/needs_lead.py:*)",
        f"Bash(python3 {tools}/usage_write.py:*)",
        f"Bash(python3 {tools}/usage_show.py:*)",
    ]


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--repo", default=".")
    p.add_argument("--owner")
    p.add_argument("--lead")
    p.add_argument("--slug")
    p.add_argument("--project")
    p.add_argument("--cap", type=int)
    p.add_argument("--check")
    p.add_argument("--locks")
    p.add_argument("--lanes")
    p.add_argument("--agents-account", action=argparse.BooleanOptionalAction)
    p.add_argument("--main-branch")
    p.add_argument("--main-check", action=argparse.BooleanOptionalAction)
    p.add_argument("--usage", action=argparse.BooleanOptionalAction)
    p.add_argument("--compact-window", type=int)
    p.add_argument("--merge-by", choices=MERGE_BY)
    p.add_argument("--merge-method", choices=MERGE_METHODS)
    p.add_argument("--pr-gate")
    p.add_argument("--pr-size")
    p.add_argument("--tracker")
    p.add_argument("--review-bot")
    p.add_argument("--designer", action=argparse.BooleanOptionalAction)
    p.add_argument("--tools-dir")
    p.add_argument("--force", action="append", default=[])
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--json", action="store_true")
    a = p.parse_args(argv)

    top = git(os.path.abspath(a.repo), "rev-parse", "--show-toplevel")
    if top is None:
        raise SystemExit(f"ops_init: {a.repo} is not inside a git checkout")
    common = git(top, "rev-parse", "--path-format=absolute", "--git-common-dir")
    main_root = os.path.dirname(common) if common and os.path.basename(common) == ".git" else top
    adopted, adopted_config, adopted_files = adopt_legacy(top, a.dry_run)
    run = Run(top, main_root, a.dry_run, a.force)
    run.results.extend(adopted)
    if adopted_files is not None:
        run.recorded = dict(adopted_files)

    # 1. The settings: created once, then only the keys given as flags change.
    config_path = os.path.join(top, CONFIG)
    try:
        existing = adopted_config if adopted_config is not None else load_json(config_path)
    except ValueError as e:
        raise SystemExit(f"ops_init: {CONFIG} is not valid JSON ({e}); fix it and run again")
    config = dict(existing or {})
    base = re.sub(r"[^a-z0-9-]+", "-", os.path.basename(top).lower()).strip("-") or "project"
    user = (git(top, "config", "user.name") or "").split(" ")[0]
    slug = a.slug or config.get("slug") or base
    defaults = {
        "project": os.path.basename(top),
        "owner": user or "the owner",
        "slug": slug,
        "lead": f"{slug}-lead",
        "agentCap": 4,
        "toolsDir": "tools/foreman",
        "locksDir": "tmp/agent-locks",
        "locks": [{"name": "check", "timeoutMin": 120}],
        "checkCommand": detect_check(top),
        "heartbeatName": f"{slug}-heartbeat",
        "agentsAccount": False,
        "claude": "claude",
        "lanes": [],
        "mainBranch": main_branch(top),
        "mainCheck": True,
        "usage": False,
        "autoCompactWindow": COMPACT_WINDOW,
        "mergeBy": "agent",
        "mergeMethod": "merge",
        "wakeOn": [dict(LEAD_JOBS_WAKE)],
        "tracker": None,
        "reviewBot": None,
        "designer": False,
        "previews": ["tmp/previews"],
        "action": None,
        "decisionLog": None,
        "reviewNotesDir": None,
        "autoOpen": True,
    }
    for key, value in defaults.items():
        config.setdefault(key, value)
    flags = {
        "owner": a.owner, "lead": a.lead, "slug": a.slug, "project": a.project, "agentCap": a.cap,
        "checkCommand": a.check, "toolsDir": a.tools_dir.rstrip("/") if a.tools_dir else None,
        "locks": parse_locks(a.locks) if a.locks else None,
        "lanes": parse_lanes(a.lanes) if a.lanes is not None else None,
        "agentsAccount": a.agents_account, "mainBranch": a.main_branch, "mainCheck": a.main_check,
        "usage": a.usage, "autoCompactWindow": a.compact_window,
        "mergeBy": a.merge_by, "mergeMethod": a.merge_method, "designer": a.designer,
    }
    for key, value in flags.items():
        if value is not None:
            config[key] = value
    # Text settings: an empty value switches the setting off (`--tracker ""`).
    for key, value in (("tracker", a.tracker), ("reviewBot", a.review_bot)):
        if value is not None:
            config[key] = value.strip() or None
    if a.pr_gate is not None:
        if a.pr_gate.strip() in ("", "0", "off"):
            config.pop("openPrLimit", None)
            config.pop("openPrResume", None)
        else:
            config["openPrLimit"], config["openPrResume"] = parse_pr_gate(a.pr_gate)
    if a.pr_size is not None:
        if a.pr_size.strip() in ("", "default"):
            config.pop("prSize", None)
        else:
            config["prSize"] = dict(zip(("lines", "files"), parse_pr_size(a.pr_size)))
    if not SLUG.match(str(config["slug"])):
        raise SystemExit(f"ops_init: slug {config['slug']!r} must be lowercase letters, digits and dashes")
    for key, allowed in (("mergeBy", MERGE_BY), ("mergeMethod", MERGE_METHODS)):
        if config[key] not in allowed:
            raise SystemExit(f"ops_init: {key} {config[key]!r} in {CONFIG} must be one of {', '.join(allowed)}")
    tools = str(config["toolsDir"]).strip("/")
    if os.path.isabs(tools) or ".." in tools.split("/"):
        raise SystemExit("ops_init: toolsDir must be a path inside the repo")
    config_text = dump_json(config)
    if existing is None:
        run.write(config_path, config_text)
        run.note("created", CONFIG)
    elif config != existing:
        run.write(config_path, config_text)
        run.note("updated", CONFIG, "keys from the flags")
    else:
        run.note("unchanged", CONFIG)

    lock_list = [lk if isinstance(lk, dict) else {"name": lk} for lk in config.get("locks") or []]
    values = {
        "OWNER": config["owner"],
        "LEAD": config["lead"],
        "SLUG": config["slug"],
        "PROJECT": config["project"],
        "TOOLS": tools,
        "HEARTBEAT": config["heartbeatName"],
        "CHECK": check_text(config),
        "LOCKS": ", ".join(f"`{lk.get('name')}`" for lk in lock_list) or "none",
        "CAP": int(config["agentCap"]),
        "CLAUDE": f"{tools}/claude-agents.sh" if config.get("agentsAccount") else str(config.get("claude") or "claude"),
        "HEARTBEAT_ACCOUNT": " on the agents' account, so the main account's usage limit cannot stop the check-ins" if config.get("agentsAccount") else "",
        "LANES": lanes_text(config),
        "NOW": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "PREVIEW_DIR": next((p for p in config.get("previews") or [] if isinstance(p, str) and p), "tmp/previews"),
        **merge_values(config["mergeBy"], config["mergeMethod"]),
        **optional_values(config),
    }
    values["DESIGNER_TIER"] = (f"; `{config['slug']}-designer` (Opus) for design questions: information architecture, mockups and "
                               f"design documents for {config['owner']} to approve, never app code" if config.get("designer") else "")

    window = int(config.get("autoCompactWindow") or 0)
    has_check = bool(config.get("fullCheck") or config.get("checkCommand"))
    values["MAINBRANCH"] = config["mainBranch"]
    values["BRANCH_CLEANUP"] = branch_cleanup(config["mergeMethod"], config["mainBranch"])
    values["COMPACT"] = f"{window // 1000}k tokens" if window > 0 else "off in this repo: the default window applies"
    values["ACCOUNTS_RULE"] = rule("accounts", values) if config.get("agentsAccount") else ""
    values["LANES_RULE"] = rule("lanes", values) if lanes_text(config).startswith("Lanes:") else rule("tracks", values)
    values["USAGE_RULE"] = rule("usage", values) if config.get("usage") else ""
    for key in ("TRACKER_RULE", "REVIEW_RULE", "PR_SIZE_RULE", "PR_GATE_RULE"):
        values[key] = rule(values[key], values) if values[key] else ""
    values["MAINCHECK"] = (
        f"`{tools}/main_fullcheck.sh` is the safety net: a forced check of `origin/{config['mainBranch']}` in its own detached worktree "
        "(`.claude/worktrees/main-check`) whose greens seed the cache; the heartbeat starts it when the branch moved and the queue is empty, "
        "and the lead runs it before a release."
        if config.get("mainCheck", True) and has_check else ""
    )

    # 2. Files the init owns until someone edits them.
    # The designer is written only while `designer` is on. Switching it off leaves the file (it may be
    # edited, and the init never deletes one); the CLAUDE.md section stops naming it.
    for tier in TIERS + ([DESIGNER] if config.get("designer") else []):
        run.managed(f".claude/agents/{config['slug']}-{tier}.md", render(template(f"agents/{tier}.md"), values))
    for name in TOOLS:
        mode = 0o755 if name.endswith((".sh", ".py")) else None
        text = template(f"tools/{name}")
        if name.endswith(".md"):
            text = render(text, values)
        run.managed(f"{tools}/{name}", text, mode)
    section = template("claude-section.md")
    for key in ("ACCOUNTS_RULE", "USAGE_RULE", "TRACKER_RULE", "REVIEW_RULE", "PR_SIZE_RULE", "PR_GATE_RULE"):
        if not values[key]:
            section = section.replace("{{%s}}\n" % key, "")
    run.claude_md(re.sub(r"[ \t]+\n", "\n", render(section, values)))

    # 3. The lead's state, in the main checkout: only when missing.
    run.once(main_root, "tmp/ops/status.json", render(template("state/status.json"), values, is_json=True))
    run.once(main_root, "tmp/ops/backlog.json", render(template("state/backlog.json"), values, is_json=True))
    run.once(main_root, "tmp/ops/lead-notes.md", render(template("state/lead-notes.md"), values))
    run.folder(main_root, "tmp/ops/briefs")
    run.folder(main_root, "tmp/ops/reports")

    # 4. .gitignore: the state and the locks stay out of git.
    # tmp/logs holds quiet.sh and main_fullcheck.sh logs; an untracked file there would make the main
    # checkout dirty and turn the suite cache off. tmp/previews is where an agent saves previews in its
    # own worktree: untracked, they would make its full check say "+ uncommitted changes" and skip the cache.
    probes = (("/tmp/ops/", "tmp/ops/status.json"), ("/tmp/agent-locks/", "tmp/agent-locks/x"), ("/tmp/logs/", "tmp/logs/x"),
              ("/tmp/previews/", "tmp/previews/x"),
              ("/.claude/settings.local.json", ".claude/settings.local.json"), ("/.claude/worktrees/", ".claude/worktrees/x/y"))
    wanted = [line for line, probe in probes
              if subprocess.run(["git", "-C", top, "check-ignore", "-q", "--no-index", probe], check=False).returncode != 0]
    ignore_path = os.path.join(top, ".gitignore")
    if wanted:
        current = read(ignore_path) or ""
        sep = "" if current == "" or current.endswith("\n") else "\n"
        run.write(ignore_path, current + sep + "# Foreman: the lead's state, the queue locks and the agents' worktrees\n" + "\n".join(wanted) + "\n")
        run.note("updated" if current else "created", ".gitignore", ", ".join(wanted))
    else:
        run.note("unchanged", ".gitignore")

    # 5. Permissions for background agents and the queue (added, never removed; hooks untouched).
    settings_rel = ".claude/settings.local.json"
    settings_path = os.path.join(main_root, settings_rel)
    try:
        settings = load_json(settings_path)
    except ValueError:
        settings = False
    if settings is False or (settings is not None and not isinstance(settings, dict)):
        run.note("kept", settings_rel, "not valid JSON; add the permission entries by hand (README)")
    else:
        settings = settings or {}
        perms = settings.setdefault("permissions", {})
        allow = perms.setdefault("allow", [])
        missing = [entry for entry in permissions(tools, config["mergeBy"] == "agent") if entry not in allow]
        if missing:
            existed = os.path.exists(settings_path)
            allow.extend(missing)
            run.write(settings_path, dump_json(settings))
            run.note("updated" if existed else "created", settings_rel, f"{len(missing)} permission entries added")
        else:
            run.note("unchanged", settings_rel)

    # 5b. Project settings every session reads: the compaction window and, with usage on, the status line.
    # Only keys that are missing are added; a value someone set stays. The one removal: COMPACT_ENV when
    # it holds exactly the value an earlier kit wrote (the window as a string), and `env` with it when
    # that leaves it empty. A different value is someone's own and stays.
    project_rel = ".claude/settings.json"
    project_path = os.path.join(top, project_rel)
    try:
        project = load_json(project_path)
    except ValueError:
        project = False
    if project is False or (project is not None and not isinstance(project, dict)):
        run.note("kept", project_rel, "not valid JSON; add autoCompactWindow and statusLine by hand (README)")
    else:
        project = project or {}
        changes = []
        window = int(config.get("autoCompactWindow") or 0)
        if window > 0 and "autoCompactWindow" not in project:
            project["autoCompactWindow"] = window
            changes.append("autoCompactWindow")
        env = project.get("env")
        if window > 0 and isinstance(env, dict) and env.get(COMPACT_ENV) == str(window):
            del env[COMPACT_ENV]
            if not env:
                del project["env"]
            changes.append(f"removed env.{COMPACT_ENV}: it outranks --autocompact")
        if config.get("usage") and "statusLine" not in project:
            project["statusLine"] = {"type": "command", "command": f'python3 "$CLAUDE_PROJECT_DIR"/{tools}/statusline.py'}
            changes.append("statusLine")
        if changes:
            existed = os.path.exists(project_path)
            run.write(project_path, dump_json(project))
            run.note("updated" if existed else "created", project_rel, ", ".join(changes))
        else:
            run.note("unchanged", project_rel)

    # 6. The record of what the init wrote, for the next run.
    manifest = {"kit": "foreman", "files": dict(sorted(run.new_recorded.items()))}
    manifest_path = os.path.join(top, MANIFEST)
    if load_json(manifest_path) != manifest:
        existed = os.path.exists(manifest_path)
        run.write(manifest_path, dump_json(manifest))
        run.note("updated" if existed else "created", MANIFEST)
    else:
        run.note("unchanged", MANIFEST)

    counts = {}
    for action, _, _ in run.results:
        counts[action] = counts.get(action, 0) + 1
    summary = ", ".join(f"{counts.get(k, 0)} {k}" for k in ("created", "updated", "unchanged", "kept"))
    if a.json:
        print(json.dumps({
            "repo": top, "main": main_root, "dryRun": a.dry_run, "config": config,
            "results": [{"action": x, "path": y, "note": z} for x, y, z in run.results], "summary": summary,
        }, indent=2))
    else:
        for action, path, note in run.results:
            if action != "unchanged":
                print(f"{action:9} {path}{f'  ({note})' if note else ''}")
        if not config.get("checkCommand") and not config.get("fullCheck"):
            print("note      no check command found: set checkCommand (or fullCheck) in .claude/foreman.json")
        print(f"INIT{' (dry run)' if a.dry_run else ''}: {summary}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
