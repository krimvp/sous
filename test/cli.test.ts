import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { mock, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { main } from '../src/cli/index.ts'
import { fold, listRuns, openLog, readEvents, writeCommand } from '../src/run/index.ts'
import { gitWorkspace } from './helpers/git-repo.ts'
import { fakePlan } from './helpers/fake-adapter.ts'
import { fakeLeadPlan, fakeLeadRecords, fakeLeadRunner } from './helpers/fake-lead.ts'
import { fakeBin, sous, runDirOf, waitFor } from './helpers/sous-proc.ts'
import type { FakeStep } from './helpers/fake-worker.ts'
import { HARNESSES } from '../src/contracts/index.ts'

function setup(steps: FakeStep[]) {
  const workspace = gitWorkspace('sous-cli-')
  const graph = join(workspace, 'graph.json')
  writeFileSync(graph, JSON.stringify({
    goal: 'write a greeting',
    agent: 'claude',
    nodes: [
      { id: 'write', kind: 'work', brief: `Write hello.txt.\n${fakePlan(steps)}` },
      { id: 'test', kind: 'check', command: 'grep -q hello hello.txt', needs: ['write'] },
    ],
  }))
  return { workspace, graph, sessions: join(workspace, 'sessions') }
}

test('sous run completes a work then check graph and sous status shows it', async () => {
  const { workspace, graph, sessions } = setup([{ write: { 'hello.txt': 'hello\n' }, result: { status: 'done', summary: 'wrote hello.txt' } }])
  const run = sous(['run', graph], workspace, sessions)
  assert.equal(await run.exit, 0, run.output())
  assert.match(run.output(), /turn.ended +write turn 1 done: wrote hello.txt/)
  assert.match(run.output(), /run.completed +2 nodes completed/)
  const runDir = runDirOf(workspace)!
  assert.match(runDir, /\/\d{8}T\d{6}Z-[0-9a-f]{4}$/)
  assert.equal(JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).goal, 'write a greeting')
  assert.equal(existsSync(join(runDir, 'lock')), false)

  const status = sous(['status', '--workspace', workspace], tmpdir(), sessions)
  assert.equal(await status.exit, 0)
  const id = runDir.split('/').at(-1)
  assert.match(run.output(), new RegExp(`^result: branch sous/${id}\nnext: sous diff, then git merge sous/${id}, then sous clean$`, 'm'))
  assert.match(status.output(), new RegExp(`^run ${id} completed: write a greeting\n  result: branch sous/${id}\n  write completed on claude turns 1: wrote hello.txt\n  test completed`))
  assert.match(status.output(), new RegExp(`\nnext: sous diff, then git merge sous/${id}, then sous clean\n$`))
})

test("sous run and sous status print the run's tokens and the cost reported, counting a resumed session's cost once", async () => {
  const workspace = gitWorkspace('sous-cli-')
  const graph = join(workspace, 'graph.json')
  // `write` fails its acceptance check and is resumed; like Claude Code, its second turn reports the session's running
  // cost (0.701864 + 0.0266924). `notes` reports no cost, as Ollama does.
  writeFileSync(graph, JSON.stringify({
    goal: 'write a greeting', agent: 'claude',
    nodes: [
      { id: 'write', kind: 'work', command: 'grep -q hello hello.txt', brief: `Write hello.txt.\n${fakePlan([
        { write: { 'hello.txt': 'nope\n' }, result: { status: 'done', summary: 'wrote it' }, usage: { inputTokens: 75146, outputTokens: 1946, cachedTokens: 36600, sessionCostUsd: 0.701864 } },
        { write: { 'hello.txt': 'hello\n' }, result: { status: 'done', summary: 'fixed it' }, usage: { inputTokens: 39268, outputTokens: 185, cachedTokens: 38542, sessionCostUsd: 0.7285564 } },
      ])}` },
      { id: 'notes', kind: 'work', brief: `Write notes.txt.\n${fakePlan([{ write: { 'notes.txt': 'n\n' }, result: { status: 'done', summary: 'wrote notes' }, usage: { inputTokens: 1000, outputTokens: 10, cachedTokens: 0 } }])}` },
    ],
  }))
  const sessions = join(workspace, 'sessions')
  const run = sous(['run', graph], workspace, sessions)
  assert.equal(await run.exit, 0, run.output())
  const line = 'usage: 115,414 tokens in (75,142 cached), 2,141 out; $0.73 cost reported (1 turn reported no cost)'
  assert.match(run.output(), new RegExp(`\nresult: branch [^\n]+\n${line.replace(/[$().]/g, '\\$&')}\nnext: sous diff, then git merge \\S+, then sous clean\n$`))
  const status = sous(['status'], workspace, sessions)
  assert.equal(await status.exit, 0)
  assert.match(status.output(), new RegExp(`^run \\S+ completed: write a greeting\n  result: branch [^\n]+\n  ${line.replace(/[$().]/g, '\\$&')}\n  write completed`))
})

