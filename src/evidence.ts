/** Read-only, bounded source-tree checkpoints. Temporal observation is not authorship. */
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { getConfig } from './config.js'
import type { BaselineOwner } from './baseline.js'
import { normalizeDrive, resolveFileInRoot, toRelative } from './workspace.js'

export const CHECKPOINT_EXCLUSIONS = ['.git', 'node_modules', 'dist', 'build', 'coverage', '.cache', '.next', '.turbo']
export interface Snapshot {
  files: Map<string, string>
  complete: boolean
  reasons: string[]
  bytes: number
  elapsedMs: number
}
export interface ChangeEvidence {
  before?: string
  after?: string
  file: string
  operation: 'added' | 'modified' | 'deleted'
  attribution: 'tool-target' | 'unattributed'
  tool: string
  outcome: 'success' | 'failure' | 'cancelled' | 'verification'
}
export interface EvidenceCoverage {
  digest?: string
  status: 'complete' | 'incomplete'
  scope: 'bounded-workspace-source-tree'
  exclusions: string[]
  reasons: string[]
  changes: ChangeEvidence[]
  checkpoints: number
  bytesHashed: number
  elapsedMs: number
}
interface State {
  last?: Snapshot
  changes: ChangeEvidence[]
  reasons: Set<string>
  active: number
  checkpoints: number
  bytes: number
  elapsedMs: number
  disposed: boolean
  completedWindows: number
}
const states = new Map<BaselineOwner, Map<string, State>>()
const activeRoots = new Map<string, Set<State>>()
const GLOBAL = 'evidence:global'
const directCheckpoints = new Map<BaselineOwner, Map<string, ExecutionCheckpoint>>()
const hashText = (text: string) => createHash('sha256').update(text).digest('hex')
export async function beginDirectCheckpoint(root: string, owner: BaselineOwner | undefined, file: string, signal?: AbortSignal): Promise<void> {
  const entries = directCheckpoints.get(owner ?? GLOBAL) ?? new Map<string, ExecutionCheckpoint>()
  if (!entries.has(file)) entries.set(file, await beginCheckpoint(root, owner, 'edit', file, signal))
  directCheckpoints.set(owner ?? GLOBAL, entries)
}
export async function finishDirectCheckpoint(owner: BaselineOwner | undefined, file: string, outcome: ChangeEvidence['outcome']): Promise<void> {
  const entries = directCheckpoints.get(owner ?? GLOBAL), checkpoint = entries?.get(file)
  entries?.delete(file)
  if (!entries?.size) directCheckpoints.delete(owner ?? GLOBAL)
  if (checkpoint) await endCheckpoint(checkpoint, outcome)
}
function stateFor(root: string, owner?: BaselineOwner): State {
  const key = owner ?? GLOBAL
  let roots = states.get(key)
  if (!roots) { roots = new Map(); states.set(key, roots) }
  root = normalizeDrive(path.resolve(root))
  let state = roots.get(root)
  if (!state) {
    state = { changes: [], reasons: new Set(), active: 0, checkpoints: 0, bytes: 0, elapsedMs: 0, disposed: false, completedWindows: 0 }
    roots.set(root, state)
  }
  return state
}
/** Connect pre-edit baseline acquisition to the first dispatch; do not erase later history. */
export function anchorEvidence(root: string, owner: BaselineOwner | undefined, snapshot: Snapshot): void {
  const state = stateFor(root, owner)
  if (!state.last) { state.last = snapshot; for (const reason of snapshot.reasons) state.reasons.add(reason) }
}

