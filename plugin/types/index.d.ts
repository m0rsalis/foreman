// The ops panel's data contract: what the readers in hooks/data.ts collect
// and the pane in hooks/view.ts draws. Plain JSON, so a snapshot can live in
// `$.state` and survive a hot reload of the module.

/** One shared lock the queue serialises (tools/foreman/queue.sh <name> ...). */
export type OpsLockSpec = {
  name: string
  /** Minutes a job may hold the lock before the queue kills it. */
  timeoutMin: number
}

/** The optional button at the bottom of the pane (a deploy, a release, a report). */
export type OpsActionSpec = {
  label: string
  /** Shell command run with /bin/bash -c in the main checkout, detached. */
  command: string
  /** The question shown before it runs; no confirm step when absent. */
  confirm: string | null
}

/** The pane's own layout options (`panel` in the config). */
export type OpsPanelSpec = {
  /** "line": the backlog starts folded to one line; "list": it starts expanded. */
  backlog: 'line' | 'list'
  /** Previews older than this many hours are not listed. */
  previewsHours: number
  /** Open PRs drawn before the "N more" line. */
  prRows: number
}

/** The review queue file (`reviewQueue` in the config), repo-relative paths. */
export type OpsReviewQueueSpec = { path: string; log: string | null }

/**
 * The merged config: `.claude/foreman.json` (shared, committed) with
 * `tmp/ops/config.json` (this machine, gitignored) on top; defaults fill the rest.
 */
export type OpsConfig = {
  /** Who the lead works for: "Waiting for <owner>". */
  owner: string
  /** The agent cap; status.json's agentLimit wins when the lead set one. */
  agentCap: number
  /** Where the queue scripts live, relative to the main checkout. */
  toolsDir: string
  /** The lock folder, relative to the main checkout or absolute. OPS_AGENT_LOCKS wins. */
  locksDir: string
  locks: OpsLockSpec[]
  /** Folders whose newest files the pane lists (relative or absolute). */
  previews: string[]
  action: OpsActionSpec | null
  /** A Markdown decision log whose table rows with status Proposed wait for the owner. */
  decisionLog: string | null
  /** A folder holding review-notes-YYYY-MM-DD.md files with open questions. */
  reviewNotesDir: string | null
  /** Sign-off kinds shown as tiles; any other kind counts under the last one. */
  signoffKinds: string[]
  /** The name of the check-in background session. */
  heartbeatName: string
  /** The gh executable; `gh` on the PATH when absent. */
  gh: string
  refreshSeconds: number
  stallMinutes: number
  autoOpen: boolean
  /** Agents run on a second Claude account (tools/foreman/claude-agents.sh); false when absent. */
  agentsAccount: boolean
  /** The claude executable that lists the main account's sessions; `claude` when absent. */
  claude: string
  /** Labels shown for the two accounts ("Main", "Agents" when absent; no emails here). */
  accounts: { main: string | null; agents: string | null }
  /** Lanes (`lanes` in the config, used when backlog.json has none); empty means one queue and no lane rows. */
  lanes: OpsLaneDef[]
  /** The usage chip and the usage rows under Details; off unless `usage` is true. */
  usage: boolean
  /** The main branch: its newest full check is the health strip's main chip. */
  mainBranch: string
  /** The open-PR gate (`openPrLimit`, `openPrResume`); null when no gate is set. */
  openPrLimit: number | null
  openPrResume: number | null
  /** The review bot's name (`reviewBot`) and its GitHub login (`reviewBotLogin`, else guessed from the name). */
  reviewBot: string | null
  reviewBotLogin: string | null
  reviewQueue: OpsReviewQueueSpec | null
  panel: OpsPanelSpec
}

export type OpsAccount = 'main' | 'agents'

/** One plan window of an account (tmp/ops/usage/<account>.json, written by statusline.py or usage_write.py). */
export type OpsUsageWindow = {
  id: string
  label: string
  /** 0 to 100. */
  percentUsed: number
  resetsAtMs: number | null
}

/** An account's usage reading, stale from 15 minutes after `readAtMs`. */
export type OpsUsage = {
  account: OpsAccount
  label: string
  plan: string | null
  windows: OpsUsageWindow[]
  readAtMs: number | null
  isStale: boolean
  /** Set (and windows empty) when there is no file or it did not parse. */
  error: string | null
}