test('sous run checks the agents on PATH: a node without an agent falls back to the first available worker', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const graph = join(workspace, 'graph.json')
  writeFileSync(graph, JSON.stringify({
    goal: 'write a file',
    nodes: [
      { id: 'any', kind: 'work', brief: `Write a.\n${fakePlan([{ write: { 'a.txt': 'a' }, result: { status: 'done', summary: 'wrote a' } }])}` },
    ],
  }))
  // Only codex, pi and git are on PATH: no claude or droid, and no other directory.
  const run = sous(['run', graph], workspace, join(workspace, 'sessions'), fakeBin(['codex', 'pi']))
  assert.equal(await run.exit, 0, run.output())
  assert.match(run.output(), /^agents: codex \(harness default\)$/m)
  const state = fold(readEvents(runDirOf(workspace)!))
  assert.deepEqual([state.nodes.get('any')!.status, state.nodes.get('any')!.turns[0].agent], ['completed', 'codex'])
  // The line names the harness when it differs from the agent's name; the fake adapter calls itself claude.
  assert.match(run.output(), /turn.started +any turn 1 start on codex \(claude\) pid/)
})

/** The model each turn of node `node` was started with (null: none, the harness's own default), from its session file. */
const modelsOf = (sessions: string, runDir: string, node: string) => {
  const session = fold(readEvents(runDir)).nodes.get(node)!.turns[0].sessionId!
  return JSON.parse(readFileSync(join(sessions, `${session}.json`), 'utf8')).models as (string | null)[]
}

test("a work node that names no model runs on its harness's small default; an agent's or node's model wins, and \"default\" keeps the harness's own", async () => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const graph = join(workspace, 'graph.json')
  const brief = (id: string) => `Do ${id}.\n${fakePlan([{ result: { status: 'done', summary: id } }])}`
  writeFileSync(graph, JSON.stringify({
    goal: 'g', agents: { big: { runs: 'claude', model: 'opus' }, own: { runs: 'claude', model: 'default' } },
    nodes: [
      { id: 'a', kind: 'work', agent: 'claude', brief: brief('a') },
      { id: 'b', kind: 'work', agent: 'big', brief: brief('b') },
      { id: 'c', kind: 'work', agent: 'own', brief: brief('c') },
      { id: 'd', kind: 'work', agent: 'claude', model: 'sonnet', brief: brief('d') },
    ],
  }))
  const run = sous(['run', graph], workspace, sessions)
  assert.equal(await run.exit, 0, run.output())
  assert.match(run.output(), /^agents: claude \(haiku\), codex \(harness default\), big \(opus\), own \(harness default\)$/m)
  const runDir = runDirOf(workspace)!
  const events = readEvents(runDir)
  assert.deepEqual(events[0].type === 'run.created' && events[0].workerModels, { claude: 'haiku' })
  assert.deepEqual(['a', 'b', 'c', 'd'].map((n) => modelsOf(sessions, runDir, n)), [['haiku'], ['opus'], [null], ['sonnet']])
  const started = Object.fromEntries(events.flatMap((e) => (e.type === 'turn.started' ? [[e.node, e.model ?? null]] : [])))
  assert.deepEqual(started, { a: 'haiku', b: 'opus', c: null, d: 'sonnet' })
})

test('a resumed run keeps the worker models it was created with: the recorded table, or none for a run from before it was recorded', async () => {
  for (const [recorded, expected] of [[{ claude: 'sonnet' }, 'sonnet'], [undefined, null]] as const) {
    const workspace = gitWorkspace('sous-cli-')
    const sessions = join(workspace, 'sessions')
    const graph = join(workspace, 'graph.json')
    writeFileSync(graph, JSON.stringify({ goal: 'g', agent: 'claude', nodes: [
      { id: 'a', kind: 'work', brief: `Ask.\n${fakePlan([{ result: { status: 'needs_input', summary: 'which?', question: 'Which?' } }, { result: { status: 'done', summary: 'a' } }])}` },
      { id: 'b', kind: 'work', needs: ['a'], brief: `Do b.\n${fakePlan([{ result: { status: 'done', summary: 'b' } }])}` },
    ] }))
    const run = sous(['run', graph], workspace, sessions)
    await waitFor(workspace, (e) => e.type === 'message' && e.from === 'a')
    run.child.kill('SIGINT')
    assert.equal(await run.exit, 1, run.output())
    // Rewrite the table run.created recorded: a later default, or an older log without one.
    const runDir = runDirOf(workspace)!
    const lines = readFileSync(join(runDir, 'events.jsonl'), 'utf8').trimEnd().split('\n')
    const { workerModels, ...created } = JSON.parse(lines[0])
    assert.deepEqual(workerModels, { claude: 'haiku' })
    writeFileSync(join(runDir, 'events.jsonl'), [JSON.stringify(recorded ? { ...created, workerModels: recorded } : created), ...lines.slice(1)].join('\n') + '\n')

    const resumed = sous(['resume'], workspace, sessions)
    await waitFor(workspace, (e) => e.type === 'run.resumed')
    const answer = sous(['answer', 'a', 'This one.'], workspace, sessions)
    assert.equal(await answer.exit, 0, answer.output())
    assert.equal(await resumed.exit, 0, resumed.output())
    assert.deepEqual([modelsOf(sessions, runDir, 'a'), modelsOf(sessions, runDir, 'b')], [['haiku', expected], [expected]])
  }
})

