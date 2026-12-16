// The ops pane: a tree of the surface's own elements, built from a snapshot.
// Plain calls instead of JSX, so the Node self-test can draw it with stand-in
// elements and print it (test/preview.mjs).
//
// Order, top to bottom: header, health strip, what needs the owner, agents,
// pull requests, the backlog (one line), the machinery (one line). Long parts
// fold; what is expanded lives in the pane's state (`folds`).

import type {
  BoxProps,
  ButtonProps,
  ElementConstructor,
  LinkProps,
  MarkdownProps,
  RenderElement,
  TextProps,
} from 'claude-code'
import type {
  OpsActionRun,
  OpsAgent,
  OpsAgentState,
  OpsBacklogItem,
  OpsBacklogStatus,
  OpsDocItems,
  OpsFolds,
  OpsLaneView,
  OpsSignoffItem,
  OpsSnapshot,
} from '../types'
import { DEFAULTS, basename, branchesOf, dayStartMs, fileUrl, formatAge, gateState, holdsSlot, laneViews, prRows, queuePlaces, truncate } from './data.ts'
import type { PrRow, Stage } from './data.ts'

export type PanelUi = {
  Box: ElementConstructor<BoxProps>
  Text: ElementConstructor<TextProps>
  Button: ElementConstructor<ButtonProps>
  Markdown: ElementConstructor<MarkdownProps>
  Link: ElementConstructor<LinkProps>
}

export type FoldKey = keyof OpsFolds

export type PanelActions = {
  refresh: () => void
  askAction: () => void
  confirmAction: () => void
  cancelAction: () => void
  openPreviews: () => void
  toggle: (fold: FoldKey) => void
}

export type PanelState = {
  snapshot: OpsSnapshot | null
  isConfirming: boolean
  notice: string | null
  /** Why there is no snapshot (no repo, not set up), when there is none. */
  problem: string | null
  /** What is expanded; null: the defaults (all folded, the backlog as `panel.backlog` says). */
  folds: OpsFolds | null
}

/** Functional colours, readable on dark and light panes; body text keeps the surface's own colour. */
export const TONE = {
  ok: '#7FC08A',
  bad: '#E07A5F',
  warn: '#C9A24A',
  info: '#5B9BD5',
} as const

export type Tone = 'ok' | 'warn' | 'bad' | 'plain'

const GREY = '#8A8A8A'
const BADGE = { opus: '#B58BD9', sonnet: '#5B9BD5', haiku: '#6FC2B4' } as const

export function toneColor(tone: Tone): string | undefined {
  return tone === 'plain' ? undefined : TONE[tone]
}

type Child = RenderElement | string | null | false | undefined

function kids(list: Child[]): (RenderElement | string)[] {
  return list.filter((c): c is RenderElement | string => c !== null && c !== false && c !== undefined)
}

