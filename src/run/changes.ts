// Local wake-ups. Only a fresh read of the log or commands decides what happened.
import { watch } from 'node:fs'
import { join } from 'node:path'

/** File notifications may be unavailable, coalesced or lost. Callers always keep a timer as a fallback. */
export function watchChanges(path: string, wake: () => void) {
  try {
    const watcher = watch(path, wake)
    watcher.on('error', () => watcher.close())
    return () => watcher.close()
  } catch {
    return () => {}
  }
}

/** Subscribe before the first synchronous read, then sleep between reads. One waiter per consumer.
 * The timer also catches a stopped supervisor (no final append) and changes to pending commands. */
export function logChanges(runDir: string, signal?: AbortSignal) {
  let wake = () => {}
  const close = watchChanges(join(runDir, 'events.jsonl'), () => wake())
  const wait = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => wake(), ms)
    wake = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', wake)
      wake = () => {}
      resolve()
    }
    signal?.addEventListener('abort', wake, { once: true })
    if (signal?.aborted) wake()
  })
  return { wait, close }
}