test('sous run refuses a graph whose node names an unavailable agent, or defaults to one, before the run exists', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const graph = join(workspace, 'graph.json')
  const sessions = join(workspace, 'sessions')
  const write = (raw: object) => writeFileSync(graph, JSON.stringify(raw))
  const brief = `Do it.\n${fakePlan([{ result: { status: 'done', summary: 'done' } }])}`
  write({
    goal: 'review', agents: { reviewer: { runs: 'codex' } },
    nodes: [{ id: 'write', kind: 'work', brief }, { id: 'review', kind: 'work', agent: 'reviewer', needs: ['write'], brief }, { id: 'ship', kind: 'gate', needs: ['write'], brief: 'Ship?' }],
  })
  const named = sous(['run', graph], workspace, sessions, fakeBin(['claude']))
  assert.equal(await named.exit, 1, named.output())
  assert.match(named.output(), /^sous: node review: agent reviewer is not available \(codex not found\): install codex or change the agent$/m)
  assert.doesNotMatch(named.output(), /^run /m)
  assert.equal(runDirOf(workspace), undefined, 'no run was created')

  write({ goal: 'g', agent: 'droid', nodes: [{ id: 'a', kind: 'work', brief }, { id: 'b', kind: 'work', agent: 'claude', brief }, { id: 't', kind: 'check', command: 'true' }] })
  const defaulted = sous(['run', graph], workspace, sessions, fakeBin(['claude']))
  assert.equal(await defaulted.exit, 1, defaulted.output())
  assert.match(defaulted.output(), /^sous: node a: agent droid is not available \(droid not found\): install droid or change the agent$/m)
  assert.doesNotMatch(defaulted.output(), /node b/)

  write({ goal: 'g', nodes: [{ id: 'a', kind: 'work', brief }, { id: 'b', kind: 'work', brief }] })
  const none = sous(['run', graph], workspace, sessions, fakeBin([]))
  assert.equal(await none.exit, 1, none.output())
  assert.match(none.output(), /^sous: node a: no worker agent is available \(not found: claude, codex, pi, droid\): install one or name an agent\nnode b: no worker agent/m)
  assert.equal(runDirOf(workspace), undefined)

  // A goal run is not refused for what its lead may decide at runtime.
  const goal = sous(['run', `Do it.\n${fakeLeadPlan([{ calls: [{ tool: 'complete', summary: 'done' }] }])}`], workspace, sessions, fakeBin([]))
  assert.equal(await goal.exit, 0, goal.output())
})

test('sous run refuses an argument that looks like a missing file instead of running it as a goal', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  for (const arg of ['missing.json', 'graphs/missing', './missing']) {
    const run = sous(['run', arg], workspace, sessions)
    assert.equal(await run.exit, 1, run.output())
    assert.match(run.output(), new RegExp(`^sous: no such file: ${arg.replace(/[./]/g, '\\$&')}; if it is a goal, write it as a sentence$`, 'm'))
  }
  mkdirSync(join(workspace, 'graphs'))
  const directory = sous(['run', 'graphs/'], workspace, sessions)
  assert.equal(await directory.exit, 1, directory.output())
  assert.match(directory.output(), /^sous: not a file: graphs\/; /m)
  assert.equal(runDirOf(workspace), undefined, 'no run was created')
  // Words are a goal, whatever characters they hold, and so is a URL.
  const url = sous(['run', `https://example.com/issues/86\n${fakeLeadPlan([{ calls: [{ tool: 'complete', summary: 'done' }] }])}`], workspace, sessions)
  assert.equal(await url.exit, 0, url.output())
  const goal = sous(['run', `fix the CI/CD pipeline or config.json\n${fakeLeadPlan([{ calls: [{ tool: 'complete', summary: 'done' }] }])}`], workspace, sessions)
  assert.equal(await goal.exit, 0, goal.output())
})

test("a graph that shadows a built-in with a lead agent: a work node's default skips it for the next worker agent", async () => {
  const workspace = gitWorkspace('sous-cli-')
  const graph = join(workspace, 'graph.json')
  writeFileSync(graph, JSON.stringify({
    goal: 'write a', agents: { claude: { runs: 'lead' } },
    nodes: [{ id: 'w', kind: 'work', brief: `Write a.\n${fakePlan([{ result: { status: 'done', summary: 'wrote a' } }])}` }],
  }))
  const run = sous(['run', graph], workspace, join(workspace, 'sessions'))
  assert.equal(await run.exit, 0, run.output())
  assert.equal(fold(readEvents(runDirOf(workspace)!)).nodes.get('w')!.turns[0].agent, 'codex')
})

test("a lead whose node model is on another provider runs when that provider, not the default one, has a credential", async () => {
  const workspace = gitWorkspace('sous-cli-')
  const graph = join(workspace, 'graph.json')
  const brief = `Plan.\n${fakeLeadPlan([{ calls: [{ tool: 'complete', summary: 'planned' }] }])}`
  writeFileSync(graph, JSON.stringify({ goal: 'plan', nodes: [{ id: 'planner', kind: 'lead', model: 'openai-codex/gpt-5.5', brief }] }))
  const code = await main(['run', graph, '--workspace', workspace], {
    getAdapter: () => { throw new Error('no workers in this run') },
    createLeadRunner: fakeLeadRunner,
    leadCredential: async (provider) => (provider === 'openai-codex' ? 'Pi login' : undefined),
  })
  assert.equal(code, 0)
  assert.equal(fold(readEvents(runDirOf(workspace)!)).nodes.get('planner')!.summary, 'planned')
})

