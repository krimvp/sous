// Checks and gates: a shell check run in its own process group and recorded with check.ended (run), the life of a
// check node (runNode), stopping a worker's acceptance check for an urgent message (interrupt), and a ready gate's
// request for the person's approval (askApprovals). Owns the table of running checks.
import { spawn } from 'node:child_process'
import { PERSON, withoutIdentity } from '../contracts/index.ts'
import type { NodeSpec } from '../contracts/index.ts'
import { failedRoot, fold, isFinal } from '../run/index.ts'
import type { EventLog, RunState } from '../run/index.ts'
import { createGroups } from './groups.ts'

/** How much of a check's output it keeps: the last this many bytes. */
const OUTPUT_TAIL = 4096

export type Checks = ReturnType<typeof createChecks>

/** `signal`: the run is stopping; a check that ends then is not recorded, and is run again on `sous resume`. */
export function createChecks(log: EventLog, graceMs: number, signal: AbortSignal) {
  const groups = createGroups<{ node: string }>(graceMs)
  // Acceptance checks stopped because their worker got an urgent message, with the reason.
  const interrupted = new Map<number, string>()

  /** Run a shell command in its own process group; returns its exit code and the tail of its output. The command's
   * exit ends the check: what it left running in its group is stopped, and the pipes are read until they close
   * (or, held open by a process that escaped the group, until the grace is over). */
  const runCommand = (node: string, command: string, cwd: string) =>
    new Promise<{ exitCode: number | null; output: string }>((resolve) => {
      const child = spawn('sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: withoutIdentity() })
      let tail = Buffer.alloc(0)
      const keep = (chunk: Buffer) => {
        tail = Buffer.concat([tail, chunk])
        if (tail.length > OUTPUT_TAIL) tail = tail.subarray(tail.length - OUTPUT_TAIL)
      }
      child.stdout.on('data', keep)
      child.stderr.on('data', keep)
      if (child.pid) groups.live.set(child.pid, { node })
      const closed = new Promise<void>((done) => child.on('close', () => done()))
      let finished = false
      const finish = async (exitCode: number | null) => {
        if (finished) return
        finished = true
        if (child.pid) {
          groups.live.delete(child.pid)
          await groups.terminate(child.pid) // background processes the command left behind
        }
        let grace: NodeJS.Timeout | undefined
        await Promise.race([closed, new Promise<void>((done) => (grace = setTimeout(done, graceMs)))])
        clearTimeout(grace)
        child.stdout.destroy()
        child.stderr.destroy()
        let output = tail.toString('utf8')
        if (child.pid) {
          const why = interrupted.get(child.pid)
          interrupted.delete(child.pid)
          if (why) output += `${output && !output.endsWith('\n') ? '\n' : ''}interrupted: ${why}\n`
        }
        resolve({ exitCode, output })
      }
      child.on('error', (err) => {
        keep(Buffer.from(String(err)))
        finish(null)
      })
      child.on('exit', (code) => finish(code))
    })

  /** One check of `node`: run `command` in `cwd` and record its end. */
  const run = async (node: string, command: string, cwd: string) => {
    const r = await runCommand(node, command, cwd)
    if (!signal.aborted) log.append({ type: 'check.ended', node, command, ...r })
    return r
  }

  /** Stop a worker's running acceptance check; its output says why, and the worker resumes with the message. */
  const interrupt = (pid: number, reason: string) => {
    if (!interrupted.has(pid)) interrupted.set(pid, reason)
    void groups.terminate(pid)
  }

  /** A check node runs its command once, in `cwd`, and completes or fails. After a restart, a check whose outcome was
   * recorded settles from it. */
  const runNode = async (spec: NodeSpec, cwd: () => string) => {
    const nodeNow = () => fold(log.events).nodes.get(spec.id)!
    const c = nodeNow().checks.at(-1) ?? await run(spec.id, spec.command!, cwd())
    if (signal.aborted || isFinal(nodeNow())) return
    if (c.exitCode === 0) log.append({ type: 'node.completed', node: spec.id, summary: 'check passed' })
    else log.append({ type: 'node.failed', node: spec.id, reason: `check exited ${c.exitCode}` })
  }

  return { groups, run, interrupt, runNode }
}

/** A ready gate asks the person for approval and waits for `sous approve` or `sous cancel`. */
export const askApprovals = (log: EventLog, state: RunState) => {
  const failed = failedRoot(state)
  for (const n of state.nodes.values()) {
    if (n.spec.kind !== 'gate' || isFinal(n)) continue
    if (failed) log.append({ type: 'node.failed', node: n.spec.id, reason: `approval skipped because ${failed.spec.id} failed` })
    else if (n.status === 'ready') log.append({ type: 'message', from: n.spec.id, to: PERSON, body: n.spec.brief ?? '', mode: 'queue' })
  }
}
