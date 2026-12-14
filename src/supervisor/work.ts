// The life of a work node (runWork): its turns in the place it is given, messages, result reminders, recoveries, and
// its acceptance check with fix rounds, until its done is accepted.
import { MAX_SENDS, MAX_WAIT_SECONDS, sendTargets } from '../commands/index.ts'
import type { NodeSpec, TurnResult, WorkerRetry } from '../contracts/index.ts'
import { composeBrief, fixPrompt, inboxPrompt, recoveryPrompt, resultReminder } from '../prompts/index.ts'
import type { Unavailable } from '../definitions/index.ts'
import { fold, isFinal } from '../run/index.ts'
import type { CheckState, EventLog, InboxMessage } from '../run/index.ts'
import type { Checks } from './checks.ts'
import { readCommands } from './commands.ts'
import { notesFor } from './policy.ts'
import { agentOf, ask, exitedText, MAX_RECOVERIES } from './turns.ts'
import type { Exited, Turns } from './turns.ts'

const MAX_FIX_ROUNDS = 2

/** Where a work node works: its worktree on its branch (git mode), or its own folder with the folders it links (folder
 * mode, no branch). */
export interface Place {
  cwd: string
  branch?: string
  folders?: { workspace: string; output: string }
}

/** What a work node's life uses: the log, the command files its worker writes, whether the run is stopping, what is
 * unavailable to run its agent, and the turns and checks that run its worker and its acceptance command. */
export interface WorkDeps {
  log: EventLog
  commandsDir: string
  signal: AbortSignal
  unavailable: Unavailable
  turns: Turns
  checks: Checks
}

/** Turns of a work node in `place` until its `done` is accepted (returns its summary), it fails, or it waits for a message.
 * Messages that arrive meanwhile are delivered by resuming the session; a `done` counts only with an empty inbox.
 * A node still `running` after a restart continues from its last turn: a `done` is checked, and a turn
 * without a result is resumed with a recovery note. Every turn resumes the node's established session (`resumable`);
 * without one the node starts again from its brief, with every message it was given. */
export const runWork = async (deps: WorkDeps, spec: NodeSpec, place: Place) => {
  const { log, commandsDir, signal, unavailable, turns, checks } = deps
  const { cwd, branch, folders } = place
  const nodeNow = (id: string) => fold(log.events).nodes.get(id)!
  const fail = (node: string, reason: string) => void log.append({ type: 'node.failed', node, reason })
  const state = fold(log.events)
  const node = state.nodes.get(spec.id)!
  // A recorded result settles without the agent; only a new turn needs it to be available.
  const agent = agentOf(state, node, unavailable)
  const instructions = typeof agent === 'string' ? undefined : agent.instructions
  const contacts = spec.standing ? undefined : { ...sendTargets(state, spec.id), max: MAX_SENDS, maxWait: MAX_WAIT_SECONDS }
  const brief = (messages: InboxMessage[]) => composeBrief(state.goal, spec, cwd, notesFor(state, spec.id), messages, instructions, contacts, folders, branch)
  // The next turn's prompt in the session it resumes, given the messages that session has not seen.
  let prompt: (messages: InboxMessage[]) => string = node.turns.length ? inboxPrompt : brief
  let recovery = false
  let recorded: { result?: TurnResult; check?: CheckState } | undefined
  const last = node.turns.at(-1)
  if (node.status === 'running' && last) {
    // A normal exit without a result must still spend a reminder (or fail) if we stopped before settling it.
    if (last.result || (!last.interrupted && last.exitCode != null)) recorded = { result: last.result, check: last.check }
    else {
      const recoveries = node.turns.filter((t) => t.recovery).length
      if (recoveries >= MAX_RECOVERIES) return fail(spec.id, `a supervisor stop cut its turn short after ${MAX_RECOVERIES} recoveries`)
      recovery = true
      prompt = recoveryPrompt
    }
  }
  // Count actual retry starts from the log: an incoming message can displace a fix before it starts.
  const retries = (kind: WorkerRetry) => nodeNow(spec.id).turns.filter((t) => t.retry === kind).length
  let retry: WorkerRetry | undefined
  for (;;) {
    const turn = nodeNow(spec.id).turns.length + (recorded ? 0 : 1)
    let t: { result?: TurnResult; check?: CheckState; exited?: Exited }
    if (recorded) t = recorded
    else if (typeof agent === 'string') return fail(spec.id, agent)
    else {
      const now = nodeNow(spec.id)
      const { sessionId, unseen } = turns.resumable(now.turns)
      const messages = [...unseen, ...now.inbox]
      t = await turns.run(spec, agent, turn, sessionId ? prompt(messages) : brief(messages), cwd, sessionId, { recovery, retry })
      retry = undefined
    }
    // Messages the worker read during the turn must not resume it: take its last commands before looking at its inbox.
    if (!signal.aborted) readCommands(log, commandsDir)
    recorded = undefined
    recovery = false
    if (signal.aborted || isFinal(nodeNow(spec.id))) return
    if (t.exited?.quiet) return fail(spec.id, exitedText(turn, t.exited))
    if (t.result && t.result.status !== 'done') ask(log, spec, t.result)
    let inbox = nodeNow(spec.id).inbox
    if (inbox.length || t.result?.status !== 'done') {
      if (turns.resumable(nodeNow(spec.id).turns).unknown) return fail(spec.id, `turn ${turn} cannot be resumed: the session is unknown`)
      if (inbox.length) {
        prompt = inboxPrompt
        continue
      }
    }
    if (!t.result) {
      if (retries('reminder')) return fail(spec.id, `turn ${turn} ended without a structured result${t.exited ? `; ${t.exited.stderr}` : ''}`)
      retry = 'reminder'
      // Messages a turn without output took come again instead, with the result asked for.
      prompt = (messages) => (messages.length ? inboxPrompt(messages) : resultReminder())
      continue
    }
    if (t.result.status !== 'done') return // waits for a message to resume it
    if (spec.command) {
      const c = t.check ?? await checks.run(spec.id, spec.command, cwd)
      if (signal.aborted || isFinal(nodeNow(spec.id))) return
      // Messages that arrived during the check come first (an urgent one stopped the check); no fix round is spent.
      inbox = nodeNow(spec.id).inbox
      if (inbox.length) {
        prompt = inboxPrompt
        continue
      }
      if (c.exitCode !== 0) {
        if (retries('fix') >= MAX_FIX_ROUNDS) {
          return fail(spec.id, `acceptance check still fails after ${MAX_FIX_ROUNDS} fix rounds (exit ${c.exitCode})`)
        }
        retry = 'fix'
        prompt = () => fixPrompt(spec.command!, c.exitCode, c.output)
        continue
      }
    }
    return t.result.summary
  }
}