test('SIGINT stops the running turn group, a SIGTERM-ignoring grandchild included, and leaves the run resumable', async () => {
  const { workspace, graph, sessions } = setup([{ spawnSleeper: 'ignore-term', sleepMs: 60_000, result: { status: 'done', summary: 'late' } }])
  const run = sous(['run', graph], workspace, sessions)
  let grandchild: number | undefined
  for (let i = 0; i < 100 && grandchild === undefined; i++) {
    await sleep(100)
    const file = existsSync(sessions) && readdirSync(sessions).find((f) => f.endsWith('.grandchild'))
    if (file) grandchild = Number(readFileSync(join(sessions, file), 'utf8'))
  }
  assert.ok(grandchild, 'the worker started its grandchild')
  run.child.kill('SIGINT')
  assert.equal(await run.exit, 1, run.output())

  const events = readEvents(runDirOf(workspace)!)
  const types = events.map((e) => e.type)
  assert.deepEqual(types.slice(-2), ['turn.interrupted', 'turn.ended'])
  assert.ok(!types.includes('run.failed'))
  const started = events.find((e) => e.type === 'turn.started')!
  assert.throws(() => process.kill(started.type === 'turn.started' ? started.pid : 0, 0), /ESRCH/)
  // The supervisor exits only after the group is gone: SIGKILL after the 5 s grace for this grandchild.
  assert.throws(() => process.kill(grandchild!, 0), /ESRCH/)
  assert.equal(existsSync(join(runDirOf(workspace)!, 'lock')), false)
  assert.match(run.output(), /continue with: sous resume /)
})

test("sous status shows a running turn's age and the age of its last output", async () => {
  const { workspace, graph, sessions } = setup([{ sleepMs: 60_000, result: { status: 'done', summary: 'late' } }])
  const run = sous(['run', graph], workspace, sessions)
  const session = await waitFor(workspace, (e) => e.type === 'turn.session' && e.node === 'write')
  const file = join(sessions, `${session.type === 'turn.session' ? session.sessionId : ''}.json`)
  for (let i = 0; i < 200 && !existsSync(file); i++) await sleep(25)
  await sleep(1100)
  const status = sous(['status'], workspace, sessions)
  assert.equal(await status.exit, 0)
  run.child.kill('SIGINT')
  assert.equal(await run.exit, 1, run.output())
  assert.match(status.output(), /\n  write running on claude turns 1 \(turn 1 running for [1-9]\d*s, last output [1-9]\d*s ago\)\n  test pending\n/)
})

test('a second SIGINT while stopping kills a group that ignores SIGTERM at once', async () => {
  const { workspace, graph, sessions } = setup([{ spawnSleeper: 'ignore-term', sleepMs: 60_000, result: { status: 'done', summary: 'late' } }])
  const run = sous(['run', graph], workspace, sessions)
  let grandchild: number | undefined
  for (let i = 0; i < 100 && grandchild === undefined; i++) {
    await sleep(100)
    const file = existsSync(sessions) && readdirSync(sessions).find((f) => f.endsWith('.grandchild'))
    if (file) grandchild = Number(readFileSync(join(sessions, file), 'utf8'))
  }
  assert.ok(grandchild, 'the worker started its grandchild')
  run.child.kill('SIGINT')
  await sleep(300)
  const started = Date.now()
  run.child.kill('SIGINT')
  assert.equal(await run.exit, 1, run.output())
  assert.ok(Date.now() - started < 3000, 'the second SIGINT did not wait for the 5 s grace')
  assert.throws(() => process.kill(grandchild!, 0), /ESRCH/)
  assert.match(run.output(), /continue with: sous resume /)
})

test('an error inside the supervisor stops its workers and prints the resume hint; sous resume then finishes the run', async () => {
  const { workspace, graph, sessions } = setup([
    { say: 'working', sleepMs: 60_000, result: { status: 'done', summary: 'late' } },
    { write: { 'hello.txt': 'hello\n' }, result: { status: 'done', summary: 'wrote hello after resume' } },
  ])
  const run = sous(['run', graph], workspace, sessions)
  const started = await waitFor(workspace, (e) => e.type === 'turn.started' && e.node === 'write')
  const pid = started.type === 'turn.started' ? started.pid : 0
  // Once the worker has its prompt (its session file exists), the person removes the run's commands directory: the
  // main loop's next poll of it throws.
  const session = await waitFor(workspace, (e) => e.type === 'turn.session' && e.node === 'write')
  const file = join(sessions, `${session.type === 'turn.session' ? session.sessionId : ''}.json`)
  for (let i = 0; i < 200 && !existsSync(file); i++) await sleep(25)
  rmSync(join(runDirOf(workspace)!, 'commands'), { recursive: true })
  assert.equal(await run.exit, 1, run.output())
  assert.match(run.output(), /^sous: ENOENT: no such file or directory, scandir .*commands/m)
  assert.match(run.output(), /^stopped; continue with: sous resume /m)
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the worker was stopped')
  const events = readEvents(runDirOf(workspace)!)
  assert.deepEqual(events.map((e) => e.type).slice(-2), ['turn.interrupted', 'turn.ended'])
  assert.equal(existsSync(join(runDirOf(workspace)!, 'lock')), false)

  const resumed = sous(['resume'], workspace, sessions)
  assert.equal(await resumed.exit, 0, resumed.output())
  const state = fold(readEvents(runDirOf(workspace)!))
  assert.equal(state.status, 'completed')
  assert.deepEqual(state.nodes.get('write')!.turns.map((t) => [t.recovery ?? false, t.result?.summary]), [[false, undefined], [true, 'wrote hello after resume']])
})

