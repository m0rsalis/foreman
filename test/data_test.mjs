// Self-test for the ops panel's data readers and pane (plugin/hooks).
// Run: node --experimental-strip-types --test test/data_test.mjs (Node 22.6 or newer).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  BIN,
  CLOSED_STATUSES,
  STAGE_RULES,
  agentFate,
  agentLane,
  backlogStatus,
  botLoginFor,
  botRounds,
  branchesOf,
  checkAtHead,
  collect,
  collectFast,
  collectSlow,
  describeDir,
  emptySnapshot,
  fileUrl,
  formatAge,
  laneViews,
  latestReviewNotes,
  newCache,
  newestMtimeMs,
  parseActionRun,
  parseAgentNames,
  parseBacklog,
  parseCheckHistory,
  parseChecks,
  parseConfig,
  parseLsofCwd,
  parsePrGraph,
  parseProposedDecisions,
  parseRemote,
  parseReviewNotes,
  parseReviewQueue,
  parseSession,
  parseStatLines,
  parseStatus,
  parseTicketName,
  parseUsage,
  parseWhere,
  parseWorktrees,
  prQuery,
  prQueryArgs,
  prRows,
  prsKey,
  queuePlaces,
  resolveLocksDir,
  stageOf,
} from '../plugin/hooks/data.ts'
import {
  agentColor,
  agentStatus,
  AGENT_NAME_MAX,
  agentSummary,
  backlogNote,
  backlogSummary,
  freeLanes,
  healthChips,
  machineryProblems,
  prFacts,
  queueSummary,
  readyTone,
  renderPanel,
  resetText,
  signoffMeta,
  usageGauge,
} from '../plugin/hooks/view.ts'
import { findAll, textUi, toText } from './text_ui.mjs'

