// Ops panel: a pane that shows what needs the owner, the agents, the open PRs
// by stage, the backlog and the machinery (locks, checks, previews, the action
// button). Data readers: data.ts; drawing: view.ts.
//
// Two refresh tiers that never wait for each other: the fast one (files, one
// `ps`) every `refreshSeconds`, the slow one (GitHub, worktree scans, account
// lists, previews, docs) every minute. A fast result is drawn at once; a slow
// one is drawn when it arrives. Both run only while the pane is placed.
//
// `$` is only handed to functions declared at the top of this file, so
// `claude plugin validate` can list every call the mod makes.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { OpsConfig, OpsFolds } from '../types'
import {
  BIN,
  DEFAULTS,
  LOCAL_CONFIG,
  PROJECT_CONFIG,
  collectFast,
  collectSlow,
  inRepo,
  isSnapshot,
  newCache,
  parseConfig,
  seedCache,
  seedPrs,
} from './data.ts'
import type { Io } from './data.ts'
import { renderPanel } from './view.ts'
import type { FoldKey, PanelActions } from './view.ts'

const PANE = 'foreman'
const snapshot = atom({ plugin: 'foreman', key: 'snapshot' } as const, null)
const isConfirming = atom({ plugin: 'foreman', key: 'isConfirming' } as const, false)
const notice = atom({ plugin: 'foreman', key: 'notice' } as const, null)
const folds = atom({ plugin: 'foreman', key: 'folds' } as const, null)

/** A notice clears itself after this long. */
const NOTICE_MS = 30_000
/** The watchdog re-arms the timer when no tick came for this many periods. */
const WATCHDOG_PERIODS = 3

type Context = { repo: string; config: OpsConfig; stamp: string }
type Timer = ReturnType<EngineInterface['clock']['every']>

// Module state: rebuilt on a reload (the snapshot in `$.state` seeds the slow values back).
const cache = newCache()
let ctx: Context | null = null
let timer: Timer | null = null
let periodMs: number = DEFAULTS.refreshSeconds * 1000
let lastTickMs = 0
let isFastBusy = false
let isFastPending = false
let isSlowBusy = false
let isSlowPending = false
/** A slow run asked for while one ran was a press or /ops: it calls GitHub. */
let isSlowPendingForced = false
let wasPlaced = false
let isSeeded = false
let noticeSeq = 0
let noticeAtMs: number | null = null

