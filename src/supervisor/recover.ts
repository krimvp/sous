// `sous resume`, in two steps around the main loop's budget check: close the turns a stopped supervisor left open
// (closeOpenTurns); then have the merge queue drop the merges of nodes cancelled while they merged, send the workers'
// questions not yet sent, resume the lead runner and hand it again every delivery it did not answer (recover).
import { readFileSync } from 'node:fs'
import type { HarnessName, NodeSpec, ParsedTurn, WorkerAdapter } from '../contracts/index.ts'
import type { Unavailable } from '../definitions/index.ts'
import { callKey, fold, isFinal } from '../run/index.ts'
import type { EventLog, TurnState } from '../run/index.ts'
import type { Leads } from './leads.ts'
import { dropCutMerges } from './merge.ts'
import type { Results } from './results.ts'
import { agentOf, ask, turnAlive } from './turns.ts'
import type { Turns } from './turns.ts'

/** Close a turn the last supervisor left without `turn.ended`: record its result (a lead's turn: its lead result) if its
 * output has one; stop its group if it still runs. A node left without a result is then resumed by `runWork`, a lead on
 * a CLI harness by `driveLead`. */
const closeTurn = async (log: EventLog, getAdapter: (name: HarnessName) => WorkerAdapter, turns: Turns, spec: NodeSpec, t: TurnState) => {
  const adapter = getAdapter(t.harness!) // every turn records the harness it ran on
  const read = () => {
    try {
      return adapter.parse(readFileSync(t.outFile, 'utf8'))
    } catch {
      return undefined
    }
  }
  // A lead's turn (a lead on a CLI harness) ends with a lead result, any other turn with a worker's.
  const leadTurn = spec.kind === 'lead'
  const outcome = (p: ParsedTurn | undefined) => (leadTurn ? { lead: p?.lead } : { result: p?.result })
  let parsed = read()
  if (turnAlive(t)) {
    if (!outcome(parsed).result && !outcome(parsed).lead) log.append({ type: 'turn.interrupted', node: spec.id, turn: t.number, reason: 'still running when the run was resumed', signal: 'SIGTERM' })
    await turns.terminate(t.pid)
    parsed = read()
  }
  if (parsed?.sessionId && !t.sessionId) log.append({ type: 'turn.session', node: spec.id, turn: t.number, sessionId: parsed.sessionId })
  const { result, lead } = outcome(parsed)
  const error = !parsed?.ended ? 'the supervisor stopped during this turn' : result || lead ? undefined : 'no parsable structured result'
  log.append({ type: 'turn.ended', node: spec.id, turn: t.number, exitCode: null, signal: null, result, ...(lead ? { lead } : {}), usage: parsed?.usage, error })
}

/** Close every turn the last supervisor left open. Its turns' groups that still run are stopped through `turns`. */
export const closeOpenTurns = async (log: EventLog, getAdapter: (name: HarnessName) => WorkerAdapter, turns: Turns) => {
  for (const n of fold(log.events).nodes.values()) {
    for (const t of n.turns) if (!t.ended) await closeTurn(log, getAdapter, turns, n.spec, t)
  }
}

export const recover = async (log: EventLog, unavailable: Unavailable, results: Results, leads: Leads) => {
  const { runner, send } = leads
  const state = fold(log.events)
  dropCutMerges(log, results)
  for (const n of state.nodes.values()) {
    // A worker's question recorded as its result but not yet sent to its parent.
    const last = n.turns.at(-1)
    if (isFinal(n) || n.spec.standing || !last?.result || last.result.status === 'done') continue
    const end = log.events.findLastIndex((e) => e.type === 'turn.ended' && e.node === n.spec.id && e.turn === last.number)
    if (!log.events.slice(end).some((e) => e.type === 'message' && e.from === n.spec.id)) ask(log, n.spec, last.result)
  }
  if (!runner) return
  await runner.resume()
  const answered = new Set(log.events.flatMap((e) => (e.type === 'lead.turn' ? [callKey(e.node, e.requestId)] : [])))
  for (const e of [...log.events]) {
    if (e.type !== 'lead.delivered' || answered.has(callKey(e.node, e.requestId))) continue
    const lead = state.nodes.get(e.node)
    const agent = lead && !isFinal(lead) ? agentOf(state, lead, unavailable) : undefined
    // A lead whose agent is no longer available is failed by routeLead.
    if (agent !== undefined && typeof agent !== 'string') send(lead!, agent, e.requestId, e.text, e.mode)
  }
}
