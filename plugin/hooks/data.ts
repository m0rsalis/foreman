// The ops panel's data readers. Pure parsing plus two tiers of readers that
// reach files and processes only through the `Io` they are handed: the mod
// hands it `$.fs`, `$.process` and `$.store`, the Node self-test (test/) a fake
// or the real disk. No Node and no `$` here, so both can import this file.
//
// The fast tier (`collectFast`: status, backlog, locks, sessions, checks, the
// review queue, the heartbeat's state file) reads files and asks `ps` once; it
// re-reads a file only when its size or mtime changed. The slow tier
// (`collectSlow`: GitHub, quiet scans of live agents' worktrees, the account
// lists, previews, the decision log) runs once a minute and keeps its last
// good values in the cache, which the fast tier draws from.

import type {
  OpsActionRun,
  OpsActionSpec,
  OpsAgent,
  OpsAgentState,
  OpsBotRounds,
  OpsFileState,
  OpsGate,
  OpsMergedPr,
  OpsPanelSpec,
  OpsQueue,
  OpsQueueEntry,
  OpsReviewQueueSpec,
  OpsBacklog,
  OpsBacklogItem,
  OpsBacklogStatus,
  OpsLaneDef,
  OpsLaneView,
  OpsAccount,
  OpsUsage,
  OpsUsageWindow,
  OpsCheck,
  OpsCheckStrip,
  OpsConfig,
  OpsDocItems,
  OpsLinkRef,
  OpsLock,
  OpsLockSpec,
  OpsPreviewFile,
  OpsPreviewGroup,
  OpsPr,
  OpsPrs,
  OpsSession,
  OpsSignoffItem,
  OpsSnapshot,
  OpsTicket,
} from '../types'

// --- the outside world ------------------------------------------------------

export type RunResult = { exitCode: number; stdout: string; stderr: string }

export type DirEntry = { name: string; kind: 'file' | 'dir' | 'other'; mtimeMs: number; size?: number }

export type FileStat = { size: number; mtimeMs: number }

/** Values shared between sessions (the mod's `$.store`): JSON in, JSON out. */
export type SharedStore = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
}

export type Io = {
  read: (path: string) => Promise<string>
  exists: (path: string) => Promise<boolean>
  list: (path: string) => Promise<DirEntry[]>
  mtimeMs: (path: string) => Promise<number>
  /** Size and mtime; null when the path is missing (any other failure rejects). */
  stat: (path: string) => Promise<FileStat | null>
  run: (argv: string[], cwd?: string, timeoutMs?: number) => Promise<RunResult>
  /** The time now (the mod's clock); `ctx.nowMs` when absent. */
  now?: () => Promise<number>
  /** Shared between sessions; absent: nothing is shared. */
  shared?: SharedStore
  /** The OPS_AGENT_LOCKS environment variable (the mod's `$.env`), undefined when unset. */
  agentLocksEnv: () => Promise<string | undefined>
  /** The HOME environment variable (the Claude sessions folder is under it); optional. */
  homeEnv?: () => Promise<string | undefined>
}

// System tools by absolute path: an app started from the Dock has a short PATH.
export const BIN = {
  git: '/usr/bin/git',
  find: '/usr/bin/find',
  stat: '/usr/bin/stat',
  tail: '/usr/bin/tail',
  lsof: '/usr/sbin/lsof',
  kill: '/bin/kill',
  ps: '/bin/ps',
  open: '/usr/bin/open',
  bash: '/bin/bash',
} as const

export const DEFAULTS = {
  refreshSeconds: 5,
  stallMinutes: 20,
  agentCap: 4,
  /** Slow readers (gh, worktree scans, docs, previews) run this often. */
  slowMs: 60_000,
  /** A GitHub answer younger than this, stored by any session, is used instead of calling gh. */
  shareMs: 60_000,
  /** The GitHub chip warns when the last good answer is older than this. */
  githubStaleMs: 5 * 60_000,
  /** The heartbeat chip warns when its state file is older than this. */
  heartbeatStaleMs: 45 * 60_000,
  /** A section says its status.json is old past this. */
  statusStaleMs: 2 * 60 * 60_000,
  prRows: 10,
  previewsHours: 24,
} as const

/**
 * status.json `state` values of entries that hold no slot: the lead's closed
 * records and parked agents (NO_SLOT_STATES in tools/foreman/lead_status.py).
 */
export const NO_SLOT_STATES = ['parked', 'stopped', 'merged', 'superseded', 'removed']

/** The shared config, relative to the main checkout. */
export const PROJECT_CONFIG = '.claude/foreman.json'
/** This machine's overrides, relative to the main checkout. */
export const LOCAL_CONFIG = 'tmp/ops/config.json'

export const PREVIEW_EXTENSIONS = [
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'wav', 'flac', 'm4a', 'mp3', 'aiff', 'mp4', 'mov', 'html', 'pdf', 'md',
]

// --- small helpers ----------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

function errText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.split('\n')[0]?.slice(0, 160) ?? 'error'
}

/** Milliseconds since the epoch for an ISO time or date, else null. */
export function parseTimeMs(v: unknown): number | null {
  if (typeof v !== 'string') return null
  if (!/^\d{4}-\d{2}-\d{2}/.test(v.trim())) return null
  const ms = Date.parse(v.trim())
  return Number.isNaN(ms) ? null : ms
}

/** "45s", "12m", "2h 05m", "3d 4h": how long ago or how long for. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`
  const d = Math.floor(h / 24)
  return `${d}d ${h % 24}h`
}

export function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`
}

/** A file:// URL for an absolute path, every segment encoded. */
export function fileUrl(path: string): string {
  return `file://${path.split('/').map(encodeURIComponent).join('/')}`
}

/** An absolute path for a config path: relative ones are taken from the main checkout. */
export function inRepo(path: string, repo: string): string {
  const absolute = path.startsWith('/') ? path : `${repo}/${path}`
  return absolute.replace(/\/+$/, '')
}

// --- config -------------------------------------------------------------------

export const LOCK_NAME = /^[a-z0-9][a-z0-9_-]*$/i

export function defaultConfig(): OpsConfig {
  return {
    owner: 'the owner',
    agentCap: DEFAULTS.agentCap,
    toolsDir: 'tools/foreman',
    locksDir: 'tmp/agent-locks',
    locks: [{ name: 'check', timeoutMin: 120 }],
    previews: ['tmp/previews'],
    action: null,
    decisionLog: null,
    reviewNotesDir: null,
    signoffKinds: ['decision', 'review', 'test', 'concept', 'action'],
    heartbeatName: 'ops-heartbeat',
    gh: 'gh',
    refreshSeconds: DEFAULTS.refreshSeconds,
    stallMinutes: DEFAULTS.stallMinutes,
    autoOpen: true,
    agentsAccount: false,
    claude: 'claude',
    accounts: { main: null, agents: null },
    lanes: [],
    usage: false,
    mainBranch: 'main',
    openPrLimit: null,
    openPrResume: null,
    reviewBot: null,
    reviewBotLogin: null,
    reviewQueue: null,
    panel: { backlog: 'line', previewsHours: DEFAULTS.previewsHours, prRows: DEFAULTS.prRows },
  }
}

/** `reviewQueue`: `{ "path": <file>, "log": <file, optional> }`; null when it is not usable. */
function parseReviewQueueSpec(v: unknown): OpsReviewQueueSpec | null {
  if (!isRecord(v)) return null
  const path = str(v.path)
  return path === null ? null : { path, log: str(v.log) }
}

function parsePanel(v: unknown, base: OpsPanelSpec): OpsPanelSpec {
  if (!isRecord(v)) return base
  const num = (x: unknown, min: number, fallback: number): number => (typeof x === 'number' && x >= min ? x : fallback)
  return {
    backlog: v.backlog === 'list' ? 'list' : v.backlog === 'line' ? 'line' : base.backlog,
    previewsHours: num(v.previewsHours, 0, base.previewsHours),
    prRows: Math.floor(num(v.prRows, 1, base.prRows)),
  }
}

/** Logins of the review bots the kit knows by name; `reviewBotLogin` names any other. */
export const KNOWN_BOT_LOGINS: Record<string, string> = {
  coderabbit: 'coderabbitai[bot]',
  coderabbitai: 'coderabbitai[bot]',
  copilot: 'copilot-pull-request-reviewer[bot]',
}

/**
 * The review bot's GitHub login with its `[bot]` suffix (what the `reviews(author:)`
 * filter needs): `reviewBotLogin`, else a known bot's by `reviewBot`; null when none is known.
 */
export function botLoginFor(config: OpsConfig): string | null {
  if (config.reviewBotLogin !== null) return config.reviewBotLogin
  if (config.reviewBot === null) return null
  return KNOWN_BOT_LOGINS[config.reviewBot.trim().toLowerCase().replace(/[^a-z0-9]+/g, '')] ?? null
}

/** `locks` as a list of names, of {name, timeoutMin}, or a {name: minutes} map. */
export function parseLocks(v: unknown): OpsLockSpec[] | null {
  const out: OpsLockSpec[] = []
  const add = (name: unknown, minutes: unknown): void => {
    const n = str(name)
    if (n === null || !LOCK_NAME.test(n)) throw new Error(`lock name ${JSON.stringify(name)} is not a plain name`)
    out.push({ name: n, timeoutMin: typeof minutes === 'number' && minutes > 0 ? minutes : 60 })
  }
  if (Array.isArray(v)) {
    for (const l of v) {
      if (isRecord(l)) add(l.name, l.timeoutMin)
      else add(l, undefined)
    }
  } else if (isRecord(v)) {
    for (const [name, minutes] of Object.entries(v)) add(name, minutes)
  } else return null
  return out
}

function parseAction(v: unknown): OpsActionSpec | null {
  if (!isRecord(v)) return null
  const command = str(v.command)
  if (command === null) return null
  return { label: str(v.label) ?? 'Run action', command, confirm: str(v.confirm) }
}

