// A run's status (RunStatus, src/contracts/status.ts) from the fold of its log, its lock, its running turns' output files
// and its unapplied command files; the waiting of `sous wait` on it; and the parts `sous run` prints at its end (where
// the results are, the usage, the budget, the next steps). Only reads the run's files: the supervisor stays the only
// writer.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Event, RunStatus, RunWait, StatusAsk, StatusNode, WaitReason } from '../contracts/index.ts'
import { ancestors, budgetResume, completedText, fold, liveStatus, logChanges, overBudget, pendingQuestions, readEvents } from '../run/index.ts'
import type { NodeState, RunState } from '../run/index.ts'
import { logView, runTokens } from '../trace/index.ts'
import { branchExists, commitsNotIn } from '../workspace/index.ts'

/** The results of the run: its branch, or its output folder once it exists. */
export function resultOf(state: RunState, runDir: string): RunStatus['result'] {
  if (state.mode === 'folder') return existsSync(join(runDir, 'output')) ? { folder: join(runDir, 'output') } : undefined
  if (!state.integration) return undefined
  const { branch } = state.integration
  return branchExists(state.workspace, branch) ? { branch } : { branch, deleted: true }
}

/** The run's tokens and the cost its harnesses reported, from the log alone, as the UI totals them, with the run's budget
 * (`maxCost`); nothing when no turn recorded usage and the run has no budget. */
export function runUsage(runDir: string, maxCost?: number, events?: Event[]): RunStatus['usage'] {
  const t = runTokens(logView(runDir, events))
  if (t.costUsd === undefined && !t.unpriced && maxCost === undefined) return undefined
  return maxCost === undefined ? t : { ...t, maxCostUsd: maxCost }
}

/** A run that stopped at its budget: the cost reported and the budget, while it is not over. */
export function budgetOf(state: RunState): RunStatus['budget'] {
  if (state.status !== 'running' || !(state.budgetReached || overBudget(state))) return undefined
  return { spentUsd: state.spent.costUsd, maxCostUsd: state.maxCost! }
}

/** For a finished git-mode run, the one line naming what the person may do next: look at the result, merge it, clean
 * up; each only while it still applies. `r` names the run in the commands (`runRef` in src/cli/lookup.ts). */
export function nextSteps(state: RunState, runDir: string, r: string, events?: Event[]): string | undefined {
  if (state.mode === 'folder' || state.status === 'running' || !state.integration) return undefined
  const { branch } = state.integration
  const exists = branchExists(state.workspace, branch)
  const merged = exists && commitsNotIn(state.workspace, branch, ['HEAD']) === 0
  const leftovers = (events ?? readEvents(runDir)).some((e) => (e.type === 'integration.created' || e.type === 'worktree.created') && existsSync(e.path))
  const steps = [
    ...(exists ? [`sous diff${r}`] : []),
    ...(exists && !merged && state.status === 'completed' && !hasFailedChecks(state) ? [`git merge ${branch}`] : []),
    ...(merged ? [`sous clean --branches${r}`] : leftovers ? [`sous clean${r}`] : []),
  ]
  return steps.length ? `next: ${steps.join(', then ')}` : undefined
}

/** Run `id`'s status now, from its log, its lock, its turns' output files and its waiting command files. `r` names the
 * run in the commands it gives (`runRef` in src/cli/lookup.ts: the id when the workspace has several runs). */
export function runStatus(id: string, runDir: string, r: string): RunStatus {
  return describe(id, runDir, r, snapshot(runDir, r))
}

function hasFailedChecks(state: RunState): boolean {
  return [...state.nodes.values()].some((n) => !n.spec.parent && !n.spec.standing && n.failedChecks?.length)
}

/** The facts that can wake a waiter. Leave Git, usage, output stats and the tree for the snapshot we return. */
function snapshot(runDir: string, r: string) {
  // The supervisor logs the effect before unlinking the file. If it disappears during this scan,
  // the subsequent log read includes the effect. Filter files that were still present after being logged.
  const pending = personCommands(runDir)
  const events = readEvents(runDir)
  const state = fold(events)
  const live = liveStatus(runDir, state)
  const applied = new Set(events.flatMap((e) => ('command' in e && typeof e.command === 'string' ? [e.command] : [])))
  const sent = pending.filter((c) => !applied.has(c.file))
  const waiting = pendingQuestions(state).map((q): StatusAsk => {
    const { kind } = q
    const commands: StatusAsk['commands'] = kind === 'gate' ? { approve: `sous approve ${q.from}${r}`, reject: `sous cancel ${q.from}${r}` }
      : kind === 'split' ? { approve: `sous approve ${q.from}${r}`, answer: `sous answer ${q.from} "<changes>"${r}` }
      : { answer: `sous answer ${q.from} "<answer>"${r}` }
    const ask: StatusAsk = { kind, node: q.from, text: q.body, seq: q.seq, commands }
    const answered = sent.some((c) => c.node === q.from || (c.type === 'cancel' && ancestors(state, q.from).some((a) => a.spec.id === c.node)))
    if (answered) ask.sent = true
    return ask
  })
  return { events, state, live, waiting }
}

