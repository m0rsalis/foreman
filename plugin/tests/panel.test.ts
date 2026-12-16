// The ops pane through the engine's own kit: `claude plugin test plugin`.
// The world beneath the plugin (files, processes, the clock, the store) is
// stubbed here, so nothing on the machine is read or run.

import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { MockClock } from 'claude-code/testing'

const NOW = Date.parse('2026-10-07T20:00:00Z')
const MIN = 60_000

const STATUS = {
  schema: 1,
  agentLimit: 3,
  agents: [{ name: 'api', task: 'Importer', branch: 'api-x', step: 'docs', startedAt: '2026-10-07T19:00:00Z' }],
  signoff: [{ item: 'Try the importer', kind: 'test', where: 'staging', since: '2026-10-07T19:44:53Z' }],
}

const PROJECT = {
  owner: 'Sam',
  locks: [{ name: 'check', timeoutMin: 120 }, { name: 'db', timeoutMin: 30 }],
  decisionLog: 'docs/decisions.md',
  action: { label: 'Deploy staging', command: 'make deploy', confirm: 'Deploy main to staging?' },
  gh: '/bin/gh',
  autoOpen: false,
}

const BASE_FILES: Record<string, string> = {
  '/r/.claude/foreman.json': JSON.stringify(PROJECT),
  '/r/tmp/ops/status.json': JSON.stringify(STATUS),
  '/r/tmp/ops/backlog.json': JSON.stringify({ schema: 1, items: [{ id: 'B-1', title: 'Export', status: 'ready', rank: 1 }] }),
  '/r/docs/decisions.md': '## Decision log\n\n| # | Date | Decision | Status |\n|---|---|---|---|\n| 12 | 2026-10 | Ops panel | Proposed |\n',
}

const DIRS: Record<string, string[]> = { '/h/.claude/sessions': ['1.json', '2.json'] }

function prNode(number: number, title: string, branch: string): Record<string, unknown> {
  return {
    number, title, url: `https://github.com/Sam/example-repo/pull/${number}`, isDraft: false, headRefName: branch, headRefOid: 'abcdef1234',
    baseRefName: 'main', mergeable: 'MERGEABLE', reviewThreads: { nodes: [] }, reviewRequests: { nodes: [] }, comments: { nodes: [] },
    statusCheckRollup: null,
  }
}
const graph = (open: Record<string, unknown>[]): string => JSON.stringify({ data: { repository: { open: { nodes: open }, merged: { nodes: [] } } } })
const GRAPH = graph([prNode(81, 'Importer', 'api-x')])

const PANE = {
  title: 'Ops',
  isFocused: true,
  bodyColumns: 56,
  placement: 'dock' as const,
  scroll: { offset: 0, bodyRows: 40 },
  view: {},
}

type World = {
  runs: string[][]
  reads: string[]
  clock: MockClock
  /** Whether the pane is placed (a surface draws it). */
  pane: { isPlaced: boolean }
  /** Each GitHub call waits this long before it answers. */
  gh: { delayMs: number; answer: string }
  mtimes: Record<string, number>
  panesCalls: { count: number }
  /** Reading a path listed here waits this long first. */
  readDelayMs: Record<string, number>
  /** What the plugin wrote with `$.ui.log`. */
  logs: string[]
}

/**
 * A clock driven by hand, for the one test that must refuse a timer tick:
 * the kit's mock clock answers `clock.every` itself, so a test cannot also hook it.
 * While `isRefusing` is set every tick is refused, which ends the interval.
 */
function handClock(on: On): { advance: (ms: number) => Promise<void>; isRefusing: boolean; nowFailures: number } {
  let now = NOW
  type Wait = { due: number; resolve: (v: unknown) => void; isEvery: boolean }
  const waits: Wait[] = []
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0))
  }
  const hand = {
    isRefusing: false,
    /** `clock.now` fails this many more times. */
    nowFailures: 0,
    advance: async (ms: number): Promise<void> => {
      const end = now + ms
      for (;;) {
        waits.sort((a, b) => a.due - b.due)
        const next = waits[0]
        if (next === undefined || next.due > end) break
        waits.shift()
        now = next.due
        next.resolve(next.isEvery && hand.isRefusing ? { deny: 'refused by the test' } : { value: undefined })
        await settle()
      }
      now = end
      await settle()
    },
  }
  on('clock.now', () => {
    if (hand.nowFailures > 0) {
      hand.nowFailures -= 1
      return { deny: 'clock unavailable' }
    }
    return { value: now }
  })
  on('clock.every', (_$, e) => new Promise(resolve => waits.push({ due: now + e.ms, resolve, isEvery: true })) as never)
  on('clock.after', (_$, e) => new Promise(resolve => waits.push({ due: now + e.ms, resolve, isEvery: false })) as never)
  return hand
}