function applyLayer(config: OpsConfig, raw: Record<string, unknown>): void {
  const s = (key: keyof OpsConfig): string | null => str(raw[key])
  const n = (key: keyof OpsConfig, min: number): number | null => {
    const v = raw[key]
    return typeof v === 'number' && v >= min ? v : null
  }
  config.owner = s('owner') ?? config.owner
  config.agentCap = n('agentCap', 1) ?? config.agentCap
  config.toolsDir = s('toolsDir')?.replace(/\/+$/, '') ?? config.toolsDir
  config.locksDir = s('locksDir')?.replace(/\/+$/, '') ?? config.locksDir
  config.locks = parseLocks(raw.locks) ?? config.locks
  if (Array.isArray(raw.previews)) config.previews = raw.previews.map(str).filter((p): p is string => p !== null)
  if ('action' in raw) config.action = parseAction(raw.action)
  if ('decisionLog' in raw) config.decisionLog = s('decisionLog')
  if ('reviewNotesDir' in raw) config.reviewNotesDir = s('reviewNotesDir')
  if (Array.isArray(raw.signoffKinds)) {
    const kinds = raw.signoffKinds.map(str).filter((k): k is string => k !== null)
    if (kinds.length > 0) config.signoffKinds = kinds
  }
  config.heartbeatName = s('heartbeatName') ?? config.heartbeatName
  config.gh = s('gh') ?? config.gh
  config.refreshSeconds = n('refreshSeconds', 1) ?? config.refreshSeconds
  config.stallMinutes = n('stallMinutes', 1) ?? config.stallMinutes
  if (typeof raw.autoOpen === 'boolean') config.autoOpen = raw.autoOpen
  if (typeof raw.agentsAccount === 'boolean') config.agentsAccount = raw.agentsAccount
  config.claude = s('claude') ?? config.claude
  const accounts = raw.accounts
  if (isRecord(accounts)) {
    const label = (k: string): string | null => {
      const a = accounts[k]
      return isRecord(a) ? str(a.label) : null
    }
    config.accounts = { main: label('main'), agents: label('agents') }
  }
  if ('lanes' in raw) config.lanes = parseLanes(raw.lanes)
  if (typeof raw.usage === 'boolean') config.usage = raw.usage
  config.mainBranch = s('mainBranch') ?? config.mainBranch
  const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null)
  if ('openPrLimit' in raw) config.openPrLimit = positive(raw.openPrLimit)
  if ('openPrResume' in raw) config.openPrResume = positive(raw.openPrResume)
  if ('reviewBot' in raw) config.reviewBot = s('reviewBot')
  if ('reviewBotLogin' in raw) config.reviewBotLogin = s('reviewBotLogin')
  if ('reviewQueue' in raw) config.reviewQueue = parseReviewQueueSpec(raw.reviewQueue)
  if ('panel' in raw) config.panel = parsePanel(raw.panel, config.panel)
}

/**
 * The project config with the local one on top; null text means the file is
 * missing. A file that is not a JSON object throws, naming the file.
 */
export function parseConfig(projectText: string | null, localText: string | null = null): OpsConfig {
  const config = defaultConfig()
  for (const [name, text] of [[PROJECT_CONFIG, projectText], [LOCAL_CONFIG, localText]] as const) {
    if (text === null) continue
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      throw new Error(`${name}: ${errText(err)}`)
    }
    if (!isRecord(raw)) throw new Error(`${name} is not an object`)
    try {
      applyLayer(config, raw)
    } catch (err) {
      throw new Error(`${name}: ${errText(err)}`)
    }
  }
  return config
}

/**
 * The lock folder queue.sh writes: OPS_AGENT_LOCKS if set (as the script reads
 * it), else the config's `locksDir`. A relative path is taken from the main
 * checkout; an empty value counts as unset, like the script's `${VAR:-...}`.
 */
export function resolveLocksDir(envValue: string | undefined, config: OpsConfig, repo: string): string {
  return inRepo(str(envValue) ?? config.locksDir, repo)
}

// --- status.json --------------------------------------------------------------

export type RawAgent = {
  /** `name`, else `sessionName`, else `agent`, else `branch`, else "?". */
  name: string
  task: string
  branch: string
  step: string
  next: string | null
  startedMs: number | null
  model: string | null
  /** 'bg' for a background Claude session, else an in-process agent. */
  kind: 'bg' | 'inproc'
  /** The background session's name (its name in the sessions folder). */
  sessionName: string | null
  /** 'main' or 'agents': the fallback when the live account lists do not name the session. */
  account: OpsAccount | null
  /** status.json `lane`; null when the agent has none (its backlog item then decides). */
  lane: string | null
  /** status.json `state`, lower case (parked, merged, ...); null when absent. */
  state: string | null
  /** The session id status.json records; null when absent. */
  sessionId: string | null
  /** status.json `pr` as a number (42, "#42" or a PR URL); null when absent. */
  pr: number | null
}

export type RawSignoff = { item: string; kind: string | null; where: string | null; since: string | null }

/** A PR number from 42, "#42" or ".../pull/42"; null otherwise. */
export function prNumberOf(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v
  if (typeof v !== 'string') return null
  const m = /(?:^#?|\/pull\/)(\d+)\s*$/.exec(v.trim())
  return m?.[1] === undefined ? null : Number(m[1])
}

export type StatusFile = {
  schema: number
  updatedMs: number | null
  agentLimit: number | null
  priority: string | null
  agents: RawAgent[]
  signoff: RawSignoff[]
  /** `prGate.state` as the lead recorded it (lead_status.py keeps the gate's state there); null when absent. */
  gateRecorded: 'open' | 'closed' | null
}

/** tmp/ops/status.json, schema 1 or later (unknown fields are ignored). */
export function parseStatus(text: string): StatusFile {
  const raw: unknown = JSON.parse(text)
  if (!isRecord(raw)) throw new Error('status.json is not an object')
  const schema = typeof raw.schema === 'number' ? raw.schema : 0
  if (schema < 1) throw new Error('status.json has no schema number')
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : [])
  const agents = list(raw.agents).map(a => ({
    name: str(a.name) ?? str(a.sessionName) ?? str(a.agent) ?? str(a.branch) ?? '?',
    task: str(a.task) ?? '',
    branch: str(a.branch) ?? '',
    step: str(a.step) ?? '',
    next: str(a.next),
    startedMs: parseTimeMs(a.startedAt),
    model: str(a.model),
    kind: a.kind === 'bg' ? ('bg' as const) : ('inproc' as const),
    sessionName: str(a.sessionName),
    account: a.account === 'main' || a.account === 'agents' ? (a.account as OpsAccount) : null,
    lane: str(a.lane),
    state: str(a.state)?.trim().toLowerCase() ?? null,
    sessionId: str(a.sessionId),
    pr: prNumberOf(a.pr),
  }))
  const signoff = list(raw.signoff).map(s => ({
    item: str(s.item) ?? '?',
    // The item's own word when it has no kind (`needs` often holds a whole sentence: not used).
    kind: str(s.kind) ?? str(s.status) ?? str(s.state),
    where: str(s.where),
    since: str(s.since),
  }))
  return {
    schema,
    updatedMs: parseTimeMs(raw.updated),
    agentLimit: typeof raw.agentLimit === 'number' && raw.agentLimit >= 0 ? raw.agentLimit : null,
    priority: str(raw.priority),
    agents,
    signoff,
    gateRecorded: isRecord(raw.prGate) && (raw.prGate.state === 'open' || raw.prGate.state === 'closed') ? raw.prGate.state : null,
  }
}

/** "fix-a / fix-b" names two branches. */
export function branchesOf(field: string): string[] {
  return field
    .split(/\s+\/\s+|,\s*|\s+and\s+/)
    .map(b => b.trim())
    .filter(b => b !== '')
}

// --- backlog.json -----------------------------------------------------------

/** The open statuses every backlog counts (zero included), in display order. */
export const BACKLOG_STATUSES: OpsBacklogStatus[] = ['inbox', 'defined', 'ready', 'in_progress', 'review', 'blocked']

/** Statuses of items that are over: neither open nor counted with the open ones. */
export const CLOSED_STATUSES = ['done', 'merged', 'folded', 'closed', 'superseded', 'removed', 'dropped', 'wontfix', 'cancelled', 'duplicate']

/**
 * An item's status: `in-progress` and `In Progress` read as `in_progress`,
 * `in_review` as `review`, no status as `inbox`; any other word stays itself
 * (its own group), never `inbox`.
 */
export function backlogStatus(v: unknown): OpsBacklogStatus {
  const key = typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : ''
  if (key === '') return 'inbox'
  if (key === 'in_review') return 'review'
  return key
}

export function isClosedStatus(status: string): boolean {
  return CLOSED_STATUSES.includes(status)
}

/** A lane keeps this many ready briefs unless it says otherwise; the lane called flex keeps none. */
export const MIN_READY = 2

/** `lanes` as a list of {id, label, cap, owns, minReady}; empty when it is not a usable list. */
export function parseLanes(raw: unknown): OpsLaneDef[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(isRecord).flatMap((l): OpsLaneDef[] => {
    const id = str(l.id)
    if (id === null) return []
    const owns = Array.isArray(l.owns) ? l.owns.map(str).filter((p): p is string => p !== null).join(', ') : str(l.owns)
    return [{
      id,
      label: str(l.label) ?? id,
      cap: typeof l.cap === 'number' ? l.cap : 1,
      owns: owns === '' ? null : owns,
      minReady: typeof l.minReady === 'number' ? l.minReady : id === 'flex' ? 0 : MIN_READY,
    }]
  })
}

/** The lane that takes what names no known lane: flex, else the last one. */
function fallbackLane(lanes: OpsLaneDef[]): string | null {
  const lane = lanes.find(l => l.id === 'flex') ?? lanes[lanes.length - 1]
  return lane === undefined ? null : lane.id
}

/** The lane an agent works in: its own `lane` when known, else its in-progress backlog item's lane, else flex. Null without lanes. */
export function agentLane(agent: { name: string; lane: string | null }, backlog: OpsBacklog | null, lanes: OpsLaneDef[]): string | null {
  const fallback = fallbackLane(lanes)
  if (fallback === null) return null
  if (agent.lane !== null) return lanes.some(l => l.id === agent.lane) ? agent.lane : fallback
  const item = backlog?.items.find(i => i.agent === agent.name && i.status === 'in_progress')
  return item?.lane ?? fallback
}

/** The panel's lanes in display order. An agent or item of a lane that is not listed counts under the fallback lane. */
export function laneViews(lanes: OpsLaneDef[], agents: OpsAgent[], backlog: OpsBacklog | null): OpsLaneView[] {
  const fallback = fallbackLane(lanes)
  const idOf = (id: string | null): string | null => (id !== null && lanes.some(l => l.id === id) ? id : fallback)
  return lanes.map(l => {
    const mine = agents.filter(a => idOf(a.lane) === l.id)
    const items = (backlog?.items ?? []).filter(i => idOf(i.lane) === l.id)
    const next = items.find(i => i.isNext)
    return {
      ...l,
      agents: mine,
      isOver: mine.length > l.cap,
      items,
      open: items.length,
      ready: items.filter(i => i.status === 'ready' && i.waitsFor.length === 0 && i.blockedBy === null).length,
      next: next === undefined ? null : { id: next.id, title: next.title },
    }
  })
}

/**
 * tmp/ops/backlog.json (schema 1): items ordered by the owner's priority (set
 * ones first, ascending) then the lead's rank; closed items (done, merged,
 * folded, ...) only counted. An item
 * waits for the dependencies that are not done (an unknown id counts as not
 * done); each lane's next item (with lanes; else the one overall) is its first
 * ready one that waits for nothing. Lanes are the file's `lanes`, else
 * `configLanes`; an item's lane is its `lane`, an unknown or missing one falls
 * under flex (the raw unknown value stays in `laneNote`).
 */
