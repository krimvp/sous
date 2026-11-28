// Where the run's results gather: the integration worktree (git mode) or the output folder (folder mode); where a node
// works (a worktree from the integration branch, or a folder of its own); and who may use the results at a time: one
// merge, or any number of check nodes, never both.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { EventLog } from '../run/index.ts'
import { createIntegration, createNodeWorktree, currentBranch, ensureRepo, head, linkedFolder } from '../workspace/index.ts'
import type { Place } from './work.ts'

export type Results = ReturnType<typeof createResults>

/** `folder`: folder mode, no git. Each work node writes in its own folder, collected into the output folder when it is
 * done; work and check nodes run in folders of their own with the links workspace/ and results/. */
export function createResults(workspace: string, runDir: string, runId: string, folder: boolean, log: EventLog) {
  const output = join(runDir, 'output')
  const nodeFolder = (id: string) => join(runDir, 'work', id)

  let integration: { branch: string; path: string } | undefined
  /** The run's integration worktree, created (or found again) before the first work or check node runs. */
  const integrationTree = () => {
    if (integration) return integration
    ensureRepo(workspace)
    const tree = createIntegration(workspace, runId, runDir)
    // Merges land on what it has checked out: on another branch, the run's branch would silently never advance.
    const on = currentBranch(tree.path)
    if (on !== tree.branch) throw new Error(`integration worktree ${tree.path} is on ${on ? `branch ${on}` : 'a detached HEAD'}, not ${tree.branch}`)
    if (tree.base) log.append({ type: 'integration.created', branch: tree.branch, path: tree.path, base: tree.base })
    return (integration = tree)
  }
  /** Where the results gather and check nodes run: the integration worktree (git mode) or the output folder (folder
   * mode), created (or found again) before the first work or check node runs. */
  const resultsDir = (): string => {
    if (!folder) return integrationTree().path
    mkdirSync(output, { recursive: true })
    return output
  }
  /** Where work node `id` works: its own worktree, from the integration branch's head, and its branch (git mode); or its
   * own folder, linking the workspace and the results (folder mode). */
  const placeFor = (id: string): Place => {
    if (folder) return { cwd: linkedFolder(nodeFolder(id), workspace, resultsDir()), folders: { workspace, output: resultsDir() } }
    const tree = createNodeWorktree(workspace, runId, runDir, id, head(integrationTree().path))
    if (tree.base) log.append({ type: 'worktree.created', node: id, branch: tree.branch, path: tree.path, base: tree.base })
    return { cwd: tree.path, branch: tree.branch }
  }
  /** Where node `id` runs when it works in the results (a check node, a lead on a CLI harness): the results, or in
   * folder mode its own folder linking the workspace and the results. */
  const resultsPlace = (id: string) => (folder ? linkedFolder(nodeFolder(id), workspace, resultsDir()) : resultsDir())

  // A merge changes the results and a check node tests them, so they take turns.
  let merging = false
  let checking = 0
  /** Hold the results for a merge, unless a merge or a check node holds them; returns the release. */
  const holdForMerge = () => {
    if (merging || checking) return undefined
    merging = true
    return () => void (merging = false)
  }
  /** Hold the results for a check node, unless a merge holds them; returns the release. */
  const holdForCheck = () => {
    if (merging) return undefined
    checking++
    return () => void checking--
  }

  return { folder, nodeFolder, integrationTree, resultsDir, placeFor, resultsPlace, holdForMerge, holdForCheck }
}