/** Answers every call the plugin makes; records the commands it runs. */
function world(on: On, files: Record<string, string>, cwd = '/r/.claude/worktrees/api', env: Record<string, string> = {}, store?: Record<string, unknown>, isHandClock = false): World {
  const w: World = {
    runs: [],
    reads: [],
    clock: isHandClock ? (undefined as unknown as MockClock) : mock.clock(on, { now: NOW }),
    pane: { isPlaced: true },
    gh: { delayMs: 0, answer: GRAPH },
    mtimes: {},
    panesCalls: { count: 0 },
    readDelayMs: {},
    logs: [],
  }
  mock.env(on, env)
  mock.store(on, store ?? {})
  const isDir = (path: string): boolean => path in DIRS || Object.keys(files).some(f => f.startsWith(`${path}/`))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.attach', (_$, e) => ({ clientId: e.clientId }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  // A folder exists when a listed file is inside it (the lock folders hold only their owner file).
  on('fs.exists', (_$, e) => ({ value: e.path in files || isDir(e.path) }))
  on('fs.read', async (_$, e) => {
    w.reads.push(e.path)
    const delay = w.readDelayMs[e.path]
    if (delay !== undefined) await w.clock.sleep(delay)
    const text = files[e.path]
    return text === undefined ? { deny: `ENOENT: ${e.path}` } : { value: text }
  })
  on('fs.list', (_$, e) => {
    const names = DIRS[e.path]
    if (names === undefined) return { deny: `ENOENT: ${e.path}` }
    return { value: names.map(name => ({ name, kind: 'file' as const, size: (files[`${e.path}/${name}`] ?? '').length, mtimeMs: NOW, isLink: false })) }
  })
  on('fs.stat', (_$, e) => {
    const text = files[e.path]
    if (text !== undefined) return { value: { kind: 'file' as const, size: text.length, mtimeMs: w.mtimes[e.path] ?? NOW - 60_000, isLink: false } }
    if (isDir(e.path)) return { value: { kind: 'dir' as const, size: 0, mtimeMs: w.mtimes[e.path] ?? NOW - 60_000, isLink: false } }
    return { deny: `ENOENT: ${e.path}` }
  })
  on('process.run', async (_$, e) => {
    w.runs.push([...e.argv])
    const has = (word: string): boolean => e.argv.includes(word)
    let out = { exitCode: 0, stdout: '' }
    if (has('--git-common-dir')) out = { exitCode: 0, stdout: '/r/.git\n' }
    else if (has('worktree')) out = { exitCode: 0, stdout: 'worktree /r\nbranch refs/heads/main\n\nworktree /w/api\nbranch refs/heads/api-x\n' }
    else if (has('get-url')) out = { exitCode: 0, stdout: 'git@github.com:Sam/example-repo.git\n' }
    else if (e.argv[0] === '/bin/ps') out = { exitCode: 0, stdout: (e.argv[e.argv.length - 1] ?? '').split(',').join('\n') }
    else if (e.argv[0] === '/bin/gh') {
      if (w.gh.delayMs > 0) await w.clock.sleep(w.gh.delayMs)
      out = { exitCode: 0, stdout: w.gh.answer }
    } else if (has('--detach')) out = { exitCode: 0, stdout: 'run_action: running in the background (pid 7), log tmp/ops/action.log\n' }
    return { value: { ...out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.open', () => ({ value: { isPlaced: w.pane.isPlaced } }))
  on('ui.panes', () => {
    w.panesCalls.count += 1
    return { value: [{ id: 'foreman', title: 'Ops', isShown: w.pane.isPlaced, isFocused: false, isPlaced: w.pane.isPlaced }] }
  })
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.log', (_$, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  return w
}

const SURFACES = ['desktop', 'terminal'] as const

/** `/ops` typed at the prompt. */
const OPS = {
  command: 'ops',
  args: '',
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: true, columns: 160 },
}

const START = { cwd: '/r', surface: 'desktop' as const, isInteractive: true }

const mount = ($: Parameters<Parameters<typeof test>[1] & (($: never, on: never) => unknown)>[0], surface: (typeof SURFACES)[number] = 'desktop') =>
  $.ui.mount({ plugin: 'foreman', surface, component: 'Pane', requestId: 'foreman', props: PANE })

function hhmmss(ms: number): string {
  const d = new Date(ms)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
}

const ghCalls = (w: World): number => w.runs.filter(argv => argv[0] === '/bin/gh').length

test('/ops opens the pane and it draws every section on desktop and terminal', async ($, on) => {
  world(on, BASE_FILES)
  await $.command.run(OPS)
  for (const surface of SURFACES) {
    const ui = await mount($, surface)
    for (const heading of ['Needs Sam', 'Agents', 'Pull requests', 'Backlog', 'Machinery']) {
      expect(await ui.find({ type: 'Text', text: heading })).toBeDefined()
    }
    expect(await ui.find({ type: 'Text', text: /2 free of 3/ })).toBeDefined()
    expect(await ui.find({ type: 'Link', text: '#81' })).toBeDefined()
    // No check line for its head yet: held at Check.
    expect(await ui.find({ type: 'Text', text: /^Check +.*#81 Importer/ })).toBeDefined()
    // The machinery is folded: its details show after Details.
    expect(await ui.find({ type: 'Text', text: 'Locks' })).toBeUndefined()
    await ui.press({ key: 'machinery-fold' })
    expect(await ui.find({ type: 'Text', text: 'Locks' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^ db/ })).toBeDefined()
    expect(await ui.find({ type: 'Markdown', text: /#12 Ops panel/ })).toBeDefined()
    expect(await ui.find({ key: 'action' })).toBeDefined()
    await ui.press({ key: 'machinery-fold' })
    await ui.unmount()
  }
})

test('the action asks first, then starts the runner detached with the configured command', async ($, on) => {
  const w = world(on, BASE_FILES)
  await $.command.run(OPS)
  const ui = await mount($)
  await ui.press({ key: 'machinery-fold' })
  await ui.press({ key: 'action' })
  expect(await ui.find({ key: 'action-confirm' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Deploy main to staging\?/ })).toBeDefined()
  expect(w.runs.some(argv => argv.includes('--detach'))).toBe(false)
  await ui.press({ key: 'action-confirm' })
  expect(w.runs.filter(argv => argv.includes('--detach'))).toEqual([['/bin/bash', '/r/tools/foreman/run_action.sh', '--detach', 'make deploy']])
  expect(await ui.find({ type: 'Text', text: /Started/ })).toBeDefined()
  expect(await ui.find({ key: 'action-confirm' })).toBeUndefined()
})

test('Cancel runs nothing', async ($, on) => {
  const w = world(on, BASE_FILES)
  await $.command.run(OPS)
  const ui = await mount($, 'terminal')
  await ui.press({ key: 'machinery-fold' })
  await ui.press({ key: 'action' })
  await ui.press({ key: 'action-cancel' })
  expect(await ui.find({ key: 'action' })).toBeDefined()
  expect(w.runs.some(argv => argv.includes('--detach'))).toBe(false)
})

test('an action without a confirm runs at the first press', async ($, on) => {
  const files = { ...BASE_FILES, '/r/.claude/foreman.json': JSON.stringify({ ...PROJECT, action: { label: 'Report', command: 'make report' } }) }
  const w = world(on, files)
  await $.command.run(OPS)
  const ui = await mount($)
  await ui.press({ key: 'machinery-fold' })
  await ui.press({ key: 'action' })
  expect(w.runs.filter(argv => argv.includes('--detach')).length).toBe(1)
})

test('a repo that is not set up says how to set it up', async ($, on) => {
  world(on, {}, '/r')
  await $.command.run(OPS)
  const ui = await mount($)
  expect(await ui.find({ type: 'Text', text: /run \/foreman:init/ })).toBeDefined()
})

test('the timer picks up a setup done after the session started', async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, files, '/r')
  await $.session.start(START)
  const ui = await mount($)
  expect(await ui.find({ type: 'Text', text: /run \/foreman:init/ })).toBeDefined()
  Object.assign(files, BASE_FILES)
  await w.clock.advance(5_000)
  expect(await ui.find({ type: 'Text', text: 'Agents' })).toBeDefined()
})

test('the locks are read from OPS_AGENT_LOCKS when it is set', async ($, on) => {
  const files = { ...BASE_FILES, '/l/locks/check.lock/owner': '4711\n', '/r/tmp/agent-locks/locks/check.lock/owner': '4712\n' }
  world(on, files, '/r', { OPS_AGENT_LOCKS: '/l' })
  await $.command.run(OPS)
  const ui = await mount($)
  await ui.press({ key: 'machinery-fold' })
  expect(await ui.find({ type: 'Text', text: /pid 4711 / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /pid 4712 / })).toBeUndefined()
})

test('agent rows show their state and the heartbeat chip the age of its state file', async ($, on) => {
  const files = {
    ...BASE_FILES,
    '/r/.claude/foreman.json': JSON.stringify({ ...PROJECT, heartbeatName: 'demo-heartbeat' }),
    '/r/tmp/ops/status.json': JSON.stringify({
      ...STATUS,
      agents: [STATUS.agents[0], { name: 'bg1', kind: 'bg', sessionName: 'bg1', task: 't', branch: '', step: 's', startedAt: '2026-10-07T19:00:00Z' }],
    }),
    '/r/tmp/ops/heartbeat_state.json': '{}',
    '/h/.claude/sessions/1.json': JSON.stringify({ pid: 11, name: 'bg1', kind: 'bg', status: 'idle', startedAt: NOW, statusUpdatedAt: NOW - 12 * MIN, cwd: '/r/.claude/worktrees/bg1' }),
    '/h/.claude/sessions/2.json': JSON.stringify({ pid: 12, name: 'demo-heartbeat', kind: 'bg', status: 'idle', startedAt: NOW, cwd: '/r' }),
  }
  const w = world(on, files, '/r', { HOME: '/h' })
  w.mtimes['/r/tmp/ops/heartbeat_state.json'] = NOW - 6 * MIN
  await $.command.run(OPS)
  for (const surface of SURFACES) {
    const ui = await mount($, surface)
    expect(await ui.find({ type: 'Text', text: 'idle 12m' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^beat\s6m$/ })).toBeDefined()
    await ui.unmount()
  }
})

// --- refresh ----------------------------------------------------------------------

test('R1: a slow GitHub never holds up the fast tier: first paint at once, a file edit within one period', async ($, on) => {
  const files = { ...BASE_FILES }
  const w = world(on, files, '/r')
  w.gh.delayMs = 25_000
  await $.session.start(START)
  const ui = await mount($)
  // Drawn before gh answered.
  expect(ghCalls(w)).toBe(1)
  expect(await ui.find({ type: 'Text', text: 'Agents' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Try the importer/ })).toBeDefined()
  files['/r/tmp/ops/status.json'] = JSON.stringify({ ...STATUS, signoff: [{ item: 'A new question', kind: 'decision' }] })
  await w.clock.advance(5_000)
  expect(await ui.find({ type: 'Text', text: /A new question/ })).toBeDefined()
  expect(await ui.find({ type: 'Link', text: '#81' })).toBeUndefined()
  await w.clock.advance(20_000)
  expect(await ui.find({ type: 'Link', text: '#81' })).toBeDefined()
})

test('R2: the header shows when the state was written, not when the read began', async ($, on) => {
  const files = { ...BASE_FILES }
  const w = world(on, files, '/r')
  w.readDelayMs['/r/tmp/ops/status.json'] = 3_000
  // GitHub still out: the drawn snapshot is the first fast read, not a later re-read.
  w.gh.delayMs = 60_000
  const started = $.session.start(START)
  await w.clock.advance(3_000)
  await started
  const ui = await mount($)
  expect(await ui.find({ type: 'Text', text: `drawn ${hhmmss(NOW + 3_000)}` })).toBeDefined()
})

test('R5: a config edit is picked up at the next period, no Refresh needed', async ($, on) => {
  const files = { ...BASE_FILES }
  const w = world(on, files, '/r')
  await $.session.start(START)
  const ui = await mount($)
  expect(await ui.find({ type: 'Text', text: 'Needs Sam' })).toBeDefined()
  files['/r/tmp/ops/config.json'] = JSON.stringify({ owner: 'Kim' })
  await w.clock.advance(5_000)
  expect(await ui.find({ type: 'Text', text: 'Needs Kim' })).toBeDefined()
})

test('R6: a notice clears by itself after 30 seconds', async ($, on) => {
  const files = { ...BASE_FILES, '/r/.claude/foreman.json': JSON.stringify({ ...PROJECT, action: { label: 'Report', command: 'make report' } }) }
  const w = world(on, files)
  await $.command.run(OPS)
  const ui = await mount($)
  await ui.press({ key: 'machinery-fold' })
  await ui.press({ key: 'action' })
  expect(await ui.find({ type: 'Text', text: /Started/ })).toBeDefined()
  await w.clock.advance(25_000)
  expect(await ui.find({ type: 'Text', text: /Started/ })).toBeDefined()
  await w.clock.advance(5_000)
  expect(await ui.find({ type: 'Text', text: /Started/ })).toBeUndefined()
})

test('R8: no reading while the pane is not placed (a session nobody looks at)', async ($, on) => {
  const w = world(on, { ...BASE_FILES, '/r/.claude/foreman.json': JSON.stringify({ ...PROJECT, autoOpen: true }) }, '/r')
  w.pane.isPlaced = false
  await $.session.start(START)
  const before = { runs: w.runs.length, reads: w.reads.length }
  await w.clock.advance(5 * 60_000)
  expect(w.runs.length).toBe(before.runs)
  expect(w.reads.length).toBe(before.reads)
  expect(ghCalls(w)).toBe(0)
  // Placed again: the next period reads both tiers.
  w.pane.isPlaced = true
  await w.clock.advance(5_000)
  expect(ghCalls(w)).toBe(1)
  expect(w.reads.includes('/r/tmp/ops/status.json')).toBe(true)
})

test('R9: a surface attaching refreshes both tiers at once', async ($, on) => {
  const files = { ...BASE_FILES }
  const w = world(on, files, '/r')
  w.pane.isPlaced = false
  await $.session.start(START)
  expect(ghCalls(w)).toBe(0)
  files['/r/tmp/ops/status.json'] = JSON.stringify({ ...STATUS, signoff: [{ item: 'Seen on attach', kind: 'review' }] })
  w.pane.isPlaced = true
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await w.clock.settle()
  expect(ghCalls(w)).toBe(1)
  const ui = await mount($)
  expect(await ui.find({ type: 'Text', text: /Seen on attach/ })).toBeDefined()
})

test('timer: a second session.start (a reload) cancels the first timer before arming', async ($, on) => {
  const w = world(on, BASE_FILES, '/r')
  await $.session.start(START)
  await $.session.start(START)
  const before = w.panesCalls.count
  await w.clock.advance(15_000)
  expect(w.panesCalls.count - before).toBe(3)
})

test('watchdog: a timer the engine ended is armed again on the next turn', async ($, on) => {
  const hand = handClock(on)
  const w = world(on, BASE_FILES, '/r', {}, undefined, true)
  await $.session.start(START)
  await hand.advance(10_000)
  expect(w.panesCalls.count).toBeGreaterThan(0)
  // The engine refuses a tick: the interval ends for good.
  hand.isRefusing = true
  await hand.advance(5_000)
  hand.isRefusing = false
  const dead = w.panesCalls.count
  await hand.advance(30_000)
  expect(w.panesCalls.count).toBe(dead)
  // A turn finds the last tick older than three periods and arms a new timer.
  await $.turn.start({ text: 'hello', turnId: 't1' })
  const armed = w.panesCalls.count
  await hand.advance(10_000)
  expect(w.panesCalls.count - armed).toBe(2)
})

const FRESH = { open: [{ number: 90, title: 'From another session', branch: 'b', url: 'https://github.com/Sam/example-repo/pull/90', headOid: null, base: null, isDraft: true, mergeable: null, updatedMs: null, threadsOpen: 0, ci: null, bot: null, isRequested: false, requestedMs: null }], mergedToday: [], error: null, fetchedAtMs: NOW - 20_000 }

test('a throw in our work on turn.start or session.attach is logged; the hook still returns the engine\'s result', async ($, on) => {
  const hand = handClock(on)
  const w = world(on, BASE_FILES, '/r', {}, undefined, true)
  await $.session.start(START)
  await hand.advance(5_000)
  hand.nowFailures = 1
  expect(await $.turn.start({ text: 'hello', turnId: 't9' })).toEqual({ turnId: 't9' })
  expect(w.logs.some(t => /foreman: turn start failed/.test(t))).toBe(true)
  hand.nowFailures = 1
  expect(await $.session.attach({ surface: 'desktop', clientId: 'desktop:x' })).toEqual({ clientId: 'desktop:x' })
  expect(w.logs.some(t => /foreman: attach failed/.test(t))).toBe(true)
})

test('a lone session calls gh on every slow pass: its own stored answer never spares a call', async ($, on) => {
  const w = world(on, BASE_FILES, '/r')
  // gh answers 25 s after the call: a minute on, the session's own answer is 35 s old.
  w.gh.delayMs = 25_000
  await $.session.start(START)
  await w.clock.settle()
  expect(ghCalls(w)).toBe(1)
  await w.clock.advance(60_000)
  await w.clock.advance(60_000)
  expect(ghCalls(w)).toBe(3)
})

test('the GitHub answer is shared: start, ticks and attach use a fresh stored one instead of calling gh', async ($, on) => {
  const w = world(on, BASE_FILES, '/r', {}, { 'prs:/r': FRESH })
  await $.session.start(START)
  const ui = await mount($)
  expect(ghCalls(w)).toBe(0)
  expect(await ui.find({ type: 'Link', text: '#90' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^GitHub\s20s$/ })).toBeDefined()
  await w.clock.advance(5_000)
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await w.clock.settle()
  expect(ghCalls(w)).toBe(0)
})

test('Refresh and /ops call gh even when the shared answer is fresh', async ($, on) => {
  const w = world(on, BASE_FILES, '/r', {}, { 'prs:/r': FRESH })
  await $.session.start(START)
  const ui = await mount($)
  expect(ghCalls(w)).toBe(0)
  await ui.press({ key: 'refresh' })
  await w.clock.settle()
  expect(ghCalls(w)).toBe(1)
  expect(await ui.find({ type: 'Link', text: '#81' })).toBeDefined()
  await $.command.run(OPS)
  await w.clock.settle()
  expect(ghCalls(w)).toBe(2)
})

test('a period that throws is logged, and the next period reads again', async ($, on) => {
  const hand = handClock(on)
  const files = { ...BASE_FILES }
  const w = world(on, files, '/r', {}, undefined, true)
  await $.session.start(START)
  const ui = await mount($)
  files['/r/tmp/ops/status.json'] = JSON.stringify({ ...STATUS, signoff: [{ item: 'After the failure', kind: 'review' }] })
  // The tick's first call fails: that period throws.
  hand.nowFailures = 1
  await hand.advance(5_000)
  expect(await ui.find({ type: 'Text', text: /After the failure/ })).toBeUndefined()
  expect(w.logs.some(t => /foreman: refresh failed/.test(t))).toBe(true)
  await hand.advance(5_000)
  expect(await ui.find({ type: 'Text', text: /After the failure/ })).toBeDefined()
})

test('an old stored GitHub answer shows with its true age while the fresh call runs', async ($, on) => {
  const stored = { open: [{ number: 90, title: 'Old answer', branch: 'b', url: 'https://github.com/Sam/example-repo/pull/90', headOid: null, base: null, isDraft: true, mergeable: null, updatedMs: null, threadsOpen: 0, ci: null, bot: null, isRequested: false, requestedMs: null }], mergedToday: [], error: null, fetchedAtMs: NOW - 10 * MIN }
  const w = world(on, BASE_FILES, '/r', {}, { 'prs:/r': stored })
  w.gh.delayMs = 10_000
  await $.session.start(START)
  const ui = await mount($)
  expect(ghCalls(w)).toBe(1)
  expect(await ui.find({ type: 'Link', text: '#90' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^GitHub\s10m$/ })).toBeDefined()
  await w.clock.advance(10_000)
  expect(await ui.find({ type: 'Link', text: '#81' })).toBeDefined()
  expect(await ui.find({ type: 'Link', text: '#90' })).toBeUndefined()
})

test('folds live in the pane state and survive a refresh', async ($, on) => {
  const w = world(on, BASE_FILES, '/r')
  await $.session.start(START)
  const ui = await mount($)
  expect(await ui.find({ type: 'Text', text: /^ B-1 / })).toBeUndefined()
  await ui.press({ key: 'backlog-fold' })
  expect(await ui.find({ type: 'Text', text: /^ B-1 / })).toBeDefined()
  await w.clock.advance(65_000)
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /^ B-1 / })).toBeDefined()
  await ui.press({ key: 'backlog-fold' })
  expect(await ui.find({ type: 'Text', text: /^ B-1 / })).toBeUndefined()
})