export function parseBacklog(text: string, configLanes: OpsLaneDef[] = []): OpsBacklog {
  const raw: unknown = JSON.parse(text)
  if (!isRecord(raw)) throw new Error('backlog.json is not an object')
  if (!Array.isArray(raw.items)) throw new Error('backlog.json has no items list')
  const own = parseLanes(raw.lanes)
  const lanes = own.length > 0 ? own : configLanes
  const fallback = fallbackLane(lanes)
  const counts: Record<OpsBacklogStatus, number> = Object.fromEntries(BACKLOG_STATUSES.map(s => [s, 0]))
  let doneCount = 0
  type Row = Omit<OpsBacklogItem, 'waitsFor' | 'isNext'>
  const rows: Row[] = raw.items.filter(isRecord).map((r, i) => {
    const status = backlogStatus(r.status)
    if (isClosedStatus(status)) doneCount += 1
    else counts[status] = (counts[status] ?? 0) + 1
    const wanted = str(r.lane)
    const isKnown = wanted !== null && lanes.some(l => l.id === wanted)
    return {
      id: str(r.id) ?? '?',
      title: str(r.title) ?? '?',
      theme: str(r.theme),
      track: str(r.track),
      size: str(r.size),
      status,
      priority: typeof r.priority === 'number' ? r.priority : null,
      rank: typeof r.rank === 'number' ? r.rank : 1_000_000 + i,
      dependsOn: Array.isArray(r.dependsOn) ? r.dependsOn.filter((d): d is string => typeof d === 'string') : [],
      blockedBy: str(r.blockedBy),
      agent: str(r.agent),
      pr: str(r.pr),
      lane: isKnown ? wanted : fallback,
      laneNote: wanted === null || isKnown || fallback === null ? null : wanted,
    }
  })
  const done = new Set(rows.filter(r => isClosedStatus(r.status)).map(r => r.id))
  const open = rows
    .filter(r => !isClosedStatus(r.status))
    .sort((a, b) => {
      const pa = a.priority ?? Infinity
      const pb = b.priority ?? Infinity
      return pa === pb ? a.rank - b.rank : pa < pb ? -1 : 1
    })
    .map((r): OpsBacklogItem => ({ ...r, waitsFor: r.dependsOn.filter(d => !done.has(d)), isNext: false }))
  for (const lane of lanes.length === 0 ? [null] : lanes.map(l => l.id)) {
    const next = open.find(r => r.lane === lane && r.status === 'ready' && r.waitsFor.length === 0)
    if (next !== undefined) next.isNext = true
  }
  return { items: open, lanes, counts, doneCount }
}

// --- sign-off ---------------------------------------------------------------

/**
 * Splits `where` into parts; a part that names a path gets its candidate:
 * absolute, or relative to the main checkout when it has a `/` or an extension.
 */
