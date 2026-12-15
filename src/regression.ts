/** DSH filesystem lifecycle adapter for regression baselines. */

import path from 'node:path'
import { lstat } from 'node:fs/promises'
import {
  consumeMutation,
  cancelMutation,
  ensureBaseline,
  hasBaseline,
  markTurnEdited,
  noteMutation,
  ownerFromActor,
  type BaselineOwner,
} from './baseline.js'
import { managerForRoot } from './manager.js'
import { prepareQualityBaseline } from './quality.js'
import { assertSafeFile, findRepoRoot, findWorkspaceRoot, normalizeDrive, resolveFileInRoot } from './workspace.js'
import { anchorEvidence, hasEvidence, snapshotWorkspace, beginDirectCheckpoint, finishDirectCheckpoint } from './evidence.js'

interface DisplayTarget {
  displayPath?: string
}
const executionDirectories = new WeakMap<object, string>()
const outerMutationActors = new WeakSet<object>()
export function endMutationDispatch(actor: object): void { outerMutationActors.delete(actor) }

interface ResolvedFile { root: string; abs: string }
const patchTrackingByActor = new WeakMap<object, { owner: BaselineOwner | undefined; candidates: Set<string> }>()
const patchCandidateCounts = new Map<BaselineOwner, Map<string, number>>()
const PATCH_GLOBAL_OWNER = 'dsh-lint-loop:patch-global'
function candidateKey(absPath: string): string { return normalizeDrive(path.resolve(absPath)) }
function patchOwnerKey(owner: BaselineOwner | undefined): BaselineOwner { return owner ?? PATCH_GLOBAL_OWNER }

/**
 * Register the candidate files of an in-flight apply_patch dispatch so the
 * compatibility intent/observation listeners cannot claim them as edits
 * before the authoritative tool result proves the committed patch.
 */
export function beginPatchTracking(actor: object, owner: BaselineOwner | undefined, absPaths: readonly string[]): void {
  if (patchTrackingByActor.has(actor)) endPatchTracking(actor)
  const candidates = new Set(absPaths.map(candidateKey))
  patchTrackingByActor.set(actor, { owner, candidates })
  const key = patchOwnerKey(owner)
  let counts = patchCandidateCounts.get(key)
  if (!counts) { counts = new Map(); patchCandidateCounts.set(key, counts) }
  for (const file of candidates) counts.set(file, (counts.get(file) ?? 0) + 1)
}

export function endPatchTracking(actor: object): void {
  const tracking = patchTrackingByActor.get(actor)
  if (!tracking) return
  patchTrackingByActor.delete(actor)
  const key = patchOwnerKey(tracking.owner)
  const counts = patchCandidateCounts.get(key)
  if (!counts) return
  for (const file of tracking.candidates) {
    const next = (counts.get(file) ?? 0) - 1
    if (next > 0) counts.set(file, next); else counts.delete(file)
  }
  if (counts.size === 0) patchCandidateCounts.delete(key)
}

function isPatchCandidate(actor: unknown, owner: BaselineOwner | undefined, absPath: string): boolean {
  const file = candidateKey(absPath)
  if (actor && typeof actor === 'object' && patchTrackingByActor.get(actor)?.candidates.has(file)) return true
  return (patchCandidateCounts.get(patchOwnerKey(owner))?.get(file) ?? 0) > 0
}