/** Escapes the characters Markdown would read as markup in plain text. */
export function mdEscape(text: string): string {
  return text.replace(/([\\`*_[\]<>#|])/g, '\\$1')
}

function mdLink(text: string, path: string | null): string {
  return path === null ? mdEscape(text) : `[${mdEscape(text)}](${fileUrl(path)})`
}

export function clock(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

/** What each fold starts as when the pane has no state yet. */
export function foldsOf(folds: OpsFolds | null, snap: OpsSnapshot | null): { agents: boolean; prs: boolean; backlog: boolean; machinery: boolean } {
  const backlog = folds?.backlog ?? snap?.panel.backlog === 'list'
  return { agents: folds?.agents ?? false, prs: folds?.prs ?? false, backlog, machinery: folds?.machinery ?? false }
}

// --- data shaping (pure, tested) ---------------------------------------------------

export function modelColor(model: string | null): string {
  const key = (model ?? '').toLowerCase()
  return key in BADGE ? BADGE[key as keyof typeof BADGE] : GREY
}

const GLYPH: Record<OpsAgentState, { mark: string; tone: Tone }> = {
  running: { mark: '●', tone: 'ok' },
  idle: { mark: '◐', tone: 'plain' },
  waiting: { mark: '◑', tone: 'warn' },
  stalled: { mark: '◌', tone: 'warn' },
  dead: { mark: '✕', tone: 'bad' },
  finished: { mark: '✓', tone: 'plain' },
  parked: { mark: '‖', tone: 'plain' },
}

export function agentGlyph(state: OpsAgentState): { mark: string; tone: Tone } {
  return GLYPH[state]
}

export function agentColor(state: OpsAgentState): string | undefined {
  return toneColor(GLYPH[state].tone)
}

/** "running 1h 02m", "idle 12m", "waiting 3m", "stalled, quiet 40m", "dead: gone 40m, no report". */
/** Agent names longer than this are cut on the agent rows. */
export const AGENT_NAME_MAX = 14

export function agentStatus(a: OpsAgent, nowMs: number): string {
  const age = (ms: number | null): string => (ms === null ? '' : ` ${formatAge(nowMs - ms)}`)
  switch (a.state) {
    case 'running':
      return `running${age(a.startedMs)}`
    case 'idle':
      return a.sinceMs !== null ? `idle${age(a.sinceMs)}` : a.idleMinutes !== null ? `idle ${formatAge(a.idleMinutes * 60_000)}` : 'idle'
    case 'waiting':
      return `waiting${age(a.sinceMs)}`
    case 'stalled':
      return `stalled, quiet ${formatAge((a.quietMinutes ?? 0) * 60_000)}`
    case 'dead':
      return a.sinceMs === null ? 'dead: gone, no report' : `dead: gone${age(a.sinceMs)}, no report`
    case 'finished':
      return 'finished'
    case 'parked':
      return a.recorded ?? 'parked'
  }
}

/** The PR an agent works on: status.json `pr`, else an open PR from one of its branches. */
export function agentPr(a: OpsAgent, snap: OpsSnapshot): number | null {
  if (a.pr !== null) return a.pr
  const branches = branchesOf(a.branch)
  return snap.prs.open.find(p => branches.includes(p.branch))?.number ?? null
}

/** "2 running · 1 idle · 1 dead · 1 free of 5": the states present, then the free slots. */
export function agentSummary(snap: OpsSnapshot): string {
  const holders = snap.agents.filter(holdsSlot)
  const parts = (['running', 'idle', 'stalled', 'waiting', 'dead'] as const)
    .map(state => ({ state, n: holders.filter(a => a.state === state).length }))
    .filter(x => x.n > 0)
    .map(x => `${x.n} ${x.state}`)
  parts.push(`${Math.max(0, snap.agentLimit - holders.length)} free of ${snap.agentLimit}`)
  return parts.join(' · ')
}

/** The lanes that have room for another agent (fewer slot holders than the cap), in display order. */
export function freeLanes(lanes: OpsLaneView[]): OpsLaneView[] {
  return lanes.filter(l => l.agents.length < l.cap)
}

/** How a lane's ready count reads: under its minReady is amber, none is red; a lane that keeps none is plain. */
export function readyTone(ready: number, minReady: number): { text: string; color: string } {
  if (minReady <= 0) return { text: `${ready} ready`, color: ready > 0 ? TONE.ok : GREY }
  if (ready <= 0) return { text: 'no ready brief', color: TONE.bad }
  return { text: `${ready} ready`, color: ready < minReady ? TONE.warn : TONE.ok }
}

const GAUGE_CELLS = 10

/** A usage window as a gauge: cells filled with the share used, green under 70%, amber under 90%, red above. */
export function usageGauge(percent: number): { filled: number; total: number; color: string } {
  const p = Math.max(0, Math.min(100, percent))
  return { filled: Math.round((p / 100) * GAUGE_CELLS), total: GAUGE_CELLS, color: p < 70 ? TONE.ok : p < 90 ? TONE.warn : TONE.bad }
}

/** "resets 18:00 (in 2h 10m)", with the weekday when it is not today. */
export function resetText(resetsAtMs: number | null, nowMs: number): string {
  if (resetsAtMs === null) return 'reset unknown'
  const d = new Date(resetsAtMs)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const day = d.toDateString() === new Date(nowMs).toDateString() ? '' : `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} `
  return resetsAtMs <= nowMs ? `reset ${day}${hm} (due)` : `resets ${day}${hm} (in ${formatAge(resetsAtMs - nowMs)})`
}

/** Colour per backlog status: in progress and review stand out, blocked is muted. */
export function backlogColor(status: OpsBacklogStatus): string {
  switch (status) {
    case 'in_progress':
      return TONE.ok
    case 'review':
      return BADGE.opus
    case 'ready':
      return TONE.info
    case 'defined':
      return TONE.warn
    default:
      return GREY
  }
}

/** The text of a backlog row's marks: what it waits for or why it is blocked. */
export function backlogNote(item: OpsBacklogItem): string | null {
  if (item.status === 'blocked') return `blocked: ${item.blockedBy ?? 'no reason given'}`
  if (item.waitsFor.length > 0) return `waits ${item.waitsFor.join(' ')}`
  if (item.laneNote !== null) return `unknown lane "${item.laneNote}", shown under flex`
  return null
}

/** Ready items with every dependency done and no blocker: what a free slot can start. */
export function isPickable(item: OpsBacklogItem): boolean {
  return item.status === 'ready' && item.waitsFor.length === 0 && item.blockedBy === null
}

/** "21 open · 2 ready · next: B-12 Dark mode". */
export function backlogSummary(snap: OpsSnapshot): string {
  const bl = snap.backlog
  if (bl === null) return ''
  // The ready count is the status count (the list's group line says the same);
  // "next" only for an item that can be picked now.
  const ready = bl.items.filter(i => i.status === 'ready').length
  const next = bl.items.find(i => i.isNext && isPickable(i))
  const parts = [`${bl.items.length} open`, `${ready} ready${ready > 0 && !bl.items.some(isPickable) ? ', waits' : ''}`]
  if (next !== undefined) parts.push(`next: ${next.id} ${next.title}`)
  return parts.join(' · ')
}

/** Sign-off kinds longer than this are cut with an ellipsis. */
export const KIND_MAX = 16

/** Whole local calendar days from a `YYYY-MM-DD` date to `nowMs`: "today", "1d", "5d". */
export function daysSince(date: string, nowMs: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (m === null) return null
  const then = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const now = new Date(nowMs)
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const days = Math.round((today.getTime() - then.getTime()) / 86_400_000)
  return days <= 0 ? 'today' : `${days}d`
}

/** "decision · 2h": the item's kind (its status or state when it has none) and how long it has waited. */
export function signoffMeta(item: OpsSignoffItem, nowMs: number): string {
  // A bare date counts in local calendar days, not hours since UTC midnight.
  const days = item.since === null ? null : daysSince(item.since, nowMs)
  const age = days ?? (item.sinceMs !== null ? formatAge(nowMs - item.sinceMs) : null)
  const kind = item.kind === null ? null : truncate(item.kind, KIND_MAX)
  return [kind, age].filter((x): x is string => x !== null && x !== '').join(' · ')
}

/** Dim words for a section whose status.json is unreadable or old; null when it is fresh. */
export function statusNote(snap: OpsSnapshot): string | null {
  const f = snap.statusFile
  if (f.error !== null) return f.error === 'missing' ? 'no status.json' : `status.json unreadable: ${truncate(f.error, 40)}`
  if (f.mtimeMs !== null && snap.atMs - f.mtimeMs >= DEFAULTS.statusStaleMs) return `status.json ${formatAge(snap.atMs - f.mtimeMs)} old`
  return null
}

/** Dim words for the PR section when GitHub's answer is old, failing or not here yet. */
export function githubNote(snap: OpsSnapshot): string | null {
  const { error, fetchedAtMs } = snap.prs
  if (fetchedAtMs === null) return error === null ? 'reading GitHub…' : `no answer yet: ${truncate(error, 48)}`
  const age = snap.atMs - fetchedAtMs
  if (error !== null) return `answer ${formatAge(age)} old: ${truncate(error, 40)}`
  return age >= DEFAULTS.githubStaleMs ? `answer ${formatAge(age)} old` : null
}

export type Chip = { text: string; tone: Tone }

/** Who holds a lock, short: the agent's name without its branch, else the pid. */
function holder(who: string | null, pid: number | null): string {
  if (who !== null) return who.replace(/\s+\(.*\)$/, '')
  return pid === null ? 'held' : `pid ${pid}`
}

/**
 * The health strip: heartbeat age, the check queue (when held), the main
 * branch's last full check, GitHub's answer age, usage (when on), the PR gate
 * (when set). Each ok, warning or danger.
 */
export function healthChips(snap: OpsSnapshot): Chip[] {
  const now = snap.atMs
  const chips: Chip[] = []
  chips.push(
    snap.heartbeatMs === null
      ? { text: 'beat missing', tone: 'warn' }
      : { text: `beat ${formatAge(now - snap.heartbeatMs)}`, tone: now - snap.heartbeatMs > DEFAULTS.heartbeatStaleMs ? 'warn' : 'ok' },
  )
  const lock = snap.locks.find(l => l.queue === 'check') ?? snap.locks[0]
  if (lock !== undefined && lock.isHeld) {
    const waiting = snap.tickets.filter(t => t.queue === lock.queue).length
    const held = lock.sinceMs === null ? null : now - lock.sinceMs
    chips.push({
      text: `${lock.queue}: ${holder(lock.who, lock.pid)}${held === null ? '' : ` ${formatAge(held)}`}${waiting > 0 ? ` +${waiting}` : ''}`,
      tone: held !== null && held > lockTimeoutMs(snap, lock.queue) ? 'bad' : 'ok',
    })
  }
  const main = snap.checks.filter(c => c.branch === snap.mainBranch).sort((a, b) => b.timeMs - a.timeMs)[0]
  if (main !== undefined) {
    chips.push({
      text: `${snap.mainBranch} ${main.result === 'green' ? 'ok' : `failed${main.part === null ? '' : ` (${main.part})`}`} ${formatAge(now - main.timeMs)}`,
      tone: main.result === 'green' ? 'ok' : 'bad',
    })
  }
  const { error, fetchedAtMs } = snap.prs
  if (fetchedAtMs === null) chips.push(error === null ? { text: 'GitHub …', tone: 'plain' } : { text: `GitHub: ${truncate(error.replace(/^gh: /, ''), 30)}`, tone: 'warn' })
  else {
    const age = now - fetchedAtMs
    chips.push({
      text: `GitHub ${formatAge(age)}${error === null ? '' : `: ${truncate(error.replace(/^gh: /, ''), 30)}`}`,
      tone: error !== null || age > DEFAULTS.githubStaleMs ? 'warn' : 'ok',
    })
  }
  if (snap.usageOn) {
    const windows = snap.usage.flatMap(u => u.windows.map(w => ({ ...w, isStale: u.isStale })))
    if (windows.length === 0) chips.push({ text: 'usage ?', tone: 'warn' })
    else {
      const top = windows.reduce((a, b) => (b.percentUsed > a.percentUsed ? b : a))
      const p = Math.round(top.percentUsed)
      chips.push({ text: `usage ${p}%${top.isStale ? ' (old)' : ''}`, tone: top.isStale || p >= 70 ? (p >= 90 ? 'bad' : 'warn') : 'ok' })
    }
  }
  if (snap.gate !== null) {
    const open = snap.prs.fetchedAtMs === null ? null : snap.prs.open.length
    const isClosed = gateState(snap.gate, open) === 'closed'
    chips.push({ text: `gate ${open ?? '?'}/${snap.gate.limit}${isClosed ? ' closed' : ''}`, tone: isClosed ? 'bad' : 'ok' })
  }
  return chips
}

function lockTimeoutMs(snap: OpsSnapshot, queue: string): number {
  return (snap.lockTimeouts[queue] ?? 120) * 60_000
}

/** The second line of a PR row: draft or ready, the check at head, the bot's rounds, threads, the queue. */
export function prFacts(row: PrRow, nowMs: number): string {
  const parts: string[] = [row.isDraft ? 'draft' : 'ready']
  const c = row.check
  switch (c.kind) {
    case 'green-head':
      parts.push('check green at head')
      break
    case 'green-old':
      parts.push('check green on an older commit')
      break
    case 'green-dirty':
      parts.push('check green on a changed tree')
      break
    case 'failed':
      parts.push(`check failed${c.part === null ? '' : ` (${c.part})`}${c.atMs === null ? '' : ` ${formatAge(nowMs - c.atMs)} ago`}`)
      break
    case 'none':
      parts.push('no check yet')
      break
    case 'ci-green':
      parts.push('CI green')
      break
    case 'ci-failed':
      parts.push('CI failed')
      break
    case 'ci-running':
      parts.push('CI running')
      break
  }
  if (row.mergeable === 'CONFLICTING') parts.push('conflict')
  const requested = row.isRequested ? `requested${row.requestedMs === null ? '' : ` ${formatAge(nowMs - row.requestedMs)} ago`}` : null
  let threadsSaid = false
  if (row.bot !== null && row.bot.count > 0) {
    let round = `r${row.bot.count}`
    if (requested !== null) round += ` ${requested}`
    else if (row.bot.result === 'clean' && row.threadsOpen === 0) round += ' clean'
    else if (row.bot.result === 'findings' || row.threadsOpen > 0) {
      round += row.threadsOpen > 0 ? `: ${row.threadsOpen} thread${row.threadsOpen === 1 ? '' : 's'} open` : ': findings'
      threadsSaid = true
    }
    parts.push(round)
  } else if (requested !== null) parts.push(`review ${requested}`)
  if (!threadsSaid && row.threadsOpen > 0) parts.push(`${row.threadsOpen} thread${row.threadsOpen === 1 ? '' : 's'} open`)
  else if (!threadsSaid && row.stage === 'Merge') parts.push('0 threads')
  if (row.place !== null) {
    const label = row.place.label ?? ''
    const where = row.place.isHeld ? `held${row.place.reason === null ? '' : ` (${row.place.reason})`}` : row.place.position === 1 ? 'next' : 'queued'
    const text = `${label} ${where}`.trim()
    if (text !== '') parts.push(text)
  }
  return parts.join(' · ')
}

export function stageLabel(row: PrRow): string {
  return row.stage === 'Queue' && row.place?.position != null ? `Queue ${row.place.position}` : row.stage
}

const STAGE_TONE: Record<Stage, Tone> = {
  Merge: 'ok',
  Fix: 'warn',
  Check: 'bad',
  Conflict: 'bad',
  Review: 'plain',
  Queue: 'plain',
  Held: 'plain',
  Open: 'plain',
  Draft: 'plain',
}

/** "review queue: 5 waiting, 1 held", counting entries of open PRs only; null without a queue. */
/** The open PR numbers, or null before GitHub answered (then every queue entry counts). */
function openNumbers(snap: OpsSnapshot): Set<number> | null {
  return snap.prs.fetchedAtMs === null ? null : new Set(snap.prs.open.map(p => p.number))
}

export function queueSummary(snap: OpsSnapshot): string | null {
  if (snap.queue === null) return null
  if (snap.queue.error !== null) return `review queue unreadable: ${truncate(snap.queue.error, 40)}`
  // The same places the stages use: one per PR, by its last line.
  const places = [...queuePlaces(snap.queue.entries, openNumbers(snap)).values()]
  const held = places.filter(p => p.isHeld).length
  return `review queue: ${places.length - held} waiting, ${held} held`
}

/** What is wrong in the machinery, worst first; empty when all is fine. */
export function machineryProblems(snap: OpsSnapshot): string[] {
  const out: string[] = []
  for (const lock of snap.locks) {
    if (lock.isHeld && lock.sinceMs !== null && snap.atMs - lock.sinceMs > lockTimeoutMs(snap, lock.queue)) {
      out.push(`${lock.queue} held ${formatAge(snap.atMs - lock.sinceMs)}, over its limit`)
    }
  }
  if (snap.actionRun.state === 'failed') out.push(`${snap.action?.label ?? 'action'} failed (exit ${snap.actionRun.exitCode ?? '?'})`)
  if (snap.actionRun.state === 'stopped') out.push(`${snap.action?.label ?? 'action'} stopped (its process is gone)`)
  out.push(...snap.errors)
  if (snap.queue?.error != null) out.push(`review queue: ${snap.queue.error}`)
  if (snap.decisions?.error != null) out.push(`decision log: ${snap.decisions.error}`)
  if (snap.reviewNotes?.error != null) out.push(`review notes: ${snap.reviewNotes.error}`)
  return out
}

// --- drawing -------------------------------------------------------------------

export function renderPanel(ui: PanelUi, state: PanelState, actions: PanelActions): RenderElement {
  const { Box, Text, Button, Markdown, Link } = ui
  const snap = state.snapshot

  const dim = (text: string): RenderElement => Text({ dimColor: true, wrap: 'wrap', children: [text] })
  const tinted = (tone: Tone, text: string, extra: Partial<TextProps> = {}): RenderElement => {
    const color = toneColor(tone)
    return Text({ ...(color === undefined ? {} : { color }), ...extra, children: [text] })
  }
  const foldButton = (key: FoldKey, isOpen: boolean, shut: string, hotkey: string): RenderElement =>
    Button({ key: `${key}-fold`, label: isOpen ? 'Hide' : shut, hotkey, onPress: () => actions.toggle(key) })
  /** A section's first line: bold title, its summary, a dim note, and a button on the right. */
  const heading = (title: string, summary: string | null, note: string | null, button?: RenderElement): RenderElement =>
    Box({
      flexDirection: 'row',
      justifyContent: 'space-between',
      // A gap, so a cut left text never touches what stands on the right.
      columnGap: 1,
      marginTop: 1,
      children: kids([
        Text({
          wrap: 'truncate-end',
          children: kids([
            Text({ bold: true, children: [title] }),
            // The note first: a stale or unreadable source must stay visible on a narrow pane.
            note === null ? null : Text({ dimColor: true, children: [`  ${note}`] }),
            summary === null || summary === '' ? null : `  ${summary}`,
          ]),
        }),
        button,
      ]),
    })
  /** A row with text on the left and a short right-hand part. */
  const split = (left: Child, right: Child): RenderElement =>
    Box({ flexDirection: 'row', justifyContent: 'space-between', columnGap: 1, children: kids([left, right]) })

  const title = snap === null || snap.repo === null ? 'Ops' : `Ops · ${basename(snap.repo)}`
  const header = split(
    Text({ bold: true, wrap: 'truncate-end', children: [title] }),
    Box({
      flexDirection: 'row',
      columnGap: 1,
      children: kids([
        snap === null ? null : Text({ dimColor: true, children: [`drawn ${clock(snap.atMs)}`] }),
        Button({ key: 'refresh', label: 'Refresh', hotkey: 'r', onPress: actions.refresh }),
      ]),
    }),
  )

  if (snap === null) {
    return Box({ flexDirection: 'column', children: kids([header, dim(state.problem ?? 'Reading the status files…')]) })
  }
  const folds = foldsOf(state.folds, snap)
  const now = snap.atMs
  const ago = (ms: number | null): string => (ms === null ? '?' : formatAge(now - ms))
  // The link's text is the whole "#n title": a terminal without OSC 8 draws the URL after
  // the text, so in a one-line row it comes last and is what gets cut, never the title.
  const prLink = (text: string, url: string): Child => (url === '' ? text : Link({ href: url, children: [text] }))

  // Health strip
  const chips = healthChips(snap)
  const strip = Text({
    wrap: 'wrap',
    // No-break spaces inside a chip: a narrow pane wraps between chips, never inside one.
    children: chips.flatMap((c, i) => kids([i === 0 ? null : Text({ dimColor: true, children: [' · '] }), tinted(c.tone, c.text.replace(/ /g, '\u00a0'))])),
  })

  // Needs <owner>
  const needs: Child[] = [heading(`Needs ${snap.owner}`, String(snap.signoff.length), statusNote(snap))]
  if (snap.signoff.length === 0) needs.push(dim('Nothing waiting.'))
  for (const item of snap.signoff) {
    const path = item.where.find(w => w.path !== null)?.path ?? null
    const text = truncate(item.item, 200)
    needs.push(
      split(
        Text({ wrap: 'truncate-end', children: [path === null ? text : Link({ href: fileUrl(path), children: [text] })] }),
        Text({ dimColor: true, children: [signoffMeta(item, now)] }),
      ),
    )
  }

  // Agents: the slot holders, then the finished and parked ones folded
  const holders = snap.agents.filter(holdsSlot)
  const rest = snap.agents.filter(a => !holdsSlot(a))
  const agents: Child[] = [heading('Agents', agentSummary(snap), statusNote(snap))]
  if (holders.length === 0) agents.push(dim('No agent is working.'))
  for (const a of holders) {
    const glyph = agentGlyph(a.state)
    const step = a.step || a.task
    const pr = agentPr(a, snap)
    agents.push(
      split(
        Text({
          wrap: 'truncate-end',
          children: kids([
            tinted(glyph.tone, `${glyph.mark} `),
            // A capped name keeps the state words on the line; only the step gives way.
            `${truncate(a.name, AGENT_NAME_MAX).padEnd(10)} `,
            tinted(a.state === 'running' || a.state === 'idle' ? 'plain' : glyph.tone, agentStatus(a, now)),
            step ? ` · ${step}` : null,
          ]),
        }),
        pr === null ? null : Text({ dimColor: true, children: [`#${pr}`] }),
      ),
    )
  }
  if (rest.length > 0) {
    agents.push(split(dim(` ${rest.length} finished or parked`), foldButton('agents', folds.agents, 'Show', 'g')))
    if (folds.agents) {
      for (const a of rest) {
        agents.push(Text({ dimColor: true, wrap: 'truncate-end', children: [`   ${a.name.padEnd(10)} ${agentStatus(a, now)}${a.task ? ` · ${a.task}` : ''}`] }))
      }
    }
  }

  // Pull requests: every open PR by stage, two lines each
  const rows = prRows(snap)
  const merged = snap.prs.mergedToday.filter(p => p.mergedMs >= dayStartMs(now)).length
  // No counts before GitHub answered (fresh or stored): "0 open" would be a claim.
  // "150+ open": more open PRs than the pages read; never a silent stop.
  const counts = snap.prs.fetchedAtMs === null ? null : `${rows.length}${snap.prs.isCapped === true ? '+' : ''} open · ${merged} merged today`
  const prs: Child[] = [heading('Pull requests', counts, githubNote(snap))]
  if (rows.length === 0 && snap.prs.fetchedAtMs !== null) prs.push(dim('No open PR.'))
  const shown = folds.prs ? rows : rows.slice(0, snap.panel.prRows)
  for (const row of shown) {
    prs.push(
      Box({
        flexDirection: 'column',
        children: [
          Text({
            wrap: 'truncate-end',
            children: kids([
              tinted(STAGE_TONE[row.stage], stageLabel(row).padEnd(9), { bold: row.stage === 'Merge' }),
              ' ',
              prLink(`#${row.number} ${row.title}`, row.url),
              row.stackedOn === null ? null : Text({ dimColor: true, children: [` · stacked on #${row.stackedOn}`] }),
            ]),
          }),
          // The facts are why the PR stands where it does: wrapped under itself, never cut.
          Box({ paddingLeft: 10, children: [Text({ dimColor: true, wrap: 'wrap', children: [prFacts(row, now)] })] }),
        ],
      }),
    )
  }
  const more = rows.length - shown.length
  const queueText = queueSummary(snap)
  const tail = [more > 0 ? `${more} more` : null, queueText].filter((x): x is string => x !== null).join(' · ')
  if (tail !== '' || folds.prs) {
    const canFold = more > 0 || (folds.prs && rows.length > snap.panel.prRows)
    prs.push(split(dim(` ${tail}`), canFold ? foldButton('prs', folds.prs, 'Show', 'p') : null))
  }

  // Backlog: one line, the list when expanded
  const bl = snap.backlog
  const lanes = laneViews(snap.lanes, snap.agents.filter(holdsSlot), bl)
  const backlogNoteText = snap.backlogError !== null ? `backlog.json unreadable: ${truncate(snap.backlogError, 40)}` : bl === null ? 'no tmp/ops/backlog.json' : null
  const backlog: Child[] = [heading('Backlog', backlogSummary(snap), backlogNoteText, bl === null ? undefined : foldButton('backlog', folds.backlog, 'Show', 'b'))]
  if (bl !== null && folds.backlog) backlog.push(...backlogList(ui, snap, lanes))

  // Machinery: one line, the details when expanded
  const problems = machineryProblems(snap)
  const machinery: Child[] = [
    Box({
      flexDirection: 'row',
      justifyContent: 'space-between',
      // A gap, so a cut left text never touches what stands on the right.
      columnGap: 1,
      marginTop: 1,
      children: [
        Text({
          wrap: 'truncate-end',
          children: [
            Text({ bold: true, children: ['Machinery'] }),
            '  ',
            problems.length === 0
              ? tinted('ok', 'all fine')
              : tinted('warn', `${problems[0] ?? ''}${problems.length > 1 ? ` (+${problems.length - 1})` : ''}`),
          ],
        }),
        foldButton('machinery', folds.machinery, 'Details', 'd'),
      ],
    }),
  ]
  if (folds.machinery) machinery.push(...details(ui, snap, state, actions, ago))

  const notice: Child = state.notice === null ? null : Box({ marginTop: 1, children: [Text({ color: TONE.info, wrap: 'wrap', children: [`› ${state.notice}`] })] })
  return Box({
    flexDirection: 'column',
    children: kids([
      header,
      strip,
      // One line: the whole text is first under Machinery Details.
      snap.priority ? Text({ color: TONE.warn, wrap: 'truncate-end', children: [snap.priority] }) : null,
      notice,
      Box({ flexDirection: 'column', children: kids(needs) }),
      Box({ flexDirection: 'column', children: kids(agents) }),
      Box({ flexDirection: 'column', children: kids(prs) }),
      Box({ flexDirection: 'column', children: kids(backlog) }),
      Box({ flexDirection: 'column', children: kids(machinery) }),
    ]),
  })

  function backlogList(ui: PanelUi, snap: OpsSnapshot, lanes: OpsLaneView[]): RenderElement[] {
    const out: RenderElement[] = []
    const b = snap.backlog
    if (b === null) return out
    const counts = Object.entries(b.counts).filter(([, n]) => n > 0)
    if (counts.length > 0) {
      out.push(
        Text({
          wrap: 'wrap',
          children: counts.flatMap(([st, n], i) => kids([i === 0 ? null : ' · ', Text({ color: backlogColor(st), children: [`${n} ${st.replace(/_/g, ' ')}`] })])),
        }),
      )
    }
    if (lanes.length > 0) {
      const free = freeLanes(lanes).map(l => l.id)
      out.push(dim(`free: ${free.length === 0 ? 'none' : free.join(', ')}`))
    }
    if (b.items.length === 0) out.push(dim('The backlog is empty.'))
    // With lanes the items group under their lane; without, by status.
    const groups: { label: string; extra: RenderElement | null; items: OpsBacklogItem[] }[] =
      lanes.length === 0
        ? [...new Set(b.items.map(i => i.status))].map(st => ({ label: st.replace(/_/g, ' '), extra: null, items: b.items.filter(i => i.status === st) }))
        : lanes
            .filter(l => l.open > 0 || l.agents.length > 0)
            .map(l => {
              const ready = readyTone(l.ready, l.minReady)
              return {
                label: `${l.label} ${l.agents.length}/${l.cap}`,
                extra: Text({
                  children: kids([
                    l.isOver ? Text({ color: TONE.warn, children: [' over cap'] }) : null,
                    ` · ${l.open} open · `,
                    Text({ color: ready.color, children: [ready.text] }),
                    l.next === null ? ' · next: none' : ` · next ${l.next.id}`,
                  ]),
                }),
                items: l.items,
              }
            })
    for (const g of groups) {
      out.push(Box({ marginTop: 1, children: [Text({ children: kids([Text({ bold: true, children: [g.label] }), g.extra]) })] }))
      for (const item of g.items) {
        const note = backlogNote(item)
        out.push(
          Text({
            wrap: 'truncate-end',
            dimColor: item.status === 'blocked',
            children: kids([
              ` ${item.id} `,
              lanes.length > 0 ? Text({ color: backlogColor(item.status), children: [`${item.status.replace(/_/g, ' ')} `] }) : null,
              item.priority === null ? null : Text({ color: TONE.warn, children: [`P${item.priority} `] }),
              item.isNext ? Text({ color: TONE.ok, children: ['next '] }) : null,
              item.title,
              item.agent !== null && item.status === 'in_progress' ? Text({ color: TONE.ok, children: [` · ${item.agent}`] }) : null,
              note === null ? null : Text({ color: item.status === 'blocked' ? GREY : TONE.warn, children: [` · ${note}`] }),
            ]),
          }),
        )
      }
    }
    if (b.doneCount > 0) out.push(dim(`${b.doneCount} closed`))
    return out
  }

  function details(ui: PanelUi, snap: OpsSnapshot, state: PanelState, actions: PanelActions, ago: (ms: number | null) => string): RenderElement[] {
    const out: RenderElement[] = []
    const sub = (text: string): RenderElement => Box({ marginTop: 1, children: [Text({ bold: true, children: [text] })] })

    // The owner's priority in full (the line under the health strip is cut)
    if (snap.priority) {
      out.push(sub('Priority'))
      out.push(Text({ color: TONE.warn, wrap: 'wrap', children: [snap.priority] }))
    }

    // Locks: one line per shared lock, with the tickets waiting for it
    out.push(sub('Locks'))
    const width = Math.max(6, ...snap.locks.map(l => l.queue.length + 1))
    for (const lock of snap.locks) {
      const waiters = snap.tickets.filter(t => t.queue === lock.queue)
      out.push(
        Text({
          wrap: 'wrap',
          children: kids([
            ` ${lock.queue.padEnd(width)}`,
            lock.isHeld
              ? Text({ color: TONE.warn, children: [`${lock.who ?? (lock.pid === null ? 'held' : `pid ${lock.pid}`)} ${ago(lock.sinceMs)}`] })
              : Text({ color: TONE.ok, children: ['free'] }),
            ...waiters.map(t => Text({ color: TONE.info, children: [` · ${t.who ?? `pid ${t.pid}`} ${ago(t.sinceMs)}`] })),
          ]),
        }),
      )
    }

    // Full checks per branch
    out.push(sub('Full checks'))
    if (snap.checkStrips.length === 0) out.push(dim(' No full check recorded yet (tmp/ops/checks.jsonl).'))
    for (const strip of snap.checkStrips) {
      const newest = snap.checks.find(c => c.branch === strip.branch)
      // Tie the strip to its open PR, so a red square names what it holds up.
      const pr = snap.prs.open.find(p => p.branch === strip.branch)
      out.push(
        Text({
          wrap: 'truncate-end',
          children: kids([
            ' ',
            ...strip.results.map(r => Text({ color: r === 'green' ? TONE.ok : TONE.bad, children: ['■'] })),
            ` ${strip.branch}`,
            pr === undefined ? null : ' ',
            // Plain: the PR rows above carry the links.
            pr === undefined ? null : `#${pr.number}`,
            newest === undefined ? null : Text({ dimColor: true, children: [` ${ago(newest.timeMs)}${newest.result === 'failed' ? ` failed${newest.part ? ` (${newest.part})` : ''}` : ''}`] }),
          ]),
        }),
      )
    }

    // Usage, only when on
    if (snap.usageOn) {
      out.push(sub('Usage'))
      for (const u of snap.usage) {
        out.push(Text({ children: kids([` ${u.label}`, u.plan === null ? null : Text({ dimColor: true, children: [` ${u.plan}`] })]) }))
        if (u.windows.length === 0) {
          out.push(dim(`  ${u.error ?? 'no reading yet'}`))
          continue
        }
        for (const w of u.windows) {
          const g = usageGauge(w.percentUsed)
          out.push(
            Text({
              dimColor: u.isStale,
              children: [
                `  ${w.label.padEnd(8)} `,
                Text({ color: g.color, children: ['━'.repeat(g.filled) + '╌'.repeat(g.total - g.filled)] }),
                ` ${Math.round(w.percentUsed)}%`,
                Text({ dimColor: true, children: [` ${resetText(w.resetsAtMs, snap.atMs)}`] }),
              ],
            }),
          )
        }
        out.push(dim(u.isStale ? `  reading ${u.readAtMs === null ? 'age unknown' : `${formatAge(snap.atMs - u.readAtMs)} old`} (stale)` : `  read ${ago(u.readAtMs)} ago`))
      }
    }

    // The review queue
    if (snap.queue !== null) {
      out.push(sub('Review queue'))
      out.push(dim(` ${queueSummary(snap) ?? ''}`))
      const places = [...queuePlaces(snap.queue.entries, openNumbers(snap)).entries()].sort(
        ([, a], [, b]) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER),
      )
      for (const [n, p] of places.slice(0, 12)) {
        out.push(dim(`  ${p.isHeld ? `held${p.reason === null ? '' : ` (${p.reason})`}` : `${p.position}.`} #${n}${p.label === null ? '' : ` ${p.label}`}`))
      }
      if (snap.queue.logLine !== null) out.push(dim(` log ${ago(snap.queue.logMtimeMs)} ago: ${truncate(snap.queue.logLine, 120)}`))
    }

    // Previews
    out.push(sub('Previews'))
    if (snap.previews.length === 0) out.push(dim(` None from the last ${snap.panel.previewsHours} h.`))
    for (const g of snap.previews) {
      const files = g.files.map(f => `${mdLink(f.name, f.path)} *${ago(f.mtimeMs)}*`).join(' · ')
      out.push(Markdown({ text: `**${mdEscape(g.label)}**: ${files}` }))
    }
    if (snap.previews.length > 0) out.push(Box({ flexDirection: 'row', children: [Button({ key: 'open-previews', label: 'Open newest previews', hotkey: 'o', onPress: actions.openPreviews })] }))

    // Decision log and review notes
    const doc = (label: string, d: OpsDocItems | null, none: string): RenderElement[] => {
      if (d === null) return []
      const link = d.file === null ? '' : ` ${mdLink(basename(d.file), d.file)}`
      if (d.error !== null) return [Markdown({ text: `${mdEscape(label)}: could not read (${mdEscape(d.error)}).${link}`, dimColor: true })]
      if (d.items.length === 0) return [Markdown({ text: `${mdEscape(none)}${link}`, dimColor: true })]
      return [Markdown({ text: `${mdEscape(label)} (${d.items.length}):${link}\n\n${d.items.map(i => `- ${mdEscape(i)}`).join('\n')}` })]
    }
    if (snap.decisions !== null || snap.reviewNotes !== null) out.push(sub('Docs'))
    out.push(...doc('Proposed decisions', snap.decisions, 'No proposed decisions:'))
    out.push(...doc(truncate(snap.reviewNotes?.title ?? 'Review notes', 48), snap.reviewNotes, 'Review notes: nothing open after the latest answers:'))

    // The configured action (none: nothing here)
    if (snap.action !== null) {
      const spec = snap.action
      out.push(sub(spec.label))
      out.push(...actionRows(ui, snap.actionRun, ago))
      const isRunning = snap.actionRun.state === 'running'
      if (state.isConfirming && !isRunning) {
        out.push(Text({ wrap: 'wrap', children: [spec.confirm ?? `Run "${spec.label}"?`] }))
        out.push(
          Box({
            flexDirection: 'row',
            columnGap: 2,
            children: [
              Button({ key: 'action-confirm', label: 'Run now', variant: 'primary', hotkey: 'y', onPress: actions.confirmAction }),
              Button({ key: 'action-cancel', label: 'Cancel', hotkey: 'n', onPress: actions.cancelAction }),
            ],
          }),
        )
      } else if (!isRunning) {
        out.push(Box({ flexDirection: 'row', children: [Button({ key: 'action', label: spec.label, hotkey: 'a', onPress: actions.askAction })] }))
      }
    }

    // Every reader that failed
    if (snap.errors.length > 0) {
      out.push(sub('Reader errors'))
      out.push(...snap.errors.map(e => dim(` ! ${e}`)))
    }
    out.push(dim(` Slow readers last ran ${snap.slowAtMs === null ? 'never' : `${ago(snap.slowAtMs)} ago`}.`))
    return out
  }
}

function actionRows(ui: PanelUi, run: OpsActionRun, ago: (ms: number | null) => string): RenderElement[] {
  const { Text } = ui
  const tail = run.tail.map(l => Text({ dimColor: true, wrap: 'truncate-end', children: [` ${l}`] }))
  const row = (color: string, text: string): RenderElement => Text({ wrap: 'wrap', children: [Text({ color, children: [' ◆ '] }), text] })
  switch (run.state) {
    case 'running':
      return [row(TONE.info, `Running for ${ago(run.startedMs)}`), ...tail]
    case 'ok':
      return [row(TONE.ok, `Last run ok · ${ago(run.finishedMs)} ago`)]
    case 'failed':
      return [row(TONE.bad, `Last run failed (exit ${run.exitCode ?? '?'}) · ${ago(run.finishedMs)} ago`), ...tail]
    case 'stopped':
      return [row(TONE.bad, 'Last run stopped (its process is gone)'), ...tail]
    default:
      return []
  }
}