export function parseWhere(where: string | null, repo: string): OpsLinkRef[] {
  if (where === null) return []
  return where
    .split(/,\s*/)
    .map(part => part.trim())
    .filter(part => part !== '')
    .map(text => {
      const token = text.replace(/[`'"]/g, '').split(/\s+/)[0] ?? ''
      let path: string | null = null
      if (token.startsWith('/')) path = token
      else if (token.includes('/') || /\.[a-z0-9]{1,5}$/i.test(token)) path = `${repo}/${token}`
      return { text, path: path?.replace(/\/+$/, '') ?? null }
    })
}

/**
 * Every sign-off item, one each: the configured kinds first in their order,
 * then the other kinds and the items without one, each in file order.
 */
export function orderSignoff(items: RawSignoff[], repo: string, kinds: string[]): OpsSignoffItem[] {
  const rank = (kind: string | null): number => {
    const i = kind === null ? -1 : kinds.indexOf(kind)
    return i < 0 ? kinds.length : i
  }
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item.kind) - rank(b.item.kind) || a.index - b.index)
    .map(({ item: i }) => ({
      item: i.item,
      kind: i.kind,
      where: parseWhere(i.where, repo),
      since: i.since,
      sinceMs: parseTimeMs(i.since),
    }))
}

// --- worktrees, locks and the queue -----------------------------------------

export type Worktree = { path: string; branch: string | null }

/** `git worktree list --porcelain`. */
export function parseWorktrees(text: string): Worktree[] {
  const out: Worktree[] = []
  for (const block of text.split(/\n\s*\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1]
    if (path === undefined) continue
    const ref = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]
    out.push({ path: path.trim(), branch: ref?.trim() ?? null })
  }
  return out
}

/** `lsof -a -p <pid> -d cwd -Fn`: the `n` line is the directory. */
export function parseLsofCwd(text: string): string | null {
  const line = text.split('\n').find(l => l.startsWith('n'))
  return line === undefined ? null : line.slice(1)
}

/** Queue ticket file names are `<nanoseconds>-<pid>`. */
export function parseTicketName(name: string): { sinceMs: number; pid: number } | null {
  const m = /^(\d{7,})-(\d+)$/.exec(name)
  if (m === null || m[1] === undefined || m[2] === undefined) return null
  return { sinceMs: Number(m[1].slice(0, -6)), pid: Number(m[2]) }
}

/** Names the worktree a directory is in: "agent (branch)", the branch, or the folder. */
export function describeDir(cwd: string | null, worktrees: Worktree[], agents: RawAgent[], repo: string): string | null {
  if (cwd === null) return null
  const tree = worktrees
    .filter(w => cwd === w.path || cwd.startsWith(`${w.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]
  if (tree === undefined) return basename(cwd)
  const branch = tree.branch
  const agent = branch === null ? undefined : agents.find(a => branchesOf(a.branch).includes(branch))
  if (agent !== undefined) return `${agent.name} (${branch})`
  if (tree.path === repo) return `main checkout${branch === null ? '' : ` (${branch})`}`
  return branch ?? basename(tree.path)
}

// --- checks, sessions, PRs ------------------------------------------------------

type CheckLine = OpsCheck

function checkLines(text: string): CheckLine[] {
  const out: CheckLine[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(raw)) continue
    const timeMs = parseTimeMs(raw.time)
    const branch = str(raw.branch) ?? str(raw.worktree)
    if (timeMs === null || branch === null) continue
    const result = raw.result === 'green' ? 'green' : 'failed'
    // A run that is not green and names no part says why in `result` (moved, say).
    const part = str(raw.part) ?? (result === 'failed' && str(raw.result) !== 'failed' ? str(raw.result) : null)
    const isClean = typeof raw.clean === 'boolean' ? raw.clean : null
    out.push({ branch, result, part, timeMs, commit: str(raw.commit), worktree: str(raw.worktree), isClean })
  }
  return out
}

/** checks.jsonl: one JSON line per full check; the newest per branch, newest first. */
export function parseChecks(text: string, max = Infinity): OpsCheck[] {
  const byBranch = new Map<string, OpsCheck>()
  for (const check of checkLines(text)) {
    const seen = byBranch.get(check.branch)
    if (seen === undefined || seen.timeMs <= check.timeMs) byBranch.set(check.branch, check)
  }
  return [...byBranch.values()].sort((a, b) => b.timeMs - a.timeMs).slice(0, max)
}

/**
 * checks.jsonl as a strip per branch: the last `perBranch` results, oldest
 * first, branches ordered by their newest check, at most `max` branches.
 */
export function parseCheckHistory(text: string, perBranch = 8, max = 6): OpsCheckStrip[] {
  const byBranch = new Map<string, { timeMs: number; result: 'green' | 'failed' }[]>()
  for (const c of checkLines(text)) {
    const list = byBranch.get(c.branch) ?? []
    list.push({ timeMs: c.timeMs, result: c.result })
    byBranch.set(c.branch, list)
  }
  return [...byBranch.entries()]
    .map(([branch, list]) => {
      const sorted = list.sort((a, b) => a.timeMs - b.timeMs).slice(-perBranch)
      return { branch, results: sorted.map(c => c.result), lastMs: sorted[sorted.length - 1]?.timeMs ?? 0 }
    })
    .sort((a, b) => b.lastMs - a.lastMs)
    .slice(0, max)
}

/**
 * A Claude session file (~/.claude/sessions/<pid>.json): background sessions
 * as agents' live state, and the heartbeat session. Junk reads as null.
 */
export function parseSession(text: string): OpsSession | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(raw)) return null
  const name = str(raw.name)
  const pid = typeof raw.pid === 'number' ? raw.pid : null
  if (name === null || pid === null) return null
  const kind = raw.kind === 'bg' || raw.kind === 'background' ? 'bg' : raw.kind === 'interactive' ? 'interactive' : 'other'
  const status = raw.status === 'busy' || raw.status === 'idle' || raw.status === 'shell' || raw.status === 'waiting' ? raw.status : null
  const updated = typeof raw.updatedAt === 'number' ? raw.updatedAt : typeof raw.startedAt === 'number' ? raw.startedAt : null
  const since = typeof raw.statusUpdatedAt === 'number' ? raw.statusUpdatedAt : null
  return {
    name,
    pid,
    kind,
    status,
    updatedMs: updated,
    startedMs: typeof raw.startedAt === 'number' ? raw.startedAt : null,
    statusSinceMs: since,
    cwd: str(raw.cwd),
    sessionId: str(raw.sessionId),
  }
}

/** A reading older than this is dimmed in the panel. */
export const USAGE_STALE_MS = 15 * 60_000

export const ACCOUNT_LABELS: Record<OpsAccount, string> = { main: 'Main', agents: 'Agents' }

/** tmp/ops/usage/<account>.json (schema 1; see tools/foreman/usage_write.py). Throws on text that is not a reading. */
export function parseUsage(text: string, account: OpsAccount, label: string, nowMs: number): OpsUsage {
  const raw: unknown = JSON.parse(text)
  if (!isRecord(raw)) throw new Error('not an object')
  const windows: OpsUsageWindow[] = []
  for (const w of Array.isArray(raw.windows) ? raw.windows : []) {
    if (!isRecord(w) || typeof w.percentUsed !== 'number') continue
    windows.push({
      id: str(w.id) ?? str(w.label) ?? '?',
      label: str(w.label) ?? str(w.id) ?? '?',
      percentUsed: Math.max(0, Math.min(100, w.percentUsed)),
      resetsAtMs: typeof w.resetsAt === 'number' ? w.resetsAt : parseTimeMs(w.resetsAt),
    })
  }
  if (windows.length === 0) throw new Error('no window with a percentUsed')
  const readAtMs = typeof raw.readAt === 'number' ? raw.readAt : parseTimeMs(raw.updatedAt)
  return { account, label, plan: str(raw.plan), windows, readAtMs, isStale: readAtMs === null || nowMs - readAtMs >= USAGE_STALE_MS, error: null }
}

/** `claude agents --json --all`: names of background sessions (those with a state; interactive ones show in both accounts' lists). */
export function parseAgentNames(text: string): string[] {
  const raw: unknown = JSON.parse(text)
  if (!Array.isArray(raw)) return []
  const names: string[] = []
  for (const a of raw) {
    if (!isRecord(a) || typeof a.state !== 'string') continue
    const n = str(a.name) ?? str(a.id)
    if (n !== null) names.push(n)
  }
  return names
}

// --- GitHub: one GraphQL call ---------------------------------------------------

/** `owner/name` from a GitHub remote URL (https, ssh or scp form); null when it names none. */
export function parseRemote(url: string): string | null {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^/:]+[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return m?.[1] === undefined || m[2] === undefined ? null : `${m[1]}/${m[2]}`
}

/** Open PRs per page of the query, and the most pages read in one pass. */
export const PR_PAGE_SIZE = 30
export const PR_PAGES = 5

/**
 * The query: one page of open PRs (newest first) with what the stage needs,
 * its `pageInfo`, and on the first page the 20 most recently merged. `$bot`
 * (the login with its `[bot]` suffix) only when a review bot is known. GitHub
 * charges the requested page sizes: about one rate-limit point per page.
 */
export function prQuery(hasBot: boolean, isFirstPage = true): string {
  const reviews = hasBot ? 'reviews(last: 30, author: $bot) { nodes { state body submittedAt commit { oid } } }' : ''
  return [
    `query($owner: String!, $name: String!${hasBot ? ', $bot: String!' : ''}${isFirstPage ? '' : ', $cursor: String!'}) {`,
    '  repository(owner: $owner, name: $name) {',
    `    open: pullRequests(states: OPEN, first: ${PR_PAGE_SIZE}${isFirstPage ? '' : ', after: $cursor'}, orderBy: {field: CREATED_AT, direction: DESC}) {`,
    '      pageInfo { hasNextPage endCursor }',
    '      nodes {',
    '      number title url isDraft headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision updatedAt',
    `      ${reviews}`,
    '      reviewThreads(first: 100) { nodes { isResolved isOutdated } }',
    '      reviewRequests(first: 10) { nodes { requestedReviewer { ... on Bot { login } ... on User { login } } } }',
    '      comments(last: 15) { nodes { author { login } body createdAt } }',
    '      statusCheckRollup { state }',
    '    } }',
    isFirstPage ? '    merged: pullRequests(states: MERGED, first: 20, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number mergedAt } }' : '',
    '  }',
    '}',
  ].join('\n')
}

/**
 * The `gh api graphql` argv for one page (`cursor` null: the first); `{owner}`
 * is not expanded inside -f variables, so the name is given.
 */
export function prQueryArgs(gh: string, nameWithOwner: string, botLogin: string | null, cursor: string | null = null): string[] {
  const [owner = '', name = ''] = nameWithOwner.split('/')
  const vars = [
    '-f', `owner=${owner}`,
    '-f', `name=${name}`,
    ...(botLogin === null ? [] : ['-f', `bot=${botLogin}`]),
    ...(cursor === null ? [] : ['-f', `cursor=${cursor}`]),
  ]
  return [gh, 'api', 'graphql', '-f', `query=${prQuery(botLogin !== null, cursor === null)}`, ...vars]
}

const nodes = (v: unknown): Record<string, unknown>[] =>
  isRecord(v) && Array.isArray(v.nodes) ? v.nodes.filter(isRecord) : []

const shortLogin = (login: string): string => login.replace(/\[bot\]$/i, '').toLowerCase()

/** The bot's rounds: its reviews with a body; the last one's state, commit and verdict. */
export function botRounds(reviews: Record<string, unknown>[], headOid: string | null, threadsOpen: number): OpsBotRounds {
  const rounds = reviews.filter(r => str(r.body) !== null)
  const last = rounds[rounds.length - 1]
  if (last === undefined) return { count: 0, lastState: null, lastCommit: null, isAtHead: false, result: null, lastMs: null }
  const state = str(last.state)
  const commit = isRecord(last.commit) ? str(last.commit.oid) : null
  const result =
    state === 'CHANGES_REQUESTED' ? 'findings'
    : state === 'APPROVED' ? 'clean'
    : state === 'COMMENTED' ? (threadsOpen > 0 ? 'findings' : 'clean')
    : null
  return { count: rounds.length, lastState: state, lastCommit: commit, isAtHead: commit !== null && commit === headOid, result, lastMs: parseTimeMs(last.submittedAt) }
}

function prOf(p: Record<string, unknown>, botLogin: string | null): OpsPr {
  const headOid = str(p.headRefOid)
  const threadsOpen = nodes(p.reviewThreads).filter(t => t.isResolved === false).length
  const bot = botLogin === null ? null : botRounds(nodes(p.reviews), headOid, threadsOpen)
  let isRequested = false
  let requestedMs: number | null = null
  if (botLogin !== null) {
    const me = shortLogin(botLogin)
    for (const r of nodes(p.reviewRequests)) {
      const who = isRecord(r.requestedReviewer) ? str(r.requestedReviewer.login) : null
      if (who !== null && shortLogin(who) === me) isRequested = true
    }
    const mention = new RegExp(`@${me.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
    for (const c of nodes(p.comments)) {
      const at = parseTimeMs(c.createdAt)
      const author = isRecord(c.author) ? str(c.author.login) : null
      if (at === null || (author !== null && shortLogin(author) === me)) continue
      if (bot?.lastMs != null && at <= bot.lastMs) continue
      // A command to the bot ("@bot pause", "@bot resolve") is no request for a review.
      const body = str(c.body) ?? ''
      if (!mention.test(body) || !/\breview\b/i.test(body)) continue
      isRequested = true
      requestedMs = Math.max(requestedMs ?? 0, at)
    }
  }
  // On the PR node itself (its head commit's rollup): no commits connection, no extra cost.
  const state = isRecord(p.statusCheckRollup) ? str(p.statusCheckRollup.state) : null
  const ci = state === 'SUCCESS' ? 'green' : state === 'FAILURE' || state === 'ERROR' ? 'failed' : state === 'PENDING' || state === 'EXPECTED' ? 'running' : null
  return {
    number: typeof p.number === 'number' ? p.number : 0,
    title: str(p.title) ?? '',
    branch: str(p.headRefName) ?? '',
    url: str(p.url) ?? '',
    headOid,
    base: str(p.baseRefName),
    isDraft: p.isDraft === true,
    mergeable: str(p.mergeable),
    updatedMs: parseTimeMs(p.updatedAt),
    threadsOpen,
    ci,
    bot,
    isRequested,
    requestedMs,
  }
}

/**
 * One page of the GraphQL answer: its open PRs newest first, PRs merged since
 * `todayStartMs` (first page only), and the cursor of the next page (null:
 * none). Throws on an error answer.
 */
export function parsePrGraph(text: string, botLogin: string | null, todayStartMs: number): Pick<OpsPrs, 'open' | 'mergedToday'> & { next: string | null } {
  const raw: unknown = JSON.parse(text)
  if (!isRecord(raw)) throw new Error('gh api graphql did not print an object')
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    const first = raw.errors[0]
    throw new Error(isRecord(first) ? (str(first.message) ?? 'GraphQL error') : 'GraphQL error')
  }
  const repo = isRecord(raw.data) ? raw.data.repository : null
  if (!isRecord(repo)) throw new Error('no repository in the answer')
  const open = nodes(repo.open).map(p => prOf(p, botLogin)).sort((a, b) => b.number - a.number)
  const mergedToday: OpsMergedPr[] = nodes(repo.merged)
    .map(p => ({ number: typeof p.number === 'number' ? p.number : 0, mergedMs: parseTimeMs(p.mergedAt) ?? 0 }))
    .filter(p => p.mergedMs >= todayStartMs)
    .sort((a, b) => b.mergedMs - a.mergedMs)
  const page = isRecord(repo.open) && isRecord(repo.open.pageInfo) ? repo.open.pageInfo : null
  const next = page !== null && page.hasNextPage === true ? str(page.endCursor) : null
  return { open, mergedToday, next }
}

/** Local midnight of the day `nowMs` falls on. */
export function dayStartMs(nowMs: number): number {
  const d = new Date(nowMs)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

// --- docs: decision log and review notes -------------------------------------

/** Rows of the table under a "Decision log" heading whose last cell starts with Proposed. */
export function parseProposedDecisions(md: string): string[] {
  const lines = md.split('\n')
  const start = lines.findIndex(l => /^#{1,3}\s+(\d+\.\s*)?Decision log/i.test(l))
  if (start < 0) throw new Error('no "Decision log" heading')
  const out: string[] = []
  let sawTable = false
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3}\s/.test(line)) break
    if (!line.startsWith('|')) {
      if (sawTable && line.trim() !== '') break
      continue
    }
    sawTable = true
    const cells = line.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim())
    const num = cells[0] ?? ''
    if (!/^\d+$/.test(num)) continue
    const status = cells[cells.length - 1] ?? ''
    if (cells.length < 3 || !/^proposed\b/i.test(status)) continue
    const text = cells.length >= 4 ? cells.slice(2, -1).join(' | ') : (cells[1] ?? '')
    out.push(`#${num} ${stripMarkdown(text)}`)
  }
  if (!sawTable) throw new Error('no decision table under the heading')
  return out
}

function stripMarkdown(text: string): string {
  return text.replace(/\*\*|__|`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
}

const OPEN_HEADING = /\b(open|blocked|waiting|pending|to confirm|pinned|needs?|to decide)\b/i
const ANSWER_HEADING = /\b(answers?|answered|direction)\b/i
const CLOSED_ITEM = /\b(confirmed|answered|decided|done)\b/i

/**
 * Open items of a review notes file: items under headings that say open,
 * blocked, pinned, to confirm, waiting or needs, written after the last
 * heading with the owner's answers or direction; items that say confirmed,
 * answered, decided or done are left out.
 */
export function parseReviewNotes(md: string): { title: string; items: string[] } {
  const title = /^#\s+(.+)$/m.exec(md)?.[1]?.trim() ?? 'Review notes'
  const sections = md.split(/^##\s+/m).slice(1).map(chunk => {
    const nl = chunk.indexOf('\n')
    return { heading: (nl < 0 ? chunk : chunk.slice(0, nl)).trim(), body: nl < 0 ? '' : chunk.slice(nl + 1) }
  })
  let lastAnswer = -1
  sections.forEach((s, i) => {
    if (ANSWER_HEADING.test(s.heading)) lastAnswer = i
  })
  const items: string[] = []
  sections.forEach((s, i) => {
    if (i <= lastAnswer || !OPEN_HEADING.test(s.heading)) return
    if (/\b(now|all) answered\b/i.test(s.body)) return
    let tableRow = 0
    for (const line of s.body.split('\n')) {
      let item: string | null = null
      if (/^[-*]\s+/.test(line)) item = line.replace(/^[-*]\s+/, '')
      else if (line.startsWith('|')) {
        tableRow += 1
        if (tableRow === 1 || /^\|[\s:|-]+\|?\s*$/.test(line)) continue
        item = line.replace(/^\|/, '').split('|')[0] ?? null
      } else tableRow = 0
      if (item === null || item.trim() === '' || CLOSED_ITEM.test(item)) continue
      items.push(truncate(stripMarkdown(item), 110))
    }
  })
  return { title, items }
}

/** The newest review-notes-YYYY-MM-DD*.md, else review-notes.md, else null. */
export function latestReviewNotes(names: string[]): string | null {
  const dated = names.filter(n => /^review-notes-\d{4}-\d{2}-\d{2}.*\.md$/.test(n)).sort()
  return dated[dated.length - 1] ?? (names.includes('review-notes.md') ? 'review-notes.md' : null)
}

// --- the action and previews -----------------------------------------------------

export const IDLE_ACTION: OpsActionRun = { state: 'idle', startedMs: null, finishedMs: null, exitCode: null, tail: [] }

/** tmp/ops/action.json, written by run_action.sh. */
export function parseActionRun(text: string, tail: string[]): OpsActionRun & { pid: number | null } {
  const raw: unknown = JSON.parse(text)
  if (!isRecord(raw)) throw new Error('action.json is not an object')
  const state = raw.state
  return {
    state: state === 'running' || state === 'ok' || state === 'failed' ? state : 'idle',
    startedMs: parseTimeMs(raw.startedAt),
    finishedMs: parseTimeMs(raw.finishedAt),
    exitCode: typeof raw.exitCode === 'number' ? raw.exitCode : null,
    pid: typeof raw.pid === 'number' ? raw.pid : null,
    tail,
  }
}

/** `stat -f '%m %N'` lines: newest first. */
export function parseStatLines(text: string): OpsPreviewFile[] {
  const out: OpsPreviewFile[] = []
  for (const line of text.split('\n')) {
    const m = /^(\d+) (.+)$/.exec(line)
    if (m === null || m[1] === undefined || m[2] === undefined) continue
    out.push({ name: basename(m[2]), path: m[2], mtimeMs: Number(m[1]) * 1000 })
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** The newest mtime in `stat -f %m` output (seconds), in milliseconds. */
export function newestMtimeMs(text: string): number | null {
  let newest: number | null = null
  for (const line of text.split('\n')) {
    if (!/^\d+$/.test(line.trim())) continue
    const ms = Number(line.trim()) * 1000
    if (newest === null || ms > newest) newest = ms
  }
  return newest
}

export function previewFindArgs(roots: string[]): string[] {
  const names = PREVIEW_EXTENSIONS.flatMap((ext, i) => (i === 0 ? [] : ['-o']).concat(['-iname', `*.${ext}`]))
  return [BIN.find, ...roots, '-type', 'f', '(', ...names, ')', '-exec', BIN.stat, '-f', '%m %N', '{}', '+']
}

const PRUNE = ['.git', 'node_modules', 'build', 'dist', '.dart_tool', 'Pods', 'target', '.venv', '__pycache__']

export function quietFindArgs(worktree: string): string[] {
  const names = PRUNE.flatMap((n, i) => (i === 0 ? [] : ['-o']).concat(['-name', n]))
  return [BIN.find, worktree, '(', ...names, ')', '-prune', '-o', '-type', 'f', '-exec', BIN.stat, '-f', '%m', '{}', '+']
}

// --- the review queue -----------------------------------------------------------

/**
 * The review queue file: one entry per line, tab-separated, the PR number
 * first, an optional label (`r1`) second, further columns ignored. Empty lines,
 * lines starting with `##` and `#` followed by a space are notes. `#` directly
 * followed by a digit or a word is a held entry (`#48`, `#HOLD 48`, `#ERR1 48`):
 * the PR number is the first whole number on the line, the words before it the
 * reason. The one parser of this file: its contract is still being settled.
 */
export function parseReviewQueue(text: string): OpsQueueEntry[] {
  const out: OpsQueueEntry[] = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.trim() === '' || line.startsWith('##') || /^#(\s|$)/.test(line)) continue
    const cols = line.split('\t')
    const first = (cols[0] ?? '').trim()
    const label = str(cols[1])?.trim() ?? null
    if (first.startsWith('#')) {
      const words = first.slice(1).trim().split(/\s+/)
      let at = words.findIndex(w => /^\d+$/.test(w))
      let number = at < 0 ? null : Number(words[at])
      if (number === null) {
        // `#HOLD<TAB>48`: the number in a later column.
        const later = line.slice(first.length).split(/\s+/).find(w => /^\d+$/.test(w))
        if (later === undefined) continue
        number = Number(later)
        at = words.length
      }
      const reason = words.slice(0, at).join(' ').trim()
      out.push({ number, label: at < words.length ? label : null, isHeld: true, reason: reason === '' ? null : reason })
      continue
    }
    const m = /^(\d+)\b/.exec(first)
    if (m?.[1] === undefined) continue
    out.push({ number: Number(m[1]), label, isHeld: false, reason: null })
  }
  return out
}

/** Where a PR stands in the review queue: its 1-based position among the waiting entries, or held. */
export type QueuePlace = { position: number | null; isHeld: boolean; label: string | null; reason: string | null }

/**
 * Each PR's place: a PR listed more than once counts by its last line (the
 * file is appended to, so older lines for it are stale). Positions then count
 * the waiting entries of open PRs in file order (`open` null: GitHub not read
 * yet, every entry counts).
 */
export function queuePlaces(entries: OpsQueueEntry[], open: Set<number> | null): Map<number, QueuePlace> {
  const lastAt = new Map<number, number>()
  entries.forEach((e, i) => lastAt.set(e.number, i))
  const places = new Map<number, QueuePlace>()
  let position = 0
  for (const [i, e] of entries.entries()) {
    if ((open !== null && !open.has(e.number)) || lastAt.get(e.number) !== i) continue
    if (e.isHeld) places.set(e.number, { position: null, isHeld: true, label: e.label, reason: e.reason })
    else places.set(e.number, { position: ++position, isHeld: false, label: e.label, reason: null })
  }
  return places
}

// --- pull requests: the check at head and the stage ------------------------------

/** What the full check says about a PR's head (checks.jsonl), or GitHub's CI rollup without that file. */
export type PrCheck = {
  kind: 'green-head' | 'green-old' | 'green-dirty' | 'failed' | 'none' | 'ci-green' | 'ci-failed' | 'ci-running'
  part: string | null
  atMs: number | null
}

/**
 * The newest full check of the PR's head branch: green at head when its commit
 * is a prefix of the head commit (and the tree was clean), else green on an
 * older commit; failed with its part; none. Without checks.jsonl the head
 * commit's CI rollup stands in.
 */
export function checkAtHead(pr: Pick<OpsPr, 'branch' | 'headOid' | 'ci'>, checks: OpsCheck[], hasChecksFile: boolean): PrCheck {
  if (!hasChecksFile) {
    const kind = pr.ci === 'green' ? 'ci-green' : pr.ci === 'failed' ? 'ci-failed' : pr.ci === 'running' ? 'ci-running' : 'none'
    return { kind, part: null, atMs: null }
  }
  const c = checks.filter(x => x.branch === pr.branch).sort((a, b) => b.timeMs - a.timeMs)[0]
  if (c === undefined) return { kind: 'none', part: null, atMs: null }
  if (c.result === 'failed') return { kind: 'failed', part: c.part, atMs: c.timeMs }
  const isHead = c.commit !== null && pr.headOid !== null && pr.headOid.startsWith(c.commit)
  return { kind: !isHead ? 'green-old' : c.isClean === false ? 'green-dirty' : 'green-head', part: null, atMs: c.timeMs }
}

export function isGreenAtHead(check: PrCheck): boolean {
  return check.kind === 'green-head' || check.kind === 'ci-green'
}

/** An open PR with the facts its stage is decided on. */
export type PrFacts = OpsPr & {
  check: PrCheck
  /** The open PR whose head branch this PR's base is; null when it targets no open PR. */
  stackedOn: number | null
  /** A review bot is configured (its login known). */
  botOn: boolean
}

export type Stage = 'Conflict' | 'Check' | 'Fix' | 'Review' | 'Queue' | 'Held' | 'Merge' | 'Draft' | 'Open'

/**
 * The stage rules, first match wins. One table, so the order and each test
 * can change in one place (the rules are still being settled with the owner).
 */
export const STAGE_RULES: { stage: Stage; when: (pr: PrFacts, place: QueuePlace | undefined) => boolean }[] = [
  { stage: 'Conflict', when: pr => pr.mergeable === 'CONFLICTING' },
  // A draft nobody checked yet is just a draft; one with a check line is held to it.
  { stage: 'Draft', when: pr => pr.isDraft && pr.check.kind === 'none' },
  { stage: 'Check', when: pr => !isGreenAtHead(pr.check) },
  // Asked for, held or queued for the next round: it waits for the bot, not for an agent.
  { stage: 'Review', when: pr => pr.isRequested },
  { stage: 'Held', when: (_pr, place) => place?.isHeld === true },
  { stage: 'Queue', when: (_pr, place) => place?.position != null },
  { stage: 'Fix', when: pr => pr.threadsOpen > 0 || pr.bot?.result === 'findings' },
  {
    stage: 'Merge',
    when: pr =>
      !pr.isDraft &&
      isGreenAtHead(pr.check) &&
      (!pr.botOn || (pr.bot !== null && pr.bot.isAtHead && pr.bot.result === 'clean')) &&
      pr.threadsOpen === 0 &&
      pr.mergeable !== 'CONFLICTING',
  },
  { stage: 'Draft', when: pr => pr.isDraft },
  { stage: 'Open', when: () => true },
]

/** Where a PR is: the first rule of STAGE_RULES that holds. */
export function stageOf(pr: PrFacts, queue: Map<number, QueuePlace>): Stage {
  const place = queue.get(pr.number)
  return STAGE_RULES.find(r => r.when(pr, place))?.stage ?? 'Open'
}

/** The list's order of stages; inside a stage by queue position, then PR number. */
export const STAGE_ORDER: Stage[] = ['Merge', 'Fix', 'Check', 'Conflict', 'Review', 'Queue', 'Held', 'Open', 'Draft']

export type PrRow = PrFacts & { stage: Stage; place: QueuePlace | null }

/** Every open PR with its facts and stage, in the list's order. */
export function prRows(snap: Pick<OpsSnapshot, 'prs' | 'checks' | 'hasChecksFile' | 'queue' | 'botLogin'>): PrRow[] {
  const open = snap.prs.open
  const byBranch = new Map(open.map(p => [p.branch, p.number]))
  const places = queuePlaces(snap.queue?.entries ?? [], snap.prs.fetchedAtMs === null ? null : new Set(open.map(p => p.number)))
  const rows = open.map((pr): PrRow => {
    const base = pr.base === null ? undefined : byBranch.get(pr.base)
    const facts: PrFacts = {
      ...pr,
      check: checkAtHead(pr, snap.checks, snap.hasChecksFile),
      stackedOn: base === undefined || base === pr.number ? null : base,
      botOn: snap.botLogin !== null,
    }
    return { ...facts, stage: stageOf(facts, places), place: places.get(pr.number) ?? null }
  })
  return rows.sort(
    (a, b) =>
      STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) ||
      (a.place?.position ?? 0) - (b.place?.position ?? 0) ||
      a.number - b.number,
  )
}

/** The open-PR gate as lead_status.py keeps it: closed at the limit, open again only below the resume count. */
export function gateState(gate: OpsGate, open: number | null): 'open' | 'closed' {
  const previous = gate.recorded ?? 'open'
  if (open === null) return previous
  if (open >= gate.limit) return 'closed'
  if (open < gate.resume) return 'open'
  return previous
}

// --- agents: live, dead, finished, parked ----------------------------------------

export type AgentFate = 'parked' | 'live' | 'inproc' | 'finished' | 'dead'

/**
 * Where a status.json entry stands; the one place this is decided (the rule is
 * still being settled with the owner). Parked: its own `state` is one of
 * NO_SLOT_STATES. Live: its session answers. In-process: it names no session,
 * so it counts while listed. Otherwise, as needs_lead.py wakes the lead: a
 * report (tmp/ops/reports/<sessionName or name>.md) newer than its `startedAt`
 * means finished; no `startedAt` counts as reported (nothing to compare with);
 * else it died without reporting.
 */
export function agentFate(
  a: Pick<RawAgent, 'state' | 'kind' | 'sessionName' | 'sessionId' | 'startedMs'>,
  isLive: boolean,
  reportMs: number | null,
): AgentFate {
  if (a.state !== null && NO_SLOT_STATES.includes(a.state)) return 'parked'
  if (isLive) return 'live'
  if (!isSessionAgent(a)) return 'inproc'
  if (a.startedMs === null) return 'finished'
  return reportMs !== null && reportMs > a.startedMs ? 'finished' : 'dead'
}

/** A background session's agent (kind bg, or a session name or id recorded), not an in-process one. */
export function isSessionAgent(a: Pick<RawAgent, 'kind' | 'sessionName' | 'sessionId'>): boolean {
  return a.kind === 'bg' || a.sessionName !== null || a.sessionId !== null
}

/** The agent's session among `sessions`: by session id, else by session name (background sessions only). */
export function sessionOf(a: Pick<RawAgent, 'kind' | 'name' | 'sessionName' | 'sessionId'>, sessions: OpsSession[]): OpsSession | undefined {
  if (a.sessionId !== null) {
    const byId = sessions.find(x => x.sessionId === a.sessionId)
    if (byId !== undefined) return byId
  }
  const name = a.sessionName ?? (a.kind === 'bg' ? a.name : null)
  return name === null ? undefined : sessions.find(x => x.kind === 'bg' && x.name === name)
}

/** A live agent's state from its registry status: waiting stays waiting; then stalled; idle; else running (busy, shell). */
export function liveAgentState(status: OpsSession['status'], isStalled: boolean): OpsAgentState {
  if (status === 'waiting') return 'waiting'
  if (isStalled) return 'stalled'
  return status === 'idle' ? 'idle' : 'running'
}

/** The agents that hold a slot: all but finished and parked ones. */
export function holdsSlot(a: Pick<OpsAgent, 'state'>): boolean {
  return a.state !== 'finished' && a.state !== 'parked'
}

// --- the two tiers -------------------------------------------------------------------

type FileMemo = { size: number; mtimeMs: number; value?: unknown; error?: string }

export type Cache = {
  /** When the slow tier last started (0: never). */
  slowAtMs: number
  /** When it last finished; null before the first run. */
  slowDoneMs: number | null
  slowErrors: string[]
  worktrees: Worktree[]
  quiet: Record<string, number | null>
  /** Branches of live and in-process agents: the slow tier scans only their worktrees. */
  liveBranches: string[]
  prs: OpsPrs
  nameWithOwner: string | null
  /** When this session last called gh for the PRs (0: never); its own stored answer never spares a call. */
  ownGhCallMs: number
  decisions: OpsDocItems | null
  reviewNotes: OpsDocItems | null
  previews: OpsPreviewGroup[]
  paths: Record<string, boolean>
  cwdByPid: Record<string, string | null>
  /** Which account lists each background session (slow reader). */
  accountByName: Record<string, OpsAccount>
  /** Parsed files by key, kept while their size and mtime stay the same. */
  files: Record<string, FileMemo>
  sessionFiles: Record<string, { mtimeMs: number; size: number | null; session: OpsSession | null }>
}

export const NO_PRS: OpsPrs = { open: [], mergedToday: [], error: null, fetchedAtMs: null }

export function newCache(): Cache {
  return {
    slowAtMs: 0,
    slowDoneMs: null,
    slowErrors: [],
    worktrees: [],
    quiet: {},
    liveBranches: [],
    prs: NO_PRS,
    nameWithOwner: null,
    ownGhCallMs: 0,
    decisions: null,
    reviewNotes: null,
    previews: [],
    paths: {},
    cwdByPid: {},
    accountByName: {},
    files: {},
    sessionFiles: {},
  }
}

export type CollectContext = {
  repo: string
  config: OpsConfig
  nowMs: number
  /** Call GitHub even when another session's answer is under a minute old (a press, /ops). */
  isGhForced?: boolean
}

export function emptySnapshot(nowMs: number, repo: string | null, config: OpsConfig, error: string | null): OpsSnapshot {
  return {
    atMs: nowMs,
    repo,
    owner: config.owner,
    priority: null,
    statusUpdatedMs: null,
    agentLimit: config.agentCap,
    statusFile: { mtimeMs: null, error: null },
    agents: [],
    locks: [],
    lockTimeouts: Object.fromEntries(config.locks.map(l => [l.name, l.timeoutMin])),
    tickets: [],
    backlog: null,
    backlogError: null,
    signoff: [],
    decisions: null,
    reviewNotes: null,
    checks: [],
    checkStrips: [],
    hasChecksFile: false,
    mainBranch: config.mainBranch,
    sessions: [],
    heartbeatName: config.heartbeatName,
    heartbeatMs: null,
    heartbeatAccount: null,
    lanes: config.lanes,
    usageOn: config.usage,
    usage: [],
    accountLabels: { main: config.accounts.main ?? ACCOUNT_LABELS.main, agents: config.accounts.agents ?? ACCOUNT_LABELS.agents },
    prs: NO_PRS,
    botLogin: botLoginFor(config),
    queue: null,
    gate: config.openPrLimit === null ? null : { limit: config.openPrLimit, resume: Math.min(config.openPrResume ?? config.openPrLimit, config.openPrLimit), recorded: null },
    panel: config.panel,
    slowAtMs: null,
    action: config.action,
    actionRun: IDLE_ACTION,
    previews: [],
    errors: error === null ? [] : [error],
  }
}

/** A snapshot of this version's shape (one an older version stored is redrawn from scratch). */
export function isSnapshot(v: unknown): v is OpsSnapshot {
  return isRecord(v) && isRecord(v.statusFile) && isRecord(v.panel) && isRecord(v.prs) && Array.isArray(v.signoff) && Array.isArray(v.agents)
}

/** A stored GitHub answer (`$.store`), checked: another version may have written it. */
export function storedPrs(v: unknown): OpsPrs | null {
  if (!isRecord(v) || typeof v.fetchedAtMs !== 'number' || !Array.isArray(v.open) || !Array.isArray(v.mergedToday)) return null
  if (!v.open.every(p => isRecord(p) && typeof p.number === 'number' && typeof p.threadsOpen === 'number')) return null
  return { open: v.open as OpsPr[], mergedToday: v.mergedToday as OpsMergedPr[], error: null, fetchedAtMs: v.fetchedAtMs, isCapped: v.isCapped === true }
}

/** The `$.store` key of a repo's GitHub answer. */
export function prsKey(repo: string): string {
  return `prs:${repo}`
}

/** After a reload: the slow values of the last snapshot, so the first paint keeps them. */
export function seedCache(cache: Cache, snap: OpsSnapshot): void {
  if ((snap.prs.fetchedAtMs ?? 0) > (cache.prs.fetchedAtMs ?? 0)) cache.prs = snap.prs
  cache.decisions ??= snap.decisions
  cache.reviewNotes ??= snap.reviewNotes
  if (cache.previews.length === 0) cache.previews = snap.previews
  cache.slowDoneMs ??= snap.slowAtMs
}

/** On first paint: another session's stored GitHub answer, with its true age, while the own call runs. */
export async function seedPrs(io: Io, repo: string, cache: Cache): Promise<void> {
  if (io.shared === undefined) return
  const stored = storedPrs(await io.shared.get(prsKey(repo)).catch(() => undefined))
  if (stored !== null && (stored.fetchedAtMs ?? 0) > (cache.prs.fetchedAtMs ?? 0)) cache.prs = stored
}

async function runOk(io: Io, argv: string[], cwd?: string, timeoutMs?: number): Promise<string> {
  const r = await io.run(argv, cwd, timeoutMs)
  if (r.exitCode !== 0) throw new Error(`${basename(argv[0] ?? '?')} exited ${r.exitCode}: ${truncate(r.stderr, 120)}`)
  return r.stdout
}

async function nowOf(io: Io, ctx: CollectContext): Promise<number> {
  return io.now === undefined ? ctx.nowMs : io.now().catch(() => ctx.nowMs)
}

/**
 * A file parsed once per change: stat first, and `load` again only when its
 * size or mtime moved. Null when the file is missing; a load that failed throws
 * again (from memory) until the file changes.
 */
async function memo<T>(io: Io, cache: Cache, key: string, path: string, load: () => Promise<T>): Promise<{ value: T; mtimeMs: number } | null> {
  const st = await io.stat(path)
  if (st === null) {
    delete cache.files[key]
    return null
  }
  const hit = cache.files[key]
  if (hit !== undefined && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    if (hit.error !== undefined) throw new Error(hit.error)
    return { value: hit.value as T, mtimeMs: st.mtimeMs }
  }
  try {
    const value = await load()
    cache.files[key] = { size: st.size, mtimeMs: st.mtimeMs, value }
    return { value, mtimeMs: st.mtimeMs }
  } catch (err) {
    cache.files[key] = { size: st.size, mtimeMs: st.mtimeMs, error: errText(err) }
    throw err
  }
}

/** Which of `pids` run, by one `ps`; null when ps could not answer. */
async function alivePids(io: Io, pids: number[]): Promise<Set<number> | null> {
  if (pids.length === 0) return new Set()
  const r = await io.run([BIN.ps, '-o', 'pid=', '-p', pids.join(',')], undefined, 5_000).catch(() => null)
  // ps exits 1 when none of them runs.
  if (r === null || (r.exitCode !== 0 && r.exitCode !== 1)) return null
  return new Set(r.stdout.split('\n').map(l => Number(l.trim())).filter(n => Number.isInteger(n) && n > 0))
}

/**
 * The fast tier: files and one `ps`, every refresh period. Slow values (PRs,
 * quiet minutes, accounts, previews, docs) come from the cache as the slow
 * tier left them. Never throws: a failed reader adds a line to `errors`.
 */
export async function collectFast(io: Io, ctx: CollectContext, cache: Cache): Promise<OpsSnapshot> {
  const { repo, config, nowMs } = ctx
  const ops = `${repo}/tmp/ops`
  const snap = emptySnapshot(nowMs, repo, config, null)
  const errors = snap.errors
  const guard = async (label: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work()
    } catch (err) {
      errors.push(`${label}: ${errText(err)}`)
    }
  }
  const locksDir = resolveLocksDir(await io.agentLocksEnv().catch(() => undefined), config, repo)

  let st: StatusFile | null = null
  try {
    const path = `${ops}/status.json`
    const got = await memo(io, cache, 'status', path, async () => parseStatus(await io.read(path)))
    if (got === null) throw new Error('missing')
    st = got.value
    snap.statusFile = { mtimeMs: got.mtimeMs, error: null }
  } catch (err) {
    snap.statusFile = { mtimeMs: null, error: errText(err) }
    errors.push(`status.json: ${errText(err)}`)
  }

  try {
    const path = `${ops}/backlog.json`
    const got = await memo(io, cache, `backlog ${JSON.stringify(config.lanes)}`, path, async () => parseBacklog(await io.read(path), config.lanes))
    if (got !== null) {
      snap.backlog = got.value
      if (got.value.lanes.length > 0) snap.lanes = got.value.lanes
    }
  } catch (err) {
    snap.backlogError = errText(err)
    errors.push(`backlog.json: ${errText(err)}`)
  }

  // Plan usage per account, only when `usage` is on: the agents' account only when agents run on it.
  if (config.usage) {
    for (const acc of config.agentsAccount ? (['main', 'agents'] as const) : (['main'] as const)) {
      const label = snap.accountLabels[acc]
      const path = `${ops}/usage/${acc}.json`
      try {
        const got = await memo(io, cache, `usage ${acc} ${label}`, path, async () => parseUsage(await io.read(path), acc, label, nowMs))
        if (got === null) throw new Error('missing')
        const u = got.value
        snap.usage.push({ ...u, isStale: u.readAtMs === null || nowMs - u.readAtMs >= USAGE_STALE_MS })
      } catch (err) {
        const missing = errText(err) === 'missing'
        snap.usage.push({ account: acc, label, plan: null, windows: [], readAtMs: null, isStale: true, error: missing ? 'no reading yet' : `unreadable: ${errText(err)}` })
      }
    }
  }

  // The session registry: each file re-read only when it changed.
  const registry: OpsSession[] = []
  await guard('sessions', async () => {
    const home = io.homeEnv === undefined ? undefined : await io.homeEnv().catch(() => undefined)
    if (home === undefined || home.trim() === '') return
    const dir = `${home.replace(/\/+$/, '')}/.claude/sessions`
    const entries = await io.list(dir).catch(() => [] as DirEntry[])
    const seen = new Set<string>()
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue
      seen.add(entry.name)
      const hit = cache.sessionFiles[entry.name]
      let session: OpsSession | null
      if (hit !== undefined && hit.mtimeMs === entry.mtimeMs && hit.size === (entry.size ?? null)) session = hit.session
      else {
        session = parseSession(await io.read(`${dir}/${entry.name}`).catch(() => ''))
        cache.sessionFiles[entry.name] = { mtimeMs: entry.mtimeMs, size: entry.size ?? null, session }
      }
      if (session !== null) registry.push(session)
    }
    for (const name of Object.keys(cache.sessionFiles)) if (!seen.has(name)) delete cache.sessionFiles[name]
  })

  // The action's last run (its pid is asked with the sessions').
  let actionPid: number | null = null
  if (config.action !== null) {
    await guard('action', async () => {
      const path = `${ops}/action.json`
      const log = `${ops}/action.log`
      const got = await memo(io, cache, 'action', path, async () => io.read(path))
      if (got === null) return
      const tail = await memo(io, cache, 'action log', log, async () =>
        (await runOk(io, [BIN.tail, '-n', '8', log])).split('\n').filter(l => l.trim() !== ''),
      ).catch(() => null)
      const { pid, ...run } = parseActionRun(got.value, tail?.value ?? [])
      snap.actionRun = run
      if (run.state === 'running') actionPid = pid
    })
  }

  // One `ps` for every pid: the registry's sessions and a running action.
  const pids = [...new Set([...registry.map(x => x.pid), ...(actionPid === null ? [] : [actionPid])])]
  const alive = await alivePids(io, pids)
  if (alive === null && pids.length > 0) errors.push('sessions: ps did not answer, every session counts as live')
  const isAlive = (pid: number): boolean => alive === null || alive.has(pid)
  const sessions = registry.filter(x => isAlive(x.pid))
  if (snap.actionRun.state === 'running' && (actionPid === null || !isAlive(actionPid))) {
    // A run killed outside the runner leaves "running" behind.
    snap.actionRun = { ...snap.actionRun, state: 'stopped' }
  }

  // Sessions of this repo (the main checkout or a worktree inside it), plus
  // any background session status.json names: other repos' sessions stay out.
  const named = new Set(st?.agents.map(a => a.sessionName ?? a.name) ?? [])
  const isHere = (x: OpsSession): boolean => x.cwd === null || x.cwd === repo || x.cwd.startsWith(`${repo}/`)
  snap.sessions = sessions.filter(x => (x.kind === 'bg' && (isHere(x) || named.has(x.name))) || (x.name === config.heartbeatName && isHere(x)))
  snap.heartbeatAccount = cache.accountByName[config.heartbeatName] ?? null

  if (st !== null) {
    snap.priority = st.priority
    snap.statusUpdatedMs = st.updatedMs
    snap.agentLimit = st.agentLimit ?? config.agentCap
    const liveBranches: string[] = []
    for (const a of st.agents) {
      const trees = branchesOf(a.branch)
        .map(b => cache.worktrees.find(w => w.branch === b)?.path)
        .filter((p): p is string => p !== undefined)
      const live = sessionOf(a, sessions)
      let reportMs: number | null = null
      const isParked = a.state !== null && NO_SLOT_STATES.includes(a.state)
      if (!isParked && live === undefined && isSessionAgent(a) && a.startedMs !== null) {
        const report = await io.stat(`${ops}/reports/${a.sessionName ?? a.name}.md`).catch(() => null)
        reportMs = report?.mtimeMs ?? null
      }
      const fate = agentFate(a, live !== undefined, reportMs)
      const isWorking = fate === 'live' || fate === 'inproc'
      if (isWorking) liveBranches.push(...branchesOf(a.branch))
      const newest = isWorking ? trees.map(t => cache.quiet[t] ?? null).filter((m): m is number => m !== null) : []
      const quietMinutes = newest.length === 0 ? null : Math.floor((nowMs - Math.max(...newest)) / 60_000)
      const isStalled = quietMinutes !== null && quietMinutes >= config.stallMinutes
      const state: OpsAgentState =
        fate === 'parked' ? 'parked'
        : fate === 'finished' ? 'finished'
        : fate === 'dead' ? 'dead'
        : fate === 'inproc' ? (isStalled ? 'stalled' : 'running')
        : liveAgentState(live?.status ?? null, isStalled)
      let sinceMs: number | null = null
      if (live !== undefined && (state === 'idle' || state === 'waiting')) sinceMs = live.statusSinceMs
      if (state === 'dead') sinceMs = sessionOf(a, registry)?.updatedMs ?? a.startedMs
      const agent: OpsAgent = {
        ...a,
        lane: agentLane(a, snap.backlog, snap.lanes),
        account: cache.accountByName[a.sessionName ?? a.name] ?? a.account,
        idleMinutes: live !== undefined && live.status === 'idle' && live.statusSinceMs !== null ? Math.max(0, Math.floor((nowMs - live.statusSinceMs) / 60_000)) : null,
        worktrees: trees,
        quietMinutes,
        isStalled,
        liveState: isSessionAgent(a) ? (live === undefined ? 'gone' : (live.status ?? 'busy')) : null,
        state,
        recorded: a.state,
        sinceMs,
      }
      snap.agents.push(agent)
    }
    cache.liveBranches = liveBranches
    const items = orderSignoff(st.signoff, repo, config.signoffKinds)
    for (const item of items) {
      for (const ref of item.where) {
        if (ref.path === null) continue
        const known = cache.paths[ref.path]
        const isThere = known === undefined ? await io.exists(ref.path).catch(() => false) : known
        cache.paths[ref.path] = isThere
        if (!isThere) ref.path = null
      }
    }
    snap.signoff = items
    if (snap.gate !== null) snap.gate = { ...snap.gate, recorded: st.gateRecorded }
  }
  const agents: RawAgent[] = st === null ? [] : st.agents

  // Locks and tickets: <locks>/locks/<name>.lock and <locks>/locks/<name>.queue (queue.sh).
  const who = async (pid: number): Promise<string | null> => {
    const key = String(pid)
    if (!(key in cache.cwdByPid)) {
      const r = await io.run([BIN.lsof, '-a', '-p', key, '-d', 'cwd', '-Fn'], undefined, 5_000).catch(() => null)
      cache.cwdByPid[key] = r === null || r.exitCode !== 0 ? null : parseLsofCwd(r.stdout)
    }
    const cwd = cache.cwdByPid[key] ?? null
    return cwd === null ? null : describeDir(cwd, cache.worktrees, agents, repo)
  }
  for (const { name } of config.locks) {
    await guard(`${name} lock`, async () => {
      const dir = `${locksDir}/locks/${name}.lock`
      const lock: OpsLock = { queue: name, isHeld: false, pid: null, who: null, sinceMs: null }
      if (await io.exists(dir)) {
        lock.isHeld = true
        const owner = await io.read(`${dir}/owner`).catch(() => null)
        const pid = owner === null ? NaN : Number(owner.trim())
        if (Number.isInteger(pid) && pid > 0) {
          lock.pid = pid
          lock.who = await who(pid)
          lock.sinceMs = await io.mtimeMs(`${dir}/owner`).catch(() => null)
        } else {
          lock.sinceMs = await io.mtimeMs(dir).catch(() => null)
        }
      }
      snap.locks.push(lock)
      const qdir = `${locksDir}/locks/${name}.queue`
      const names = (await io.exists(qdir)) ? (await io.list(qdir)).map(e => e.name) : []
      const tickets: OpsTicket[] = []
      for (const ticketName of names) {
        const t = parseTicketName(ticketName)
        if (t === null || t.pid === lock.pid) continue
        tickets.push({ queue: name, pid: t.pid, who: await who(t.pid), sinceMs: t.sinceMs })
      }
      snap.tickets.push(...tickets.sort((a, b) => a.sinceMs - b.sinceMs))
    })
  }
  // A pid's folder never changes; forget pids no longer in a lock or ticket.
  const livePids = new Set([...snap.locks.map(l => String(l.pid)), ...snap.tickets.map(t => String(t.pid))])
  for (const key of Object.keys(cache.cwdByPid)) if (!livePids.has(key)) delete cache.cwdByPid[key]

  await guard('checks.jsonl', async () => {
    const path = `${ops}/checks.jsonl`
    const got = await memo(io, cache, 'checks', path, async () => {
      const text = await runOk(io, [BIN.tail, '-n', '400', path])
      return { checks: parseChecks(text), strips: parseCheckHistory(text) }
    })
    snap.hasChecksFile = got !== null
    if (got === null) return
    snap.checks = got.value.checks
    snap.checkStrips = got.value.strips
  })

  // The heartbeat rewrites its state file at every check: its age is the heartbeat's pulse.
  snap.heartbeatMs = (await io.stat(`${ops}/heartbeat_state.json`).catch(() => null))?.mtimeMs ?? null

  const spec = config.reviewQueue
  if (spec !== null) {
    const path = inRepo(spec.path, repo)
    try {
      const got = await memo(io, cache, `queue ${path}`, path, async () => parseReviewQueue(await io.read(path)))
      if (got !== null) snap.queue = { entries: got.value, logLine: null, logMtimeMs: null, error: null }
    } catch (err) {
      snap.queue = { entries: [], logLine: null, logMtimeMs: null, error: errText(err) }
    }
    if (snap.queue !== null && spec.log !== null) {
      const log = inRepo(spec.log, repo)
      const got = await memo(io, cache, `queue log ${log}`, log, async () => {
        const lines = (await runOk(io, [BIN.tail, '-n', '20', log])).split('\n').filter(l => l.trim() !== '')
        return lines[lines.length - 1]?.trim() ?? null
      }).catch(() => null)
      if (got !== null) snap.queue = { ...snap.queue, logLine: got.value, logMtimeMs: got.mtimeMs }
    }
  }

  // What the slow tier left: GitHub, docs, previews (only the recent ones).
  const cutoff = nowMs - config.panel.previewsHours * 3_600_000
  snap.prs = cache.prs
  snap.decisions = cache.decisions
  snap.reviewNotes = cache.reviewNotes
  snap.previews = cache.previews
    .map(g => ({ ...g, files: g.files.filter(f => f.mtimeMs >= cutoff) }))
    .filter(g => g.files.length > 0)
  snap.slowAtMs = cache.slowDoneMs
  errors.push(...cache.slowErrors)
  return snap
}