function lastLine(text: string): string {
  return text.trim().split('\n').pop()?.slice(0, 200) ?? ''
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Our work inside an engine hook, awaited: a failure is one debug line, never the hook's. */
async function guarded($: EngineInterface, what: string, work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (err) {
    try {
      $.ui.log(`foreman: ${what} failed: ${errorText(err)}`, { to: 'debug' })
    } catch {
      // the debug log itself is gone: nothing left to tell
    }
  }
}

/** Work nobody awaits: a failure is one debug line, never an unhandled rejection. */
function quietly($: EngineInterface, what: string, work: () => Promise<unknown>): void {
  void Promise.resolve()
    .then(work)
    .catch((err: unknown) => {
      try {
        $.ui.log(`foreman: ${what} failed: ${errorText(err)}`, { to: 'debug' })
      } catch {
        // the debug log itself is gone: nothing left to tell
      }
    })
}

function ioOf($: EngineInterface): Io {
  return {
    read: path => $.fs.read(path),
    exists: path => $.fs.exists(path),
    list: async path => (await $.fs.list(path)).map(e => ({ name: e.name, kind: e.kind, mtimeMs: e.mtimeMs, size: e.size })),
    mtimeMs: async path => (await $.fs.stat(path)).mtimeMs,
    stat: async path => {
      try {
        const st = await $.fs.stat(path)
        return { size: st.size, mtimeMs: st.mtimeMs }
      } catch (err) {
        if (/ENOENT|ENOTDIR/.test(errorText(err))) return null
        throw err
      }
    },
    run: async (argv, cwd, timeoutMs) => {
      const init = cwd === undefined ? { timeoutMs: timeoutMs ?? 15_000 } : { cwd, timeoutMs: timeoutMs ?? 15_000 }
      const r = await $.process.run(argv, init)
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
    },
    now: () => $.clock.now(),
    shared: {
      get: key => $.store.get(key),
      set: async (key, value) => {
        await $.store.set(key, value)
      },
    },
    // `$.env.get` takes a string literal, so the name is spelled here.
    agentLocksEnv: () => $.env.get('OPS_AGENT_LOCKS'),
    homeEnv: () => $.env.get('HOME'),
  }
}

async function readIfThere($: EngineInterface, path: string): Promise<string | null> {
  return (await $.fs.exists(path)) ? $.fs.read(path) : null
}

/** The two config files' sizes and mtimes: a change of either means a re-read. */
async function configStamp($: EngineInterface, repo: string): Promise<string> {
  const io = ioOf($)
  const parts = await Promise.all([PROJECT_CONFIG, LOCAL_CONFIG].map(f => io.stat(`${repo}/${f}`).catch(() => null)))
  return parts.map(p => (p === null ? '-' : `${p.size}:${p.mtimeMs}`)).join('|')
}

/**
 * The main checkout (from any of its worktrees) and its merged config. A repo
 * counts as set up when it has the project config or tmp/ops/status.json.
 */
async function locate($: EngineInterface): Promise<Context | string> {
  const cwd = await $.session.cwd()
  const r = await $.process
    .run([BIN.git, '-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeoutMs: 10_000 })
    .catch(() => null)
  if (r === null || r.exitCode !== 0) return `Not in a git checkout (${cwd}).`
  const common = r.stdout.trim()
  const repo = common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : cwd
  try {
    const stamp = await configStamp($, repo)
    const project = await readIfThere($, `${repo}/${PROJECT_CONFIG}`)
    const local = await readIfThere($, `${repo}/${LOCAL_CONFIG}`)
    if (project === null && local === null && !(await $.fs.exists(`${repo}/tmp/ops/status.json`))) {
      return `Foreman is not set up in ${repo}: run /foreman:init there.`
    }
    return { repo, config: parseConfig(project, local), stamp }
  } catch (err) {
    return errorText(err)
  }
}

/** Re-reads the config when either file changed; re-arms the timer when the period moved. */
async function followConfig($: EngineInterface, current: Context): Promise<string | null> {
  const stamp = await configStamp($, current.repo)
  if (stamp === current.stamp) return null
  try {
    const project = await readIfThere($, `${current.repo}/${PROJECT_CONFIG}`)
    const local = await readIfThere($, `${current.repo}/${LOCAL_CONFIG}`)
    ctx = { repo: current.repo, config: parseConfig(project, local), stamp }
  } catch (err) {
    // A half-written or broken config keeps the last good one, and says so.
    ctx = { ...current, stamp }
    return `Config not read: ${errorText(err)}`
  }
  if (ctx.config.refreshSeconds * 1000 !== periodMs) await arm($, ctx.config.refreshSeconds)
  return null
}

async function setNotice($: EngineInterface, text: string | null): Promise<void> {
  const seq = ++noticeSeq
  noticeAtMs = text === null ? null : await $.clock.now()
  await update($, notice, () => text)
  if (text === null) return
  $.clock.after(NOTICE_MS, () => {
    if (seq === noticeSeq) quietly($, 'notice clear', () => update($, notice, () => null))
  })
}

/** Finds the repo when there is none yet (or when forced), and follows config edits. */
async function ensureContext($: EngineInterface, isForced: boolean): Promise<Context | null> {
  if (ctx === null || isForced) {
    const found = await locate($)
    if (typeof found === 'string') {
      ctx = null
      await update($, snapshot, () => null)
      await update($, notice, () => found)
      return null
    }
    const isNew = ctx === null || ctx.repo !== found.repo
    ctx = found
    if (ctx.config.refreshSeconds * 1000 !== periodMs) await arm($, ctx.config.refreshSeconds)
    if (isNew && !isSeeded) {
      isSeeded = true
      const shown = await read($, snapshot)
      if (isSnapshot(shown) && shown.repo === found.repo) seedCache(cache, shown)
      await seedPrs(ioOf($), found.repo, cache)
    }
    return ctx
  }
  const problem = await followConfig($, ctx)
  if (problem !== null) await setNotice($, problem)
  return ctx
}

/** The fast tier: written to state as soon as it is read. */
async function refreshFast($: EngineInterface, isForced = false): Promise<void> {
  if (isFastBusy) {
    isFastPending = true
    return
  }
  isFastBusy = true
  try {
    const here = await ensureContext($, isForced)
    if (here === null) return
    const snap = await collectFast(ioOf($), { repo: here.repo, config: here.config, nowMs: await $.clock.now() }, cache)
    // The header's time is when this was written, not when the read began.
    snap.atMs = await $.clock.now()
    await update($, snapshot, () => snap)
  } finally {
    isFastBusy = false
  }
  if (isFastPending) {
    isFastPending = false
    await refreshFast($)
  }
}

/**
 * The slow tier: its readers keep their last good values; the fast tier draws
 * them in, the PR list as soon as it is here. `isGhForced` (a press, /ops)
 * calls GitHub even when another session's answer is under a minute old.
 */
async function refreshSlow($: EngineInterface, isGhForced = false): Promise<void> {
  if (isSlowBusy) {
    isSlowPending = true
    isSlowPendingForced ||= isGhForced
    return
  }
  const here = ctx
  if (here === null) return
  isSlowBusy = true
  try {
    const at = await $.clock.now()
    await collectSlow(ioOf($), { repo: here.repo, config: here.config, nowMs: at, isGhForced }, cache, () => refreshFast($))
  } finally {
    isSlowBusy = false
  }
  await refreshFast($)
  if (isSlowPending) {
    const forced = isSlowPendingForced
    isSlowPending = false
    isSlowPendingForced = false
    await refreshSlow($, forced)
  }
}

/** Both tiers now: a press, /ops (both `isForced`), the pane opening or a surface attaching. */
async function refreshBoth($: EngineInterface, isForced: boolean): Promise<void> {
  await refreshFast($, isForced)
  quietly($, 'slow refresh', () => refreshSlow($, isForced))
}

async function isPanePlaced($: EngineInterface): Promise<boolean> {
  const panes = await $.ui.panes().catch(() => [])
  return panes.some(pane => pane.id === PANE && pane.isPlaced)
}

/** One period, guarded: a failed read is logged and the next period reads again. */
function tickSafely($: EngineInterface): void {
  quietly($, 'refresh', () => tick($))
}

/** One period: nothing while the pane is not placed; the slow tier once a minute. */
async function tick($: EngineInterface): Promise<void> {
  lastTickMs = await $.clock.now()
  const now = lastTickMs
  if (noticeAtMs === null && (await read($, notice)) !== null) noticeAtMs = now
  if (noticeAtMs !== null && now - noticeAtMs >= NOTICE_MS) await setNotice($, null)
  const isPlaced = await isPanePlaced($)
  const isOpening = isPlaced && !wasPlaced
  wasPlaced = isPlaced
  if (!isPlaced) return
  if (isOpening) {
    await refreshBoth($, false)
    return
  }
  await refreshFast($)
  if (ctx !== null && now - cache.slowAtMs >= DEFAULTS.slowMs) quietly($, 'slow refresh', () => refreshSlow($))
}

/** (Re)arms the timer; the old one is cancelled first (a reload runs session.start again). */
async function arm($: EngineInterface, seconds: number): Promise<void> {
  timer?.cancel()
  periodMs = seconds * 1000
  lastTickMs = await $.clock.now()
  timer = $.clock.every(periodMs, () => tickSafely($))
}

/** A timer that stopped ticking is re-armed: checked on a turn, a command of ours or a press. */
async function watchdog($: EngineInterface): Promise<void> {
  if (timer !== null && (await $.clock.now()) - lastTickMs <= WATCHDOG_PERIODS * periodMs) return
  await arm($, ctx?.config.refreshSeconds ?? DEFAULTS.refreshSeconds)
}

/** Starts the configured action through the repo's run_action.sh, detached. */
async function startAction($: EngineInterface): Promise<void> {
  await update($, isConfirming, () => false)
  if (ctx === null || ctx.config.action === null) return
  const runner = `${inRepo(ctx.config.toolsDir, ctx.repo)}/run_action.sh`
  const text = await $.process
    .run([BIN.bash, runner, '--detach', ctx.config.action.command], { cwd: ctx.repo, timeoutMs: 20_000 })
    .then(r => (r.exitCode === 0 ? `Started. ${lastLine(r.stdout)}` : `Did not start: ${lastLine(r.stderr + r.stdout)}`))
    .catch((err: unknown) => `Did not start: ${errorText(err)}`)
  await setNotice($, text)
  await refreshFast($)
}

async function askAction($: EngineInterface): Promise<void> {
  if (ctx?.config.action?.confirm === null) {
    await startAction($)
    return
  }
  await update($, isConfirming, () => true)
}

async function openPreviews($: EngineInterface): Promise<void> {
  const shown = await read($, snapshot)
  const paths = (isSnapshot(shown) ? shown.previews : []).map(g => g.files[0]?.path).filter((p): p is string => p !== undefined)
  if (paths.length === 0) return
  const r = await $.process.run([BIN.open, ...paths], { timeoutMs: 15_000 }).catch(() => null)
  await setNotice($, r !== null && r.exitCode === 0 ? `Opened ${paths.length} newest previews.` : 'Could not open the previews.')
}

async function toggle($: EngineInterface, key: FoldKey): Promise<void> {
  const shown = await read($, snapshot)
  const listByDefault = isSnapshot(shown) && shown.panel.backlog === 'list'
  await update($, folds, (old): OpsFolds => {
    const base: OpsFolds = old ?? { agents: false, prs: false, backlog: null, machinery: false }
    if (key === 'backlog') return { ...base, backlog: !(base.backlog ?? listByDefault) }
    return { ...base, [key]: !base[key] }
  })
}

/** A press: the watchdog first, then what was pressed. */
function pressed($: EngineInterface, work: () => Promise<void>): () => void {
  return () => quietly($, 'press', async () => {
    await watchdog($)
    await work()
  })
}

function actionsFor($: EngineInterface): PanelActions {
  return {
    refresh: pressed($, async () => {
      await setNotice($, null)
      await refreshBoth($, true)
    }),
    askAction: pressed($, () => askAction($)),
    cancelAction: pressed($, async () => {
      await update($, isConfirming, () => false)
    }),
    confirmAction: pressed($, () => startAction($)),
    openPreviews: pressed($, () => openPreviews($)),
    toggle: key => quietly($, 'fold', () => toggle($, key)),
  }
}

async function start($: EngineInterface): Promise<void> {
  const found = await locate($)
  // The timer runs either way, so a config written later is picked up.
  await arm($, typeof found === 'string' ? DEFAULTS.refreshSeconds : found.config.refreshSeconds)
  if (typeof found === 'string') {
    await update($, notice, () => found)
    return
  }
  ctx = found
  isSeeded = true
  const shown = await read($, snapshot)
  if (isSnapshot(shown) && shown.repo === found.repo) seedCache(cache, shown)
  await seedPrs(ioOf($), found.repo, cache)
  if (found.config.autoOpen) await $.ui.open({ id: PANE, title: 'Ops' }).catch(() => null)
  // Read only for a pane someone sees; an unseen session waits for its surface.
  wasPlaced = await isPanePlaced($)
  if (wasPlaced) await refreshBoth($, false)
}

async function addCommand($: EngineInterface): Promise<void> {
  try {
    await $.command.register({ name: 'ops', description: 'Open the ops panel (owner sign-offs, agents, PRs, backlog, machinery)', immediate: true })
  } catch (err) {
    $.ui.log(`foreman: /ops not registered: ${errorText(err)}`, { to: 'debug' })
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await start($)
    await addCommand($)
    return started
  })

  // A surface attached (the session opened on screen): draw from fresh data, not the stored snapshot.
  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    await guarded($, 'attach', async () => {
      const shown = await read($, snapshot)
      const now = await $.clock.now()
      if (!isSnapshot(shown) || now - shown.atMs > periodMs) {
        wasPlaced = await isPanePlaced($)
        if (wasPlaced) await refreshBoth($, false)
      }
      await watchdog($)
    })
    return attached
  })

  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    await guarded($, 'turn start', () => watchdog($))
    return started
  })

  on('command.run', { command: 'ops' }, async $ => {
    await watchdog($)
    await $.ui.open({ id: PANE, title: 'Ops' })
    wasPlaced = true
    await refreshBoth($, true)
    return {}
  })

  // Draws only: `$.state` cannot be written while a render hook draws.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const stored = await read($, snapshot)
    const shown = isSnapshot(stored) ? stored : null
    const message = await read($, notice)
    return renderPanel(
      $.ui.resolve(e),
      {
        snapshot: shown,
        isConfirming: await read($, isConfirming),
        notice: shown === null ? null : message,
        problem: shown === null ? message : null,
        folds: await read($, folds),
      },
      actionsFor($),
    )
  })
}
