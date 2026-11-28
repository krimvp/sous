// runSupervisor: open the log, build the supervisor's parts and hand each what it uses, recover on `sous resume`, then
// the main loop, which is the run's scheduling policy: read commands, stop at the budget, stop what must stop, fail
// what is blocked, end the run, route leads and gates, start the turns of leads on a CLI harness, merges, splits, work
// and checks, and wait. Ctrl-C and the shutdown in `finally` stop every process group.
import { mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { CreateLeadRunner, Event, HarnessName, NodeSpec, WorkerAdapter } from '../contracts/index.ts'
import type { Unavailable } from '../definitions/index.ts'
import { budgetRefusal, childrenOf, completedText, fold, isFinal, openLog, overBudget } from '../run/index.ts'
import { askApprovals, createChecks } from './checks.ts'
import { readCommands, unreadUrgent } from './commands.ts'
import { createLeads } from './leads.ts'
import { enqueue, mergeNext } from './merge.ts'
import { closeOpenTurns, recover } from './recover.ts'
import { createResults } from './results.ts'
import { createSplitter } from './split.ts'
import { agentOf, createTurns } from './turns.ts'
import { runWork } from './work.ts'

export interface SupervisorOptions {
  workspace: string
  runDir: string
  getAdapter: (name: HarnessName) => WorkerAdapter
  /** Runs lead nodes. A run with lead nodes and no lead runner fails them. */
  createLeadRunner?: CreateLeadRunner
  onEvent?: (event: Event) => void
  /** How long a turn may keep running after its end-of-turn marker before its group is stopped,
   * and how long a stopped group gets between SIGTERM and SIGKILL. */
  graceMs?: number
  /** How long a turn's output may stop growing before `turn.stalled` warns about it; default STALL_MS. */
  stallMs?: number
  /** `sous resume`: take over a stopped supervisor's lock and recover its unfinished turns and lead deliveries. */
  resume?: boolean
  /** What was missing when the run started or resumed (`checkAgents`); default: nothing. */
  unavailable?: Unavailable
  /** `sous resume --max-cost`: the run's budget from here on, recorded in `run.resumed`. */
  maxCost?: number
}

/** A turn whose output has not grown for this long is reported once with `turn.stalled`; it keeps running. */
const STALL_MS = 10 * 60_000

/** `budget`: the run stopped at its cost budget (`budget.reached`), not over; `interrupted`: stopped otherwise. */
export type SupervisorOutcome = 'completed' | 'failed' | 'interrupted' | 'budget'

const MAX_CONCURRENT = 4
/** How often `<runDir>/commands/` is checked for the person's `sous answer`, `sous approve` and `sous cancel`, and
 * workers' `send` and `receive`. */
const POLL_MS = 200

export async function runSupervisor(opts: SupervisorOptions): Promise<SupervisorOutcome> {
  let afterAppend: ((event: Event) => void) | undefined
  const log = openLog(opts.runDir, (event) => {
    opts.onEvent?.(event)
    afterAppend?.(event)
  }, { takeOver: opts.resume })
  if (opts.resume) {
    const state = fold(log.events)
    if (state.status !== 'running') {
      log.close()
      throw new Error(`the run already ${state.status}; a finished run is not resumed`)
    }
    // A run stopped at its budget continues only with a higher one (checked by `sous resume` too).
    const limit = opts.maxCost ?? state.maxCost
    if (limit !== undefined && state.spent.costUsd >= limit) {
      log.close()
      throw new Error(budgetRefusal(basename(opts.runDir), state.spent.costUsd, limit))
    }
    log.append({ type: 'run.resumed', ...(opts.maxCost !== undefined ? { maxCost: opts.maxCost } : {}) })
  }
  const { workspace, runDir, getAdapter } = opts
  const unavailable = opts.unavailable ?? { commands: [], leadProviders: [] }
  const graceMs = opts.graceMs ?? 5000
  // Where `sous answer`, `sous approve`, `sous cancel` and workers' messages arrive.
  const commandsDir = join(runDir, 'commands')
  mkdirSync(commandsDir, { recursive: true })
  const current = () => fold(log.events)
  const nodeNow = (id: string) => current().nodes.get(id)!
  const fail = (node: string, reason: string) => void log.append({ type: 'node.failed', node, reason })

  // Aborted once the run stops (Ctrl-C, the budget, or the shutdown in `finally`); every part reads it after each await.
  const controller = new AbortController()
  const { signal } = controller
  const results = createResults(workspace, runDir, basename(runDir), fold(log.events).mode === 'folder', log)
  const checks = createChecks(log, graceMs, signal)
  const turns = createTurns(log, getAdapter, runDir, graceMs, opts.stallMs ?? STALL_MS, signal)
  // Set when the cost reported reached the run's budget: the run stopped as on a supervisor stop.
  let budgetStop = false
  /** Stop the run: abort the signal, stop every process group and record each running turn as interrupted with `reason`. */
  const stop = (reason = 'supervisor stopped') => {
    if (signal.aborted) return
    controller.abort()
    // Every group is stopped whatever the log does: it may be what failed (a full disk, a throwing onEvent), and then
    // the interruptions go unrecorded.
    let recording = true
    for (const pid of checks.groups.live.keys()) void checks.groups.terminate(pid)
    for (const [pid, g] of turns.live) {
      void turns.terminate(pid)
      if (!recording) continue
      try {
        log.append({ type: 'turn.interrupted', node: g.node, turn: g.turn, reason, signal: 'SIGTERM' })
      } catch {
        recording = false
      }
    }
  }
  /** Once the cost the run's turns reported reaches its budget: record `budget.reached` and stop, so no new turn starts
   * and the running ones are stopped as on Ctrl-C (their sessions resume). Called whenever a turn's cost is recorded (a
   * worker's `turn.ended`, a lead's `lead.turn`), on `sous resume` and on every pass of the main loop. A cost is known
   * only when a turn ends, so the turns in flight may spend past the budget; turns that report no cost are not counted. */
  const checkBudget = () => {
    if (signal.aborted) return
    const state = current()
    if (!overBudget(state)) return
    log.append({ type: 'budget.reached', spentUsd: state.spent.costUsd, maxCostUsd: state.maxCost! })
    budgetStop = true
    stop('the run reached its cost budget')
  }

  // Wakes the main loop from its wait; the main loop replaces it before each wait.
  let wakeUp = () => {}
  const terminations = () => [...turns.terminations.values(), ...checks.groups.terminations.values()]

  /** Ctrl-C (or SIGTERM) stops the run; a second one while it stops kills every group still being stopped. */
  const onSignal = () => {
    if (!signal.aborted) return stop()
    const groups = [turns.live, turns.terminations, checks.groups.live, checks.groups.terminations]
    for (const pid of new Set(groups.flatMap((g) => [...g.keys()]))) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {} // gone already, or not ours any more
    }
  }

  const mergeDeps = { log, signal, unavailable, runDir, results, turns, checks }
  /** A work node: its turns in its place, then, once its done is accepted, the merge queue. */
  const work = async (spec: NodeSpec) => {
    const place = results.placeFor(spec.id)
    const summary = await runWork({ log, commandsDir, signal, unavailable, turns, checks }, spec, place)
    if (typeof summary === 'string' && !signal.aborted && !isFinal(nodeNow(spec.id))) enqueue(log, spec.id, place, summary)
  }

  const leadsDeps = { log, signal, workspace, runDir, unavailable, results, turns }
  const leads = createLeads(leadsDeps, () => wakeUp(), opts.createLeadRunner)
  const splitter = createSplitter(leadsDeps)

  // ---- Main loop ------------------------------------------------------------------------------

  const inFlight = new Map<string, { spec: NodeSpec; done: Promise<void> }>()
  // The merge (or collection) in progress, if any. It and check nodes take turns in the results.
  let merging: Promise<void> | undefined
  // The split in progress of each splitter agent: a splitter takes one request at a time, splitters run in parallel.
  const splitting = new Map<string, Promise<void>>()
  // The turns of each lead on a CLI harness.
  const leadTurns = new Map<string, Promise<void>>()
  const tasks = () => [...[...inFlight.values()].map((f) => f.done), ...(merging ? [merging] : []), ...splitting.values(), ...leadTurns.values()]

  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  let failed: unknown
  try {
    if (opts.resume) {
      await closeOpenTurns(log, getAdapter, turns)
      // A turn that ended while the supervisor was down may have reached the budget: then nothing runs, the lead
      // runner's unfinished work included, and the run stops again.
      checkBudget()
    }
    // A turn's cost is recorded with its end (a worker's turn.ended, a lead's lead.turn), and the budget is checked
    // then, before anything else runs: no turn starts past it.
    afterAppend = (event) => {
      if (event.type === 'turn.ended' || event.type === 'lead.turn') checkBudget()
    }
    if (opts.resume && !signal.aborted) await recover(log, unavailable, results, leads)
    for (;;) {
      const before = log.events.length
      const changed = () => log.events.length !== before
      if (!signal.aborted) readCommands(log, commandsDir)
      const state = current()
      if (state.status !== 'running') return state.status
      checkBudget()
      if (signal.aborted) {
        if (!tasks().length) return budgetStop ? 'budget' : 'interrupted'
        await Promise.race(tasks())
        continue
      }
      const nodes = [...state.nodes.values()]

      // Stop the work of finished (cancelled or abandoned) nodes; interrupt workers that have an urgent message.
      for (const [pid, g] of checks.groups.live) {
        const n = state.nodes.get(g.node)!
        const urgent = unreadUrgent(n)
        if (isFinal(n)) void checks.groups.terminate(pid)
        else if (urgent) checks.interrupt(pid, `message from ${urgent.from}`)
      }
      for (const [pid, g] of turns.live) {
        const n = state.nodes.get(g.node)!
        const urgent = unreadUrgent(n)
        const serving = splitter.splitFor.get(g.node)
        const orphaned = serving !== undefined && isFinal(state.nodes.get(serving)) ? serving : undefined
        if (!isFinal(n) && !urgent && !orphaned) continue
        const t = n.turns.find((t) => t.number === g.turn)
        if (t && !t.interrupted && !t.ended) {
          const reason = isFinal(n) ? n.reason ?? 'node finished' : orphaned ? `${orphaned} finished before its split` : `message from ${urgent!.from}`
          log.append({ type: 'turn.interrupted', node: g.node, turn: g.turn, reason, signal: 'SIGTERM' })
        }
        if (isFinal(n) || (t && !t.interrupted)) void turns.terminate(pid)
      }
      leads.cancelInRunner(nodes)
      if (changed()) continue

      const blocked = nodes.find((n) => (n.status === 'pending' || n.status === 'ready') &&
        n.spec.needs?.some((id) => state.nodes.get(id)?.status === 'failed'))
      if (blocked) {
        const failed = blocked.spec.needs!.find((id) => state.nodes.get(id)?.status === 'failed')
        fail(blocked.spec.id, `needs ${failed}, which failed`)
        continue
      }

      // A standing node (the integrator) never completes, so it does not count toward the run's completion.
      const top = childrenOf(state, undefined).filter((n) => !n.spec.standing)
      if (!tasks().length && top.every(isFinal)) {
        const failed = top.filter((n) => n.status === 'failed').map((n) => n.spec.id)
        if (failed.length) log.append({ type: 'run.failed', reason: `failed nodes: ${failed.join(', ')}` })
        else {
          const flagged = top.filter((n) => n.failedChecks?.length).map((n) => `${n.spec.id} completed with failed checks: ${n.failedChecks!.join(', ')}`)
          log.append({ type: 'run.completed', summary: top.length === 1 ? completedText(top[0]) : [`${top.length} nodes completed`, ...flagged].join('; ') })
        }
        continue
      }

      for (const n of nodes) if (n.spec.kind === 'lead') leads.routeLead(state, n)
      // A lead on a CLI harness with deliveries to answer (or a recorded result to settle) gets its turns.
      for (const n of nodes) {
        const id = n.spec.id
        if (n.spec.kind !== 'lead' || isFinal(n) || !n.delivered.length || n.idle || leadTurns.has(id)) continue
        const agent = agentOf(state, n, unavailable)
        if (typeof agent === 'string' || agent.runs === 'lead') continue
        leadTurns.set(id, leads.driveLead(id)
          .catch((err) => { if (!signal.aborted && !isFinal(nodeNow(id))) leads.abandon(current(), id, `supervisor error: ${(err as Error).message}`) })
          .finally(() => leadTurns.delete(id)))
      }
      askApprovals(log, nodes)
      if (changed()) continue

      const hold = nodes.some((n) => n.status === 'merging') ? results.holdForMerge() : undefined
      if (hold) merging = mergeNext(mergeDeps).finally(() => {
        merging = undefined
        hold()
      })
      for (const agent of new Set(nodes.flatMap((n) => (n.split?.status === 'requested' ? [n.split.agent] : [])))) {
        if (!splitting.has(agent)) splitting.set(agent, splitter.splitNext(agent).finally(() => splitting.delete(agent)))
      }
      for (const n of nodes) {
        if (n.spec.kind === 'lead' || n.spec.kind === 'gate' || n.spec.standing || inFlight.has(n.spec.id) || inFlight.size >= MAX_CONCURRENT) continue
        // `running` with nothing in flight: the node was running when the last supervisor stopped.
        if (n.status !== 'ready' && n.status !== 'running' && !(n.status === 'waiting' && n.inbox.length)) continue
        const release = n.spec.kind === 'check' ? results.holdForCheck() : () => {}
        if (!release) continue
        try {
          results.resultsDir()
        } catch (err) {
          release()
          log.append({ type: 'run.failed', reason: (err as Error).message })
          break
        }
        const spec = n.spec
        const done = (spec.kind === 'check' ? checks.runNode(spec, () => results.resultsPlace(spec.id)) : work(spec))
          .catch((err) => { if (!signal.aborted) fail(spec.id, `supervisor error: ${(err as Error).message}`) })
          .finally(() => {
            inFlight.delete(spec.id)
            release()
          })
        inFlight.set(spec.id, { spec, done })
      }
      if (changed()) continue
      const live = nodes.filter((n) => !isFinal(n))
      if (!tasks().length && !live.some((n) => n.status === 'waiting' || (n.spec.kind === 'lead' && n.status === 'running'))) {
        log.append({ type: 'run.failed', reason: 'no node can start' })
        continue
      }
      const woken = new Promise<void>((resolve) => (wakeUp = resolve))
      await Promise.race([...tasks(), woken, sleep(POLL_MS)])
    }
  } catch (err) {
    failed = err
    throw err
  } finally {
    // An error above leaves turns and checks running: stop them all, and let the turns record their end, before the
    // runner and the log close. Every step runs even when one fails, and the error that ended the run is the one
    // reported: a failure of the clean-up itself surfaces only after a run that ended normally.
    const errors: unknown[] = []
    const attempt = async (step: () => Promise<void> | void) => {
      try {
        await step()
      } catch (err) {
        errors.push(err)
      }
    }
    await attempt(stop)
    await attempt(async () => {
      while (tasks().length) await Promise.allSettled(tasks())
      await Promise.allSettled(terminations())
    })
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    // The run is over: later tool calls and turns of a closing runner are not recorded.
    await attempt(() => leads.close())
    await attempt(() => log.close())
    if (failed === undefined && errors.length) throw errors[0]
  }
}