test('sous cancel from another terminal cancels a subtree, stops its worker and cancels its lead', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const worker = { id: 'w', kind: 'work' as const, brief: `Wait.\n${fakePlan([{ sleepMs: 60_000, result: { status: 'done', summary: 'late' } }])}` }
  const sub = { id: 'sub', kind: 'lead' as const, brief: `Run w.\n${fakeLeadPlan([{ calls: [{ tool: 'spawn', children: [worker] }] }])}` }
  const goal = `Ship it.\n${fakeLeadPlan([
    { calls: [{ tool: 'spawn', children: [sub] }] },
    { calls: [{ tool: 'complete', summary: 'shipped without sub' }] },
  ])}`
  const run = sous(['run', goal], workspace, sessions)
  const started = await waitFor(workspace, (e) => e.type === 'turn.started' && e.node === 'w')
  const cancel = sous(['cancel', 'sub'], workspace, sessions)
  assert.equal(await cancel.exit, 0, cancel.output())
  assert.equal(await run.exit, 0, run.output())

  const runDir = runDirOf(workspace)!
  const state = fold(readEvents(runDir))
  assert.deepEqual(['sub', 'w'].map((id) => state.nodes.get(id)!.reason), ['cancelled by person', 'cancelled by person'])
  assert.equal(state.nodes.get('w')!.turns[0].interrupted?.reason, 'cancelled by person')
  assert.throws(() => process.kill(started.type === 'turn.started' ? started.pid : 0, 0), /ESRCH/)
  assert.deepEqual(fakeLeadRecords(runDir).filter((r) => r.op === 'cancel'), [{ op: 'cancel', node: 'sub' }])
  assert.equal(state.summary, 'shipped without sub')
  assert.deepEqual(readdirSync(join(runDir, 'commands')), [])
})

test('sous answer delivers to a lead that asked the person, and sous status lists the question; a stray directory is no run', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const goal = `Pick a database.\n${fakeLeadPlan([
    { calls: [{ tool: 'escalate', question: 'Which database?' }] },
    { calls: [{ tool: 'complete', summary: 'picked' }] },
  ])}`
  const run = sous(['run', goal], workspace, sessions)
  await waitFor(workspace, (e) => e.type === 'lead.turn')
  assert.match(run.output(), /Question from lead:\nWhich database\?\nAnswer with: sous answer lead/)
  // An agent may leave a directory beside the runs (a real splitter did); it sorts after them but is not the latest run.
  const stray = join(workspace, '.sous', 'runs', 'splits')
  mkdirSync(stray)

  const status = sous(['status'], workspace, sessions)
  assert.equal(await status.exit, 0)
  assert.match(status.output(), /\n  lead waiting\nquestions for you \(sous answer <node> "<answer>"\):\n  lead: Which database\?\n$/)

  const answer = sous(['answer', 'lead', 'Postgres.'], workspace, sessions)
  assert.equal(await answer.exit, 0, answer.output())
  assert.equal(await run.exit, 0, run.output())
  rmSync(stray, { recursive: true })
  const events = readEvents(runDirOf(workspace)!)
  const message = events.find((e) => e.type === 'message')!
  assert.deepEqual(message.type === 'message' && [message.from, message.to, message.body], ['person', 'lead', 'Postgres.'])
  const last = events.findLast((e) => e.type === 'lead.delivered')!
  assert.deepEqual(last.type === 'lead.delivered' && [last.requestId, last.text], [`evt-${message.seq}`, 'Message from person:\nPostgres.'])
})

const asks = (question: string) => `Pick.\n${fakeLeadPlan([
  { calls: [{ tool: 'escalate', question }] },
  { calls: [{ tool: 'complete', summary: 'picked' }] },
])}`