async function captureBaseline(resolved: ResolvedFile, owner: BaselineOwner | undefined, signal: AbortSignal | undefined): Promise<void> {
  await prepareQualityBaseline(resolved.root, owner, signal).catch(() => undefined)
  if (!hasEvidence(resolved.root, owner)) anchorEvidence(resolved.root, owner, await snapshotWorkspace(resolved.root, signal))
  const manager = managerForRoot(resolved.root)
  if (!hasBaseline(owner, resolved.abs)) {
    const previous = manager.findingsFor(resolved.abs)
    try {
      await assertSafeFile(resolved.root, resolved.abs)
      let absent = false
      try { await lstat(resolved.abs) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') absent = true; else throw error }
      const current = absent ? [] : await manager.lintFile(resolved.abs, signal)
      ensureBaseline(owner, resolved.abs, current, true)
    } catch {
      ensureBaseline(owner, resolved.abs, previous, false)
    }
  }
}

function actorSignal(actor: unknown): AbortSignal | undefined {
  return actor && typeof actor === 'object' ? (actor as { signal?: AbortSignal }).signal : undefined
}
/** Latest DSH keeps cwd in workingDirectory projections, not the immutable header. */
export function bindActorCwd(actor: object, cwd: string): void { executionDirectories.set(actor, cwd) }

export function actorCwd(actor: unknown): string | undefined {
  if (!actor || typeof actor !== 'object') return undefined
  const bound = executionDirectories.get(actor)
  if (bound) return bound
  const candidate = actor as {
    header?: { cwd?: string }
    session?: { header?: { cwd?: string } }
    agent?: { header?: { cwd?: string }; session?: { header?: { cwd?: string } } }
  }
  return candidate.agent?.session?.header?.cwd
    ?? candidate.agent?.header?.cwd
    ?? candidate.session?.header?.cwd
    ?? candidate.header?.cwd
}

/** Resolve an event target the same way the existing tools resolve display paths. */
export async function resolveObservedFile(
  displayPath: string,
  actor?: unknown,
): Promise<{ root: string; abs: string } | null> {
  const absolute = path.resolve(actorCwd(actor) ?? process.cwd(), displayPath)
  const root = actorCwd(actor) ? await findWorkspaceRoot(actorCwd(actor)!) : await findRepoRoot(path.dirname(absolute))
  if (!root) return null
  const abs = resolveFileInRoot(root, absolute)
  return abs ? { root, abs } : null
}

/**
 * Candidate paths an apply_patch call may touch, extracted before dispatch so
 * per-file lint baselines exist first. This mirrors the committed DSH parser's
 * header rules only for baseline acquisition; committed tool results decide attribution.
 */
export function patchTargetPaths(input: unknown): string[] {
  if (typeof input !== 'string') return []
  let lines = input.trim().split(/\r?\n/u)
  const first = lines[0], last = lines.at(-1)
  if (['<<EOF', "<<'EOF'", '<<"EOF"'].includes(first ?? '') && last?.endsWith('EOF') && lines.length >= 4) lines = lines.slice(1, -1)
  const found = new Set<string>()
  let mode: 'none' | 'add' | 'update' | 'delete' = 'none'
  let hunkStarted = false, moved = false
  const ADD = '*** Add File: ', DELETE = '*** Delete File: ', UPDATE = '*** Update File: ', MOVE = '*** Move to: '
  for (let index = 1; index < lines.length - 1; index++) {
    const raw = (lines[index] ?? '').replace(/\r$/u, '')
    const header = mode === 'update' ? raw.trimEnd() : raw.trim()
    if (header === '*** End Patch') break
    if (header.startsWith(ADD)) { mode = 'add'; found.add(header.slice(ADD.length)); continue }
    if (header.startsWith(DELETE)) { mode = 'delete'; found.add(header.slice(DELETE.length)); continue }
    if (header.startsWith(UPDATE)) { mode = 'update'; hunkStarted = false; moved = false; found.add(header.slice(UPDATE.length)); continue }
    if (mode !== 'update') continue
    if (!moved && !hunkStarted && header.startsWith(MOVE)) { moved = true; found.add(header.slice(MOVE.length)); continue }
    if (header === '') { hunkStarted = true; continue }
    if (header === '@@' || header.startsWith('@@ ') || header === '*** End of File') { if (header !== '*** End of File') hunkStarted = true; continue }
    hunkStarted = true
  }
  found.delete('')
  return [...found]
}

/**
 * Explicit declared-mutation information for a dispatched apply_patch input:
 * the target paths it declares, or null when the input is not a patch
 * envelope at all (missing, non-string, or unterminated). Evidence treats
 * null as malformed and fails closed; only an envelope with no target
 * headers yields [].
 */
export function patchDeclaredTargets(input: unknown): string[] | null {
  if (typeof input !== 'string') return null
  let lines = input.trim().split(/\r?\n/u)
  const first = lines[0], last = lines.at(-1)
  if (['<<EOF', "<<'EOF'", '<<"EOF"'].includes(first ?? '') && last?.endsWith('EOF') && lines.length >= 4) lines = lines.slice(1, -1)
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') return null
  return patchTargetPaths(input)
}

/**
 * Capture the pre-mutation findings before a DSH file tool dispatch (or an
 * older filesystem intent hook). Linter failure must never block the write;
 * the compatibility fallback uses the manager's last known store entry.
 */
export async function prepareMutation(displayPath: string | undefined, actor: unknown, outerCheckpoint = false): Promise<void> {
  if (outerCheckpoint && actor && typeof actor === 'object') outerMutationActors.add(actor)
  if (!displayPath) return
  const resolved = await resolveObservedFile(displayPath, actor)
  if (!resolved) return
  const owner = ownerFromActor(actor)
  const signal = actorSignal(actor)
  await captureBaseline(resolved, owner, signal)
  noteMutation(owner, resolved.abs)
  if (actor && typeof actor === 'object' && !outerMutationActors.has(actor)) {
    await beginDirectCheckpoint(resolved.root, owner, resolved.abs, signal)
  }
}

/**
 * Capture only the authoritative pre-edit lint baseline for an apply_patch
 * candidate. Unlike prepareMutation this registers no pending mutation and
 * begins no direct checkpoint, so later observations cannot claim the file
 * as edited when the patch is partial, cancelled or otherwise unverified.
 */
export async function preparePatchBaseline(displayPath: string | undefined, actor: unknown): Promise<string | null> {
  if (!displayPath) return null
  const resolved = await resolveObservedFile(displayPath, actor)
  if (!resolved) return null
  await captureBaseline(resolved, ownerFromActor(actor), actorSignal(actor))
  return resolved.abs
}

/**
 * Compatibility intent entry point: an in-flight apply_patch execution owns
 * its candidates, so its intents only refresh baselines instead of
 * re-registering pending mutation candidates.
 */
export async function prepareIntentMutation(displayPath: string | undefined, actor: unknown): Promise<void> {
  if (!displayPath) return
  const owner = ownerFromActor(actor)
  const resolved = await resolveObservedFile(displayPath, actor).catch(() => null)
  if (resolved && isPatchCandidate(actor, owner, resolved.abs)) {
    await captureBaseline(resolved, owner, actorSignal(actor))
    return
  }
  await prepareMutation(displayPath, actor)
}

/** Confirm and record an edit/write after the DSH tool call returned successfully. */
export async function recordSuccessfulToolMutation(
  displayPath: string | undefined,
  actor: unknown,
): Promise<{ owner: BaselineOwner | undefined; abs: string } | null> {
  if (!displayPath) return null
  const resolved = await resolveObservedFile(displayPath, actor)
  if (!resolved) return null
  const owner = ownerFromActor(actor)
  consumeMutation(owner, resolved.abs)
  markTurnEdited(owner, resolved.abs)
  await finishDirectCheckpoint(owner, resolved.abs, 'success')
  return { owner, abs: resolved.abs }
}

/** Cancel a failed DSH edit/write without leaving it in turn repair scope. */
export async function cancelToolMutation(displayPath: string | undefined, actor: unknown): Promise<void> {
  if (!displayPath) return
  const resolved = await resolveObservedFile(displayPath, actor)
  if (!resolved) return
  cancelMutation(ownerFromActor(actor), resolved.abs)
  await finishDirectCheckpoint(ownerFromActor(actor), resolved.abs, 'failure')
}

/**
 * Mark a mutation after fs/observed. The boolean tells callers whether the
 * event was tied to a modern intent hook or is a legacy/hand-test event.
 */
export function finishObservedMutation(
  target: DisplayTarget | undefined,
  actor: unknown,
): { owner: BaselineOwner | undefined; abs: string; mutation: boolean; suppressed?: boolean } | null {
  const displayPath = target?.displayPath
  if (!displayPath) return null
  const owner = ownerFromActor(actor)
  const abs = path.resolve(actorCwd(actor) ?? process.cwd(), displayPath)
  // An in-flight patch owns this observation: preserve section/dirty
  // handling in the caller, but neither consume pending state nor mark the
  // file edited before the authoritative patch result arrives.
  if (isPatchCandidate(actor, owner, abs)) return { owner, abs, mutation: false, suppressed: true }
  const mutation = consumeMutation(owner, abs)
  if (mutation) markTurnEdited(owner, abs)
  void finishDirectCheckpoint(owner, abs, 'success').catch(() => undefined)
  return { owner, abs, mutation }
}
