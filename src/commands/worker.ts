// What a worker says to others while it works, and what it reads from them: `send` to a sibling or its lead, and
// `receive` of the messages waiting for it, through `sous send`/`sous receive` or sous's MCP server. Both check here
// and hand the supervisor a command file; the supervisor checks it again when it applies it, and stays the only writer
// of the log.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Command } from '../contracts/index.ts'
import { fold, isFinal, logChanges, readEvents, writeCommand } from '../run/index.ts'
import type { InboxMessage, RunState } from '../run/index.ts'

/** Messages a worker may send over the whole run. */
export const MAX_SENDS = 5

/** Who worker `from` may message: its lead (absent for a top-level node) and its siblings that take messages. */
export function sendTargets(state: RunState, from: string): { lead?: string; siblings: string[] } {
  const parent = state.nodes.get(from)?.spec.parent
  const siblings = [...state.nodes.values()].filter((n) => n.spec.parent === parent && n.spec.id !== from && !n.spec.standing &&
    (n.spec.kind === 'work' || n.spec.kind === 'lead') && !isFinal(n) && n.status !== 'merging').map((n) => n.spec.id)
  return { lead: parent, siblings }
}

/** Why worker `from` may not send `body` to `to` now, if it may not. */
export function sendRefusal(state: RunState, from: string, to: string, body: unknown): string | undefined {
  const sender = state.nodes.get(from)
  if (!sender || sender.spec.kind !== 'work' || sender.spec.standing) return `${from} is not a worker of the tree, so it cannot send`
  if (isFinal(sender)) return `${from} is already ${sender.status}`
  if (typeof body !== 'string' || !body.trim()) return 'the message must be non-empty text'
  const sent = state.sent.get(from) ?? 0
  if (sent >= MAX_SENDS) return `${from} already sent the ${MAX_SENDS} messages a worker may send`
  const target = state.nodes.get(to)
  const lead = sender.spec.parent
  if (to === from) return 'you cannot send to yourself'
  if (to !== lead && (!target || target.spec.parent !== lead || target.spec.standing)) {
    return `${to} is not your lead or a sibling; you may send to ${[lead, ...sendTargets(state, from).siblings].filter(Boolean).join(', ') || 'nobody'}`
  }
  if (isFinal(target)) return `${to} is already ${target!.status}`
  if (target!.spec.kind === 'check' || target!.spec.kind === 'gate') return `${to} is a ${target!.spec.kind} and takes no messages`
  if (target!.status === 'merging') return `${to} is done and waits to merge; tell your lead if its work must change`
  return undefined
}

/** How long `receive` may wait for a message. */
export const MAX_WAIT_SECONDS = 60

/** The harness may start just before turn.started is recorded. Only the next turn can be in that gap. */
function turnRefusal(state: RunState, node: string, turn: number): string | undefined {
  const n = state.nodes.get(node)
  if (!n || n.spec.kind !== 'work' || n.spec.standing) return `${node} is not a worker of the tree`
  if (isFinal(n)) return `${node} is already ${n.status}`
  const current = n.turns.at(-1)
  if (state.status !== 'running' || n.status === 'merging') return `${node} has no running turn`
  if (Number.isSafeInteger(turn) && turn === (current?.number ?? 0) + 1 && (!current || current.ended)) return undefined
  if (current?.number === turn && !current.ended && !current.interrupted) return undefined
  return `turn ${turn} of ${node} is over or invalid`
}

/** Pending read cursors. Check each against the actual inbox after reading the log. */
function pendingReceives(runDir: string, node: string, turn: number): Set<number> {
  const cursors = new Set<number>()
  let files: string[] = []
  try {
    files = readdirSync(join(runDir, 'commands')).filter((f) => f.endsWith('.json'))
  } catch {}
  for (const f of files) {
    try {
      // Written by writeCommand, though any file there is read: the checks stay.
      const cmd: Command | null = JSON.parse(readFileSync(join(runDir, 'commands', f), 'utf8'))
      if (cmd?.type === 'receive' && cmd.node === node && cmd.turn === turn && Number.isSafeInteger(cmd.upTo)) cursors.add(cmd.upTo)
    } catch {} // applied and removed meanwhile: the log has it
  }
  return cursors
}

/** `sous receive` and the MCP tool: the messages waiting for worker `node` in its turn `turn`, waiting up to
 * `waitSeconds` for one. They are taken: the supervisor records them read, so they are not delivered again once the
 * turn ends with a result (a turn cut short gets them again). */
export async function workerReceive(runDir: string, node: string, turn: number, waitSeconds = 0, signal?: AbortSignal): Promise<{ ok: boolean; text: string }> {
  if (!(waitSeconds >= 0 && waitSeconds <= MAX_WAIT_SECONDS)) return { ok: false, text: `receive waits from 0 to ${MAX_WAIT_SECONDS} seconds` }
  const deadline = Date.now() + waitSeconds * 1000
  const changes = waitSeconds ? logChanges(runDir, signal) : undefined
  try {
    for (;;) {
      signal?.throwIfAborted()
      // Pending commands first: one applied in between is then in the log. Everything from here to the command written
      // runs without yielding, so receives in one process never hand out the same message.
      const pending = pendingReceives(runDir, node, turn)
      const state = fold(readEvents(runDir))
      const why = turnRefusal(state, node, turn)
      if (why) return { ok: false, text: `cannot receive: ${why}` }
      const n = state.nodes.get(node)!
      let taken = n.read?.turn === turn ? n.read.upTo : 0
      for (const m of n.inbox) if (pending.has(m.seq)) taken = Math.max(taken, m.seq)
      // Until its turn is recorded, what waits goes into that turn's prompt.
      const waiting: InboxMessage[] = (n.turns.at(-1)?.number ?? 0) < turn ? [] : n.inbox.filter((m) => m.seq > taken)
      if (waiting.length) {
        writeCommand(runDir, { type: 'receive', node, turn, upTo: Math.max(...waiting.map((m) => m.seq)) })
        return { ok: true, text: waiting.map((m) => `Message from ${m.from}:\n${m.body}`).join('\n\n') }
      }
      const left = deadline - Date.now()
      if (!changes || left <= 0) return { ok: true, text: 'No messages.' }
      await changes.wait(Math.min(left, 1000))
    }
  } finally {
    changes?.close()
  }
}

/** `sous send` and the MCP tool: check the message against the run's current state and hand it to the supervisor. */
export function workerSend(runDir: string, from: string, turn: number, to: string, body: string): { ok: boolean; text: string } {
  const state = fold(readEvents(runDir))
  const why = sendRefusal(state, from, to, body) ?? turnRefusal(state, from, turn)
  if (why) return { ok: false, text: `not sent: ${why}` }
  writeCommand(runDir, { type: 'send', from, turn, to, text: body })
  return { ok: true, text: `queued for ${to}. Workers can receive during a turn. No reply is guaranteed.` }
}