test('sous answer, approve and cancel go to the run that is running, not the newest one; with none running they say so', async (t) => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const run = sous(['run', asks('Which database?')], workspace, sessions)
  t.after(() => run.child.kill('SIGINT')) // a run left waiting by a failed assertion
  await waitFor(workspace, (e) => e.type === 'lead.turn')
  const running = runDirOf(workspace)!
  // A newer run that is not running, with a node of the same id: as when the person resumed an older run.
  const newer = join(workspace, '.sous', 'runs', '29991231T235959Z-0000')
  mkdirSync(newer)
  const log = openLog(newer)
  log.append({ type: 'run.created', goal: 'another goal', workspace })
  log.append({ type: 'node.added', node: { id: 'lead', kind: 'lead', brief: 'Another.' }, by: 'goal' })
  log.close()

  const answer = sous(['answer', 'lead', 'Postgres.'], workspace, sessions)
  assert.equal(await answer.exit, 0, answer.output())
  assert.equal(answer.output(), `answer for lead sent to run ${basename(running)}\n`)
  assert.equal(await run.exitWithin(), 0, run.output())
  assert.equal(fold(readEvents(running)).summary, 'picked')
  const approve = sous(['approve', 'lead'], workspace, sessions)
  assert.equal(await approve.exit, 1)
  assert.match(approve.output(), /^sous: no run is running in \S+; the newest, 29991231T235959Z-0000, is stopped/)
})

test('with two runs running, a command without a run id is refused and names both; with one it goes there, and hints name the run', async (t) => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const runsDir = join(workspace, '.sous', 'runs')
  const first = sous(['run', asks('Which database?')], workspace, sessions)
  t.after(() => first.child.kill('SIGINT'))
  await waitFor(workspace, (e) => e.type === 'lead.turn')
  const a = basename(runDirOf(workspace)!)
  const second = sous(['run', asks('Which queue?')], workspace, sessions)
  t.after(() => second.child.kill('SIGINT'))
  const other = () => listRuns(workspace).ids.filter((id) => id !== a).map((id) => join(runsDir, id))[0]
  await waitFor(workspace, (e) => e.type === 'lead.turn', other)
  const b = basename(other())
  const status = sous(['status', b], workspace, sessions)
  assert.equal(await status.exit, 0)
  assert.match(status.output(), new RegExp(`\nquestions for you \\(sous answer <node> "<answer>" ${b}\\):\n  lead: Which queue\\?\n$`))

  const unnamed = sous(['answer', 'lead', 'Postgres.'], workspace, sessions)
  assert.equal(await unnamed.exit, 1)
  assert.equal(unnamed.output(), `sous: 2 runs are running (${[a, b].sort().join(', ')}): name one, as in sous answer <node> "text" <run-id>\n`)
  const answer = sous(['answer', 'lead', 'Postgres.', a], workspace, sessions)
  assert.equal(await answer.exit, 0, answer.output())
  const cancel = sous(['cancel', 'lead', b], workspace, sessions)
  assert.equal(await cancel.exit, 0, cancel.output())
  assert.equal(await first.exitWithin(), 0, first.output())
  assert.equal(await second.exitWithin(), 1, second.output())
  assert.equal(fold(readEvents(join(runsDir, a))).summary, 'picked')
  assert.equal(fold(readEvents(join(runsDir, b))).nodes.get('lead')!.reason, 'cancelled by person')
  // The first run asked while it was the only run; the second while there were two.
  assert.match(first.output(), /\nAnswer with: sous answer lead "<answer>"\n/)
  assert.match(second.output(), new RegExp(`\nAnswer with: sous answer lead "<answer>" ${b}\n`))
})

test('sous answer refuses a check up front; a command the supervisor refuses is printed by the run and listed by sous status', async (t) => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const graph = join(workspace, 'graph.json')
  writeFileSync(graph, JSON.stringify({ goal: 'ship', nodes: [
    { id: 'ship', kind: 'gate', brief: 'Ship it?' },
    { id: 'c', kind: 'check', command: 'true', needs: ['ship'] },
  ] }))
  const run = sous(['run', graph], workspace, sessions)
  t.after(() => run.child.kill('SIGINT'))
  await waitFor(workspace, (e) => e.type === 'message' && e.from === 'ship')
  const runDir = runDirOf(workspace)!
  const answer = sous(['answer', 'c', 'Is it fine?'], workspace, sessions)
  assert.equal(await answer.exit, 1)
  assert.equal(answer.output(), `sous: run ${basename(runDir)}: node c is a check, which reads no messages\n`)
  // A command that no longer applies when the supervisor reads it, or that another process wrote.
  writeCommand(runDir, { type: 'cancel', node: 'nope' })
  const refused = await waitFor(workspace, (e) => e.type === 'command.refused')
  const status = sous(['status'], workspace, sessions)
  assert.equal(await status.exit, 0)
  assert.match(status.output(), new RegExp(`\ncommands not applied \\(latest last\\):\n  ${refused.at.slice(11, 19)} sous cancel nope: no node nope\n$`))

  const approve = sous(['approve', 'ship'], workspace, sessions)
  assert.equal(await approve.exit, 0, approve.output())
  assert.equal(await run.exitWithin(), 0, run.output())
  assert.match(run.output(), /command\.refused +sous cancel nope: no node nope\n/)
})