/** No Git commands, watchers, rewinds, writes, or symlink traversal. */
export async function snapshotWorkspace(root: string, signal?: AbortSignal): Promise<Snapshot> {
  const started = Date.now(), config = getConfig()
  root = path.resolve(root)
  const result: Snapshot = { files: new Map(), complete: true, reasons: [], bytes: 0, elapsedMs: 0 }
  const fail = (reason: string) => { result.complete = false; result.reasons.push(reason) }
  let entries = 0
  let reservedBytes = 0
  let pending: Promise<void>[] = []
  const expired = () => signal?.aborted || Date.now() - started >= config.trackingTimeoutMs
  const inspectFile = async (abs: string): Promise<void> => {
    const file = toRelative(abs, root)
    try {
      const before = await lstat(abs)
      if (before.isSymbolicLink()) { fail(`symlink excluded: ${file}`); return }
      if (!before.isFile()) { fail(`special or changing file excluded: ${file}`); return }
      // Reserve synchronously before further awaits, so four readers share one byte budget.
      if (before.size > config.trackingMaxFileBytes || reservedBytes + before.size > config.trackingMaxBytes) { fail(`checkpoint byte budget exceeded: ${file}`); return }
      reservedBytes += before.size
      if (normalizeDrive(await realpath(abs)) !== normalizeDrive(abs)) { fail(`symlink excluded: ${file}`); return }
      const fd = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const stat = await fd.stat()
        if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev) throw new Error('file identity changed')
        const buffer = Buffer.alloc(before.size + 1)
        let length = 0
        while (length < buffer.length) {
          if (expired()) throw new Error('checkpoint cancelled or timed out')
          const read = await fd.read(buffer, length, buffer.length - length, null)
          if (!read.bytesRead) break
          length += read.bytesRead
        }
        if (length > before.size) throw new Error('file grew beyond reserved byte budget')
        result.bytes += length
        const after = await fd.stat()
        if (stat.size !== length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('file changed during checkpoint')
        result.files.set(file, `${stat.mode}:${createHash('sha256').update(buffer.subarray(0, length)).digest('hex')}`)
      } finally { await fd.close() }
    } catch (error) { fail(`unreadable or unstable path: ${file}: ${(error as Error).message}`) }
  }
  try {
    if ((await lstat(root)).isSymbolicLink()) throw new Error('workspace root is a symlink')
    // Windows TEMP can use an 8.3 alias; anchor the explicit root to its physical spelling.
    root = normalizeDrive(await realpath(root))
    const dirs = [root]
    while (dirs.length) {
      if (expired()) { fail('checkpoint cancelled or timed out'); break }
      const dir = dirs.pop()!
      try {
        // Recheck ancestors before traversal; file realpath is checked again below.
        if (normalizeDrive(await realpath(dir)) !== normalizeDrive(dir)) { fail(`symlink excluded: ${toRelative(dir, root)}`); continue }
        const handle = await opendir(dir)
        for await (const entry of handle) {
          if (CHECKPOINT_EXCLUSIONS.includes(entry.name)) continue
          if (expired() || ++entries > config.qualityMaxFiles) { fail('checkpoint time/entry budget exceeded'); dirs.length = 0; break }
          const abs = path.join(dir, entry.name)
          if (entry.isSymbolicLink()) { fail(`symlink excluded: ${toRelative(abs, root)}`); continue }
          if (entry.isDirectory()) { dirs.push(abs); continue }
          pending.push(inspectFile(abs))
          if (pending.length === 8) { await Promise.all(pending); pending = [] }
        }
      } catch (error) { fail(`unreadable directory: ${toRelative(dir, root)}: ${(error as Error).message}`) }
    }
  } catch (error) { fail(String(error)) }
  await Promise.all(pending)
  if (expired()) fail('checkpoint cancelled or timed out')
  result.elapsedMs = Date.now() - started
  return result
}
export function snapshotDigest(snapshot: Snapshot): string {
  return createHash('sha256').update(JSON.stringify([...snapshot.files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex')
}
export function snapshotChanges(before: Snapshot, after: Snapshot): Array<Pick<ChangeEvidence, 'file' | 'operation' | 'before' | 'after'>> {
  return [...new Set([...before.files.keys(), ...after.files.keys()])].sort().flatMap((file) => {
    if (before.files.get(file) === after.files.get(file)) return []
    return [{ file, ...(before.files.has(file) ? { before: before.files.get(file)! } : {}), ...(after.files.has(file) ? { after: after.files.get(file)! } : {}), operation: !before.files.has(file) ? 'added' as const : !after.files.has(file) ? 'deleted' as const : 'modified' as const }]
  })
}
function account(state: State, snapshot: Snapshot): void {
  state.checkpoints++; state.bytes += snapshot.bytes; state.elapsedMs += snapshot.elapsedMs
  for (const reason of snapshot.reasons) state.reasons.add(reason)
  if (state.reasons.size > 100) state.reasons = new Set([...state.reasons].slice(0, 99).concat('reason budget exceeded'))
}
function append(state: State, changes: ChangeEvidence[]): void {
  const limit = getConfig().qualityMaxFiles
  const remaining = Math.max(0, limit - state.changes.length)
  state.changes.push(...changes.slice(0, remaining))
  if (changes.length > remaining) state.reasons.add('change evidence event budget exceeded')
  if (state.reasons.size > 100) state.reasons = new Set([...state.reasons].slice(0, 99).concat('reason budget exceeded'))
}
export interface ExecutionCheckpoint { root: string; state: State; before: Snapshot; tool: string; target?: string; targets?: string[]; changes?: ChangeEvidence[]; commitInvalid?: boolean; commit?: { before: string | null; after: string }; patch?: boolean; patchCommits?: Map<string, { before: string | null; after: string | null }>; patchDeclaredTargets?: readonly string[] | null; emptyPatch?: boolean }
export function finalizeCheckpoint(checkpoint: ExecutionCheckpoint, result: unknown): void {
  if (result && typeof result === 'object' && (result as { isError?: boolean }).isError) {
    for (const change of checkpoint.changes ?? []) { if (change.outcome !== 'cancelled') change.outcome = 'failure'; change.attribution = 'unattributed' }
    if (checkpoint.changes?.length) checkpoint.state.reasons.add('authoritative tool result failed after filesystem effects')
    if (checkpoint.emptyPatch) {
      checkpoint.emptyPatch = false
      checkpoint.patchCommits = undefined
      checkpoint.commitInvalid = true
      checkpoint.state.reasons.add('authoritative apply_patch result failed; attribution unavailable')
    }
  }
}
/** Validate canonical DSH commit bytes; a successful call alone does not prove disk contents. */
export function confirmToolCommit(checkpoint: ExecutionCheckpoint, result: unknown): void {
  const value = result && typeof result === 'object' ? (result as { value?: unknown }).value : undefined
  const commit = value as { path?: unknown; before?: unknown; after?: unknown } | undefined
  if (!commit || typeof commit.path !== 'string' || (commit.before !== null && typeof commit.before !== 'string') || typeof commit.after !== 'string'
    || toRelative(path.resolve(commit.path), checkpoint.root) !== checkpoint.target) {
    checkpoint.state.reasons.add('canonical file commit payload unavailable or target mismatch')
    checkpoint.commitInvalid = true
    return
  }
  checkpoint.commit = { before: commit.before === null ? null : hashText(commit.before), after: hashText(commit.after) }
}
/** Validate canonical DSH apply_patch commit bytes; a successful call alone does not prove full application. */
export function confirmPatchCommit(checkpoint: ExecutionCheckpoint, result: unknown, declaredPatchTargets?: readonly string[] | null): void {
  const invalid = (reason: string) => { checkpoint.state.reasons.add(reason); checkpoint.commitInvalid = true }
  const metadataInvalid = () => invalid('canonical apply_patch operation metadata unavailable or inconsistent')
  const value = result && typeof result === 'object' ? (result as { value?: unknown }).value : undefined
  const patch = value as { phase?: unknown; cancelled?: unknown; operations?: unknown; affectedPaths?: unknown } | undefined
  if (!patch || typeof patch !== 'object' || patch.phase !== 'commit' || typeof patch.cancelled !== 'boolean' || !Array.isArray(patch.operations)
    || !Array.isArray(patch.affectedPaths) || patch.affectedPaths.some((entry) => typeof entry !== 'string')) {
    invalid('canonical apply_patch commit payload unavailable or incomplete')
    return
  }
  if (patch.cancelled) { invalid('apply_patch cancelled; attribution unavailable'); return }
  if (patch.operations.length === 0) {
    // A genuinely empty patch is not attribution, but it must not poison a
    // turn either. Admit it only when every observable agrees it was empty:
    // a non-error canonical commit, dense empty operation/affected lists,
    // explicit information that the dispatched input declared no targets,
    // and (checked again at checkpoint end) no filesystem change in-window.
    const denseEmpty = (value: unknown) => Array.isArray(value) && value.length === 0 && Object.keys(value).length === 0
    const declared = declaredPatchTargets !== undefined ? declaredPatchTargets : checkpoint.patchDeclaredTargets
    const resultFailed = !!result && typeof result === 'object' && (result as { isError?: unknown }).isError === true
    if (resultFailed || !denseEmpty(patch.affectedPaths)) { invalid(resultFailed ? 'apply_patch commit contains no operations; attribution unavailable' : 'canonical apply_patch affectedPaths disagree with committed changes'); return }
    if (!denseEmpty(patch.operations) || !denseEmpty(declared)) { invalid('apply_patch commit contains no operations; attribution unavailable'); return }
    checkpoint.emptyPatch = true
    checkpoint.patchCommits = new Map()
    return
  }
  const commits = new Map<string, { before: string | null; after: string | null }>()
  const kinds = ['add', 'update', 'delete', 'move']
  const statuses = ['completed', 'failed', 'unknown', 'skipped']
  let previousPatchLine = 0
  for (const [position, entry] of patch.operations.entries()) {
    const operation = entry as { index?: unknown; kind?: unknown; path?: unknown; destination?: unknown; patchLine?: unknown; status?: unknown; changes?: unknown } | undefined
    if (!operation || typeof operation !== 'object'
      || operation.index !== position || typeof operation.kind !== 'string' || !kinds.includes(operation.kind)
      || typeof operation.path !== 'string' || operation.path === ''
      || !Number.isInteger(operation.patchLine) || (operation.patchLine as number) < 1 || (operation.patchLine as number) <= previousPatchLine
      || !statuses.includes(operation.status as string)
      || (operation.kind === 'move' ? (typeof operation.destination !== 'string' || operation.destination === '') : operation.destination !== undefined)) {
      metadataInvalid()
      return
    }
    previousPatchLine = operation.patchLine as number
    if (operation.status !== 'completed') {
      invalid('apply_patch did not complete every operation; attribution unavailable')
      return
    }
    if (!Array.isArray(operation.changes) || operation.changes.length === 0) {
      invalid('canonical apply_patch change payload unavailable')
      return
    }
    const operationAbs = resolveFileInRoot(checkpoint.root, operation.path)
    const destinationAbs = operation.destination === undefined ? undefined : resolveFileInRoot(checkpoint.root, operation.destination as string)
    if (!operationAbs || (operation.kind === 'move' && !destinationAbs)) { invalid('apply_patch change path outside workspace scope'); return }
    const operationFile = toRelative(operationAbs, checkpoint.root)
    const destinationFile = destinationAbs ? toRelative(destinationAbs, checkpoint.root) : undefined
    const expectedFiles = operation.kind === 'move' ? [operationFile, destinationFile!] : [operationFile]
    if (operation.changes.length !== expectedFiles.length) { metadataInvalid(); return }
    const operationChanges = new Set<string>()
    for (const raw of operation.changes) {
      const change = raw as { path?: unknown; before?: unknown; after?: unknown } | undefined
      if (!change || typeof change !== 'object' || typeof change.path !== 'string'
        || (change.before !== null && typeof change.before !== 'string') || (change.after !== null && typeof change.after !== 'string')) {
        invalid('canonical apply_patch change payload unavailable')
        return
      }
      const abs = resolveFileInRoot(checkpoint.root, change.path)
      if (!abs) { invalid('apply_patch change path outside workspace scope'); return }
      const file = toRelative(abs, checkpoint.root)
      if (!expectedFiles.includes(file) || operationChanges.has(file)) { metadataInvalid(); return }
      operationChanges.add(file)
      if (commits.has(file)) { invalid('apply_patch targets overlap within one call; attribution unavailable'); return }
      const patternValid = operation.kind === 'add' ? change.after !== null
        : operation.kind === 'delete' ? change.before !== null && change.after === null
        : operation.kind === 'move' ? file === destinationFile ? change.after !== null : change.before !== null && change.after === null
        : change.before !== null && change.after !== null
      if (!patternValid) { metadataInvalid(); return }
      const before = change.before === null ? null : hashText(change.before as string)
      const after = change.after === null ? null : hashText(change.after as string)
      if ((before === null && after === null) || (before !== null && before === after)) {
        invalid('canonical apply_patch change payload unavailable')
        return
      }
      commits.set(file, { before, after })
    }
    if (operationChanges.size !== expectedFiles.length) { metadataInvalid(); return }
  }
  const affected = new Set<string>()
  for (const entry of patch.affectedPaths) {
    if (typeof entry !== 'string') { invalid('canonical apply_patch affectedPaths disagree with committed changes'); return }
    const abs = resolveFileInRoot(checkpoint.root, entry as string)
    const file = abs ? toRelative(abs, checkpoint.root) : undefined
    if (!file || affected.has(file)) { invalid('canonical apply_patch affectedPaths disagree with committed changes'); return }
    affected.add(file)
  }
  if (affected.size !== commits.size || [...affected].some((file) => !commits.has(file))) {
    invalid('canonical apply_patch affectedPaths disagree with committed changes')
    return
  }
  checkpoint.patchCommits = commits
}
export async function beginCheckpoint(root: string, owner: BaselineOwner | undefined, tool: string, target?: string, signal?: AbortSignal, options?: { patch?: boolean; patchDeclaredTargets?: readonly string[] | null }): Promise<ExecutionCheckpoint> {
  root = normalizeDrive(path.resolve(root))
  const state = stateFor(root, owner)
  if (state.active++) state.reasons.add('overlapping execution windows; attribution unavailable')
  const active = activeRoots.get(root) ?? new Set<State>()
  if (active.size) {
    state.reasons.add('overlapping execution windows; attribution unavailable')
    for (const other of active) other.reasons.add('overlapping execution windows; attribution unavailable')
  }
  active.add(state); activeRoots.set(root, active)
  const before = await snapshotWorkspace(root, signal)
  account(state, before)
  if (state.last) for (const change of snapshotChanges(state.last, before)) {
    append(state, [{ ...change, attribution: 'unattributed', tool: 'between-checkpoints', outcome: 'verification' }])
    state.reasons.add('workspace changed outside an observed execution')
  }
  // A general executable may write outside the root, excluded trees or continue in background.
  if (!['edit', 'write', 'read', 'read_image'].includes(tool) && !options?.patch) state.reasons.add('general execution has no confined filesystem mutation contract')
  return { root, state, before, tool, target: target && toRelative(path.resolve(target), root), patch: options?.patch, patchDeclaredTargets: options?.patchDeclaredTargets }
}
export async function endCheckpoint(checkpoint: ExecutionCheckpoint, outcome: ChangeEvidence['outcome']): Promise<ChangeEvidence[]> {
  const { state, root, before, target, tool } = checkpoint
  // Cleanup gets its own bounded budget even after the tool's caller cancelled.
  const after = await snapshotWorkspace(root)
  if (state.disposed) return []
  account(state, after)
  if (checkpoint.commit && target) {
    const beforeHash = before.files.get(target)?.split(':')[1] ?? null
    const afterHash = after.files.get(target)?.split(':')[1]
    if (beforeHash !== checkpoint.commit.before || afterHash !== checkpoint.commit.after) {
      checkpoint.commitInvalid = true
      state.reasons.add('canonical commit bytes disagree with execution checkpoints; possible concurrent writer')
    }
  }
  if (checkpoint.patchCommits) {
    for (const [file, expected] of checkpoint.patchCommits) {
      const beforeHash = before.files.get(file)?.split(':')[1] ?? null
      const afterHash = after.files.get(file)?.split(':')[1] ?? null
      if (beforeHash !== expected.before || afterHash !== expected.after) {
        checkpoint.commitInvalid = true
        state.reasons.add('canonical commit bytes disagree with execution checkpoints; possible concurrent writer')
      }
    }
  }
  if (checkpoint.emptyPatch) {
    // The empty commit is admitted only if this whole window stayed empty:
    // a successful outcome, complete snapshots on both sides with no diff,
    // and no overlapping/reentrant window. State reasons are monotonic, so
    // an overlap recorded earlier in the turn stays visible here as well.
    const overlapping = state.active !== 1 || state.reasons.has('overlapping execution windows; attribution unavailable')
    if (outcome !== 'success' || !before.complete || !after.complete || overlapping || snapshotChanges(before, after).length) {
      checkpoint.emptyPatch = false
      checkpoint.patchCommits = undefined
      checkpoint.commitInvalid = true
      state.reasons.add('canonical empty apply_patch commit disagrees with execution checkpoints; possible concurrent writer')
    }
  } else if ((checkpoint.patch || tool === 'apply_patch') && !checkpoint.patchCommits && !checkpoint.commitInvalid) {
    // Any apply_patch that exits without validated commit evidence (tool
    // error, throw, cancellation, or malformed input before confirm) must fail
    // closed even when the in-root window shows no filesystem change.
    checkpoint.commitInvalid = true
    const declaredEmpty = Array.isArray(checkpoint.patchDeclaredTargets) && checkpoint.patchDeclaredTargets.length === 0
    state.reasons.add(declaredEmpty
      ? 'apply_patch commit contains no operations; attribution unavailable'
      : 'apply_patch exited without validated commit evidence; attribution unavailable')
  }
  const changes = snapshotChanges(before, after).map((change): ChangeEvidence => ({ ...change, tool, outcome,
    attribution: outcome === 'success' && !checkpoint.commitInvalid && !state.reasons.has('overlapping execution windows; attribution unavailable')
      && (target === change.file || checkpoint.targets?.includes(change.file) || checkpoint.patchCommits?.has(change.file)) && state.active === 1 ? 'tool-target' : 'unattributed',
  }))
  for (const change of changes) if (change.attribution === 'unattributed') state.reasons.add('observed changes have uncertain authorship')
  append(state, changes)
  checkpoint.changes = changes
  state.last = after
  state.active = Math.max(0, state.active - 1)
  state.completedWindows++
  if (!state.active) activeRoots.get(root)?.delete(state)
  if (!activeRoots.get(root)?.size) activeRoots.delete(root)
  return changes
}
export async function auditCoverage(root: string, owner?: BaselineOwner): Promise<EvidenceCoverage> {
  const state = stateFor(root, owner)
  if (!state.completedWindows) state.reasons.add('no execution checkpoints available')
  const after = await snapshotWorkspace(root)
  account(state, after)
  if (state.last) for (const change of snapshotChanges(state.last, after)) {
    append(state, [{ ...change, attribution: 'unattributed', tool: 'between-checkpoints', outcome: 'verification' }])
    state.reasons.add('workspace changed outside an observed execution')
  }
  state.last = after
  const reasons = [...state.reasons, ...(state.active ? ['execution still active at verification'] : [])]
  return { digest: snapshotDigest(after), status: reasons.length ? 'incomplete' : 'complete', scope: 'bounded-workspace-source-tree', exclusions: [...CHECKPOINT_EXCLUSIONS], reasons,
    changes: structuredClone(state.changes), checkpoints: state.checkpoints, bytesHashed: state.bytes, elapsedMs: state.elapsedMs }
}
export function evidenceFiles(root: string, owner?: BaselineOwner): string[] { return [...new Set(stateFor(root, owner).changes.map((c) => path.resolve(root, c.file)))] }
export function evidenceRoots(owner?: BaselineOwner): string[] { return [...(states.get(owner ?? GLOBAL)?.keys() ?? [])] }
export function hasEvidence(root: string, owner?: BaselineOwner): boolean { return !!states.get(owner ?? GLOBAL)?.has(normalizeDrive(path.resolve(root))) }
export function clearEvidence(owner?: BaselineOwner): void {
  directCheckpoints.delete(owner ?? GLOBAL)
  for (const [root, state] of states.get(owner ?? GLOBAL) ?? []) {
    state.disposed = true
    activeRoots.get(root)?.delete(state)
    if (!activeRoots.get(root)?.size) activeRoots.delete(root)
  }
  states.delete(owner ?? GLOBAL)
}
export function disposeEvidence(): void { for (const key of states.keys()) clearEvidence(key) }

