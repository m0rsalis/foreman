# Foreman

A way of working with Claude Code where one **lead** session plans, delegates and merges while **background agents** build, each in its own worktree, on the model the job needs. The kit packages it for any git repo: the rules Claude follows, the agent definitions, a shared queue so agents never fight over one machine resource, a backlog the lead picks from, routines as skills, and the **Ops panel** that shows all of it beside the conversation.

It came out of a long project run this way (about twenty merged PRs a day with up to four agents in parallel) and is written to be applied to any other repo or handed to someone else.

## What you get

| Part | What it does |
|---|---|
| **Ops panel** (`/ops`) | A pane in Claude Code that answers, top to bottom: is the machinery alive (heartbeat, check queue, main check, GitHub, PR gate), what waits for the owner, what each agent is doing (running, idle, waiting, stalled, dead), where each open PR stands (one stage per PR: Merge, Fix, Check, Conflict, Review, Queue, Held, Open, Draft), what is next in the backlog, and whether anything underneath is broken. Details (locks, check history, usage, previews, an optional action button) fold away. See [The Ops panel](#the-ops-panel). |
| **`/foreman:init`** | Sets a repo up: the CLAUDE.md rules, three agent tiers in `.claude/agents/`, the queue and check scripts, the lead's state files in `tmp/ops/`, `.gitignore` entries and the permission entries background agents need. Idempotent; never overwrites a file you edited without asking. |
| **Lead routines** (skills) | `/foreman:restore`, `/foreman:checkpoint`, `/foreman:check-in`, `/foreman:brief`, `/foreman:start-agent`, `/foreman:revive`, `/foreman:merge`. The lead follows them without being told. |
| **Queue** (`tools/foreman/queue.sh <lock> <cmd>`) | FIFO locks shared by every session and worktree for anything there is one of (a test database, a simulator, the full check). Time limits that kill the whole job, stale locks that clear themselves, no overlap even when two waiters race. |
| **Full check** (`tools/foreman/fullcheck.sh`) | Your check command(s) through the queue, one final `FULLCHECK:` line, a history line for the panel. Agents merge only on green. |
| **Heartbeat** | A tiny Haiku background session that runs `needs_lead.py` every 30 minutes and messages the lead only for what it must act on (an agent that stopped without filing a report, a stall, a free slot, too few ready briefs, a usage threshold, a red main check, a new line in a log named in `wakeOn`), so agents stopped by a usage limit are revived and free slots are filled while you are away, and a quiet hour costs the lead nothing. |
| **Suite cache** | A `fullCheck` step with a `cache` entry is skipped when its inputs did not change since a green run, so a docs-only PR does not rerun the test suite. `main_fullcheck.sh` checks `origin/main` forced, in its own worktree. |
| **Lanes** (optional) | Parallel areas with their own agent cap and owned paths; the panel and `lead_status.py` show each against its cap and warn when too few briefs are ready. |
| **Open-PR gate, review bot, tracker, designer** (optional) | No new work at N open PRs until the count drops below M; rules that batch work into bigger PRs when a rate-limited review bot reviews them; one tracker item per agent session; a fourth agent tier for mockups and design documents. |
| **Second account and usage** (optional) | Background agents on a second Claude account (`claude-agents.sh`) so their usage limit is not the lead's; a status line records each account's limits and the panel shows them as gauges. |
| **`quiet.sh`** | Runs a long command with its output in a log and prints only the failing lines and the tail. |

### Why it works

- **Background sessions** (`claude --bg`) survive the lead's context clears and run in their own worktrees, so a clear or a crash of the lead loses nothing.
- **The record is files, not the conversation**: `tmp/ops/status.json`, `backlog.json`, `lead-notes.md`, briefs and reports. Any fresh lead session restores from them in a minute.
- **Model per difficulty**: Opus for the hard parts (and a brief that picks it says why), Sonnet for well-specified work, Haiku for checking, merging and waiting. Cheaper and faster than one model for everything.
- **The lead is woken and speaks only when it matters**: the heartbeat wakes it for what it must act on, it messages the owner for three things (a delivered increment, a decision, a problem), and its own background jobs report through a log the heartbeat reads instead of a monitor.
- **One queue for shared resources** and a **merge order**: parallel agents stop starving each other.

## Requirements

- **Claude Code 2.1.287 or newer** (`claude --version`; `claude update`). The panel is a Claude Code mod (function hooks); background sessions need `claude --bg`. The desktop app ships its own Claude Code; the panel shows in the right-hand pane of its Code tab, or beside the conversation in a terminal 144 columns or wider (fullscreen), otherwise above the prompt.
- **The CLI signed in**: `claude auth login` (the desktop app's login does not cover the `claude` command the lead uses to start agents).
- **git**, **gh** (signed in, for PRs and the panel's PR list), **python3** (3.9+).
- **macOS** is what it runs on today (the panel uses BSD `stat` and `lsof`; the queue and init run anywhere with bash and Python).
- For the kit's own tests: Node 22.6 or newer, shellcheck.

## Install

The repository is public: `m0rsalis/foreman`.

In a shell, inside the repo you want to run this way:

```bash
cd ~/code/your-repo
claude plugin marketplace add m0rsalis/foreman --scope local
claude plugin install foreman@foreman --scope local
```

If the add fails with "Could not read from remote repository" or "unable to get password", git is fetching as another GitHub account (for example a global `credential.https://github.com.username`). Name the account in the URL so the stored credential for it is used: `claude plugin marketplace add https://<your-account>@github.com/m0rsalis/foreman.git --scope local` (`gh auth setup-git` stores one for the account `gh` is signed in as).

`--scope local` keeps it to this repo (entries in its gitignored `.claude/settings.local.json`); use `--scope user` to have it in every repo. Or, at the prompt of a session in the repo: `/plugin install foreman --marketplace m0rsalis/foreman`.

Then start a new session in the repo (or `/reload-plugins` in an open one) and run:

```
/foreman:init
```

It asks once for the owner's name, the lead session's name, the agent cap, the full-check command and the shared locks (with defaults it detects), and whether you want a second account for agents, lanes (with the paths each owns), the usage gauge and a forced check of main, writes the files, and tells you what it did. Then:

1. **Name the lead session** what you told the init (terminal: `claude --name <lead>`; desktop: rename the session). Agents reach the lead only by that name.
2. **Start the heartbeat** with the command in `tools/foreman/heartbeat.md` (the init offers to).
3. **Commit** the shared files on a branch if your team uses them: `.claude/foreman.json`, `.claude/foreman-files.json`, `.claude/agents/`, `tools/foreman/`, `CLAUDE.md`, `.gitignore`. The state in `tmp/` and `.claude/settings.local.json` stay on your machine.

`/ops` opens the panel; it also opens by itself when a session starts (`autoOpen`).

### What the init writes

| Where | What | On a rerun |
|---|---|---|
| `.claude/foreman.json` | Settings (below) | Only the keys you pass as flags change |
| `.claude/agents/<slug>-engineer.md`, `-implementer.md`, `-checker.md` (and `-designer.md` with `--designer`) | Opus, Sonnet, Haiku (and Opus) agent definitions, each with a `tools:` list | Updated if untouched, kept if you edited them |
| `tools/foreman/` | `queue.sh`, `queue_lock.py`, `queue_run.py`, `fullcheck.sh`, `suite_cache.py`, `steps_json.sh`, `main_fullcheck.sh`, `run_action.sh`, `lead_status.py`, `needs_lead.py`, `quiet.sh`, `claude-agents.sh`, `statusline.py`, `usage_write.py`, `usage_show.py`, `ops_config.py`, `heartbeat.md`, `README.md` | Same |
| `CLAUDE.md` | The rules, between `<!-- foreman:begin -->` and `<!-- foreman:end -->`; the rest of the file is yours | The section: same |
| `.claude/foreman-files.json` | What the init wrote last (how it knows what you edited) | Kept in step |
| `tmp/ops/` (main checkout) | `status.json`, `backlog.json`, `lead-notes.md`, `briefs/`, `reports/` | Never rewritten |
| `.gitignore` | `/tmp/ops/`, `/tmp/agent-locks/`, `/tmp/logs/`, `/tmp/previews/`, `/.claude/settings.local.json`, `/.claude/worktrees/` unless already ignored | Added once |
| `.claude/settings.json` | Only keys that are missing: `autoCompactWindow`, and with `--usage` the `statusLine` | Missing keys added; yours kept. An `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW` holding the value kits before 0.4.0 wrote is removed: it outranks `--autocompact` |
| `.claude/settings.local.json` (main checkout) | Permission entries: `claude --bg`, `claude agents/logs/stop/rm`, `SendMessage`, git fetch/pull/push/switch/checkout/branch/merge/worktree, `gh pr create/view/list`, `gh pr merge` when agents merge (`mergeBy`), the queue, check and status scripts | Missing entries added; nothing removed; hooks untouched |

A file you edited is never overwritten: the kit's new version goes to `tmp/ops/init-pending/<path>` and the init says so; the skill shows you the diff and asks. `--force <path>` takes the kit's version.

Note that the permission entries let agents push branches and merge PRs without asking each time. That is the point (agents merge their own PRs on a green full check), but read the list before you accept it. To merge by hand, or where a review bot gates merges, set `mergeBy` to `lead` (`--merge-by lead`): agents then stop at a green, pushed PR and report it ready, and the init no longer adds `Bash(gh pr merge:*)` (it never removes an entry, so drop one an earlier run added). `mergeMethod` (`--merge-method squash`) follows a ruleset that allows only squash or rebase.

## Settings: `.claude/foreman.json`

Shared (commit it). `tmp/ops/config.json`, if present, overrides any key on this machine only (for example `gh` or a `previews` folder outside the repo).

| Key | Default | Meaning |
|---|---|---|
| `owner` | your git first name | Whose decisions the lead waits for: "Waiting for <owner>" |
| `lead` | `<slug>-lead` | The lead session's name; agents and the heartbeat message it |
| `slug` | the folder name | Prefix of the agent definitions (`<slug>-engineer`) |
| `project` | the folder name | The project's name in the agent definitions |
| `agentCap` | 4 | Agent slots; `agentLimit` in `status.json` wins when the lead sets it (the owner changes it with the usage limits) |
| `checkCommand` | detected (`make check`, `npm test`, `cargo test`, `go test ./...`, pytest) | The full check, run under the `check` lock |
| `fullCheck` | none | Several steps instead: `[{"part": "unit", "lock": "check", "command": "make test"}, {"part": "e2e", "lock": "sim", "command": "make e2e"}]` (`lock: null` runs without the queue) |
| `locks` | `[{"name": "check", "timeoutMin": 120}]` | The shared locks and the minutes after which a job is killed |
| `toolsDir` | `tools/foreman` | Where the scripts live |
| `locksDir` | `tmp/agent-locks` | The lock folder in the main checkout (`OPS_AGENT_LOCKS` overrides) |
| `heartbeatName` | `<slug>-heartbeat` | The check-in session's name |
| `previews` | `["tmp/previews"]` | Folders whose three newest files the panel lists (only files newer than `panel.previewsHours`) |
| `action` | none | A panel button: `{"label": "Deploy staging", "command": "make deploy", "confirm": "Deploy main to staging?"}`; runs detached in the main checkout, state and log in `tmp/ops/action.*` |
| `decisionLog` | none | A Markdown file with a "Decision log" table; rows with status Proposed show as decisions waiting |
| `reviewNotesDir` | none | A folder with `review-notes-YYYY-MM-DD.md`; open items after the latest answers show as reviews waiting |
| `signoffKinds` | `decision, review, test, concept, action` | The order of the "Needs <owner>" list: items of these kinds first, in this order, then the rest as `status.json` lists them |
| `stallMinutes`, `refreshSeconds`, `autoOpen`, `gh` | 20, 5, true, `gh` | Panel behaviour |
| `fullCheck[].cache` | none (step always runs) | `{"exclude": [paths], "keep": [paths], "fingerprint": [commands]}`: paths whose changes cannot change the step's result, paths inside them that can, commands whose output is an input too |
| `checkCache` | none | `{"toolchain": [paths], "machine": [commands]}` added to every cached step's inputs (the tools folder, this config and `.gitignore` are always included) |
| `mainBranch`, `mainCheck` | detected from `origin/HEAD`, true | The branch the forced main check runs on; whether `needs_lead.py` watches it |
| `lanes` | none | `[{"id", "label", "cap", "owns": [paths], "minReady"}]`; `lanes` in `tmp/ops/backlog.json` wins. `minReady` defaults to 2 (0 for `flex`) |
| `agentsAccount`, `claude`, `accounts` | false, `claude`, none | Background agents on a second account (`tools/foreman/claude-agents.sh`); the `claude` command to use |
| `usage`, `autoCompactWindow` | false, 300000 | The usage gauges and their status line (with `usage` off the panel shows no usage chip and reads no usage file); the auto-compact window written to `.claude/settings.json` (a task that needs more gets `--autocompact <size>` on its launch command) |
| `wakeOn` | `[{"path": "tmp/logs/lead-jobs.log", "pattern": "^DONE \|^FAILED "}]` | Logs whose new matching lines wake the lead through the heartbeat (up to 3 lines per log per wake). The default is the lead's own job log: a lead background job ends by appending `DONE <job> <summary path>` or `FAILED ...` there |
| `openPrLimit`, `openPrResume` | none (no gate) | The open-PR gate (`--pr-gate 10:5`): at `openPrLimit` open PRs (drafts counted) the lead starts no new work, and starts again only below `openPrResume` |
| `prSize` | `{"lines": 400, "files": 15}` | The PR-size guideline (`--pr-size 400:15`), used only while `reviewBot` is unset: one backlog item, one branch, one PR, split by meaning; a bigger PR says why in its description; stacked PRs where the host allows them |
| `reviewBot` | none | The name of a rate-limited review bot (`--review-bot`), which replaces the `prSize` rule: the rules batch work into bigger PRs, and agents leave its commands to the lead |
| `reviewBotLogin` | guessed from `reviewBot` | The bot's GitHub login with its `[bot]` suffix, for the panel's review rounds. Guessed for CodeRabbit (`coderabbitai[bot]`) and Copilot (`copilot-pull-request-reviewer[bot]`); set it for any other bot. Without a login the panel shows no rounds and no Review or Fix-by-bot stages |
| `reviewQueue` | none | `{"path": "tmp/ops/review-queue.tsv", "log": "tmp/ops/review-queue.log"}`: the file of PRs waiting for the review bot, and the log of the job that feeds it (format below). Without it no PR is in the Queue or Held stage |
| `panel` | `{"backlog": "line", "previewsHours": 24, "prRows": 10}` | `backlog`: `line` shows one line, `list` starts the backlog expanded. `previewsHours`: older previews are not listed. `prRows`: PRs shown before "N more" |
| `tracker` | none | A tracker key pattern (`--tracker ABC-####`): one tracker item per agent session, created by the lead before the start, carried in every commit and the PR |
| `designer` | false | The fourth agent tier, `<slug>-designer` (`--designer`) |
| `mergeBy`, `mergeMethod` | `agent`, `merge` | Who merges a PR on a green full check: `agent` (each agent merges its own) or `lead` (agents report the PR ready; the lead merges). The method: `merge`, `squash` or `rebase` (`gh pr merge --<method>`) |

Rerun `/foreman:init` after changing `owner`, `lead`, `slug`, `locks`, `mergeBy`, `mergeMethod`, `previews`, `tracker`, `reviewBot`, `openPrLimit`, `prSize`, `designer` or the check, so the CLAUDE.md section and the agent files follow.

## The Ops panel

`/ops` opens it; it also opens when a session starts (`autoOpen`). It reads the repo's files and runs read-only commands (`git`, `ps`, `lsof`, `find`, and `gh api graphql`: one GraphQL call, about one rate-limit point; more pages only past 30 open PRs, at most five, and past 150 the header says `150+ open`); the only thing it starts is the configured action, and only after you press it. Sections, top to bottom:

| Section | Answers |
|---|---|
| Header | Which repo, and when the shown state was written (`drawn 14:02:11`, the time the read finished). Refresh reads everything again. |
| Health strip | Is the machinery alive? (The owner's priority from `status.json` follows on one line, cut; the whole text is first under Machinery Details.) `beat 6m`: age of `tmp/ops/heartbeat_state.json`, which `needs_lead.py` writes at every check (amber past 45 minutes or when missing). The check queue: who holds the `check` lock, for how long, `+n` waiting (nothing when free). The main check and its age. `GitHub 40s`: age of the PR answer (amber past 5 minutes or on an error, with the short error). Usage, only with `usage` on. `gate 7/8`, red with `closed` when the open-PR gate is shut. |
| Needs <owner> | What waits for the owner, one line per `status.json` sign-off item with its kind (cut to 16 characters) and age. The kind falls back to the item's `status`, then `state`. A date-only `since` (`2026-10-07`) counts local calendar days: `today`, `1d`, `5d`. "Nothing waiting." when empty. |
| Agents | A summary (running, idle, stalled, waiting, dead, free of the limit), then one line per live or dead agent: state and for how long, step, PR. Finished and parked agents fold into "N finished or parked". |
| Pull requests | Open PRs sorted by stage: the stage and title (cut to one line), then the facts, wrapped and never cut: draft or ready, the check at the PR's head, the review bot's rounds and open threads, the queue place (`r2 queued`, `r2 next`, `r1 held (ERR1)`). The first `panel.prRows` show; the rest fold. |
| Backlog | One line: open, ready (items with status `ready`; `1 ready, waits` when none of them can be picked yet), the next item that can be picked now. Show lists the open items grouped by status, or by lane. |
| Machinery | "all fine" or the first problem (a lock over its limit, a failed action, a reader error). Details: locks, check history per branch with its PR, usage, previews, the review queue, proposed decisions and review notes, the action button, reader errors. |

A source that is stale or unreadable says so in dim text on its section header (`status.json 3h old`, `no status.json`, `reading GitHub…`; until the first GitHub answer the PR header shows no counts). The folds are kept per session.

**Agent states.** An agent whose `state` in `status.json` is `parked`, `stopped`, `merged`, `superseded` or `removed` is folded and holds no slot. Its name is `name`, else `sessionName`, else `agent`, else `branch`. A background agent with a live session (matched by `sessionId`, else by name, its process alive) is running, idle or waiting as the session says; running or idle with no file change in its worktrees for `stallMinutes` is stalled. Without a live session it has **finished** when a report `tmp/ops/reports/<sessionName or name>.md` is newer than its `startedAt` (folded, no slot), else it is **dead** (red, holds its slot until the lead revives or removes it): the same rule `needs_lead.py` wakes the lead on. An in-process agent counts as running.

**PR stages.** One rule table. The rules are tried in this order and the **first match wins**:

| Order | Stage | When |
|---|---|---|
| 1 | Conflict | GitHub says the PR conflicts with its base (`UNKNOWN` draws nothing) |
| 2 | Draft | A draft with no full-check line for its branch yet |
| 3 | Check | The newest full check of its branch is not green at the PR's head commit: failed, green on an older commit, or none yet. Without `tmp/ops/checks.jsonl` the CI rollup stands in |
| 4 | Review | The bot is asked to review: a requested reviewer, or a newer comment by someone else that mentions `@<bot>` and says "review" (`@bot pause` or `@bot resolve` does not count) |
| 5 | Held | In the review queue as held (`#48`, `#HOLD 48`) |
| 6 | Queue n | Waiting in the review queue; n counts the waiting entries of open PRs before it |
| 7 | Fix | Open review threads (outdated ones count), or the bot's last round found something, and the next round is neither asked for nor queued |
| 8 | Merge | Ready, green at head, no threads, and (with a bot) its last round at head came back clean |
| 9, 10 | Draft, Open | Anything else |

So a PR whose last round had findings but whose fixes are pushed and queued for the next round is in Queue, not Fix: it waits for the bot, not for an agent. Its facts line says both (`r1: 2 threads open · r2 queued`).

The list is sorted by a separate order: Merge, Fix, Check, Conflict, Review, Queue (by place), Held, Open, Draft; then by number. "stacked on #n" marks a PR whose base is another open PR's branch.

**The review queue file** (`reviewQueue.path`): one PR per line, tab-separated: the PR number, then an optional label (shown as the round, `r1`). A line starting `# ` or `##` is a note. A held entry is the number behind a `#`, with an optional reason word: `#48`, `#HOLD 48`, `#ERR1 48`. The file is appended to, so a PR listed more than once counts by its **last** line (older lines for it are stale); positions then count the waiting entries of open PRs in file order. A missing file means no queue, not an error. The last non-empty line of `reviewQueue.log` shows under Details with its age.

```
## Review queue, fed by the review job
#ERR1 48	r1
51	r1
#HOLD 49	r1
48	r2
```

Here #51 is `Queue 1`, #48 `Queue 2` (its last line), #49 held.

**Refresh.** Two tiers. The fast tier (files, sessions, locks, one `ps` for every process) runs every `refreshSeconds` and redraws at once; a file is parsed again only when its size or mtime changed. The slow tier (worktrees, quiet scans of live agents' worktrees, account lists, decisions, previews, GitHub) runs at most once a minute and never holds up the fast one; GitHub runs beside the scans and account lists, and the PR list is drawn as soon as it is here. A failing slow reader keeps its last value and shows its age and error. The panel polls only while the pane is placed, and catches up when a surface attaches, on Refresh, on `/ops` and when the pane opens. The GitHub answer is shared between sessions of the same repo: on the timer and on attach, an answer another session fetched since this session's own last call, and younger than a minute, is used instead of calling `gh` (a session's own answer never is, so a lone session reads GitHub every minute); Refresh and `/ops` always call `gh`. A refresh that fails is written to the debug log and the next period tries again. Config edits are picked up at the next period.

## A day in the life

1. **The owner describes a feature** in the lead session. The lead asks what it needs to know (one theme at a time, each question with a recommendation) and writes the item into `tmp/ops/backlog.json`: status `defined`, a rank, dependencies.
2. **The lead writes the brief** (`/foreman:brief`): the owner's words, files to read, state inherited, what to build, tests, branch, report format. The item turns `ready`. The panel shows it with a `next` chip when it is first in line.
3. **A slot opens** (agents under the cap): the lead picks the best ready item (the owner's priority beats the lead's rank; dependencies done) and starts an agent (`/foreman:start-agent`): `claude --bg -w <task> --agent <slug>-engineer ...`. A line appears under Agents on the panel.
4. **The agent builds** in its worktree, runs `fullcheck.sh` (queued behind the others), merges on green and messages the lead one line per merge (with `mergeBy: "lead"` it reports the PR ready instead, and the lead merges). Things only the owner can judge (a look, a decision) go into `status.json` as sign-off items and show under "Needs <owner>".
5. **The lead merges and cleans up** (`/foreman:merge`): files the report, marks the item done, stops and removes the session and its worktree, deletes the branch, fills the slot. A branch merged with `merge` goes with `git branch -d`; after a `squash` or `rebase` merge `-d` always refuses (the branch is never an ancestor of the new commits), so the lead uses `git branch -D` only when `gh pr view <n> --json state,mergedAt,headRefOid` shows `MERGED` with a `mergedAt` and the branch's local tip is that `headRefOid` (a branch reused for a newer PR, or committed to after the merge, has moved past it and is kept), never on ancestry and never for a closed PR. The exact command is in the merge skill and the CLAUDE.md section.
6. **Every 30 minutes the heartbeat looks** and wakes the lead (`/foreman:check-in`) only when something needs it: an agent a usage limit stopped, a stalled one, a free slot, too few ready briefs. Ready briefs stay at or above the agent limit, so a free slot is filled at once. At every change the lead checkpoints (`/foreman:checkpoint`) so a fresh session can restore (`/foreman:restore`).

## Gotchas with background sessions

- **A background session can stop silently**: an expired CLI login, a machine that slept, or an `--agent` whose definition exists only in a worktree (not in the main checkout). Read its job state (`claude agents --json --all`) and the tail of its transcript, not the spinner.
- **`claude rm` of a `-w` session removes its worktree**, even while a later agent works there. Remove an old session only when no agent uses its worktree.
- **Removing a worktree deletes its untracked files**, read-only output and previews included: copy out what the report names first.
- **The session scratchpad is wiped on reboot**: the lead's helper scripts go in `tmp/ops/lead-scripts/`.
- **Every `status.json` agent entry needs a `name`**, or `lead_status.py` prints `None` for it; `startedAt` lets the heartbeat tell a fresh report from an old one.
- **The heartbeat's cron expires after 7 days**: restart it weekly.
- **An agent's `tools:` list is the whole of what it can call.** A tool it needs and lacks (an MCP server's, say) goes into its definition; an edited definition then shows `kept` on the next init.

## Share it

The repo is public: anyone can follow Install above.

- **Or a copy:** they can add a local folder as the marketplace: `claude plugin marketplace add /path/to/foreman --scope local`.

## Upgrading from ops-kit (before 0.3.0)

Until 0.3.0 the kit was called ops-kit (repo `m0rsalis/claude-ops-kit`, plugin `ops-kit@claude-ops-kit`, tools in `tools/ops-kit/`). Swap the plugin, then run `/foreman:init` in the repo:

```bash
claude plugin uninstall ops-kit@claude-ops-kit --scope local
claude plugin marketplace remove claude-ops-kit
claude plugin marketplace add m0rsalis/foreman --scope local
claude plugin install foreman@foreman --scope local
```

The init's first run adopts the old setup in place: `.claude/ops-kit.json` and `.claude/ops-kit-files.json` become `.claude/foreman.json` and `.claude/foreman-files.json`, `tools/ops-kit/` moves to `tools/foreman/` (a custom `toolsDir` stays where it is), and the CLAUDE.md markers are renamed, so a file you edited is still recognised as edited. The `tools/ops-kit` permission entries in `.claude/settings.local.json` stay beside the new ones (the init never removes entries); delete them by hand. Sessions that call `tools/ops-kit/` paths need a restart, the heartbeat above all: start a new one from `tools/foreman/heartbeat.md` and stop the old one.

From the 2026-10-15 kit the same run also brings what changed since: Files the old init wrote and you did not edit are updated (`fullcheck.sh`, `queue.sh`, `lead_status.py`, `ops_config.py`, `heartbeat.md`, the agent tiers, the CLAUDE.md section); the new tools (`needs_lead.py`, `quiet.sh`, `suite_cache.py`, `steps_json.sh`, `main_fullcheck.sh`) are created; files you edited are kept and the new version waits in `tmp/ops/init-pending/` (`--force <path>` takes it). Nothing in `tmp/ops/` is rewritten. New settings default off (`agentsAccount`, `lanes`, `usage`) except the forced main check, which `needs_lead.py` uses; add them with the init's flags. A multi-step `fullCheck` keeps running every step until you add a `cache` entry to the steps whose inputs you can name.

## Update

```bash
claude plugin marketplace update foreman
claude plugin update foreman@foreman --scope local
```

Then `/reload-plugins` (or a new session) and `/foreman:init` again to take new versions of the scripts and rules (files you edited are kept and the new versions shown).

### 0.7.0: small PRs when no review bot limits them

The batching rule ("batch work into bigger PRs") exists only because a rate-limited bot reviews one PR at a time. The init now writes exactly one of two rules: with `reviewBot` set, the batching rule as before; without it, a `pr-size` rule: one backlog item, one branch, one PR, split by meaning, about 400 changed lines and 15 authored files (`prSize`, `--pr-size LINES:FILES`), a bigger PR says why in its description, and PRs are stacked where the host allows it. **What changes for a consumer**: a repo with `reviewBot` set sees no change; a repo without one gets the new rule in its CLAUDE.md section at the next `/foreman:init` (an edited section is kept and the new one waits in `tmp/ops/init-pending/`).

### 0.6.0: the Ops panel rebuilt

The panel is laid out to answer, in order: is the machinery alive, what needs the owner, what the agents do, where each PR stands, what is next, and is anything broken underneath. Each agent has one state, each PR one stage; the rest folds away.

- **Agents**: an agent's `state` in `status.json` is honoured (parked, stopped, merged, superseded and removed agents fold away and hold no slot); a session that ended without a report is **dead**, one that filed a report is finished. Names fall back to `sessionName`, `agent`, `branch`.
- **Pull requests**: one GraphQL call for the open PRs, about one rate-limit point, with further pages only past 30 open PRs (before, `gh pr list --limit 30 --state all` dropped older open PRs once 30 newer PRs of any state existed), each with a stage, the check at its head commit, the review bot's rounds and threads, and its review-queue place.
- **Backlog**: unknown statuses keep their own group (they fell under `inbox`); `in_review` is review; `merged`, `closed`, `dropped` and the other closed words count as closed.
- **Refresh**: a slow `gh` no longer stalls the pane; config edits are picked up without a reload; notices clear after 30 seconds; nothing is read while the pane is not placed; attaching a surface refreshes; the header time is when the state was written.
- **Needs <owner>**: one line per item with its kind and age, in `signoffKinds` order (it was tiles, with unknown kinds under "Others").
- Usage shows only with `usage` on; previews only from the last `panel.previewsHours`.

**What changes for a consumer**: update the plugin and `/reload-plugins`. Every 0.5.0 setting keeps its meaning; `signoffKinds` now orders the "Needs" list instead of naming tiles. New optional settings: `reviewBotLogin`, `reviewQueue`, `panel` (see the table). The panel now also reads `tmp/ops/heartbeat_state.json` (the beat chip), `tmp/ops/reports/*.md` (finished or dead), the review queue file and its log when configured, and `git remote get-url origin` (falling back to `gh repo view`) for the repo's owner and name; its GitHub call is `gh api graphql` through the configured `gh`, so the token needs the same read access as before. `/foreman:init` needs no rerun for 0.6.0: no file it writes changed, and every new setting is optional. If a usage gauge showed before and `usage` is false in `.claude/foreman.json`, set it to true to keep it.

### 0.5.0: from a production lead repo

What a long-running lead repo learned, made general:

- **The heartbeat wakes the lead only for what it must act on.** `needs_lead.py` no longer wakes on every change of an agent's state, the open PRs or the backlog (the lead does those itself). It wakes for an agent listed in `status.json` that stopped, finished or lost its process **without filing a report** since its `startedAt`; a stall; a usage threshold; a red main check; a **free slot** (`slot free: 1 of 4 running; next ready: B-12`), repeated while something is ready; too few ready briefs, now also **without lanes** (the whole backlog is the lane `all`, its minimum the agent limit); new lines in a **`wakeOn`** log; or six quiet hours (was two).
- **`lead_status.py`** prints a `SLOTS` line (used of the limit, FREE, ready, to brief, next) and, with a gate, a `PRS` line; an unreadable PR list says `cannot read open PRs`, never `none`. Its `gh` calls pick the GitHub account the folder's git config names (`credential.username`), so a machine signed in to two accounts reads the right repo.
- **New rules in the CLAUDE.md section**: keep every slot full (ready briefs at or above the agent limit); builds run as background sessions, never in-process sub-agents; agents start with only the tools they use (`tools:` in each definition, the checker also with the cron tools); a brief that picks Opus names its reason; the lead messages the owner for three things only and ends every other turn with "Nothing for you."; the lead runs no log monitors (its jobs append `DONE`/`FAILED` lines to `tmp/logs/lead-jobs.log`, read through `wakeOn`); never wait for a scheduled run; the lead's helpers live in `tmp/ops/lead-scripts/`.
- **Optional settings**: `openPrLimit`/`openPrResume` (`--pr-gate`), `reviewBot`, `tracker`, `designer`. Each off by default; with all of them off the agent files differ from 0.4 only by the rules above.
- **Skills** follow: check-in starts the next ready item on a free slot and briefs the next milestone when briefs run low; checkpoint keeps ready items at or above the cap and requires `name` on agent entries; start-agent records `name` and uses the second-account wrapper with `agentsAccount`.
- Includes 0.4.2 (a squash- or rebase-merged branch is force-deleted only when its tip is the merged head).

**Taking it in a repo set up with 0.4.x**: update the plugin as above and run `/foreman:init`. Files you never edited are updated in place: `needs_lead.py`, `lead_status.py`, `heartbeat.md`, the tools README, the agent tiers and the CLAUDE.md section. Files you edited are reported `kept`, and the kit's version waits in `tmp/ops/init-pending/<path>` (the section in `tmp/ops/init-pending/CLAUDE.md.foreman-section.md`) for you to merge by hand or take with `--force <path>`. `.claude/foreman.json` gains `wakeOn`, `tracker`, `reviewBot` and `designer` with their defaults; nothing in `tmp/ops/` is rewritten. The heartbeat needs no restart: it runs the updated `needs_lead.py` at its next fire, which keeps the parts of its state file it still uses. That first run wakes the lead once for each agent in `status.json` that has ended without a report since its `startedAt`. Add `name` and `startedAt` to the agent entries in `tmp/ops/status.json` if they lack them.

## Uninstall

```bash
claude plugin uninstall foreman@foreman --scope local
claude plugin marketplace remove foreman
```

The init's files stay in the repo (they are yours). To remove them too: `tools/foreman/`, `.claude/agents/<slug>-*.md`, `.claude/foreman.json`, `.claude/foreman-files.json`, the CLAUDE.md section between the foreman markers, `tmp/ops/` and `tmp/agent-locks/`, the `.gitignore` lines, and the permission entries in `.claude/settings.local.json`. Stop the heartbeat (`claude agents --json --all`, `claude stop <id>`, `claude rm <id>`).

## Develop the kit

```bash
make check      # lint, type check, every test
make test-panel # the panel's readers and drawing (fast)
make preview REPO=~/code/your-repo   # print the pane as text from a real repo
```

| Path | What |
|---|---|
| `.claude-plugin/marketplace.json` | The marketplace (`foreman`) holding the plugin |
| `plugin/hooks/` | The panel: `register.ts` (events, actions), `data.ts` (readers), `view.ts` (the pane) |
| `plugin/types/index.d.ts` | The snapshot and state contract |
| `plugin/skills/` | `init` and the lead routines |
| `plugin/scripts/ops_init.py` | The init engine |
| `plugin/templates/` | What the init writes: rules, agent tiers, tools, state |
| `plugin/tests/panel.test.ts` | The pane through Claude Code's plugin test kit (`claude plugin test plugin`) |
| `test/` | Node tests of the readers and pane, shell tests of the queue, init and tools, lint, type check, the text preview |

Bump `version` in `plugin/.claude-plugin/plugin.json` with every change to the plugin, or `claude plugin update` will not pick it up.