test('sous run --agents gives a goal run its agents and models, recorded in run.created; with a graph file it is an error', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const file = join(workspace, 'agents.json')
  const definitions = { agents: { hr: { runs: 'claude', instructions: 'Be kind.' } }, models: { claude: ['haiku'] } }
  writeFileSync(file, JSON.stringify(definitions))
  const brief = `Hire.\n${fakePlan([{ result: { status: 'done', summary: 'hired' } }])}`
  const goal = `Hire someone.\n${fakeLeadPlan([
    { calls: [{ tool: 'spawn', children: [{ id: 'hire', kind: 'work', brief, agent: 'hr', model: 'haiku' }] }] },
    { calls: [{ tool: 'complete', summary: 'hired' }] },
  ])}`
  const run = sous(['run', goal, '--agents', file], workspace, sessions)
  assert.equal(await run.exit, 0, run.output())
  assert.match(run.output(), /^agents: claude \(haiku\), codex \(harness default\), pi \(harness default\), droid \(harness default\), lead \(ollama-cloud\/deepseek-v4.1-flash\), hr \(haiku\)$/m)
  const runDir = runDirOf(workspace)!
  const events = readEvents(runDir)
  const created = events[0]
  assert.deepEqual(created.type === 'run.created' && [created.definitions, created.graph], [definitions, undefined])
  const brief0 = events.find((e) => e.type === 'lead.delivered')!
  assert.match(brief0.type === 'lead.delivered' ? brief0.text : '', new RegExp(`for work children ${HARNESSES.map((h) => `${h} \\([^)]+\\)`).join(', ')}, hr \\(runs claude, model haiku\\)[\\s\\S]*on these runtimes: claude \\(models haiku\\)`))
  const hire = fold(events).nodes.get('hire')!
  assert.equal(hire.turns[0].agent, 'hr')
  const prompt = JSON.parse(readFileSync(join(sessions, `${hire.turns[0].sessionId}.json`), 'utf8')).prompts[0]
  assert.match(prompt, /Your standing instructions:\nBe kind\./)
  const status = sous(['status'], workspace, sessions)
  assert.equal(await status.exit, 0)
  assert.match(status.output(), /\n    hire completed on hr turns 1: hired\n/)

  const graph = join(workspace, 'graph.json')
  writeFileSync(graph, JSON.stringify({ goal: 'g', nodes: [{ id: 'a', kind: 'work', brief: 'a' }] }))
  const both = sous(['run', graph, '--agents', file], workspace, sessions)
  assert.equal(await both.exit, 1)
  assert.match(both.output(), /sous: --agents is for goal runs: put agents in the graph file/)
  writeFileSync(file, JSON.stringify({ ...definitions, nodes: [] }))
  const bad = sous(['run', 'g', '--agents', file], workspace, sessions)
  assert.equal(await bad.exit, 1)
  assert.match(bad.output(), /sous: agents file: unknown field nodes/)
})

test('a lead that names no model gets the first lead provider with a credential, printed on the agents line', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const goal = `Plan.\n${fakeLeadPlan([{ calls: [{ tool: 'complete', summary: 'planned' }] }])}`
  const log = mock.method(console, 'log', () => {})
  try {
    const code = await main(['run', goal, '--workspace', workspace], {
      getAdapter: () => { throw new Error('no workers in this run') }, createLeadRunner: fakeLeadRunner,
      leadCredential: async (provider) => (provider === 'openai' ? 'OPENAI_API_KEY' : undefined),
    })
    assert.equal(code, 0)
    const lines = log.mock.calls.map((c) => c.arguments.join(' '))
    assert.ok(lines.some((line) => /^agents: .*\blead \(openai\/gpt-6-luna\)(;|$)/.test(line)), lines.join('\n'))
  } finally {
    log.mock.restore()
  }
  const runDir = runDirOf(workspace)!
  const delivered = fakeLeadRecords(runDir).find((r) => r.op === 'deliver')!
  assert.equal(delivered.op === 'deliver' && delivered.model, 'openai/gpt-6-luna')
  assert.equal(fold(readEvents(runDir)).nodes.get('lead')!.summary, 'planned')
})

test('a resumed run keeps the lead model chosen when it was created, for leads resolved later too', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const sub = { id: 'sub', kind: 'lead' as const, brief: `Finish.\n${fakeLeadPlan([{ calls: [{ tool: 'complete', summary: 'sub done' }] }])}` }
  const goal = `Plan.\n${fakeLeadPlan([
    { calls: [{ tool: 'escalate', question: 'Go on?' }] },
    { calls: [{ tool: 'spawn', children: [sub] }] },
    { calls: [{ tool: 'complete', summary: 'all done' }] },
  ])}`
  // Created when only OpenAI has a credential; resumed when every provider has one.
  process.env.FAKE_LEAD_CREDENTIALS = 'openai'
  const run = sous(['run', goal], workspace, sessions)
  delete process.env.FAKE_LEAD_CREDENTIALS
  await waitFor(workspace, (e) => e.type === 'lead.turn')
  run.child.kill('SIGINT')
  assert.equal(await run.exit, 1, run.output())
  assert.match(run.output(), /^agents: .*\blead \(openai\/gpt-6-luna\)(;|$)/m)
  const runDir = runDirOf(workspace)!
  const created = readEvents(runDir)[0]
  assert.equal(created.type === 'run.created' && created.leadModel, 'openai/gpt-6-luna')

  const resumed = sous(['resume'], workspace, sessions)
  await waitFor(workspace, (e) => e.type === 'run.resumed')
  const answer = sous(['answer', 'lead', 'Yes.'], workspace, sessions)
  assert.equal(await answer.exit, 0, answer.output())
  assert.equal(await resumed.exit, 0, resumed.output())
  assert.match(resumed.output(), /^agents: .*\blead \(openai\/gpt-6-luna\)(;|$)/m)
  const delivered = fakeLeadRecords(runDir).filter((r) => r.op === 'deliver' && r.node === 'sub')
  assert.deepEqual(delivered.map((r) => r.op === 'deliver' && r.model), ['openai/gpt-6-luna'])
  assert.equal(fold(readEvents(runDir)).summary, 'all done')
})

