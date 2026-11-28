// The turns' process groups: the table of running turns, whether a recorded turn still runs, and the end of a
// turn's stderr.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { procStartTime } from '../run/index.ts'
import type { TurnState } from '../run/index.ts'
import { createGroups, groupExists } from './groups.ts'

const OUTPUT_TAIL = 4096
/** How much of a failed turn's stderr goes into its error: the last non-empty lines, at most this many characters. */
const STDERR_LINES = 5
const STDERR_CHARS = 600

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

export type Processes = ReturnType<typeof createProcesses>

/** The running turns' groups. Turns register their groups, the main loop and the shutdown read them to stop what must
 * stop. */
export const createProcesses = (graceMs: number) => createGroups<{ node: string; turn: number }>(graceMs)