/** A piece of text that may point at a file (absolute path, checked to exist). */
export type OpsLinkRef = { text: string; path: string | null }

/**
 * What an agent is doing, as the panel draws it. running, idle, waiting and
 * stalled agents have a live session (or run in-process); dead ones hold a slot
 * with no session and no report; finished (report filed) and parked (status.json
 * `state` parked, stopped, merged, superseded or removed) hold no slot.
 */
export type OpsAgentState = 'running' | 'idle' | 'waiting' | 'stalled' | 'dead' | 'finished' | 'parked'

export type OpsAgent = {
  name: string
  task: string
  branch: string
  step: string
  next: string | null
  startedMs: number | null
  /** Worktrees found for the agent's branches (absolute paths). */
  worktrees: string[]
  /** Minutes since the newest change in those worktrees; null when unknown. */
  quietMinutes: number | null
  isStalled: boolean
  /** The model badge from status.json (opus, sonnet, haiku); null when absent. */
  model: string | null
  /** 'bg' is a background Claude session, 'inproc' an in-process agent. */
  kind: 'bg' | 'inproc'
  /** The background session's live state from ~/.claude/sessions; null for in-process agents. */
  liveState: 'busy' | 'idle' | 'shell' | 'waiting' | 'gone' | null
  state: OpsAgentState
  /** status.json's own `state` for the entry (parked, merged, ...); null when it has none. */
  recorded: string | null
  /** When the drawn state began: idle or waiting since, or (dead) last seen; null when unknown. */
  sinceMs: number | null
  sessionName: string | null
  /** The session id status.json records (matched first against the session registry). */
  sessionId: string | null
  /** The agent's PR from status.json `pr`; null when it names none (the panel then matches open PRs by branch). */
  pr: number | null
  /** The account it runs on: live from the account's agent list, else status.json's `account`; null when unknown. */
  account: OpsAccount | null
  /** Minutes the live session has been idle (registry `statusUpdatedAt`); null when busy or not live. */
  idleMinutes: number | null
  /** The lane id the agent works in (status.json `lane`, else its backlog item's lane, else flex); null without lanes. */
  lane: string | null
}

/** A live Claude session read from ~/.claude/sessions/<pid>.json. */
export type OpsSession = {
  name: string
  pid: number
  kind: 'bg' | 'interactive' | 'other'
  status: 'busy' | 'idle' | 'shell' | 'waiting' | null
  /** The registry's `sessionId`; null when the file has none. */
  sessionId: string | null
  updatedMs: number | null
  startedMs: number | null
  /** When `status` last changed (registry `statusUpdatedAt`). */
  statusSinceMs: number | null
  /** The session's working directory; null when the file has none. */
  cwd: string | null
}

/** One branch's recent full checks, oldest first. */
export type OpsCheckStrip = { branch: string; results: ('green' | 'failed')[]; lastMs: number }

export type OpsLock = {
  queue: string
  isHeld: boolean
  pid: number | null
  /** Who holds it: agent and branch, branch, or folder; null when unknown. */
  who: string | null
  sinceMs: number | null
}

export type OpsTicket = {
  queue: string
  pid: number
  who: string | null
  sinceMs: number
}

/**
 * An open item's status: inbox, defined, ready, in_progress, review, blocked,
 * parked, or any other word the file uses (its own group). Closed words (done,
 * merged, folded, ...) never reach an open item.
 */
export type OpsBacklogStatus = string

/** One row of tmp/ops/backlog.json, ordered and marked for the panel. */
export type OpsBacklogItem = {
  id: string
  title: string
  theme: string | null
  track: string | null
  size: string | null
  status: OpsBacklogStatus
  /** The owner's priority (1 = next), null when none is set. */
  priority: number | null
  rank: number
  dependsOn: string[]
  /** The dependencies that are not done yet. */
  waitsFor: string[]
  blockedBy: string | null
  agent: string | null
  pr: string | null
  /** The lane id the item belongs to (its `lane`; unknown or missing ones fall under flex); null without lanes. */
  lane: string | null
  /** The raw `lane` value when it names no known lane (the item then shows under flex); else null. */
  laneNote: string | null
  /** The first ready item (of its lane, with lanes) with every dependency done: what the lead would pick. */
  isNext: boolean
}

