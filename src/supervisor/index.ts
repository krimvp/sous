// The supervisor: the only writer of a run's state. Starts every process, runs leads through the lead
// runner, routes messages and records every outcome.
export { stopGroup } from './groups.ts'
export { runSupervisor } from './supervisor.ts'
export type { SupervisorOptions } from './supervisor.ts'
export type { SupervisorOutcome } from './supervisor.ts'