/** `owner/name` of the repo: the origin remote, else what gh says. */
async function repoName(io: Io, repo: string, gh: string): Promise<string> {
  const r = await io.run([BIN.git, '-C', repo, 'remote', 'get-url', 'origin'], repo, 10_000).catch(() => null)
  const fromRemote = r !== null && r.exitCode === 0 ? parseRemote(r.stdout) : null
  if (fromRemote !== null) return fromRemote
  const name = (await runOk(io, [gh, 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], repo, 20_000)).trim()
  if (!/^[^/\s]+\/[^/\s]+$/.test(name)) throw new Error('gh repo view named no owner/name')
  return name
}

/**
 * The open PRs: a stored answer that another session fetched since this
 * session's own last call, and younger than `shareMs`, stands in for a call
 * (a session's own answer never does, or a lone session would refresh only
 * every second pass); else one GraphQL call. Forced: always a call. A failed
 * call keeps the last good lists, with the error.
 */
async function readPrs(io: Io, ctx: CollectContext, cache: Cache): Promise<void> {
  const { repo, config } = ctx
  const key = prsKey(repo)
  const stored = io.shared === undefined ? null : storedPrs(await io.shared.get(key).catch(() => undefined))
  if (stored !== null && (stored.fetchedAtMs ?? 0) > (cache.prs.fetchedAtMs ?? 0)) cache.prs = stored
  const isOthers = stored !== null && (stored.fetchedAtMs ?? 0) > cache.ownGhCallMs
  if (ctx.isGhForced !== true && isOthers && stored !== null && (await nowOf(io, ctx)) - (stored.fetchedAtMs ?? 0) < DEFAULTS.shareMs) return
  cache.ownGhCallMs = await nowOf(io, ctx)
  try {
    cache.nameWithOwner ??= await repoName(io, repo, config.gh)
    const login = botLoginFor(config)
    const today = dayStartMs(await nowOf(io, ctx))
    // Page after page while GitHub says there is more, so no open PR drops off; one call as a rule.
    const open: OpsPr[] = []
    let mergedToday: OpsMergedPr[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const r = await io.run(prQueryArgs(config.gh, cache.nameWithOwner, login, cursor), repo, 30_000)
      if (r.exitCode !== 0) throw new Error(truncate(r.stderr.trim() || r.stdout, 120) || `exited ${r.exitCode}`)
      const page = parsePrGraph(r.stdout, login, today)
      open.push(...page.open)
      if (pages === 0) mergedToday = page.mergedToday
      cursor = page.next
      pages += 1
    } while (cursor !== null && pages < PR_PAGES)
    const at = await nowOf(io, ctx)
    const unique = [...new Map(open.map(p => [p.number, p])).values()].sort((a, b) => b.number - a.number)
    cache.prs = { open: unique, mergedToday, error: null, fetchedAtMs: at, isCapped: cursor !== null }
    // Our own answer, stored under `at`: not "another session's" at the next pass.
    cache.ownGhCallMs = at
    if (io.shared !== undefined) await io.shared.set(key, cache.prs).catch(() => undefined)
  } catch (err) {
    cache.prs = { ...cache.prs, error: `gh: ${errText(err)}` }
  }
}

