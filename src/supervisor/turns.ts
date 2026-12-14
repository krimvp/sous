// The turns of nodes: one worker turn (run), or one turn of a lead on a CLI harness: start or resume its harness,
// record its start, session, stall and end, and stop its group once it is done; the session a node's next turn resumes
// (resumable). Owns the table of running turns. Also the agent a node's turn runs on (agentOf), whether a turn an
// earlier supervisor started still runs (turnAlive), a worker's question (ask), and the Exited record of a turn that
// exited on its own without its end-of-turn marker.
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PERSON } from '../contracts/index.ts'
import type { HarnessName, LeadResult, LeadTurnSpec, NodeSpec, ParsedTurn, TurnResult, TurnSpec, WorkerAdapter, WorkerRetry } from '../contracts/index.ts'
import { agentFor } from '../definitions/index.ts'
import type { Agent, Unavailable } from '../definitions/index.ts'
import { fold, procStartTime } from '../run/index.ts'
import type { EventLog, InboxMessage, NodeState, RunState, TurnState } from '../run/index.ts'
import { createGroups, groupExists } from './groups.ts'

const OUTPUT_TAIL = 4096
/** How much of a failed turn's stderr goes into its error: the last non-empty lines, at most this many characters. */
const STDERR_LINES = 5
const STDERR_CHARS = 600

/** A turn that exited non-zero, on its own, without its end-of-turn marker: its exit code and the end of its stderr.
 * `quiet`: it produced no output (no message or tool call), so resuming it would fail the same way. */
export interface Exited {
  code: number
  stderr: string
  quiet: boolean
}

/** Times a supervisor stop may cut a node's turn short before the node fails. */
export const MAX_RECOVERIES = 3

export const exitedText = (turn: number, e: Exited) => `turn ${turn} exited ${e.code} with no output; ${e.stderr}`

/** The agent of a node, or why it has none: a work node keeps the agent of its earlier turns. */
export const agentOf = (state: RunState, node: NodeState, unavailable: Unavailable): Agent | string => {
  try {
    return agentFor(state.agents, { ...node.spec, agent: node.spec.agent ?? node.turns.findLast((t) => t.agent)?.agent }, unavailable)
  } catch (err) {
    return (err as Error).message
  }
}

/** Whether a turn's process group, started by an earlier supervisor, still runs. A pid whose start time differs was
 * reused by another process; a turn recorded without a start time is never signalled. */
export function turnAlive(t: TurnState): boolean {
  if (t.startTime === undefined) return false
  const now = procStartTime(t.pid)
  if (now !== undefined) return now === t.startTime
  return groupExists(t.pid) // the leader is gone: its pid is not reused while members of its group remain
}