function describe(id: string, runDir: string, r: string, data: ReturnType<typeof snapshot>): RunStatus {
  const { events, state, live, waiting } = data
  const now = Date.now()
  const at = new Date(now).toISOString()
  const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000))
  const startedAt = new Map(events.flatMap((e) => (e.type === 'turn.started' ? [[`${e.node} ${e.turn}`, e.at]] : [])))
  const children = new Map<string | undefined, NodeState[]>()
  for (const n of state.nodes.values()) {
    const siblings = children.get(n.spec.parent)
    if (siblings) siblings.push(n)
    else children.set(n.spec.parent, [n])
  }
  const nodes: StatusNode[] = []
  const add = (n: NodeState) => {
    const last = n.turns.at(-1)
    const node: StatusNode = { id: n.spec.id, kind: n.spec.kind, status: n.status, turns: n.turns.length }
    if (n.spec.parent !== undefined) node.parent = n.spec.parent
    if (n.spec.standing) node.standing = true
    const agent = n.turns.findLast((t) => t.agent)?.agent ?? n.spec.agent
    if (agent !== undefined) node.agent = agent
    const summary = summaryOf(n)
    if (summary !== undefined) node.summary = summary
    if (n.failedChecks?.length) node.failedChecks = n.failedChecks
    // A running turn's age and the age of its last output (its output file's last change), so a hung turn shows.
    if (live === 'running' && last && !last.ended) {
      const started = startedAt.get(`${n.spec.id} ${last.number}`)!
      node.turn = { number: last.number, startedAt: started, ageSeconds: seconds(now - Date.parse(started)) }
      try {
        const out = statSync(resolve(runDir, last.outFile))
        if (out.size) Object.assign(node.turn, { lastOutputAt: out.mtime.toISOString(), lastOutputAgeSeconds: seconds(now - out.mtimeMs) })
      } catch {}
    }
    nodes.push(node)
    for (const c of children.get(n.spec.id) ?? []) add(c)
  }
  for (const n of children.get(undefined) ?? []) add(n)

  const refused = events.flatMap((e) => (e.type === 'command.refused' ? [{ at: e.at, reason: e.reason }] : [])).slice(-3)
  const result = resultOf(state, runDir)
  const usage = runUsage(runDir, state.maxCost, events)
  const budget = budgetOf(state)
  const next = nextSteps(state, runDir, r, events)
  return {
    id, seq: events.length, state: live, goal: state.goal, mode: state.mode,
    ...(state.summary !== undefined ? { summary: state.summary } : {}),
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
    ...(result ? { result } : {}),
    ...(usage ? { usage } : {}),
    ...(budget ? { budget } : {}),
    nodes, waiting, refused,
    ...(live === 'stopped' ? { resume: budget ? budgetResume(id) : `sous resume ${id}` } : {}),
    ...(next ? { next } : {}),
    at,
  }
}

/** Answers, approvals and cancels currently in the run's `commands/` directory. */
function personCommands(runDir: string): { file: string; type: string; node: string }[] {
  const dir = join(runDir, 'commands')
  let files: string[]
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch {
    return []
  }
  return files.flatMap((f) => {
    try {
      const cmd = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      return ['answer', 'approve', 'cancel'].includes(cmd?.type) && typeof cmd.node === 'string' ? [{ file: f, type: cmd.type, node: cmd.node }] : []
    } catch {
      // Removed by the supervisor since it was listed.
      return []
    }
  })
}

function summaryOf(n: NodeState): string | undefined {
  return n.reason ?? (n.failedChecks?.length ? completedText(n) : undefined) ?? n.turns.findLast((t) => t.result)?.result?.summary ?? n.summary ??
    (n.checks.length ? n.checks[n.checks.length - 1].output.trimEnd().split('\n').at(-1) : undefined)
}

/** Resolve actionable states before progress. Confirm a missing supervisor after the short gap between
 * creating a run and acquiring its supervisor lock. A file notification cannot shorten that grace period. */
export async function waitRun(id: string, runDir: string, r: string, timeoutMs = Infinity, after?: number): Promise<RunWait> {
  const deadline = Date.now() + timeoutMs
  const changes = logChanges(runDir)
  let confirming = false
  try {
    for (;;) {
      const data = snapshot(runDir, r)
      const { state, live, waiting, events } = data
      if (after !== undefined && after > events.length) throw new Error(`--after ${after} is ahead of run ${id} (event ${events.length})`)
      let reason: WaitReason | undefined
      if (live === 'completed') reason = hasFailedChecks(state) ? 'failed' : 'completed'
      else if (live === 'failed') reason = 'failed'
      else if (live === 'stopped') {
        if (!confirming) {
          confirming = true
          await sleep(500)
          continue
        }
        reason = 'stopped'
      } else if (waiting.some((a) => !a.sent)) reason = 'waiting'
      else if (after !== undefined && events.length > after) reason = 'changed'
      else if (Date.now() >= deadline) reason = 'timeout'
      if (reason) return { ...describe(id, runDir, r, data), wait: reason }
      confirming = false
      await changes.wait(Math.min(1000, deadline - Date.now()))
    }
  } finally {
    changes.close()
  }
}