test('a run from before the lead model was recorded resumes on the fixed default, not on whatever has a credential now', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const sessions = join(workspace, 'sessions')
  const goal = `Plan.\n${fakeLeadPlan([{ calls: [{ tool: 'escalate', question: 'Go on?' }] }, { calls: [{ tool: 'complete', summary: 'done' }] }])}`
  const run = sous(['run', goal], workspace, sessions)
  await waitFor(workspace, (e) => e.type === 'lead.turn')
  run.child.kill('SIGINT')
  assert.equal(await run.exit, 1, run.output())
  // An older log: run.created without leadModel.
  const runDir = runDirOf(workspace)!
  const lines = readFileSync(join(runDir, 'events.jsonl'), 'utf8').trimEnd().split('\n')
  const { leadModel, ...created } = JSON.parse(lines[0])
  assert.equal(leadModel, 'ollama-cloud/deepseek-v4.1-flash')
  writeFileSync(join(runDir, 'events.jsonl'), [JSON.stringify(created), ...lines.slice(1)].join('\n') + '\n')

  // Resumed when only OpenAI has a credential: the lead stays on the default it started on, and so cannot run.
  process.env.FAKE_LEAD_CREDENTIALS = 'openai'
  const resumed = sous(['resume'], workspace, sessions)
  delete process.env.FAKE_LEAD_CREDENTIALS
  try {
    for (let i = 0; i < 200 && !/^agents: /m.test(resumed.output()); i++) await sleep(50)
    assert.match(resumed.output(), /^agents: .*; not available: lead \(no credential for ollama-cloud\)$/m)
    await waitFor(workspace, (e) => e.type === 'node.failed' && e.node === 'lead')
  } finally {
    resumed.child.kill('SIGINT') // a run that picked a fresh default would wait for an answer instead of failing
    await resumed.exit
  }
  assert.equal(fold(readEvents(runDir)).nodes.get('lead')!.reason, 'agent lead is not available (no credential for ollama-cloud)')
})

test('sous run refuses a graph lead node or a goal when the lead has no credential and no lead-certified harness, before the run exists', async () => {
  const workspace = gitWorkspace('sous-cli-')
  const graph = join(workspace, 'graph.json')
  const brief = `Plan.\n${fakeLeadPlan([{ calls: [{ tool: 'complete', summary: 'planned' }] }])}`
  writeFileSync(graph, JSON.stringify({ goal: 'plan', nodes: [{ id: 'planner', kind: 'lead', brief }] }))
  const refused = async (arg: string) => {
    const error = mock.method(console, 'error', () => {})
    const log = mock.method(console, 'log', () => {})
    // No lead-certified harness on PATH either, or the lead would run there.
    const path = process.env.PATH
    process.env.PATH = fakeBin(['codex', 'pi', 'droid'])
    try {
      const code = await main(['run', arg, '--workspace', workspace], {
        getAdapter: () => { throw new Error('no workers in this run') }, createLeadRunner: fakeLeadRunner, leadCredential: async () => undefined,
      })
      return { code, error: error.mock.calls.map((c) => c.arguments.join(' ')).join('\n') }
    } finally {
      process.env.PATH = path
      error.mock.restore()
      log.mock.restore()
    }
  }
  for (const arg of [graph, brief]) {
    const { code, error } = await refused(arg)
    assert.equal(code, 1)
    assert.match(error, /^sous: node (planner|lead): agent lead is not available \(no lead provider has a credential\): set OLLAMA_API_KEY, ANTHROPIC_API_KEY or OPENAI_API_KEY, or run pi, then \/login, or install claude and log in, or name a lead model \(--agents, or the node's model\)$/)
    assert.equal(runDirOf(workspace), undefined, 'no run was created')
  }
})

test('a lead completing over failed checks does not recommend merging the branch', async () => {
  const workspace = gitWorkspace()
  const lead = fakeLeadPlan([
    { calls: [{ tool: 'spawn', children: [
      { id: 'w', kind: 'work', brief: fakePlan([{ write: { 'file.txt': 'draft' }, result: { status: 'done', summary: 'draft' } }]) },
      { id: 'check', kind: 'check', command: 'false', needs: ['w'] },
    ] }] },
    {},
    { calls: [{ tool: 'complete', summary: 'draft only' }] },
  ])
  const run = sous(['run', lead], workspace, join(workspace, 'sessions'))
  await run.exitWithin()
  assert.match(run.output(), /completed with failed checks/)
  assert.match(run.output(), /next: sous diff/)
  assert.doesNotMatch(run.output(), /git merge sous\//)
})