/** The last non-empty lines of a turn's stderr file (only its last OUTPUT_TAIL bytes are read), or '' without any. */
export function stderrTail(file: string): string {
  let text = ''
  try {
    const fd = openSync(file, 'r')
    try {
      const size = fstatSync(fd).size
      const buf = Buffer.alloc(Math.min(size, OUTPUT_TAIL))
      readSync(fd, buf, 0, buf.length, size - buf.length)
      text = buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {}
  const tail = text.split('\n').map((line) => line.trim()).filter(Boolean).slice(-STDERR_LINES).join('\n')
  return tail.length > STDERR_CHARS ? `…${tail.slice(-STDERR_CHARS)}` : tail
}

export type Turns = ReturnType<typeof createTurns>

/** `signal`: the run is stopping; a stalled turn is no longer reported. */
export function createTurns(log: EventLog, getAdapter: (name: HarnessName) => WorkerAdapter, runDir: string, graceMs: number, stallMs: number, signal: AbortSignal) {
  // Running turns by the pid of their group, so a stop can reach them.
  const { live, terminations, terminate } = createGroups<{ node: string; turn: number }>(graceMs)

  /** Whether turn `t` shows that its harness had a conversation: it recorded a result, or its output holds a trace item
   * other than the harness's own error report (a system message). A harness given its session ID up front (Claude, Pi)
   * and stopped in its first moments has none to resume: Claude refuses the ID, Pi would open an empty session under it. */
  const established = (t: TurnState): boolean => {
    if (t.result || t.lead) return true
    try {
      return getAdapter(t.harness!).parse(readFileSync(t.outFile, 'utf8')).items.some((i) => i.kind !== 'message' || i.role !== 'system')
    } catch {
      return false
    }
  }

  /** The session the next turn of a node with `turns` resumes: that of its last established turn. None when no turn was
   * established: the node starts again, in a new session, as if it never had one. `unseen`: the messages taken by the turns
   * after it, which its session never saw (a worker's or standing node's; a lead's deliveries stay unanswered instead).
   * `unknown`: the last established turn named no session, so what it did cannot be continued. */
  const resumable = (turns: TurnState[]): { sessionId?: string; unseen: InboxMessage[]; unknown: boolean } => {
    const i = turns.findLastIndex((t) => established(t))
    const sessionId = i < 0 ? undefined : turns[i]!.sessionId
    return { sessionId, unseen: turns.slice(i + 1).flatMap((t) => t.took ?? []), unknown: i >= 0 && !sessionId }
  }

  /** `lead`: the turn is a lead's (a lead on a CLI harness), read only and ending with a lead result. */
  const run = async (spec: NodeSpec, agent: Agent, turn: number, prompt: string, cwd: string, sessionId?: string,
    options: { recovery?: boolean; lead?: LeadTurnSpec; retry?: WorkerRetry } = {}) => {
    const { lead, recovery, retry } = options
    const adapter = getAdapter(agent.runs as HarnessName)
    if (lead && !adapter.lead) throw new Error(`${adapter.name} has no lead mode`)
    const dir = join(runDir, 'nodes', spec.id)
    mkdirSync(dir, { recursive: true })
    const turnSpec: TurnSpec = {
      nodeId: spec.id, turn, cwd, prompt,
      outFile: join(dir, `turn-${turn}.jsonl`), errFile: join(dir, `turn-${turn}.err`),
      model: agent.model, sessionId,
      // A worker of the tree may message others while it works (`sous send`, or sous's MCP tool); a lead acts only
      // through its result.
      ...(lead ? { lead } : spec.standing ? {} : { env: { SOUS_RUN_DIR: resolve(runDir), SOUS_NODE: spec.id, SOUS_TURN: String(turn) } }),
    }
    const mode = sessionId ? 'resume' : 'start'
    const running = sessionId ? adapter.resume({ ...turnSpec, sessionId }) : adapter.start(turnSpec)
    const { pid } = running
    log.append({
      type: 'turn.started', node: spec.id, turn, mode, harness: adapter.name, agent: agent.name, ...(agent.model !== undefined ? { model: agent.model } : {}),
      pid, startTime: procStartTime(pid),
      outFile: turnSpec.outFile, errFile: turnSpec.errFile, prompt, ...(recovery ? { recovery } : {}), ...(retry ? { retry } : {}),
    })
    live.set(pid, { node: spec.id, turn })
    let ended = false
    let session: string | undefined
    const recordSession = (id: string) => {
      if (ended || session === id) return
      session = id
      log.append({ type: 'turn.session', node: spec.id, turn, sessionId: id })
    }
    running.sessionId.then(recordSession, () => {})

    // A harness may keep running after its end-of-turn marker (spike: Claude with a background
    // command). Watch the output and stop the group once the turn has ended and the grace is over.
    // Output that stops growing for stallMs is reported once (`turn.stalled`); the turn keeps running.
    let size = 0
    let grewAt = Date.now()
    let stalled = false
    let grace: NodeJS.Timeout | undefined
    const watch = setInterval(() => {
      try {
        const now = statSync(turnSpec.outFile).size
        if (now === size) {
          if (!stalled && !ended && !signal.aborted && Date.now() - grewAt >= stallMs) {
            stalled = true
            log.append({ type: 'turn.stalled', node: spec.id, turn, since: new Date(grewAt).toISOString() })
          }
          return
        }
        size = now
        grewAt = Date.now()
        if (adapter.parse(readFileSync(turnSpec.outFile, 'utf8')).ended) {
          clearInterval(watch)
          grace = setTimeout(() => void terminate(pid), graceMs)
        }
      } catch {}
    }, Math.min(1000, graceMs, stallMs))

    const exit = await running.exit
    ended = true
    clearInterval(watch)
    clearTimeout(grace)
    live.delete(pid)
    await terminate(pid) // the leader is gone; stop anything it left running in its group

    let result: TurnResult | undefined
    let leadResult: LeadResult | undefined
    let error: string | undefined
    let usage
    let parsed: ParsedTurn | undefined
    try {
      parsed = adapter.parse(readFileSync(turnSpec.outFile, 'utf8'))
      if (parsed.sessionId && !session) {
        session = parsed.sessionId
        log.append({ type: 'turn.session', node: spec.id, turn, sessionId: session })
      }
      // A lead turn ends with a lead result, any other turn with a worker's.
      if (lead) leadResult = parsed.lead
      else result = parsed.result
      usage = parsed.usage
      if (!parsed.ended) error = 'no end-of-turn marker in the output'
      else if (!result && !leadResult) error = lead ? 'no parsable lead result' : 'no parsable structured result'
    } catch (err) {
      error = `cannot read turn output: ${(err as Error).message}`
    }
    // A harness that exits non-zero before its end-of-turn marker, on its own, says why on stderr (a logged-out CLI, a
    // refused option); with no output at all, another turn would fail the same way.
    let exited: Exited | undefined
    const interrupted = fold(log.events).nodes.get(spec.id)!.turns.find((t) => t.number === turn)?.interrupted
    if (!parsed?.ended && exit.code && !interrupted) {
      const tail = stderrTail(turnSpec.errFile)
      const stderr = tail ? `stderr: ${tail} (${turnSpec.errFile})` : `nothing on stderr (${turnSpec.errFile})`
      exited = { code: exit.code, stderr, quiet: !parsed?.items.length }
      error = `${error}; ${stderr}`
    }
    log.append({ type: 'turn.ended', node: spec.id, turn, exitCode: exit.code, signal: exit.signal, result, ...(leadResult ? { lead: leadResult } : {}), usage, error })
    return { result, lead: leadResult, sessionId: session, exited }
  }

  return { live, terminations, terminate, run, resumable }
}

/** A worker's question (its `needs_input` or `blocked` result) goes to its parent. */
export const ask = (log: EventLog, spec: NodeSpec, result: TurnResult) =>
  log.append({ type: 'message', from: spec.id, to: spec.parent ?? PERSON, body: result.question ?? result.summary, mode: 'queue' })
