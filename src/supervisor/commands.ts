// Command files in `<runDir>/commands/`: reading them and applying each once. The person's `sous answer`, `sous approve`
// and `sous cancel`, and a worker's `sous send` and `sous receive`, each checked again against the run as it is now.
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { commandRefusal, sendRefusal } from '../commands/index.ts'
import { PERSON } from '../contracts/index.ts'
import type { Command } from '../contracts/index.ts'
import { fold, isFinal } from '../run/index.ts'
import type { EventLog, NodeState } from '../run/index.ts'

/** Sender of the supervisor's own messages: the integrator's and the splitter's requests, and a refused send's note. */
export const SUPERVISOR = 'supervisor'
/** The body of the message `sous approve <lead>` sends to a lead whose split waits for approval. */
const SPLIT_APPROVED = 'The person approved the proposed split.'

/** The urgent message that stops a node's running turn or check: one it has not read. A worker that read it during
 * its turn (`sous receive`) goes on. */
export const unreadUrgent = (n: NodeState) => n.inbox.find((m) => m.mode === 'interrupt' && m.seq > (n.read?.upTo ?? 0))

// A command's effect is appended with the command file's name before the file is removed, so a crash in between
// neither loses the command nor applies it twice.
export const readCommands = (log: EventLog, commandsDir: string) => {
  for (const file of readdirSync(commandsDir).filter((f) => f.endsWith('.json')).sort()) {
    const path = join(commandsDir, file)
    if (!log.events.some((e) => 'command' in e && e.command === file)) apply(log, path, file)
    rmSync(path, { force: true })
  }
}

const apply = (log: EventLog, path: string, command: string) => {
  const current = () => fold(log.events)
  let cmd: Command | undefined
  try {
    cmd = JSON.parse(readFileSync(path, 'utf8'))
  } catch {}
  if (cmd?.type === 'send') {
    // Checked again now: the run may have moved on since the worker sent it. A refusal reaches the sender instead.
    const state = current()
    const sender = state.nodes.get(cmd.from)
    // The final drain can follow turn.ended. Discard stale commands without waking a newer turn.
    // Older versions wrote sends without a turn. Accept those on resume as before.
    if (cmd.turn !== undefined && sender?.turns.at(-1)?.number !== cmd.turn) return
    const why = sendRefusal(state, cmd.from, cmd.to, cmd.text)
    if (!why) return void log.append({ type: 'message', from: cmd.from, to: cmd.to, body: cmd.text, mode: 'queue', command, sent: true })
    // A sender waiting to merge is not told: the message would take it out of the merge queue.
    if (sender?.spec.kind === 'work' && !isFinal(sender) && sender.status !== 'merging') {
      log.append({ type: 'message', from: SUPERVISOR, to: cmd.from, body: `Your message to ${cmd.to} was not delivered: ${why}`, mode: 'queue', command })
    }
    return
  }
  if (cmd?.type === 'receive') {
    const n = current().nodes.get(cmd.node)
    // Only the node's current turn reads: a process left over from an earlier turn takes nothing.
    if (n?.spec.kind === 'work' && !n.spec.standing && !isFinal(n) && n.turns.at(-1)?.number === cmd.turn &&
      n.inbox.some((m) => m.seq === cmd.upTo)) {
      log.append({ type: 'inbox.read', node: cmd.node, turn: cmd.turn, upTo: cmd.upTo, command })
    }
    return
  }
  // A command that does not apply is recorded, so the person sees it was not delivered.
  if (cmd?.type !== 'answer' && cmd?.type !== 'approve' && cmd?.type !== 'cancel') {
    return void log.append({ type: 'command.refused', command, reason: `${command} is not a valid command` })
  }
  const why = commandRefusal(current(), cmd)
  if (why) return void log.append({ type: 'command.refused', command, reason: `sous ${cmd.type} ${cmd.node}: ${why}` })
  if (cmd.type === 'answer') {
    log.append({ type: 'message', from: PERSON, to: cmd.node, body: cmd.text, mode: 'queue', command })
  } else if (cmd.type === 'approve' && current().nodes.get(cmd.node)!.spec.kind === 'gate') {
    log.append({ type: 'node.completed', node: cmd.node, summary: 'approved by person', command })
  } else if (cmd.type === 'approve') {
    log.append({ type: 'message', from: PERSON, to: cmd.node, body: SPLIT_APPROVED, mode: 'queue', command })
  } else {
    log.append({ type: 'node.cancelled', node: cmd.node, by: PERSON, command })
  }
}
