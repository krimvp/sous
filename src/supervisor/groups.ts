// Process groups: every turn and check runs as the leader of its own group. Signalling and stopping a group, and the
// table of live groups that the module which starts them keeps (createGroups). Holds no run state.
import { setTimeout as sleep } from 'node:timers/promises'

/** Signal a whole process group. Ignores a group that is already gone. */
function interrupt(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
  }
}

export function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** SIGTERM the group, SIGKILL it after the grace, and resolve once it is gone (or shortly after SIGKILL). */
export async function stopGroup(pid: number, graceMs: number): Promise<void> {
  interrupt(pid, 'SIGTERM')
  let deadline = Date.now() + graceMs
  let killed = false
  while (groupExists(pid)) {
    if (Date.now() >= deadline) {
      if (killed) return
      interrupt(pid, 'SIGKILL')
      killed = true
      deadline = Date.now() + 2000
    }
    await sleep(20)
  }
}

export type Groups<T> = ReturnType<typeof createGroups<T>>

/** The live groups one module started, by leader pid, so a stop can reach them. Every group it stops is awaited until
 * it is gone (`terminations`), so no process outlives its turn or check. */
export function createGroups<T>(graceMs: number) {
  const live = new Map<number, T>()
  const terminations = new Map<number, Promise<void>>()
  const terminate = (pid: number) => {
    let done = terminations.get(pid)
    if (!done) {
      done = stopGroup(pid, graceMs).finally(() => terminations.delete(pid))
      terminations.set(pid, done)
    }
    return done
  }
  return { live, terminations, terminate }
}