const NOW = Date.parse('2026-10-07T20:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN

const STATUS = {
  schema: 1,
  updated: '2026-10-07T19:44:53Z',
  agentLimit: 3,
  priority: 'Ship the importer first',
  agents: [
    { name: 'api', model: 'opus', task: 'Importer API', branch: 'api-x', step: 'docs', startedAt: '2026-10-07T18:00:00Z', next: null },
    { name: 'ui', model: 'sonnet', task: 'Settings page', branch: 'ui-a / ui-b', step: 'goldens', startedAt: '2026-10-07T13:00:00Z', next: 'dark mode' },
    { name: 'bglive', model: 'haiku', kind: 'bg', sessionName: 'bglive', task: 'Watches', branch: '', step: 'idle', startedAt: '2026-10-07T19:50:00Z', next: null },
    { name: 'bggone', model: 'opus', kind: 'bg', sessionName: 'bggone', task: 'Died', branch: '', step: 'building', startedAt: '2026-10-07T19:00:00Z', next: null },
  ],
  signoff: [
    { item: 'Try the importer', kind: 'test', where: 'staging, tmp/previews/run.png', since: 'pending merge' },
    { item: 'Iteration report', kind: 'review', where: 'docs/plan/r.md', since: '2026-10-07' },
    { item: 'Odd thing', kind: 'something-new', where: null, since: null },
  ],
  extra: 'ignored',
}

const PROJECT = {
  owner: 'Sam',
  agentCap: 5,
  locks: [{ name: 'check', timeoutMin: 120 }, { name: 'db', timeoutMin: 30 }],
  previews: ['tmp/previews', '/abs/shots', 'tmp/missing'],
  decisionLog: 'docs/decisions.md',
  reviewNotesDir: 'docs/plan',
  heartbeatName: 'demo-heartbeat',
  action: { label: 'Deploy staging', command: 'make deploy', confirm: 'Deploy main to staging?' },
}
const LOCAL = { gh: '/bin/gh' }

const PORCELAIN = [
  'worktree /r\nHEAD 1111\nbranch refs/heads/main\n',
  'worktree /r/.claude/worktrees/api\nHEAD 2222\nbranch refs/heads/api-x\n',
  'worktree /w/ui\nHEAD 3333\nbranch refs/heads/ui-b\n',
  'worktree /w/detached\nHEAD 4444\ndetached\n',
].join('\n')

const DECISIONS = [
  '# Decisions',
  '## Decision log',
  '',
  '| # | Date | Decision | Status |',
  '|---|---|---|---|',
  '| 1 | 2026-10 | Postgres | Accepted |',
  '| 12 | 2026-10 | Ops **panel** as a mod | Proposed |',
  '| 13 | 2026-10 | A row with a | pipe inside | Proposed (lead) |',
  '',
  '## Next',
  '| 999 | x | y | Proposed |',
].join('\n')

const NOTES = [
  '# Review notes, 2026-10-07',
  '## Blocked on Sam',
  '| Item | Blocks |',
  '|---|---|',
  '| Old question | M7 |',
  "## Sam's answers, midday",
  '| 1 | Old question | yes |',
  '## Open for Sam',
  '- **Logo:** approve the combined look',
  '- Pricing tiers: Confirmed by Sam.',
  '| Item | Where |',
  '|---|---|',
  '| Import limits | docs |',
  '## Pinned for the demo',
  '- Font size',
  'Every pinned item above is now answered.',
  '## In progress',
  '- Not an open item',
].join('\n')

// --- GitHub answers -------------------------------------------------------------

const BOT = 'coderabbitai[bot]'
const HEAD = 'abcdef1234567890'

/** One open PR node as the GraphQL query answers it. */
function ghPr(number, extra = {}) {
  return {
    number,
    title: `Title ${number}`,
    url: `https://github.com/Sam/example-repo/pull/${number}`,
    isDraft: false,
    headRefName: `b-${number}`,
    headRefOid: HEAD,
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    updatedAt: '2026-10-07T19:00:00Z',
    reviews: { nodes: [] },
    reviewThreads: { nodes: [] },
    reviewRequests: { nodes: [] },
    comments: { nodes: [] },
    statusCheckRollup: null,
    ...extra,
  }
}

/** One page of the answer; `next` is the cursor of a following page (none: the last page). */
function graph(open, merged = [], next = null) {
  const pageInfo = { hasNextPage: next !== null, endCursor: next }
  return JSON.stringify({ data: { repository: { open: { pageInfo, nodes: open }, merged: { nodes: merged } } } })
}
/** The value of `-f <name>=...` in a gh argv, or null. */
const ghVar = (argv, name) => argv.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? null

const review = (state, commit, at, body = 'Summary') => ({ state, body, submittedAt: at, commit: { oid: commit } })

const GRAPH = graph(
  [ghPr(81, { title: 'Importer', headRefName: 'api-x', headRefOid: '93e2d41aaaaaaaa' })],
  [{ number: 79, mergedAt: '2026-10-07T19:40:00Z' }, { number: 70, mergedAt: '2026-10-01T10:00:00Z' }],
)

// --- a fake world -------------------------------------------------------------------

function fakeIo({ files = {}, dirs = {}, runs = [], env, mtimes = {}, shared }) {
  const calls = []
  const reads = []
  return {
    calls,
    reads,
    read: async p => {
      reads.push(p)
      if (p in files) return files[p]
      throw new Error(`ENOENT: ${p}`)
    },
    exists: async p => p in files || p in dirs,
    list: async p => {
      if (!(p in dirs)) throw new Error(`ENOENT: ${p}`)
      return dirs[p].map(e => (typeof e === 'string' ? { name: e, kind: 'file', mtimeMs: 0 } : e))
    },
    mtimeMs: async p => {
      if (p in files || p in dirs) return mtimes[p] ?? NOW - 3 * MIN
      throw new Error(`ENOENT: ${p}`)
    },
    stat: async p => {
      if (p in files) return { size: files[p].length, mtimeMs: mtimes[p] ?? NOW - 3 * MIN }
      if (p in dirs) return { size: 0, mtimeMs: mtimes[p] ?? NOW - 3 * MIN }
      return null
    },
    now: async () => NOW,
    shared,
    agentLocksEnv: async () => env,
    homeEnv: async () => '/home',
    run: async (argv, cwd) => {
      calls.push({ argv, cwd })
      for (const [match, result] of runs) {
        if (match(argv)) return typeof result === 'function' ? result(argv) : result
      }
      return { exitCode: 127, stdout: '', stderr: `no fake for ${argv.join(' ')}` }
    },
  }
}

const ok = stdout => ({ exitCode: 0, stdout, stderr: '' })
const has = (...parts) => argv => parts.every(p => argv.includes(p))
const sec = ms => String(Math.floor(ms / 1000))
const session = (pid, name, kind, status, cwd, extra = {}) => JSON.stringify({ pid, name, kind, status, cwd, startedAt: NOW - 600_000, updatedAt: NOW - 30_000, ...extra })
/** `ps -o pid= -p a,b,c`: the listed pids that are in `alive`. */
const ps = alive => argv => ok(argv[argv.length - 1].split(',').filter(p => alive.includes(Number(p))).join('\n'))
const isGh = argv => argv[0] === '/bin/gh' && argv.includes('graphql')

function world(overrides = {}) {
  return {
    files: {
      '/r/tmp/ops/status.json': JSON.stringify(STATUS),
      '/r/tmp/ops/backlog.json': JSON.stringify({
        schema: 1,
        items: [
          { id: 'B-1', title: 'Importer', status: 'in-progress', rank: 1, agent: 'api' },
          { id: 'B-2', title: 'Export', status: 'ready', rank: 2, dependsOn: ['B-1'] },
          { id: 'B-3', title: 'Dark mode', status: 'ready', rank: 3 },
          { id: 'B-4', title: 'Old', status: 'done', rank: 0 },
        ],
      }),
      '/r/tmp/agent-locks/locks/check.lock/owner': '111\n',
      '/r/docs/plan/r.md': '# r',
      '/r/tmp/previews/run.png': 'png',
      '/r/tmp/ops/checks.jsonl': '',
      '/r/tmp/ops/heartbeat_state.json': '{}',
      '/r/docs/decisions.md': DECISIONS,
      '/r/docs/plan/review-notes-2026-10-07.md': NOTES,
      '/r/tmp/ops/action.json': JSON.stringify({ state: 'running', pid: 4242, startedAt: '2026-10-07T19:58:00Z' }),
      '/r/tmp/ops/action.log': '',
      '/home/.claude/sessions/9001.json': session(9001, 'bglive', 'bg', 'idle', '/r/.claude/worktrees/bglive'),
      '/home/.claude/sessions/9002.json': session(9002, 'demo-heartbeat', 'bg', 'busy', '/r'),
      '/home/.claude/sessions/9003.json': session(9003, 'bggone', 'bg', 'busy', '/r'),
      '/home/.claude/sessions/9004.json': session(9004, 'lead', 'interactive', 'busy', '/r'),
      '/home/.claude/sessions/9005.json': session(9005, 'stranger', 'bg', 'busy', '/elsewhere/repo'),
      '/home/.claude/sessions/9006.json': session(9006, 'demo-heartbeat', 'bg', 'idle', '/elsewhere/repo'),
      '/home/.claude/sessions/broken.json': '{nope',
      ...overrides.files,
    },
    dirs: {
      '/r/tmp/agent-locks/locks/check.lock': [],
      '/r/tmp/agent-locks/locks/check.queue': ['1759866000000000000-111', '1759866060000000000-222', 'junk'],
      '/r/tmp/agent-locks/locks/db.queue': [],
      '/r/docs/plan': ['iteration-4.md', 'review-notes.md', 'review-notes-2026-10-06.md', 'review-notes-2026-10-07.md'],
      '/r/tmp/previews': [],
      '/abs/shots': [],
      '/home/.claude/sessions': ['9001.json', '9002.json', '9003.json', '9004.json', '9005.json', '9006.json', 'broken.json', 'notes.txt'],
      ...overrides.dirs,
    },
    mtimes: { ...overrides.mtimes },
    shared: overrides.shared,
    runs: [
      ...(overrides.runs ?? []),
      [has('worktree', 'list'), ok(PORCELAIN)],
      [has('remote', 'get-url'), ok('git@github.com:Sam/example-repo.git\n')],
      [has(BIN.lsof, '111'), ok('p111\nfcwd\nn/r/.claude/worktrees/api\n')],
      [has(BIN.lsof, '222'), ok('p222\nfcwd\nn/w/ui/src\n')],
      [has(BIN.find, '/r/.claude/worktrees/api'), ok(`${sec(NOW - 5 * MIN)}\n${sec(NOW - 50 * MIN)}\n`)],
      [has(BIN.find, '/w/ui'), ok(`${sec(NOW - 40 * MIN)}\n`)],
      [has(BIN.find, '/r/tmp/previews'), ok(`${sec(NOW - 2 * MIN)} /r/tmp/previews/a b.png\n${sec(NOW - 9 * MIN)} /r/tmp/previews/old.png\n`)],
      [has(BIN.find, '/abs/shots'), ok(`${sec(NOW - 1 * MIN)} /abs/shots/new.mp4\n`)],
      [has(BIN.tail, '/r/tmp/ops/checks.jsonl'), ok('{"time":"2026-10-07T19:30:00Z","branch":"api-x","result":"failed","part":"e2e"}\n{"time":"2026-10-07T19:50:00Z","branch":"api-x","result":"green","commit":"93e2d41","clean":true}\n')],
      [has(BIN.tail, '/r/tmp/ops/action.log'), ok('== start\nbuilding\n')],
      [has(BIN.ps), ps(overrides.alive ?? [9001, 9002, 9004, 9005, 9006, 4242])],
      [isGh, ok(GRAPH)],
    ],
  }
}

const config = parseConfig(JSON.stringify(PROJECT), JSON.stringify(LOCAL))
const noop = () => {}
const ACTIONS = { refresh: noop, askAction: noop, confirmAction: noop, cancelAction: noop, openPreviews: noop, toggle: noop }
const ALL_OPEN = { agents: true, prs: true, backlog: true, machinery: true }
const draw = (snap, extra = {}) => renderPanel(textUi, { snapshot: snap, isConfirming: false, notice: null, problem: null, folds: null, ...extra }, ACTIONS)
const textOf = (snap, extra) => toText(draw(snap, extra)).join('\n')
const emptyLike = () => emptySnapshot(NOW, '/r', config, null)

test('formatAge reads at a glance', () => {
  assert.equal(formatAge(42_000), '42s')
  assert.equal(formatAge(12 * MIN), '12m')
  assert.equal(formatAge(125 * MIN), '2h 05m')
  assert.equal(formatAge(26 * 60 * MIN), '1d 2h')
  assert.equal(formatAge(-5), '0s')
})

test('config: defaults with no files, the local layer wins, bad input names its file', () => {
  const none = parseConfig(null, null)
  assert.equal(none.owner, 'the owner')
  assert.equal(none.agentCap, 4)
  assert.deepEqual(none.locks, [{ name: 'check', timeoutMin: 120 }])
  assert.equal(none.action, null)
  assert.equal(none.decisionLog, null)
  assert.equal(config.owner, 'Sam')
  assert.equal(config.gh, '/bin/gh')
  assert.deepEqual(config.locks.map(l => l.name), ['check', 'db'])
  assert.equal(config.action.label, 'Deploy staging')
  assert.equal(parseConfig(JSON.stringify(PROJECT), '{"owner":"Kim","action":null}').owner, 'Kim')
  assert.equal(parseConfig(JSON.stringify(PROJECT), '{"action":null}').action, null, 'the local layer can switch the action off')
  assert.deepEqual(parseConfig('{"locks":{"check":90,"sim":45}}').locks, [{ name: 'check', timeoutMin: 90 }, { name: 'sim', timeoutMin: 45 }])
  assert.deepEqual(parseConfig('{"locks":["check"]}').locks, [{ name: 'check', timeoutMin: 60 }])
  assert.throws(() => parseConfig('{'), /\.claude\/foreman\.json/)
  assert.throws(() => parseConfig(null, '[]'), /tmp\/ops\/config\.json is not an object/)
  assert.throws(() => parseConfig('{"locks":["../x"]}'), /not a plain name/)
  assert.equal(parseConfig('{"action":{"label":"x"}}').action, null, 'an action needs a command')
})

test('config: the new optional keys, with defaults that change nothing', () => {
  const none = parseConfig(null, null)
  assert.deepEqual([none.usage, none.reviewQueue, none.reviewBotLogin, none.openPrLimit, none.mainBranch], [false, null, null, null, 'main'])
  assert.deepEqual(none.panel, { backlog: 'line', previewsHours: 24, prRows: 10 })
  const c = parseConfig(JSON.stringify({ usage: true, reviewQueue: { path: 'tmp/q.tsv', log: 'tmp/q.log' }, panel: { backlog: 'list', prRows: 4 }, openPrLimit: 10, openPrResume: 5, mainBranch: 'trunk' }))
  assert.deepEqual([c.usage, c.reviewQueue, c.panel, c.openPrLimit, c.openPrResume, c.mainBranch], [true, { path: 'tmp/q.tsv', log: 'tmp/q.log' }, { backlog: 'list', previewsHours: 24, prRows: 4 }, 10, 5, 'trunk'])
  assert.equal(parseConfig('{"reviewQueue":{"log":"x"}}').reviewQueue, null, 'a queue needs a path')
})

test('review bot login: explicit, else guessed for a known bot, else none', () => {
  assert.equal(botLoginFor(parseConfig('{"reviewBot":"CodeRabbit"}')), 'coderabbitai[bot]')
  assert.equal(botLoginFor(parseConfig('{"reviewBot":"Copilot"}')), 'copilot-pull-request-reviewer[bot]')
  assert.equal(botLoginFor(parseConfig('{"reviewBot":"Some Bot"}')), null)
  assert.equal(botLoginFor(parseConfig('{"reviewBot":"Some Bot","reviewBotLogin":"somebot[bot]"}')), 'somebot[bot]')
  assert.equal(botLoginFor(parseConfig('{}')), null)
})

test('locks folder: OPS_AGENT_LOCKS, then locksDir, relative from the main checkout', () => {
  const cfg = locksDir => parseConfig(JSON.stringify(locksDir === undefined ? {} : { locksDir }))
  assert.equal(resolveLocksDir(undefined, cfg(), '/r'), '/r/tmp/agent-locks')
  assert.equal(resolveLocksDir('/env/locks/', cfg(), '/r'), '/env/locks')
  assert.equal(resolveLocksDir(undefined, cfg('/cfg/locks'), '/r'), '/cfg/locks')
  assert.equal(resolveLocksDir('/env/locks', cfg('/cfg/locks'), '/r'), '/env/locks', 'the variable wins, as it does for queue.sh')
  assert.equal(resolveLocksDir('', cfg(), '/r'), '/r/tmp/agent-locks', 'empty counts as unset, like ${VAR:-default}')
  assert.equal(resolveLocksDir(undefined, cfg('tmp/other'), '/r'), '/r/tmp/other')
})

test('status.json: schema 1, unknown fields ignored, the cap optional', () => {
  const s = parseStatus(JSON.stringify(STATUS))
  assert.equal(s.agents.length, 4)
  assert.deepEqual([s.agents[0].model, s.agents[0].kind, s.agents[2].kind, s.agents[2].sessionName], ['opus', 'inproc', 'bg', 'bglive'])
  assert.equal(s.agents[1].startedMs, Date.parse('2026-10-07T13:00:00Z'))
  assert.equal(s.agentLimit, 3)
  assert.equal(parseStatus('{"schema":1}').agentLimit, null)
  assert.throws(() => parseStatus('{"agents":[]}'), /schema/)
  assert.throws(() => parseStatus('{'))
})

test('S1: status.json keeps each agent state; S2: the name falls back to sessionName, agent, branch', () => {
  const s = parseStatus(JSON.stringify({
    schema: 1,
    agents: [
      { name: 'a', state: 'Parked' },
      { sessionName: 'dev-two' },
      { agent: 'dev-three' },
      { branch: 'feature/x' },
      {},
    ],
  }))
  assert.equal(s.agents[0].state, 'parked')
  assert.deepEqual(s.agents.map(a => a.name), ['a', 'dev-two', 'dev-three', 'feature/x', '?'])
  assert.equal(s.agents[1].state, null)
})

test('backlog: priority then rank, next is the first ready item with its dependencies done', () => {
  const b = parseBacklog(JSON.stringify({
    items: [
      { id: 'A', title: 'a', status: 'ready', rank: 1, dependsOn: ['Z'] },
      { id: 'B', title: 'b', status: 'ready', rank: 2 },
      { id: 'C', title: 'c', status: 'defined', rank: 3, priority: 1 },
      { id: 'D', title: 'd', status: 'In Progress', rank: 4 },
      { id: 'E', title: 'e', status: 'blocked', rank: 5, blockedBy: 'owner' },
      { id: 'F', title: 'f', status: 'done' },
      { id: 'G', title: 'g', status: 'weird', rank: 0 },
    ],
  }))
  assert.deepEqual(b.items.map(i => i.id), ['C', 'G', 'A', 'B', 'D', 'E'])
  assert.deepEqual(b.items.filter(i => i.isNext).map(i => i.id), ['B'])
  assert.equal(b.items.find(i => i.id === 'D').status, 'in_progress')
  assert.equal(b.items.find(i => i.id === 'G').status, 'weird', 'an unknown status is its own group, never inbox')
  assert.deepEqual(b.items.find(i => i.id === 'A').waitsFor, ['Z'], 'an unknown id is unmet')
  assert.equal(backlogNote(b.items.find(i => i.id === 'E')), 'blocked: owner')
  assert.equal(b.doneCount, 1)
  assert.throws(() => parseBacklog('{}'), /items/)
})

test('S3: closed statuses are not open, in_review is review, parked and unknown words are their own groups', () => {
  const items = [
    ...CLOSED_STATUSES.map((status, i) => ({ id: `X-${i}`, title: status, status })),
    { id: 'R', title: 'r', status: 'in_review' },
    { id: 'P', title: 'p', status: 'parked' },
    { id: 'N', title: 'n', status: 'needs_judgment' },
    { id: 'I', title: 'i' },
    { id: 'Q', title: 'q', status: 'ready', dependsOn: ['X-1'] },
  ]
  const b = parseBacklog(JSON.stringify({ items }))
  assert.deepEqual(b.items.map(i => [i.id, i.status]).sort(), [['I', 'inbox'], ['N', 'needs_judgment'], ['P', 'parked'], ['Q', 'ready'], ['R', 'review']])
  assert.equal(b.doneCount, CLOSED_STATUSES.length)
  assert.equal(b.counts.inbox, 1, 'only the item without a status is inbox')
  assert.deepEqual([b.counts.review, b.counts.parked, b.counts.needs_judgment], [1, 1, 1])
  assert.deepEqual(b.items.find(i => i.id === 'Q').waitsFor, [], 'a merged dependency is met')
  assert.equal(backlogStatus('Merged'), 'merged')
})

test('branches, where parts and paths', () => {
  assert.deepEqual(branchesOf('ui-a / ui-b'), ['ui-a', 'ui-b'])
  assert.deepEqual(branchesOf('feature/x'), ['feature/x'])
  assert.deepEqual(parseWhere('staging, tmp/previews/, docs/plan/r.md, /abs/x.png', '/r'), [
    { text: 'staging', path: null },
    { text: 'tmp/previews/', path: '/r/tmp/previews' },
    { text: 'docs/plan/r.md', path: '/r/docs/plan/r.md' },
    { text: '/abs/x.png', path: '/abs/x.png' },
  ])
  assert.equal(fileUrl('/a b/c#d.png'), 'file:///a%20b/c%23d.png')
})

test('worktrees, lsof, tickets and who holds what', () => {
  const trees = parseWorktrees(PORCELAIN)
  assert.deepEqual(trees.map(t => t.branch), ['main', 'api-x', 'ui-b', null])
  assert.equal(parseLsofCwd('p1\nfcwd\nn/w/a b\n'), '/w/a b')
  assert.equal(parseLsofCwd(''), null)
  assert.deepEqual(parseTicketName('1759866060123456789-222'), { sinceMs: 1759866060123, pid: 222 })
  assert.equal(parseTicketName('junk'), null)
  const agents = parseStatus(JSON.stringify(STATUS)).agents
  assert.equal(describeDir('/w/ui/src', trees, agents, '/r'), 'ui (ui-b)')
  assert.equal(describeDir('/r/server', trees, agents, '/r'), 'main checkout (main)')
  assert.equal(describeDir('/r/.claude/worktrees/api/x', trees, agents, '/r'), 'api (api-x)', 'the deepest worktree wins')
  assert.equal(describeDir('/w/detached', trees, agents, '/r'), 'detached')
  assert.equal(describeDir('/elsewhere/x', trees, agents, '/r'), 'x')
})

test('checks: newest per branch and strips, bad lines skipped', () => {
  const text = [
    '{"time":"2026-10-07T10:00:00Z","branch":"a","result":"green"}',
    'not json',
    '{"time":"2026-10-07T11:00:00Z","branch":"a","result":"failed","part":"check"}',
    '{"time":"2026-10-07T09:00:00Z","branch":"b","result":"green"}',
    '{"branch":"c","result":"green"}',
    '{"time":"2026-10-07T08:00:00Z","branch":"d","result":"moved","clean":false}',
  ].join('\n')
  assert.deepEqual(parseChecks(text).map(c => `${c.branch}:${c.result}:${c.part}`), ['a:failed:check', 'b:green:null', 'd:failed:moved'])
  assert.deepEqual(parseCheckHistory(text).map(x => [x.branch, x.results]), [['a', ['green', 'failed']], ['b', ['green']], ['d', ['failed']]])
  assert.deepEqual(parseCheckHistory(text, 1, 1).map(x => [x.branch, x.results]), [['a', ['failed']]])
  assert.equal(parseChecks(text).find(c => c.branch === 'd').isClean, false)
})

test('sessions, docs, action state, stat lines', () => {
  assert.deepEqual(parseSession('{"pid":5,"name":"x","kind":"bg","status":"busy","startedAt":10,"updatedAt":20,"cwd":"/r"}'), { name: 'x', pid: 5, kind: 'bg', status: 'busy', updatedMs: 20, startedMs: 10, statusSinceMs: null, cwd: '/r', sessionId: null })
  assert.equal(parseSession('{"pid":5,"name":"x","status":"waiting","sessionId":"s-1"}').status, 'waiting')
  assert.equal(parseSession('{"pid":5,"name":"x","status":"shell","sessionId":"s-1"}').sessionId, 's-1')
  assert.equal(parseSession('{nope'), null)
  assert.equal(parseSession('{"name":"x"}'), null)
  assert.deepEqual(parseProposedDecisions(DECISIONS), ['#12 Ops panel as a mod', '#13 A row with a | pipe inside'])
  assert.throws(() => parseProposedDecisions('# nothing'), /Decision log/)
  assert.deepEqual(parseReviewNotes(NOTES).items, ['Logo: approve the combined look', 'Import limits'])
  assert.equal(latestReviewNotes(['review-notes.md', 'review-notes-2026-10-06.md', 'review-notes-2026-10-07.md']), 'review-notes-2026-10-07.md')
  assert.equal(latestReviewNotes(['x.md']), null)
  const run = parseActionRun('{"state":"failed","exitCode":2,"finishedAt":"2026-10-07T19:00:00Z","pid":7}', ['boom'])
  assert.deepEqual([run.state, run.exitCode, run.pid, run.tail], ['failed', 2, 7, ['boom']])
  assert.equal(parseActionRun('{"state":"weird"}', []).state, 'idle')
  assert.deepEqual(parseStatLines('100 /a/old.png\n300 /a/new file.wav\nbad\n').map(f => f.name), ['new file.wav', 'old.png'])
  assert.equal(newestMtimeMs('5\n9\n7\n'), 9000)
})

// --- GitHub ---------------------------------------------------------------------

test('GitHub: the remote names the repo; the query asks for open PRs, not the newest 30 of any state (R3)', () => {
  assert.equal(parseRemote('git@github.com:Sam/example-repo.git'), 'Sam/example-repo')
  assert.equal(parseRemote('https://github.com/Sam/example-repo'), 'Sam/example-repo')
  assert.equal(parseRemote('https://someone@github.com/Sam/example-repo.git\n'), 'Sam/example-repo')
  assert.equal(parseRemote('ssh://git@github.com/Sam/example-repo.git'), 'Sam/example-repo')
  assert.equal(parseRemote('nonsense'), null)
  const q = prQuery(true)
  assert.match(q, /open: pullRequests\(states: OPEN, first: 30, orderBy/)
  assert.match(q, /pageInfo \{ hasNextPage endCursor \}/)
  assert.match(q, /merged: pullRequests\(states: MERGED, first: 20/)
  assert.match(q, /^ {6}statusCheckRollup \{ state \}$/m, 'the rollup on the PR node')
  assert.doesNotMatch(q, /commits\(/, 'no commits connection: it costs points')
  const later = prQuery(true, false)
  assert.match(later, /first: 30, after: \$cursor/)
  assert.doesNotMatch(later, /merged:/, 'the merged list rides on the first page only')
  assert.ok(prQueryArgs('gh', 'Sam/example-repo', null, 'C1').includes('cursor=C1'))
  assert.match(q, /reviews\(last: 30, author: \$bot\)/)
  assert.doesNotMatch(prQuery(false), /\$bot/, 'no bot: no review facts asked')
  const argv = prQueryArgs('gh', 'Sam/example-repo', BOT)
  assert.deepEqual(argv.slice(0, 3), ['gh', 'api', 'graphql'])
  assert.ok(argv.includes('owner=Sam') && argv.includes('name=example-repo') && argv.includes(`bot=${BOT}`), 'owner and name spelled out: {owner} is not expanded in -f')
})

test('R3: an open PR on the second page still shows: the pages are followed', async () => {
  // 40 open PRs: 30 on the first page, 10 on the second (asked for by its cursor).
  const all = Array.from({ length: 40 }, (_, i) => ghPr(100 - i))
  const page = argv => ok(ghVar(argv, 'cursor') === 'P2' ? graph(all.slice(30)) : graph(all.slice(0, 30), [], 'P2'))
  const io = fakeIo(world({ runs: [[isGh, page]] }))
  const cache = newCache()
  await collectSlow(io, { repo: '/r', config, nowMs: NOW }, cache)
  assert.equal(io.calls.filter(c => isGh(c.argv)).length, 2)
  assert.equal(cache.prs.open.length, 40)
  assert.ok(cache.prs.open.some(p => p.number === 61), '#61 sits on page two')
  assert.equal(cache.prs.isCapped, false)
  // One call when everything fits on a page.
  const one = fakeIo(world())
  await collectSlow(one, { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(one.calls.filter(c => isGh(c.argv)).length, 1)
})

test('more open PRs than five pages: the list says so ("150+ open")', async () => {
  const page = argv => {
    const n = Number(ghVar(argv, 'cursor') ?? '0')
    return ok(graph(Array.from({ length: 30 }, (_, i) => ghPr(1000 - n * 30 - i)), [], String(n + 1)))
  }
  const io = fakeIo(world({ runs: [[isGh, page]] }))
  const snap = await collect(io, { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(io.calls.filter(c => isGh(c.argv)).length, 5)
  assert.equal(snap.prs.open.length, 150)
  assert.match(textOf(snap), /^Pull requests {2}150\+ open · 0 merged today/m)
})

test('GitHub: merged today, errors, CI rollup, threads, stacked', () => {
  const prs = parsePrGraph(GRAPH, null, Date.parse('2026-10-07T00:00:00Z'))
  assert.deepEqual([prs.open.map(p => p.number), prs.mergedToday.map(p => p.number)], [[81], [79]])
  assert.throws(() => parsePrGraph(JSON.stringify({ errors: [{ message: 'Bad credentials' }] }), null, 0), /Bad credentials/)
  // The rollup is read from the PR node itself (no commits connection).
  const ci = state => parsePrGraph(graph([ghPr(1, { statusCheckRollup: { state } })]), null, 0).open[0].ci
  assert.deepEqual([ci('SUCCESS'), ci('FAILURE'), ci('ERROR'), ci('PENDING')], ['green', 'failed', 'failed', 'running'])
  const t = parsePrGraph(graph([ghPr(1, { reviewThreads: { nodes: [{ isResolved: false, isOutdated: true }, { isResolved: true, isOutdated: false }, { isResolved: false, isOutdated: false }] } })]), null, 0)
  assert.equal(t.open[0].threadsOpen, 2, 'outdated unresolved threads still count')
  assert.equal(t.open[0].bot, null, 'no bot login: no review facts')
})

test('bot rounds: only reviews with a body count; the verdict of the last; at head or not', () => {
  const r = botRounds([review('COMMENTED', 'old', '2026-10-07T10:00:00Z'), review('COMMENTED', HEAD, '2026-10-07T11:00:00Z', ''), review('APPROVED', HEAD, '2026-10-07T12:00:00Z')], HEAD, 0)
  assert.deepEqual([r.count, r.lastState, r.isAtHead, r.result], [2, 'APPROVED', true, 'clean'])
  assert.equal(botRounds([review('CHANGES_REQUESTED', HEAD, '2026-10-07T12:00:00Z')], HEAD, 0).result, 'findings')
  assert.equal(botRounds([review('COMMENTED', HEAD, '2026-10-07T12:00:00Z')], HEAD, 2).result, 'findings', 'a comment round with open threads has findings')
  assert.equal(botRounds([review('COMMENTED', HEAD, '2026-10-07T12:00:00Z')], HEAD, 0).result, 'clean')
  assert.equal(botRounds([review('COMMENTED', 'older', '2026-10-07T12:00:00Z')], HEAD, 0).isAtHead, false)
  assert.deepEqual(botRounds([], HEAD, 0), { count: 0, lastState: null, lastCommit: null, isAtHead: false, result: null, lastMs: null })
})

test('requested: the bot among requested reviewers, or a newer mention not by the bot', () => {
  const at = '2026-10-07T12:00:00Z'
  const one = extra => parsePrGraph(graph([ghPr(1, { reviews: { nodes: [review('COMMENTED', HEAD, at)] }, ...extra })]), BOT, 0).open[0]
  assert.equal(one({}).isRequested, false)
  assert.equal(one({ reviewRequests: { nodes: [{ requestedReviewer: { login: 'coderabbitai' } }] } }).isRequested, true)
  const later = one({ comments: { nodes: [{ author: { login: 'Sam' }, body: 'please @coderabbitai review', createdAt: '2026-10-07T12:30:00Z' }] } })
  assert.deepEqual([later.isRequested, later.requestedMs], [true, Date.parse('2026-10-07T12:30:00Z')])
  assert.equal(one({ comments: { nodes: [{ author: { login: 'Sam' }, body: '@coderabbitai review', createdAt: '2026-10-07T11:00:00Z' }] } }).isRequested, false, 'a mention before the last round was answered')
  assert.equal(one({ comments: { nodes: [{ author: { login: 'coderabbitai' }, body: 'I am @coderabbitai', createdAt: '2026-10-07T13:00:00Z' }] } }).isRequested, false, "the bot's own comment is no request")
  assert.equal(one({ comments: { nodes: [{ author: { login: 'Sam' }, body: 'thanks', createdAt: '2026-10-07T13:00:00Z' }] } }).isRequested, false)
  for (const body of ['@coderabbitai resolve', '@coderabbitai pause', '@coderabbitai reviewed already?']) {
    assert.equal(one({ comments: { nodes: [{ author: { login: 'Sam' }, body, createdAt: '2026-10-07T13:00:00Z' }] } }).isRequested, false, `a command, no review asked: ${body}`)
  }
  assert.equal(one({ comments: { nodes: [{ author: { login: 'Sam' }, body: '@coderabbitai full Review', createdAt: '2026-10-07T13:00:00Z' }] } }).isRequested, true)
})

// --- check at head and the stage ---------------------------------------------------

const check = (branch, result, commit, extra = {}) => ({ branch, result, part: result === 'failed' ? 'db' : null, timeMs: NOW - 20 * MIN, commit, worktree: null, isClean: true, ...extra })

test('check at head: green at head, green on an older commit, failed, none; CI without checks.jsonl', () => {
  const pr = { branch: 'b-1', headOid: HEAD, ci: null }
  assert.equal(checkAtHead(pr, [check('b-1', 'green', 'abcdef1')], true).kind, 'green-head')
  assert.equal(checkAtHead(pr, [check('b-1', 'green', '1234567')], true).kind, 'green-old')
  assert.equal(checkAtHead(pr, [check('b-1', 'green', 'abcdef1', { isClean: false })], true).kind, 'green-dirty')
  assert.deepEqual(checkAtHead(pr, [check('b-1', 'failed', 'abcdef1')], true), { kind: 'failed', part: 'db', atMs: NOW - 20 * MIN })
  assert.equal(checkAtHead(pr, [check('other', 'green', 'abcdef1')], true).kind, 'none')
  assert.equal(checkAtHead({ ...pr, ci: 'green' }, [], false).kind, 'ci-green')
  assert.equal(checkAtHead({ ...pr, ci: 'failed' }, [], false).kind, 'ci-failed')
  assert.equal(checkAtHead({ ...pr, ci: 'running' }, [], false).kind, 'ci-running')
  assert.equal(checkAtHead({ ...pr, ci: 'green' }, [check('b-1', 'failed', 'abcdef1')], true).kind, 'failed', 'checks.jsonl wins over CI')
})

/** Facts of one PR: green at head, a clean bot round at head, no threads, mergeable. */
function facts(extra = {}) {
  return {
    number: 1, title: 't', branch: 'b-1', url: '', headOid: HEAD, base: 'main', isDraft: false, mergeable: 'MERGEABLE', updatedMs: null,
    threadsOpen: 0, ci: null, isRequested: false, requestedMs: null,
    bot: { count: 2, lastState: 'APPROVED', lastCommit: HEAD, isAtHead: true, result: 'clean', lastMs: NOW - HOUR },
    check: { kind: 'green-head', part: null, atMs: NOW - HOUR }, stackedOn: null, botOn: true,
    ...extra,
  }
}
const noQueue = new Map()
const held = new Map([[1, { position: null, isHeld: true, label: 'r1', reason: 'HOLD' }]])
const queued = new Map([[1, { position: 2, isHeld: false, label: 'r1', reason: null }]])

test('stage: one case per stage', () => {
  assert.equal(stageOf(facts(), noQueue), 'Merge')
  assert.equal(stageOf(facts({ mergeable: 'CONFLICTING' }), noQueue), 'Conflict')
  assert.equal(stageOf(facts({ check: { kind: 'failed', part: 'db', atMs: 0 } }), noQueue), 'Check')
  assert.equal(stageOf(facts({ check: { kind: 'green-old', part: null, atMs: 0 } }), noQueue), 'Check')
  assert.equal(stageOf(facts({ check: { kind: 'none', part: null, atMs: null } }), noQueue), 'Check', 'a ready PR with no check is held to one')
  assert.equal(stageOf(facts({ threadsOpen: 2 }), noQueue), 'Fix')
  assert.equal(stageOf(facts({ bot: { ...facts().bot, lastState: 'CHANGES_REQUESTED', result: 'findings' } }), noQueue), 'Fix')
  assert.equal(stageOf(facts({ isRequested: true }), noQueue), 'Review')
  assert.equal(stageOf(facts({ isDraft: true }), queued), 'Queue')
  assert.equal(stageOf(facts({ isDraft: true }), held), 'Held')
  assert.equal(stageOf(facts({ isDraft: true }), noQueue), 'Draft')
  assert.equal(stageOf(facts({ bot: { ...facts().bot, isAtHead: false } }), noQueue), 'Open', 'the last round is not at head: not mergeable yet')
  assert.equal(stageOf(facts({ bot: { count: 0, lastState: null, lastCommit: null, isAtHead: false, result: null, lastMs: null } }), noQueue), 'Open')
  assert.equal(stageOf(facts({ botOn: false, bot: null }), noQueue), 'Merge', 'no bot configured: green at head with no threads merges')
  assert.equal(STAGE_RULES.length, 10)
})

test('stage: tie-breaks, first rule wins', () => {
  assert.equal(stageOf(facts({ mergeable: 'CONFLICTING', check: { kind: 'failed', part: null, atMs: 0 }, threadsOpen: 3 }), noQueue), 'Conflict', 'conflict before a failed check')
  assert.equal(stageOf(facts({ check: { kind: 'failed', part: null, atMs: 0 }, threadsOpen: 3 }), noQueue), 'Check', 'a failed check before threads')
  assert.equal(stageOf(facts({ isRequested: true }), queued), 'Review', 'requested before the queue')
  assert.equal(stageOf(facts({ isRequested: true }), held), 'Review', 'requested before held')
  assert.equal(stageOf(facts({ threadsOpen: 1 }), held), 'Held', 'held before threads')
  assert.equal(stageOf(facts({ isDraft: true, check: { kind: 'none', part: null, atMs: null } }), queued), 'Draft', 'a draft with no check line at all is a draft')
  assert.equal(stageOf(facts({ isDraft: true, check: { kind: 'failed', part: null, atMs: 0 } }), noQueue), 'Check', 'a draft with a failed check line is held to it')
  assert.equal(stageOf(facts({ mergeable: 'UNKNOWN' }), noQueue), 'Merge', 'UNKNOWN is never a conflict')
})

test('stage: findings wait for the bot when the next round is asked for or queued, else for an agent', () => {
  const findings = { bot: { ...facts().bot, lastState: 'CHANGES_REQUESTED', result: 'findings' }, threadsOpen: 2 }
  assert.equal(stageOf(facts(findings), queued), 'Queue', 'fixes pushed and queued again: waits for the queue')
  assert.equal(stageOf(facts({ ...findings, isRequested: true }), noQueue), 'Review', 'fixes pushed and the bot asked: waits for the bot')
  assert.equal(stageOf(facts(findings), noQueue), 'Fix', 'neither: an agent has to fix')
  assert.deepEqual(STAGE_RULES.map(r => r.stage), ['Conflict', 'Draft', 'Check', 'Review', 'Held', 'Queue', 'Fix', 'Merge', 'Draft', 'Open'])
  const row = { ...facts(findings), stage: 'Queue', place: { position: 2, isHeld: false, label: 'r2', reason: null } }
  assert.equal(prFacts(row, NOW), 'ready · check green at head · r2: 2 threads open · r2 queued', 'the facts say both')
  assert.match(prFacts({ ...row, place: { position: 1, isHeld: false, label: 'r2', reason: null } }, NOW), /· r2 next$/)
  assert.match(prFacts({ ...row, stage: 'Held', place: { position: null, isHeld: true, label: 'r2', reason: 'ERR1' } }, NOW), /· r2 held \(ERR1\)$/)
})

test('PR facts wrap under themselves at a narrow pane and are never cut', () => {
  const at = '2026-10-07T19:00:00Z'
  const open = [ghPr(41, {
    title: 'A title long enough to be cut on the first line of the row, surely',
    reviews: { nodes: [review('COMMENTED', HEAD, at)] },
    reviewThreads: { nodes: [{ isResolved: false }, { isResolved: false }, { isResolved: false }] },
    comments: { nodes: [{ author: { login: 'Sam' }, body: '@coderabbitai full review please', createdAt: '2026-10-07T19:48:00Z' }] },
  })]
  const snap = {
    ...emptyLike(),
    prs: { ...parsePrGraph(graph(open), BOT, 0), error: null, fetchedAtMs: NOW },
    checks: [check('b-41', 'failed', 'abcdef1')],
    hasChecksFile: true,
    botLogin: BOT,
  }
  const lines = toText(draw(snap)).filter(l => l.startsWith(' '.repeat(10)))
  const facts = lines.map(l => l.slice(10)).join(' ')
  assert.equal(facts, prFacts(prRows(snap)[0], NOW), 'every word of the facts is on screen')
  assert.ok(lines.length >= 2, 'wrapped onto more than one line')
  assert.ok(lines.every(l => [...l].length <= 56), 'within the pane')
  assert.match(facts, /requested 12m ago/)
})

test('PR rows: sorted by stage then queue position then number; stacked; review queue counts only open PRs', () => {
  const at = '2026-10-07T19:00:00Z'
  const clean = { reviews: { nodes: [review('APPROVED', HEAD, at)] } }
  const open = [
    ghPr(45, clean),
    ghPr(41, { ...clean, reviewThreads: { nodes: [{ isResolved: false }] } }),
    ghPr(43, clean),
    ghPr(48, { isDraft: true }),
    ghPr(49, { isDraft: true }),
    ghPr(50, { isDraft: true, baseRefName: 'b-44' }),
    ghPr(44, { comments: { nodes: [{ author: { login: 'Sam' }, body: '@coderabbitai review', createdAt: at }] } }),
    ghPr(52, { isDraft: true }),
    ghPr(40, clean),
  ]
  const snap = {
    prs: { ...parsePrGraph(graph(open), BOT, 0), error: null, fetchedAtMs: NOW },
    checks: [43, 45, 41, 48, 49, 50, 44, 40].map(n => check(`b-${n}`, n === 43 ? 'failed' : 'green', n === 40 ? '0000000' : 'abcdef1')),
    hasChecksFile: true,
    queue: { entries: parseReviewQueue('#HOLD 50\tr1\n77\tr1\n49\tr1\n48\tr1\n'), logLine: null, logMtimeMs: null, error: null },
    botLogin: BOT,
  }
  const rows = prRows(snap)
  assert.deepEqual(rows.map(r => [r.stage, r.number]), [['Merge', 45], ['Fix', 41], ['Check', 40], ['Check', 43], ['Review', 44], ['Queue', 49], ['Queue', 48], ['Held', 50], ['Draft', 52]])
  assert.deepEqual(rows.filter(r => r.stage === 'Queue').map(r => r.place.position), [1, 2], '#77 is not open: it takes no position')
  assert.equal(rows.find(r => r.number === 50).stackedOn, 44)
  assert.match(prFacts(rows[0], NOW), /^ready · check green at head · r1 clean · 0 threads$/)
  assert.match(prFacts(rows[1], NOW), /r1: 1 thread open/)
  assert.match(prFacts(rows[2], NOW), /check green on an older commit/)
  assert.match(prFacts(rows[3], NOW), /check failed \(db\) 20m ago/)
  assert.match(prFacts(rows[4], NOW), /review requested 1h 00m ago/)
  assert.match(prFacts(rows[5], NOW), /^draft · check green at head · r1 next$/)
  assert.match(prFacts(rows[7], NOW), /r1 held \(HOLD\)/)
  assert.match(prFacts(rows[8], NOW), /^draft · no check yet$/)
})

// --- the review queue -----------------------------------------------------------------

test('queue file: waiting entries, held ones with and without a reason, notes ignored', () => {
  const text = ['## Review queue', '# a note', '', '48\tr1\textra', '#49\tr2', '#ERR1 50\tr1', '#HOLD 51', '52', 'junk line', '#'].join('\n')
  assert.deepEqual(parseReviewQueue(text), [
    { number: 48, label: 'r1', isHeld: false, reason: null },
    { number: 49, label: 'r2', isHeld: true, reason: null },
    { number: 50, label: 'r1', isHeld: true, reason: 'ERR1' },
    { number: 51, label: null, isHeld: true, reason: 'HOLD' },
    { number: 52, label: null, isHeld: false, reason: null },
  ])
  const places = queuePlaces(parseReviewQueue(text), new Set([48, 49, 52]))
  assert.deepEqual([...places.entries()].map(([n, p]) => [n, p.position, p.isHeld]), [[48, 1, false], [49, null, true], [52, 2, false]])
  assert.equal(queuePlaces(parseReviewQueue(text), null).size, 5, 'before GitHub answered every entry counts')
})

test('queue file: a PR listed more than once counts by its last line', () => {
  // Appended to: a stale held line for #48 above its live one, #50 queued then held.
  const text = ['#ERR1 48\tr1', '49\tr1', '50\tr1', '48\tr2', '#HOLD 50\tr1', '51\tr1'].join('\n')
  const places = queuePlaces(parseReviewQueue(text), new Set([48, 49, 50, 51]))
  assert.deepEqual([...places.entries()].map(([n, p]) => [n, p.position, p.isHeld, p.label]).sort((a, b) => a[0] - b[0]), [
    [48, 2, false, 'r2'],
    [49, 1, false, 'r1'],
    [50, null, true, 'r1'],
    [51, 3, false, 'r1'],
  ])
  const snap = { queue: { entries: parseReviewQueue(text), logLine: null, logMtimeMs: null, error: null }, prs: { open: [48, 49, 50, 51].map(n => ({ number: n })), fetchedAtMs: NOW } }
  assert.equal(queueSummary(snap), 'review queue: 3 waiting, 1 held', 'the summary counts each PR once, by its last line')
})

test('queue file missing: no queue in the snapshot, no error; present: read and its log line shown', async () => {
  const cfg = parseConfig(JSON.stringify({ ...PROJECT, reviewQueue: { path: 'tmp/ops/review-queue.tsv', log: 'tmp/ops/review-queue.log' } }), JSON.stringify(LOCAL))
  const none = await collectFast(fakeIo(world()), { repo: '/r', config: cfg, nowMs: NOW }, newCache())
  assert.equal(none.queue, null)
  assert.ok(!machineryProblems(none).some(p => /queue/.test(p)))
  const w = world({ files: { '/r/tmp/ops/review-queue.tsv': '48\tr1\n#HOLD 50\n', '/r/tmp/ops/review-queue.log': 'x' }, runs: [[has(BIN.tail, '/r/tmp/ops/review-queue.log'), ok('first\nreviewed #47\n\n')]] })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config: cfg, nowMs: NOW }, newCache())
  assert.deepEqual(snap.queue.entries.map(e => [e.number, e.isHeld]), [[48, false], [50, true]])
  assert.equal(snap.queue.logLine, 'reviewed #47')
})

// --- agents -----------------------------------------------------------------------

test('agent fate: parked, live, in-process, finished, dead (one rule)', () => {
  const a = { state: null, kind: 'bg', sessionName: 'dev-one', sessionId: null, startedMs: NOW - HOUR }
  for (const st of ['parked', 'stopped', 'merged', 'superseded', 'removed']) assert.equal(agentFate({ ...a, state: st }, true, null), 'parked')
  assert.equal(agentFate(a, true, null), 'live')
  assert.equal(agentFate({ ...a, kind: 'inproc', sessionName: null }, false, null), 'inproc')
  assert.equal(agentFate(a, false, NOW - 10 * MIN), 'finished', 'a report newer than its start')
  assert.equal(agentFate(a, false, NOW - 2 * HOUR), 'dead', 'a report older than its start is an earlier one')
  assert.equal(agentFate(a, false, null), 'dead')
  assert.equal(agentFate({ ...a, startedMs: null }, false, null), 'finished', 'no startedAt counts as reported, as needs_lead.py does')
})

test('collect: one snapshot from every source', async () => {
  const io = fakeIo(world())
  const snap = await collect(io, { repo: '/r', config, nowMs: NOW }, newCache())
  assert.deepEqual(snap.errors, [])
  assert.equal(snap.owner, 'Sam')
  assert.equal(snap.agentLimit, 3, 'status.json agentLimit wins over the config cap')
  const [api, ui, bglive, bggone] = snap.agents
  assert.deepEqual([api.quietMinutes, api.isStalled, api.state], [5, false, 'running'])
  assert.deepEqual([ui.worktrees, ui.quietMinutes, ui.state], [['/w/ui'], 40, 'stalled'])
  assert.deepEqual([bglive.state, bglive.liveState], ['idle', 'idle'])
  assert.deepEqual([bggone.state, bggone.liveState, bggone.sinceMs], ['dead', 'gone', NOW - 30_000], 'gone since its registry entry last moved')
  // Locks: every configured lock gets a lane; the holder is not its own waiter.
  assert.deepEqual(snap.locks.map(l => [l.queue, l.isHeld, l.pid, l.who]), [['check', true, 111, 'api (api-x)'], ['db', false, null, null]])
  assert.deepEqual(snap.tickets.map(t => [t.queue, t.pid, t.who]), [['check', 222, 'ui (ui-b)']])
  // Sessions: this repo's background sessions and heartbeat, not another repo's.
  assert.deepEqual(snap.sessions.map(s => s.pid).sort(), [9001, 9002])
  // Sign-off in the configured kind order, links only to paths that exist.
  assert.deepEqual(snap.signoff.map(i => i.kind), ['review', 'test', 'something-new'])
  assert.equal(snap.signoff[1].where[1].path, '/r/tmp/previews/run.png')
  assert.equal(snap.signoff[1].where[0].path, null)
  assert.deepEqual(snap.decisions.items.map(i => i.slice(0, 3)), ['#12', '#13'])
  assert.equal(snap.reviewNotes.file, '/r/docs/plan/review-notes-2026-10-07.md')
  assert.deepEqual(snap.backlog.items.filter(i => i.isNext).map(i => i.id), ['B-3'])
  assert.deepEqual(snap.checks.map(c => [c.branch, c.result]), [['api-x', 'green']])
  assert.deepEqual(snap.prs.open.map(p => p.number), [81])
  assert.equal(snap.prs.fetchedAtMs, NOW)
  assert.deepEqual([snap.actionRun.state, snap.actionRun.tail], ['running', ['== start', 'building']])
  assert.deepEqual(snap.previews.map(g => [g.label, g.files.map(f => f.name)]), [['shots', ['new.mp4']], ['previews', ['a b.png', 'old.png']]])
  assert.equal(io.calls.find(c => isGh(c.argv)).cwd, '/r')
})

test('collect: one ps for every session pid, not one kill per session', async () => {
  const io = fakeIo(world())
  await collectFast(io, { repo: '/r', config, nowMs: NOW }, newCache())
  const procs = io.calls.filter(c => c.argv[0] === BIN.ps || c.argv[0] === BIN.kill)
  assert.equal(procs.length, 1)
  assert.deepEqual(procs[0].argv.slice(0, 4), [BIN.ps, '-o', 'pid=', '-p'])
  assert.deepEqual(procs[0].argv[4].split(',').map(Number).sort(), [4242, 9001, 9002, 9003, 9004, 9005, 9006])
})

test('collect: a file is parsed again only when its size or mtime changed', async () => {
  const w = world()
  const io = fakeIo(w)
  const cache = newCache()
  const ctx = { repo: '/r', config, nowMs: NOW }
  await collectFast(io, ctx, cache)
  const count = p => io.reads.filter(r => r === p).length
  const tails = () => io.calls.filter(c => c.argv.includes('/r/tmp/ops/checks.jsonl')).length
  assert.deepEqual([count('/r/tmp/ops/status.json'), count('/r/tmp/ops/backlog.json'), tails()], [1, 1, 1])
  await collectFast(io, ctx, cache)
  assert.deepEqual([count('/r/tmp/ops/status.json'), count('/r/tmp/ops/backlog.json'), tails()], [1, 1, 1], 'nothing changed: nothing re-read')
  w.mtimes['/r/tmp/ops/status.json'] = NOW - MIN
  await collectFast(io, ctx, cache)
  assert.equal(count('/r/tmp/ops/status.json'), 2, 'a new mtime: read again')
  w.files['/r/tmp/ops/backlog.json'] = w.files['/r/tmp/ops/backlog.json'].replace('Dark mode', 'Dark mode, all of it')
  await collectFast(io, ctx, cache)
  assert.equal(count('/r/tmp/ops/backlog.json'), 2, 'a new size: read again')
})

test('S1/S2: parked and finished agents hold no slot and are folded; dead ones count; names fall back', async () => {
  const agents = [
    { sessionName: 'dev-one', kind: 'bg', startedAt: '2026-10-07T19:00:00Z', step: 'Token plumbing' },
    { name: 'dev-two', kind: 'bg', sessionName: 'dev-two', startedAt: '2026-10-07T19:00:00Z' },
    { name: 'dev-three', kind: 'bg', sessionName: 'dev-three', startedAt: '2026-10-07T19:00:00Z' },
    ...['parked', 'stopped', 'merged', 'superseded', 'removed'].map(state => ({ name: `old-${state}`, state, kind: 'bg', sessionName: `old-${state}` })),
  ]
  const w = world({
    files: {
      '/r/tmp/ops/status.json': JSON.stringify({ schema: 1, agentLimit: 5, agents }),
      '/home/.claude/sessions/9001.json': session(9001, 'dev-one', 'bg', 'busy', '/r'),
      '/r/tmp/ops/reports/dev-two.md': 'done',
    },
    mtimes: { '/r/tmp/ops/reports/dev-two.md': NOW - 5 * MIN },
    alive: [9001],
  })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.deepEqual(snap.agents.map(a => [a.name, a.state]), [
    ['dev-one', 'running'], ['dev-two', 'finished'], ['dev-three', 'dead'],
    ['old-parked', 'parked'], ['old-stopped', 'parked'], ['old-merged', 'parked'], ['old-superseded', 'parked'], ['old-removed', 'parked'],
  ])
  assert.equal(agentSummary(snap), '1 running · 1 dead · 3 free of 5')
  const text = textOf(snap)
  assert.match(text, /● dev-one\s+running 1h 00m · Token plumbing/)
  assert.match(text, /✕ dev-three\s+dead: gone 1h 00m, no report/)
  assert.match(text, /6 finished or parked\s+\[Show\]/)
  assert.doesNotMatch(text, /old-merged/, 'folded until Show')
  assert.doesNotMatch(text, /^\S+ old-/m, 'no card for a parked agent')
  assert.match(textOf(snap, { folds: ALL_OPEN }), /old-merged\s+merged/)
})

test('live agents: waiting is drawn as a warning, idle with its time; only live agents are scanned for quiet', async () => {
  const w = world({
    files: {
      '/r/tmp/ops/status.json': JSON.stringify({
        schema: 1,
        agents: [
          { name: 'w', kind: 'bg', sessionName: 'w', branch: 'api-x', startedAt: '2026-10-07T19:00:00Z' },
          { name: 'gone', kind: 'bg', sessionName: 'gone', branch: 'ui-b', startedAt: '2026-10-07T19:00:00Z' },
        ],
      }),
      '/home/.claude/sessions/9001.json': session(9001, 'w', 'bg', 'waiting', '/r', { statusUpdatedAt: NOW - 3 * MIN }),
    },
    alive: [9001],
  })
  const io = fakeIo(w)
  const snap = await collect(io, { repo: '/r', config, nowMs: NOW }, newCache())
  assert.deepEqual(snap.agents.map(a => a.state), ['waiting', 'dead'])
  assert.equal(agentStatus(snap.agents[0], NOW), 'waiting 3m')
  assert.notEqual(agentColor('waiting'), agentColor('running'))
  const scanned = io.calls.filter(c => c.argv[0] === BIN.find && !c.argv.includes('-iname')).map(c => c.argv[1])
  assert.deepEqual(scanned, ['/r/.claude/worktrees/api'], 'the dead agent\'s worktree is not scanned')
})

test('a live session is matched by session id first, then by name', async () => {
  const w = world({
    files: {
      '/r/tmp/ops/status.json': JSON.stringify({ schema: 1, agents: [{ name: 'dev-one', sessionName: 'renamed', sessionId: 'sid-1', kind: 'bg', startedAt: '2026-10-07T19:00:00Z' }] }),
      '/home/.claude/sessions/9001.json': session(9001, 'other-name', 'bg', 'idle', '/r', { sessionId: 'sid-1' }),
    },
    alive: [9001],
  })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(snap.agents[0].state, 'idle')
})

test('collect: a dead action run reads as stopped; no action configured reads nothing', async () => {
  const dead = world({ alive: [9001, 9002] })
  const snap = await collect(fakeIo(dead), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(snap.actionRun.state, 'stopped')
  const plain = parseConfig(JSON.stringify({ ...PROJECT, action: null }), JSON.stringify(LOCAL))
  const io = fakeIo(world())
  const none = await collect(io, { repo: '/r', config: plain, nowMs: NOW }, newCache())
  assert.equal(none.action, null)
  assert.equal(none.actionRun.state, 'idle')
  assert.equal(io.calls.some(c => c.argv.includes('/r/tmp/ops/action.log')), false)
})

test('collect: locks come from OPS_AGENT_LOCKS when it is set', async () => {
  const alt = {
    files: { '/alt/locks/check.lock/owner': '222\n', '/alt/locks/db.lock/owner': '111\n' },
    dirs: { '/alt/locks/check.lock': [], '/alt/locks/db.lock': [], '/alt/locks/check.queue': ['1759866120000000000-111'] },
  }
  const snap = await collect(fakeIo({ ...world(alt), env: '/alt/' }), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.deepEqual(snap.locks.map(l => [l.queue, l.pid, l.who]), [['check', 222, 'ui (ui-b)'], ['db', 111, 'api (api-x)']])
  assert.deepEqual(snap.tickets.map(t => [t.queue, t.pid]), [['check', 111]])
})

test('collect: missing status and docs are reported, never thrown', async () => {
  const io = fakeIo({ files: {}, dirs: {}, runs: [] })
  const snap = await collect(io, { repo: '/r', config, nowMs: NOW }, newCache())
  assert.ok(snap.errors.some(e => e.startsWith('status.json')))
  assert.equal(snap.decisions.error !== null, true)
  assert.equal(snap.backlog, null)
  assert.equal(snap.agentLimit, 5, 'without status.json the cap comes from the config')
  assert.match(textOf(snap), /Needs Sam\s+no status\.json\s+0/)
})

test('a stale status.json says so on the sections it feeds', async () => {
  const w = world({ mtimes: { '/r/tmp/ops/status.json': NOW - 3 * HOUR } })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  const text = textOf(snap)
  assert.match(text, /Needs Sam\s+status\.json 3h 00m old\s+3/)
  assert.match(text, /Agents\s+status\.json 3h 00m old/)
})

// --- the slow tier and sharing ---------------------------------------------------

test('slow tier: a failing gh keeps the last good PRs with the error; it never blanks them', async () => {
  const cache = newCache()
  const ctx = { repo: '/r', config, nowMs: NOW }
  await collectSlow(fakeIo(world()), ctx, cache)
  assert.deepEqual(cache.prs.open.map(p => p.number), [81])
  await collectSlow(fakeIo(world({ runs: [[isGh, { exitCode: 1, stdout: '', stderr: 'HTTP 502: bad gateway' }]] })), ctx, cache)
  assert.deepEqual(cache.prs.open.map(p => p.number), [81])
  assert.match(cache.prs.error, /bad gateway/)
  assert.equal(cache.prs.fetchedAtMs, NOW, 'the age is that of the last good answer')
  const snap = await collectFast(fakeIo(world()), { ...ctx, nowMs: NOW + 7 * MIN }, cache)
  const chip = healthChips({ ...snap, atMs: NOW + 7 * MIN }).find(c => c.text.startsWith('GitHub'))
  assert.deepEqual([chip.text, chip.tone], ['GitHub 7m: HTTP 502: bad gateway', 'warn'])
})

test('sharing: a stored answer younger than a minute is used instead of calling gh; an older one is refreshed', async () => {
  const store = new Map()
  const shared = { get: async k => store.get(k), set: async (k, v) => void store.set(k, JSON.parse(JSON.stringify(v))) }
  const first = fakeIo(world({ shared }))
  await collectSlow(first, { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(first.calls.filter(c => isGh(c.argv)).length, 1)
  assert.equal(store.get(prsKey('/r')).fetchedAtMs, NOW)
  const second = fakeIo(world({ shared }))
  const cache2 = newCache()
  await collectSlow(second, { repo: '/r', config, nowMs: NOW }, cache2)
  assert.equal(second.calls.filter(c => isGh(c.argv)).length, 0, 'another session found it fresh')
  assert.deepEqual(cache2.prs.open.map(p => p.number), [81])
  const later = fakeIo(world({ shared }))
  later.now = async () => NOW + 2 * MIN
  await collectSlow(later, { repo: '/r', config, nowMs: NOW + 2 * MIN }, newCache())
  assert.equal(later.calls.filter(c => isGh(c.argv)).length, 1, 'two minutes old: called again')
})

test('slow tier: a hanging account list does not hold up the PR list', async () => {
  let release
  const hang = new Promise(r => { release = r })
  const w = world({ runs: [[has('claude', 'agents'), () => hang.then(() => ok('[]'))]] })
  const io = fakeIo(w)
  const cache = newCache()
  let drawnWith = null
  const slow = collectSlow(io, { repo: '/r', config: { ...config, agentsAccount: true }, nowMs: NOW }, cache, async () => {
    drawnWith = cache.prs.open.map(p => p.number)
  })
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(drawnWith, [81], 'the PRs were drawn while the account list still hung')
  release()
  await slow
})

test('a forced read calls gh even with a fresh shared answer', async () => {
  const store = new Map([[prsKey('/r'), { open: [], mergedToday: [], error: null, fetchedAtMs: NOW - 10_000 }]])
  const shared = { get: async k => store.get(k), set: async (k, v) => void store.set(k, v) }
  const plain = fakeIo(world({ shared }))
  await collectSlow(plain, { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(plain.calls.filter(c => isGh(c.argv)).length, 0)
  const forced = fakeIo(world({ shared }))
  const cache = newCache()
  await collectSlow(forced, { repo: '/r', config, nowMs: NOW, isGhForced: true }, cache)
  assert.equal(forced.calls.filter(c => isGh(c.argv)).length, 1)
  assert.deepEqual(cache.prs.open.map(p => p.number), [81])
})

test('a lone session calls gh on every slow pass; another session\'s fresher answer spares one until it ages', async () => {
  const store = new Map()
  const shared = { get: async k => store.get(k), set: async (k, v) => void store.set(k, JSON.parse(JSON.stringify(v))) }
  const cache = newCache()
  let calls = 0
  // gh answers 25 seconds after it is called: at the next pass a minute on, this
  // session's own answer is only 35 seconds old.
  let clock = NOW
  const slowGh = () => {
    clock += 25_000
    return ok(GRAPH)
  }
  const pass = async atMs => {
    clock = atMs
    const io = fakeIo(world({ shared, runs: [[isGh, slowGh]] }))
    io.now = async () => clock
    await collectSlow(io, { repo: '/r', config, nowMs: atMs }, cache)
    calls += io.calls.filter(c => isGh(c.argv)).length
  }
  await pass(NOW)
  await pass(NOW + 60_000)
  await pass(NOW + 120_000)
  assert.equal(calls, 3, 'its own stored answer never stands in for its own call')
  // Another session fetched since: its answer spares this pass.
  store.set(prsKey('/r'), { open: [], mergedToday: [], error: null, fetchedAtMs: NOW + 150_000 })
  await pass(NOW + 170_000)
  assert.equal(calls, 3)
  assert.deepEqual(cache.prs.open, [], 'the other session\'s answer is shown')
  // Past the share window it calls again.
  await pass(NOW + 215_000)
  assert.equal(calls, 4)
})

// --- view helpers -------------------------------------------------------------------

test('view helpers: status lines, glyph colours', () => {
  const agent = { name: 'a', state: 'running', startedMs: NOW - 65 * MIN, quietMinutes: 0, liveState: 'busy', sinceMs: null, idleMinutes: null, recorded: null }
  assert.equal(agentStatus(agent, NOW), 'running 1h 05m')
  assert.equal(agentStatus({ ...agent, state: 'idle', sinceMs: NOW - 12 * MIN }, NOW), 'idle 12m')
  assert.equal(agentStatus({ ...agent, state: 'stalled', quietMinutes: 40 }, NOW), 'stalled, quiet 40m')
  assert.equal(agentStatus({ ...agent, state: 'dead', sinceMs: NOW - 40 * MIN }, NOW), 'dead: gone 40m, no report')
  assert.equal(agentStatus({ ...agent, state: 'parked', recorded: 'merged' }, NOW), 'merged')
  assert.notEqual(agentColor('running'), agentColor('dead'))
})

test('S5: every sign-off item on one line, kind or its own words, and its age; no tiles', async () => {
  const w = world({
    files: {
      '/r/tmp/ops/status.json': JSON.stringify({
        schema: 1,
        signoff: [
          { item: 'Start the export fix past the PR gate?', kind: 'decision', since: '2026-10-07T18:00:00Z' },
          { item: 'Request the test API key', state: 'blocked on Sam', since: '2026-10-04T20:00:00Z' },
          { item: 'Read the rollout note once', needs: 'Read it once before the next release goes out to everyone' },
          { item: 'Plain one' },
          { item: 'Status before state', status: 'waiting', state: 'other' },
          { item: 'Long kind', kind: 'waiting on a decision from the owner' },
        ],
      }),
    },
  })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.deepEqual(snap.signoff.map(i => i.kind), ['decision', 'blocked on Sam', null, null, 'waiting', 'waiting on a decision from the owner'], '`needs` is never the kind')
  assert.equal(signoffMeta(snap.signoff[0], NOW), 'decision · 2h 00m')
  assert.equal(signoffMeta(snap.signoff[1], NOW), 'blocked on Sam · 3d 0h')
  assert.equal(signoffMeta(snap.signoff[3], NOW), '')
  assert.equal(signoffMeta(snap.signoff[5], NOW), 'waiting on a de…', 'cut to 16 characters')
  const text = textOf(snap)
  assert.match(text, /Needs Sam {2}6/)
  assert.match(text, /Start the export fix past the PR gate\?\s+decision · 2h 00m/)
  assert.doesNotMatch(text, /Others|action\s*\n/, 'no tiles, no "Others" group')
  assert.match(textOf({ ...snap, signoff: [] }), /Nothing waiting\./)
})

test('a date-only since counts local calendar days', () => {
  const local = (y, m, d, h) => new Date(y, m - 1, d, h).getTime()
  const item = since => ({ item: 'x', kind: 'review', where: [], since, sinceMs: null })
  assert.equal(signoffMeta(item('2026-10-07'), local(2026, 10, 7, 23)), 'review · today')
  assert.equal(signoffMeta(item('2026-10-07'), local(2026, 10, 8, 0)), 'review · 1d', 'one minute past local midnight is a day')
  assert.equal(signoffMeta(item('2026-10-02'), local(2026, 10, 7, 9)), 'review · 5d')
  assert.equal(signoffMeta(item('2026-10-09'), local(2026, 10, 7, 9)), 'review · today', 'a date ahead is today')
})

test('S8: the heartbeat chip is the age of its state file; old or missing is a warning', async () => {
  const at = ms => world({ mtimes: { '/r/tmp/ops/heartbeat_state.json': ms } })
  const beat = async w => healthChips(await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())).find(c => c.text.startsWith('beat'))
  assert.deepEqual(await beat(at(NOW - 6 * MIN)), { text: 'beat 6m', tone: 'ok' })
  assert.deepEqual(await beat(at(NOW - 50 * MIN)), { text: 'beat 50m', tone: 'warn' })
  const gone = world()
  delete gone.files['/r/tmp/ops/heartbeat_state.json']
  assert.deepEqual(await beat(gone), { text: 'beat missing', tone: 'warn' })
})

test('S9: usage off: no chip, no rows, no file read; on: both', async () => {
  const w = world({ files: { '/r/tmp/ops/usage/main.json': JSON.stringify({ schema: 1, readAt: NOW - 2 * MIN, windows: [{ id: 'five_hour', label: '5 hours', percentUsed: 41, resetsAt: NOW + 130 * MIN }] }) } })
  const io = fakeIo(w)
  const off = await collectFast(io, { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(io.reads.some(p => p.includes('/usage/')), false)
  assert.equal(healthChips(off).some(c => c.text.startsWith('usage')), false)
  assert.doesNotMatch(textOf(off, { folds: ALL_OPEN }), /Usage|5 hours/)
  const on = await collectFast(fakeIo(w), { repo: '/r', config: { ...config, usage: true }, nowMs: NOW }, newCache())
  assert.deepEqual(healthChips(on).find(c => c.text.startsWith('usage')), { text: 'usage 41%', tone: 'ok' })
  assert.match(textOf(on, { folds: ALL_OPEN }), /5 hours\s+━+╌+ 41%/)
})

test('S10: previews older than panel.previewsHours are not listed', async () => {
  const w = world({ runs: [[has(BIN.find, '/r/tmp/previews'), ok(`${sec(NOW - 2 * MIN)} /r/tmp/previews/new.png\n${sec(NOW - 30 * HOUR)} /r/tmp/previews/old.png\n`)]] })
  const snap = await collect(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.deepEqual(snap.previews.map(g => [g.label, g.files.map(f => f.name)]), [['shots', ['new.mp4']], ['previews', ['new.png']]])
  const narrow = { ...config, panel: { ...config.panel, previewsHours: 0.01 } }
  const none = await collect(fakeIo(w), { repo: '/r', config: narrow, nowMs: NOW }, newCache())
  assert.deepEqual(none.previews, [])
})

test('health strip: check queue holder and waiters, main check, PR gate', async () => {
  const w = world({
    runs: [[has(BIN.tail, '/r/tmp/ops/checks.jsonl'), ok('{"time":"2026-10-07T18:00:00Z","branch":"main","result":"green","commit":"1111111"}\n')]],
    mtimes: { '/r/tmp/agent-locks/locks/check.lock/owner': NOW - 3 * MIN },
  })
  const cfg = { ...config, openPrLimit: 1, openPrResume: 1 }
  const snap = await collect(fakeIo(w), { repo: '/r', config: cfg, nowMs: NOW }, newCache())
  const texts = healthChips(snap).map(c => `${c.text}/${c.tone}`)
  assert.ok(texts.includes('check: api 3m +1/ok'), texts.join(', '))
  assert.ok(texts.includes('main ok 2h 00m/ok'), texts.join(', '))
  assert.ok(texts.includes('gate 1/1 closed/bad'), texts.join(', '))
})

test('the pane draws the sections in their order, folded by default', async () => {
  const snap = await collect(fakeIo(world()), { repo: '/r', config, nowMs: NOW }, newCache())
  const text = textOf(snap)
  const order = ['Ops · r', 'beat', 'Needs Sam', 'Agents', 'Pull requests', 'Backlog', 'Machinery']
  const at = order.map(w => text.indexOf(w))
  assert.ok(at.every((p, i) => p >= 0 && (i === 0 || p > at[i - 1])), `order ${order.join(' > ')}\n${text}`)
  assert.match(text, /drawn \d\d:\d\d:\d\d\s+\[Refresh\]/)
  assert.match(text, /Pull requests {2}1 open · 1 merged today/)
  assert.match(text, /Backlog {2}3 open · 2 ready · next: B-3 Dark mode\s+\[Show\]/, 'every ready item counts; next is the pickable one')
  assert.match(text, /Ship the importer first/)
  assert.doesNotMatch(text, /Locks|Previews|Deploy staging/, 'machinery folded')
  assert.deepEqual(findAll(draw(snap), 'Button').map(b => b.props.key), ['refresh', 'backlog-fold', 'machinery-fold'])
  const all = draw(snap, { folds: ALL_OPEN })
  const open = toText(all).join('\n')
  for (const want of ['Locks', 'Full checks', 'Previews', 'Deploy staging', 'Proposed decisions', 'B-2']) assert.ok(open.includes(want), `missing ${want}\n${open}`)
  assert.match(open, /■ api-x #81 /, 'S7: a check strip names the PR of its branch')
  assert.deepEqual(findAll(all, 'Button').map(b => b.props.key), ['refresh', 'backlog-fold', 'machinery-fold', 'open-previews'], 'a running action shows no button')
  const idle = { ...snap, actionRun: { ...snap.actionRun, state: 'ok' } }
  assert.ok(findAll(draw(idle, { folds: ALL_OPEN }), 'Button').some(b => b.props.key === 'action'))
  const asking = draw(idle, { folds: ALL_OPEN, isConfirming: true })
  assert.ok(findAll(asking, 'Button').some(b => b.props.key === 'action-confirm'))
  assert.ok(toText(asking).join('\n').includes('Deploy main to staging?'))
  const empty = renderPanel(textUi, { snapshot: null, isConfirming: false, notice: null, problem: 'Not set up', folds: null }, ACTIONS)
  assert.ok(toText(empty).join('\n').includes('Not set up'))
})

test('panel.backlog "list" starts the backlog expanded; a fold set in state wins', async () => {
  const listed = parseConfig(JSON.stringify({ ...PROJECT, panel: { backlog: 'list' } }), JSON.stringify(LOCAL))
  const snap = await collectFast(fakeIo(world()), { repo: '/r', config: listed, nowMs: NOW }, newCache())
  assert.match(textOf(snap), /B-2/)
  assert.match(textOf(snap), /Backlog .*\[Hide\]/)
  assert.doesNotMatch(textOf(snap, { folds: { agents: false, prs: false, backlog: false, machinery: false } }), /B-2/)
})

test('PR rows: the first panel.prRows, then "N more" with the review queue summary', async () => {
  const many = graph(Array.from({ length: 13 }, (_, i) => ghPr(60 + i)))
  const cfg = parseConfig(JSON.stringify({ ...PROJECT, reviewQueue: { path: 'tmp/q.tsv' } }), JSON.stringify(LOCAL))
  const w = world({ runs: [[isGh, ok(many)]], files: { '/r/tmp/q.tsv': '60\tr1\n61\n#62\n' } })
  const snap = await collect(fakeIo(w), { repo: '/r', config: cfg, nowMs: NOW }, newCache())
  const text = textOf(snap)
  assert.equal((text.match(/^(Merge|Fix|Check|Conflict|Review|Queue \d|Held|Open|Draft)\s+#\d+/gm) ?? []).length, 10)
  assert.match(text, /3 more · review queue: 2 waiting, 1 held\s+\[Show\]/)
  const all = textOf(snap, { folds: ALL_OPEN })
  assert.equal((all.match(/^(Merge|Fix|Check|Conflict|Review|Queue \d|Held|Open|Draft)\s+#\d+/gm) ?? []).length, 13)
})

test('machinery: all fine, or the first problem', async () => {
  const snap = await collect(fakeIo(world()), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.deepEqual(machineryProblems(snap), [])
  assert.match(textOf(snap), /Machinery {2}all fine\s+\[Details\]/)
  const failed = { ...snap, actionRun: { ...snap.actionRun, state: 'failed', exitCode: 2 } }
  assert.match(textOf(failed), /Machinery {2}Deploy staging failed \(exit 2\)/)
  const stuck = { ...snap, locks: [{ ...snap.locks[0], sinceMs: NOW - 3 * HOUR }] }
  assert.match(textOf(stuck), /Machinery {2}check held 3h 00m, over its limit/)
})

test('backlog header: the ready count is the status count; "waits" when none of them can be picked', async () => {
  const items = [bitem('B-1', 'in_progress'), bitem('B-2', 'ready', { dependsOn: ['B-1'] })]
  const w = world({ files: { '/r/tmp/ops/backlog.json': JSON.stringify({ schema: 1, items }) } })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(backlogSummary(snap), '2 open · 1 ready, waits')
  const open = textOf(snap, { folds: ALL_OPEN })
  assert.match(open, /Backlog {2}2 open · 1 ready, waits/)
  assert.match(open, /^1 ready · 1 in progress/m, 'the group line agrees with the header')
})

test('a PR row keeps its title on a terminal that prints the link\'s URL after its text', async () => {
  const snap = await collect(fakeIo(world()), { repo: '/r', config, nowMs: NOW }, newCache())
  const row = toText(draw(snap)).find(l => l.startsWith('Merge'))
  assert.match(row, /^Merge {5}#81 Importer https:/, 'the URL comes after the title and is what gets cut')
  assert.ok([...row].length <= 56)
  const links = findAll(draw(snap), 'Link').filter(l => /\/pull\/81$/.test(l.props.href))
  assert.deepEqual(links.map(l => l.props.children), [['#81 Importer']], 'one link per PR: the row\'s, with the whole "#n title"')
})

test('before the first GitHub answer the PR header shows no counts', async () => {
  const snap = await collectFast(fakeIo(world()), { repo: '/r', config, nowMs: NOW }, newCache())
  const text = textOf(snap)
  assert.match(text, /^Pull requests {2}reading GitHub…$/m)
  assert.doesNotMatch(text, /0 open/)
  const failed = { ...snap, prs: { ...snap.prs, error: 'gh: HTTP 502' } }
  assert.match(textOf(failed), /^Pull requests {2}no answer yet: gh: HTTP 502$/m)
  const answered = { ...snap, prs: { ...snap.prs, open: [], fetchedAtMs: NOW } }
  assert.match(textOf(answered), /^Pull requests {2}0 open · 0 merged today$/m)
})

test('a cut Needs item never touches its kind and age', async () => {
  const signoff = [{ item: 'Decide whether the agents are allowed to ask the owner directly at night', kind: 'decision', since: '2026-10-07' }]
  const w = world({ files: { '/r/tmp/ops/status.json': JSON.stringify({ schema: 1, signoff }) } })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  const row = toText(draw(snap)).find(l => l.startsWith('Decide'))
  assert.equal([...row].length, 56)
  assert.match(row, /… decision · today$/, 'at least one space between the cut text and the kind')
})

test('a long priority is one cut line under the health strip and whole under Details, first', async () => {
  const priority = `Ship the importer first. ${'Then the export, the settings page and the docs. '.repeat(9)}The end.`
  const w = world({ files: { '/r/tmp/ops/status.json': JSON.stringify({ ...STATUS, priority }) } })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  const lines = toText(draw(snap))
  const at = lines.findIndex(l => l.startsWith('Ship the importer first.'))
  assert.equal(at, 2, 'right under the strip')
  assert.ok(lines[at].endsWith('…') && [...lines[at]].length <= 56)
  assert.equal(lines[at + 1], '', 'one line only')
  const open = textOf(snap, { folds: { agents: false, prs: false, backlog: false, machinery: true } })
  const details = open.slice(open.indexOf('Machinery'))
  assert.ok(details.indexOf('Priority') >= 0 && details.indexOf('Priority') < details.indexOf('Locks'), 'first under Details')
  assert.match(details.replace(/\s+/g, ' '), /The end\./)
})

test('agent rows keep the state words: a long name is cut, then the step gives way', async () => {
  const agents = [{ name: 'a-really-long-agent-session-name', kind: 'bg', sessionName: 'x', startedAt: '2026-10-06T18:00:00Z', step: 'A long step text that has to give way to the state words' }]
  const w = world({ files: { '/r/tmp/ops/status.json': JSON.stringify({ schema: 1, agents }) }, alive: [] })
  const snap = await collectFast(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  const row = toText(draw(snap)).find(l => l.startsWith('✕'))
  assert.ok(row.includes('dead: gone 1d 2h, no report'), row)
  assert.ok(row.includes(`${'a-really-long-agent-session-name'.slice(0, AGENT_NAME_MAX - 1)}…`), row)
})

test('usage: the stale flag is worked out at each read, not frozen at the first parse', async () => {
  const w = world({ files: { '/r/tmp/ops/usage/main.json': JSON.stringify(USAGE_MAIN) } })
  const io = fakeIo(w)
  const cache = newCache()
  const cfg = { ...config, usage: true }
  const first = await collectFast(io, { repo: '/r', config: cfg, nowMs: NOW }, cache)
  assert.equal(first.usage[0].isStale, false)
  const later = await collectFast(io, { repo: '/r', config: cfg, nowMs: NOW + 20 * MIN }, cache)
  assert.equal(io.reads.filter(p => p.endsWith('/usage/main.json')).length, 1, 'parsed once (memo)')
  assert.equal(later.usage[0].isStale, true, 'yet stale 22 minutes after the reading')
  assert.match(textOf({ ...later, atMs: NOW + 20 * MIN }, { folds: ALL_OPEN }), /\(in 1h 50m\)/, 'the reset time is worked out at draw time')
})

test('usage: parse a reading, clamp, stale after 15 minutes', () => {
  const u = parseUsage(JSON.stringify(USAGE_MAIN), 'main', 'Main', NOW)
  assert.deepEqual([u.plan, u.isStale, u.windows.map(w => [w.id, w.percentUsed, w.resetsAtMs])], ['Team', false, [['five_hour', 41, NOW + 130 * MIN], ['seven_day', 95.5, NOW + 3 * 86_400_000]]])
  assert.equal(parseUsage(JSON.stringify(USAGE_MAIN), 'main', 'Main', NOW + 12 * MIN).isStale, false)
  assert.equal(parseUsage(JSON.stringify(USAGE_MAIN), 'main', 'Main', NOW + 14 * MIN).isStale, true)
  const odd = parseUsage(JSON.stringify({ windows: [{ label: 'x', percentUsed: 250 }, { label: 'no percent' }] }), 'agents', 'A', NOW)
  assert.deepEqual([odd.windows.length, odd.windows[0].percentUsed, odd.isStale], [1, 100, true])
  assert.throws(() => parseUsage('{"windows":[]}', 'main', 'Main', NOW))
  assert.throws(() => parseUsage('{nope', 'main', 'Main', NOW))
})

const USAGE_MAIN = {
  schema: 1,
  account: 'main',
  plan: 'Team',
  readAt: NOW - 2 * MIN,
  windows: [
    { id: 'five_hour', label: '5 hours', percentUsed: 41, resetsAt: NOW + 130 * MIN },
    { id: 'seven_day', label: 'Week', percentUsed: 95.5, resetsAt: NOW + 3 * 86_400_000 },
  ],
}

test('usage: gauge colours and reset text', () => {
  assert.equal(usageGauge(0).filled, 0)
  assert.equal(usageGauge(50).filled, 5)
  assert.notEqual(usageGauge(50).color, usageGauge(75).color)
  assert.notEqual(usageGauge(75).color, usageGauge(95).color)
  assert.match(resetText(NOW + 130 * MIN, NOW), /\(in 2h 10m\)$/)
  assert.match(resetText(NOW + 3 * 86_400_000, NOW), /^resets [A-Z][a-z]{2} \d\d:\d\d \(in 3d/)
  assert.equal(resetText(null, NOW), 'reset unknown')
  assert.match(resetText(NOW - MIN, NOW), /\(due\)$/)
})

test('collect: both accounts, a missing file, a bad file, labels, live account per agent', async () => {
  const w = world()
  w.files['/r/tmp/ops/usage/main.json'] = JSON.stringify(USAGE_MAIN)
  w.files['/r/tmp/ops/usage/agents.json'] = '{nope'
  w.runs.unshift([has('/r/tools/foreman/claude-agents.sh'), ok(JSON.stringify([{ name: 'bglive', state: 'working' }, { name: 'demo-heartbeat', state: 'working' }, { name: 'lead' }]))])
  w.runs.unshift([has('claude', 'agents'), ok(JSON.stringify([{ name: 'bggone', state: 'done' }, { name: 'lead' }]))])
  const cfg = { ...config, usage: true, agentsAccount: true, accounts: { agents: 'Max' } }
  const snap = await collect(fakeIo(w), { repo: '/r', config: cfg, nowMs: NOW }, newCache())
  assert.deepEqual(snap.usage.map(u => [u.account, u.label, u.windows.length]), [['main', 'Main', 2], ['agents', 'Max', 0]])
  assert.match(snap.usage[1].error, /^unreadable/)
  const by = Object.fromEntries(snap.agents.map(a => [a.name, a]))
  assert.deepEqual([by.bglive.account, by.bggone.account, by.api.account], ['agents', 'main', null], 'live lists; interactive names do not count')
  assert.equal(snap.heartbeatAccount, 'agents')
  // Without the second account only the main reading is looked up.
  const one = await collect(fakeIo(world()), { repo: '/r', config: { ...config, usage: true }, nowMs: NOW }, newCache())
  assert.deepEqual(one.usage.map(u => [u.account, u.error]), [['main', 'no reading yet']])
  assert.deepEqual(one.errors, [])
  assert.equal(one.agents.find(a => a.name === 'bglive').account, null)
  assert.deepEqual(parseAgentNames('[{"name":"a","state":"working"},{"name":"b"},{"id":"c","state":"done"}]'), ['a', 'c'])
})

test('pane: usage rows and a stale reading under Details', async () => {
  const w = world()
  w.files['/r/tmp/ops/usage/main.json'] = JSON.stringify(USAGE_MAIN)
  w.files['/r/tmp/ops/usage/agents.json'] = JSON.stringify({ ...USAGE_MAIN, account: 'agents', readAt: NOW - 40 * MIN })
  w.runs.unshift([has('/r/tools/foreman/claude-agents.sh'), ok(JSON.stringify([{ name: 'bglive', state: 'working' }]))])
  const snap = await collect(fakeIo(w), { repo: '/r', config: { ...config, usage: true, agentsAccount: true }, nowMs: NOW }, newCache())
  const text = textOf(snap, { folds: ALL_OPEN })
  assert.match(text, /Usage/)
  assert.match(text, /Main\s+Team/)
  assert.match(text, /5 hours\s+━+╌+ 41%/)
  assert.match(text, /Week\s+━+╌* 96%/)
  assert.match(text, /resets .*\(in 2h 10m\)/)
  assert.match(text, /reading 40m old \(stale\)/)
  assert.match(text, /usage\s96%/)
})

// --- lanes -------------------------------------------------------------------

const LANES = [
  { id: 'core', label: 'Core', cap: 1, owns: [], minReady: 2 },
  { id: 'ui', label: 'UI', cap: 2, owns: [], minReady: 2 },
  { id: 'flex', label: 'Flex', cap: 1, owns: [], minReady: 0 },
]
const bitem = (id, status, extra = {}) => ({ id, title: `Title ${id}`, track: 'x', size: 'M', status, priority: null, rank: 1, dependsOn: [], blockedBy: null, agent: null, ...extra })
const backlogOf = (items, lanes = LANES) => parseBacklog(JSON.stringify({ schema: 1, items }), lanes)

test('without lanes there is no lane logic; an unknown lane falls under flex with a note', () => {
  const none = parseBacklog(JSON.stringify({ schema: 1, items: [bitem('B-1', 'ready')] }))
  assert.deepEqual([none.lanes, none.items[0].lane], [[], null])
  assert.deepEqual(laneViews([], [], none), [])
  const b = backlogOf([bitem('B-1', 'ready', { lane: 'core' }), bitem('B-2', 'ready', { lane: 'moon' }), bitem('B-3', 'ready')])
  assert.deepEqual(b.items.map(i => [i.id, i.lane, i.laneNote]), [['B-1', 'core', null], ['B-2', 'flex', 'moon'], ['B-3', 'flex', null]])
  assert.match(backlogNote(b.items[1]), /unknown lane "moon"/)
  const own = parseBacklog(JSON.stringify({ schema: 1, lanes: [{ id: 'a', label: 'Alpha', cap: 2 }, { id: 'b' }], items: [] }), LANES)
  assert.deepEqual(own.lanes.map(l => [l.id, l.label, l.cap, l.minReady]), [['a', 'Alpha', 2, 2], ['b', 'b', 1, 2]], "the file's lanes win; minReady defaults to 2")
})

test('an agent takes its lane from status.json, else from its in-progress item, else the fallback', () => {
  const b = backlogOf([bitem('B-1', 'in_progress', { lane: 'ui', agent: 'painter' }), bitem('B-2', 'ready', { lane: 'core', agent: 'x' })])
  assert.equal(agentLane({ name: 'painter', lane: null }, b, LANES), 'ui')
  assert.equal(agentLane({ name: 'painter', lane: 'core' }, b, LANES), 'core', 'status.json wins')
  assert.equal(agentLane({ name: 'x', lane: null }, b, LANES), 'flex', 'only an in-progress item counts')
  assert.equal(agentLane({ name: 'y', lane: 'moon' }, b, LANES), 'flex')
  assert.equal(agentLane({ name: 'y', lane: null }, null, []), null)
})

test('lanes: over cap, free lanes, each lane its own next and ready count', () => {
  const b = backlogOf([
    bitem('B-1', 'ready', { lane: 'core', rank: 1 }),
    bitem('B-2', 'ready', { lane: 'core', rank: 2 }),
    bitem('B-3', 'ready', { lane: 'ui', rank: 3, dependsOn: ['B-9'] }),
    bitem('B-4', 'defined', { lane: 'ui', rank: 4 }),
  ])
  const ag = (name, lane) => ({ name, lane, state: 'running' })
  const views = laneViews(LANES, [ag('a', 'core'), ag('b', 'core'), ag('c', 'ui'), ag('d', 'ui')], b)
  const by = id => views.find(v => v.id === id)
  assert.deepEqual([by('core').isOver, by('ui').isOver, by('flex').isOver], [true, false, false])
  assert.deepEqual(freeLanes(views).map(l => l.id), ['flex'], 'a lane at its cap is not free')
  assert.deepEqual([by('core').next.id, by('core').ready], ['B-1', 2])
  assert.deepEqual([by('ui').next, by('ui').ready, by('ui').open], [null, 0, 2], 'a ready item that waits is not pickable')
  assert.deepEqual(b.items.filter(i => i.isNext).map(i => i.id), ['B-1'])
})

test('ready tone: minReady or more green, fewer amber, none red; a lane that keeps none stays plain', () => {
  assert.equal(readyTone(2, 2).color, readyTone(5, 2).color)
  assert.notEqual(readyTone(1, 2).color, readyTone(2, 2).color)
  assert.deepEqual([readyTone(0, 2).text, readyTone(1, 2).text], ['no ready brief', '1 ready'])
  assert.equal(readyTone(0, 0).text, '0 ready')
})

test('the expanded backlog shows a row per lane, the free lanes and the items grouped', async () => {
  const w = world({
    files: {
      '/r/tmp/ops/backlog.json': JSON.stringify({
        schema: 1,
        lanes: LANES,
        items: [bitem('B-1', 'ready', { lane: 'core', title: 'Hash pins' }), bitem('B-2', 'ready', { lane: 'core', rank: 2 }), bitem('B-3', 'ready', { lane: 'ui', rank: 3, dependsOn: ['B-7'] })],
      }),
      '/r/tmp/ops/status.json': JSON.stringify({ ...STATUS, agents: [{ name: 'u1', lane: 'ui' }, { name: 'u2', lane: 'ui' }, { name: 'u3', lane: 'ui' }] }),
    },
  })
  const snap = await collect(fakeIo(w), { repo: '/r', config, nowMs: NOW }, newCache())
  assert.equal(backlogSummary(snap), '3 open · 3 ready · next: B-1 Hash pins')
  const text = textOf(snap, { folds: ALL_OPEN })
  assert.match(text, /Core 0\/1 · 2 open · 2 ready · next B-1/)
  assert.match(text, /UI 3\/2 over cap · 1 open · no ready brief · next: none/)
  assert.match(text, /Hash pins/)
  assert.match(text, /free: core, flex/)
})