/** One lane: backlog.json `lanes` or the config's. `minReady` is how many ready briefs the lead keeps in it. */
export type OpsLaneDef = { id: string; label: string; cap: number; owns: string | null; minReady: number }

/** One lane as the panel shows it. */
export type OpsLaneView = OpsLaneDef & {
  agents: OpsAgent[]
  /** More agents than `cap`. */
  isOver: boolean
  /** Open (not done) items of the lane, in pick order. */
  items: OpsBacklogItem[]
  open: number
  /** Ready items with every dependency done: what the lane can pick from. */
  ready: number
  /** The lane's next item; null when none is ready and unblocked. */
  next: { id: string; title: string } | null
}

export type OpsBacklog = {
  /** Items that are not done, in pick order. */
  items: OpsBacklogItem[]
  /** The lanes in display order; empty when there are none. */
  lanes: OpsLaneDef[]
  /** Count per open status (the usual ones always present, zero included). */
  counts: Record<OpsBacklogStatus, number>
  /** Items in a closed status (done, merged, folded, ...). */
  doneCount: number
}

export type OpsSignoffItem = {
  item: string
  /** `kind`, else the item's own `state`, `status` or `needs`; null when it carries none. */
  kind: string | null
  where: OpsLinkRef[]
  since: string | null
  sinceMs: number | null
}

/** Open items read from a doc; `error` set (and items empty) when parsing failed. */
export type OpsDocItems = {
  file: string | null
  title: string
  items: string[]
  error: string | null
}

export type OpsCheck = {
  branch: string
  result: 'green' | 'failed'
  part: string | null
  timeMs: number
  commit: string | null
  worktree: string | null
  /** checks.jsonl `clean`: false when the tree had changes the commit does not hold; null when not recorded. */
  isClean: boolean | null
}

/** The review bot's rounds on a PR (its reviews with a body). */
export type OpsBotRounds = {
  count: number
  /** The last round's review state (COMMENTED, CHANGES_REQUESTED, APPROVED); null with no round. */
  lastState: string | null
  lastCommit: string | null
  /** The last round reviewed the PR's head commit. */
  isAtHead: boolean
  /** The last round's verdict; null with no round. */
  result: 'findings' | 'clean' | null
  lastMs: number | null
}

/** One open PR as GitHub answered it (one GraphQL call). */
export type OpsPr = {
  number: number
  title: string
  branch: string
  url: string
  headOid: string | null
  base: string | null
  isDraft: boolean
  /** MERGEABLE, CONFLICTING or UNKNOWN (often on a first call); null when absent. */
  mergeable: string | null
  updatedMs: number | null
  /** Unresolved review threads, outdated ones included. */
  threadsOpen: number
  /** The head commit's status rollup: green, failed or running; null when none. */
  ci: 'green' | 'failed' | 'running' | null
  /** Null when no review bot login is known. */
  bot: OpsBotRounds | null
  /** The bot is asked for a review it has not given yet. */
  isRequested: boolean
  /** When it was asked (the mentioning comment); null when unknown. */
  requestedMs: number | null
}

export type OpsMergedPr = { number: number; mergedMs: number }

/**
 * The GitHub answer. `fetchedAtMs` is the time of the last good answer; a
 * failed call keeps the last good lists and sets `error`.
 */
export type OpsPrs = {
  open: OpsPr[]
  mergedToday: OpsMergedPr[]
  error: string | null
  fetchedAtMs: number | null
  /** More open PRs than the pages read (PR_PAGES of PR_PAGE_SIZE): the list is cut. */
  isCapped?: boolean
}

/** One line of the review queue file. */
export type OpsQueueEntry = { number: number; label: string | null; isHeld: boolean; reason: string | null }

/** The review queue file; null in the snapshot when none is configured. */
export type OpsQueue = {
  entries: OpsQueueEntry[]
  /** The last non-empty line of the queue log, and the log's age; null without one. */
  logLine: string | null
  logMtimeMs: number | null
  /** Set when the file exists but could not be read; a missing file is no error. */
  error: string | null
}