/**
 * The slow tier: worktrees and the quiet scans of the live agents' worktrees,
 * the account lists, GitHub, the decision log, review notes and previews.
 * Each keeps its last good value when it fails.
 */
export async function collectSlow(io: Io, ctx: CollectContext, cache: Cache, onPrs?: () => Promise<void>): Promise<void> {
  const { repo, config, nowMs } = ctx
  cache.slowAtMs = nowMs
  const errors: string[] = []
  const guard = async (label: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work()
    } catch (err) {
      errors.push(`${label}: ${errText(err)}`)
    }
  }
  const scans = async (): Promise<void> => {
    await guard('worktrees', async () => {
      cache.worktrees = parseWorktrees(await runOk(io, [BIN.git, '-C', repo, 'worktree', 'list', '--porcelain'], repo))
    })
    // Quiet minutes only for the worktrees of agents that work now.
    const trees = [...new Set(cache.liveBranches.map(b => cache.worktrees.find(w => w.branch === b)?.path).filter((p): p is string => p !== undefined))]
    await Promise.all(
      trees.map(tree =>
        guard(`quiet ${basename(tree)}`, async () => {
          const out = await io.run(quietFindArgs(tree), tree, 20_000)
          cache.quiet[tree] = newestMtimeMs(out.stdout)
        }),
      ),
    )
    for (const tree of Object.keys(cache.quiet)) if (!trees.includes(tree)) delete cache.quiet[tree]
  }

  // Which account runs each background session: each account's service lists only its own.
  const accounts = async (): Promise<void> => {
    if (!config.agentsAccount) return
    await guard('accounts', async () => {
      const lists: [OpsAccount, string[]][] = [
        ['main', [config.claude, 'agents', '--json', '--all']],
        ['agents', [`${repo}/${config.toolsDir}/claude-agents.sh`, 'agents', '--json', '--all']],
      ]
      const found: Record<string, OpsAccount> = {}
      let isAnswered = false
      const answers = await Promise.all(lists.map(([, argv]) => io.run(argv, repo, 20_000).catch(() => null)))
      lists.forEach(([acc], i) => {
        const r = answers[i]
        if (r === null || r === undefined || r.exitCode !== 0) return
        try {
          for (const n of parseAgentNames(r.stdout)) found[n] = acc
          isAnswered = true
        } catch {
          // not JSON: this account's list stays empty
        }
      })
      // Neither list answered: keep the last good one.
      if (isAnswered) cache.accountByName = found
    })
  }

  // GitHub beside the scans, not behind them: the PR list is drawn as soon as it is here.
  const prs = async (): Promise<void> => {
    await readPrs(io, ctx, cache)
    if (onPrs !== undefined) await guard('draw', onPrs)
  }

  await Promise.all([scans(), accounts(), prs()])

  if (config.decisionLog === null) cache.decisions = null
  else {
    const file = inRepo(config.decisionLog, repo)
    const last = cache.decisions
    cache.decisions = await io
      .read(file)
      .then(md => ({ file, title: 'Decision log', items: parseProposedDecisions(md), error: null }))
      .catch((err: unknown) => ({ file, title: 'Decision log', items: last?.file === file ? last.items : [], error: errText(err) }))
  }

  if (config.reviewNotesDir === null) cache.reviewNotes = null
  else {
    const dir = inRepo(config.reviewNotesDir, repo)
    const last = cache.reviewNotes
    let notesFile: string | null = null
    cache.reviewNotes = await io
      .list(dir)
      .then(async entries => {
        const name = latestReviewNotes(entries.map(e => e.name))
        if (name === null) return { file: null, title: 'Review notes', items: [], error: null }
        notesFile = `${dir}/${name}`
        const parsed = parseReviewNotes(await io.read(notesFile))
        return { file: notesFile, title: parsed.title, items: parsed.items, error: null }
      })
      .catch((err: unknown) => ({ file: notesFile, title: last?.title ?? 'Review notes', items: last?.items ?? [], error: errText(err) }))
  }

  // Each configured preview folder that exists: its three newest files.
  await guard('previews', async () => {
    const previews: OpsPreviewGroup[] = []
    for (const folder of config.previews) {
      const root = inRepo(folder, repo)
      if (!(await io.exists(root))) continue
      const r = await io.run(previewFindArgs([root]), undefined, 20_000)
      const files = parseStatLines(r.stdout).slice(0, 3)
      if (files.length > 0) previews.push({ label: basename(root), files })
    }
    cache.previews = previews.sort((a, b) => (b.files[0]?.mtimeMs ?? 0) - (a.files[0]?.mtimeMs ?? 0))
  })
  // Linked paths are checked again at the next fast read.
  cache.paths = {}
  cache.slowErrors = errors
  cache.slowDoneMs = await nowOf(io, ctx)
}

/** Both tiers at once, fast, slow, fast (the text preview and the tests). */
export async function collect(io: Io, ctx: CollectContext, cache: Cache): Promise<OpsSnapshot> {
  await collectFast(io, ctx, cache)
  await collectSlow(io, ctx, cache)
  return collectFast(io, ctx, cache)
}