/** A source file's state for the section that draws it. */
export type OpsFileState = { mtimeMs: number | null; error: string | null }

/** The open-PR gate's settings and the state the lead recorded (status.json `prGate.state`). */
export type OpsGate = { limit: number; resume: number; recorded: 'open' | 'closed' | null }

export type OpsActionState = 'idle' | 'running' | 'ok' | 'failed' | 'stopped'

/** The last run of the configured action (tmp/ops/action.json, written by run_action.sh). */
export type OpsActionRun = {
  state: OpsActionState
  startedMs: number | null
  finishedMs: number | null
  exitCode: number | null
  /** The last lines of tmp/ops/action.log. */
  tail: string[]
}

export type OpsPreviewFile = { name: string; path: string; mtimeMs: number }

export type OpsPreviewGroup = { label: string; files: OpsPreviewFile[] }

export type OpsSnapshot = {
  /** When this snapshot was written to state: the "drawn" time in the header. */
  atMs: number
  repo: string | null
  owner: string
  priority: string | null
  statusUpdatedMs: number | null
  agentLimit: number
  /** status.json: its age, or why it could not be read. */
  statusFile: OpsFileState
  agents: OpsAgent[]
  locks: OpsLock[]
  /** Minutes each lock's job may run (the config's `locks`), by lock name. */
  lockTimeouts: Record<string, number>
  tickets: OpsTicket[]
  /** tmp/ops/backlog.json, null when the file is missing or unreadable. */
  backlog: OpsBacklog | null
  /** Why backlog.json could not be read; null when it was read or is missing. */
  backlogError: string | null
  /** Sign-off items, the configured kinds first in their order. */
  signoff: OpsSignoffItem[]
  /** Null when no decision log is configured. */
  decisions: OpsDocItems | null
  /** Null when no review notes folder is configured. */
  reviewNotes: OpsDocItems | null
  /** The newest full check per branch, newest first. */
  checks: OpsCheck[]
  checkStrips: OpsCheckStrip[]
  /** Whether tmp/ops/checks.jsonl exists (without it PRs fall back to GitHub's CI rollup). */
  hasChecksFile: boolean
  mainBranch: string
  /** Live background sessions and the heartbeat session. */
  sessions: OpsSession[]
  heartbeatName: string
  /** The mtime of tmp/ops/heartbeat_state.json (rewritten at every heartbeat check); null when missing. */
  heartbeatMs: number | null
  /** The account the heartbeat session runs on; null when unknown. */
  heartbeatAccount: OpsAccount | null
  /** The lanes in display order (backlog.json's, else the config's); empty when there are none. */
  lanes: OpsLaneDef[]
  /** Config `usage`: the usage chip and rows show only when it is on. */
  usageOn: boolean
  /** Both accounts' plan usage, main first (the agents' account only when agents run on it); empty when off. */
  usage: OpsUsage[]
  /** The two accounts' chip labels. */
  accountLabels: Record<OpsAccount, string>
  prs: OpsPrs
  /** The review bot's login; null when none is known (no review facts then). */
  botLogin: string | null
  /** Null when no review queue is configured. */
  queue: OpsQueue | null
  /** Null when no open-PR gate is configured. */
  gate: OpsGate | null
  panel: OpsPanelSpec
  /** When the slow readers (GitHub, worktree scans, previews, docs) last finished; null before the first run. */
  slowAtMs: number | null
  /** The configured action's label and confirm text; null when none is configured. */
  action: OpsActionSpec | null
  actionRun: OpsActionRun
  previews: OpsPreviewGroup[]
  /** One line per reader that failed; the panel shows them dimmed. */
  errors: string[]
}

/** Which folded parts of the pane are expanded; `backlog` null follows the config's `panel.backlog`. */
export type OpsFolds = { agents: boolean; prs: boolean; backlog: boolean | null; machinery: boolean }

declare module 'claude-code' {
  interface PluginState {
    'foreman': {
      snapshot: OpsSnapshot | null
      isConfirming: boolean
      notice: string | null
      folds: OpsFolds | null
    }
  }
}
