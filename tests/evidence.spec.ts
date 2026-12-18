import path from 'node:path'
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { apply } from '../src/index.js'
import { ensureBaseline, ownerFromActor, turnEditedFiles } from '../src/baseline.js'
import { applyConfig } from '../src/config.js'
import { auditCoverage, beginCheckpoint, confirmPatchCommit, endCheckpoint, snapshotWorkspace, snapshotChanges, snapshotDigest } from '../src/evidence.js'
import * as evidence from '../src/evidence.js'
import { clearGateState, handleTurnEnded } from '../src/gate.js'
import { disposeAllManagers, managerForRoot } from '../src/manager.js'
import { currentQualityReceipt, prepareQualityBaseline, qualityReceipt, verifyQuality } from '../src/quality.js'
import { staticImpactProvider } from '../src/quality-plan.js'
import { beginPatchTracking, endPatchTracking, finishObservedMutation, patchTargetPaths, prepareMutation, recordSuccessfulToolMutation } from '../src/regression.js'
import { repairStatus, repairTurn } from '../src/repair.js'
import { createLintSection } from '../src/section.js'
import { runProcess } from '../src/runner.js'
import { tools } from '../src/tools.js'
import { fakeLinterPath, makeFixtureRepo } from './helpers/fixtures.js'

const fakeQuality = await readFile(new URL('./helpers/fakeQuality.mjs', import.meta.url), 'utf8')
afterEach(async () => { clearGateState(); await disposeAllManagers(); applyConfig(); vi.restoreAllMocks() })
async function fixture(git = true) {
  const repo = await makeFixtureRepo()
  if (!git) await rm(path.join(repo.root, '.git'), { recursive: true })
  await repo.write('package.json', '{"type":"module","scripts":{"test":"vitest run"}}')
  await repo.write('eslint.config.mjs', 'export default []')
  await repo.write('tsconfig.json', '{}')
  await repo.write('node_modules/typescript/package.json', '{"type":"module"}')
  await repo.write('node_modules/typescript/bin/tsc', fakeQuality)
  await repo.write('node_modules/vitest/vitest.mjs', fakeQuality)
  const file = await repo.write('src/a.ts', 'export const a = 1\n// lint: error old historical debt\n')
  await repo.write('tests/a.spec.ts', 'import { a } from "../src/a.js"\n// case: a PASS\n')
  const actor = { agent: { session: { id: repo.root, header: { cwd: repo.root } } } }
  applyConfig({ linterPath: { eslint: fakeLinterPath() } })
  return { repo, file, actor, owner: ownerFromActor(actor)! }
}
function mount(options: { autoInject?: boolean; settleMs?: number } = {}) {
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  let dispose: (() => void) | undefined
  let getSectionText = () => ''
  apply({
    effect(fn) { dispose = fn() || undefined }, tools: { register() { return () => {} } },
    systemPrompt: {
      section(registered) {
        const text = registered.text
        getSectionText = typeof text === 'function' ? () => text(undefined) : () => text
        return () => {}
      },
    },
    on(name, listener) { listeners.set(name, listener); return () => {} },
  }, { autoInject: options.autoInject ?? false, ...(options.settleMs === undefined ? {} : { settleMs: options.settleMs }), linterPath: { eslint: fakeLinterPath() } })
  return { execute: listeners.get('tools/execute')!, result: listeners.get('tools/result')!, observed: listeners.get('fs/observed')!, editIntent: listeners.get('fs/edit-intent')!, sectionText: () => getSectionText(), dispose: () => dispose?.() }
}
async function edit(f: Awaited<ReturnType<typeof fixture>>, content = 'export const a = 2\n// lint: error old historical debt\n') {
  await prepareMutation(f.file, f.actor)
  await f.repo.write('src/a.ts', content)
  await recordSuccessfulToolMutation(f.file, f.actor)
}
function patchResult(operations: Array<{ kind?: string; path?: string; destination?: string; index?: number; patchLine?: number; status?: string; changes?: Array<{ path: string; before: string | null; after: string | null }> }>, affectedPaths?: string[]) {
  return {
    isError: false,
    value: {
      phase: 'commit', cancelled: false,
      affectedPaths: affectedPaths ?? [...new Set(operations.flatMap((op) => (op.changes ?? []).map((change) => change.path)))],
      operations: operations.map((op, index) => ({
        index: op.index ?? index, kind: op.kind ?? 'update', path: op.path ?? op.changes?.[0]?.path ?? '',
        ...(op.destination === undefined ? {} : { destination: op.destination }), patchLine: op.patchLine ?? 2 + index * 4,
        status: op.status ?? 'completed', ...(op.changes === undefined ? {} : { changes: op.changes }),
      })),
    },
    content: [],
  }
}
describe('bounded read-only evidence', () => {
  it.each([true, false])('preserves pre-existing dirty bytes with git=%s and proves direct edits', async (git) => {
    const f = await fixture(git)
    const old = await f.repo.write('dirty.txt', 'pre-existing unsaved work')
    const alias = process.platform === 'win32' ? f.repo.root.toUpperCase() : path.join(f.repo.root, '.')
    const physical = await snapshotWorkspace(f.repo.root), aliased = await snapshotWorkspace(alias)
    expect(aliased.complete).toBe(true)
    expect(snapshotDigest(aliased)).toBe(snapshotDigest(physical))
    await edit(f)
    const receipt = await verifyQuality(f.repo.root, f.owner)
    expect(receipt.finalVerdict).toBe('clean')
    expect(receipt.evidenceCoverage.status).toBe('complete')
    expect(receipt.changedFiles).toEqual(['src/a.ts'])
    expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', attribution: 'tool-target', operation: 'modified' })
    expect(receipt.evidenceCoverage.changes[0].before).not.toBe(receipt.evidenceCoverage.changes[0].after)
    expect(await readFile(old, 'utf8')).toBe('pre-existing unsaved work')
    expect(receipt.ignoredHistoricalDebt).toHaveLength(1)
  })
  it('covers additions, deletions, cross-directory renames and mode changes without Git', async () => {
    const f = await fixture(false)
    const before = await snapshotWorkspace(f.repo.root)
    await mkdir(path.join(f.repo.root, 'other'))
    await rename(f.file, path.join(f.repo.root, 'other/renamed.ts'))
    await f.repo.write('new.txt', 'new')
    const changes = snapshotChanges(before, await snapshotWorkspace(f.repo.root))
    expect(changes.map(({ file, operation }) => ({ file, operation }))).toEqual([
      { file: 'new.txt', operation: 'added' }, { file: 'other/renamed.ts', operation: 'added' }, { file: 'src/a.ts', operation: 'deleted' },
    ])
    expect(snapshotDigest(before)).toMatch(/^[a-f0-9]{64}$/)
  })
  it('establishes an authoritative empty lint baseline for a genuinely new direct-write target', async () => {
    const f = await fixture(false)
    const created = path.join(f.repo.root, 'src/created.ts')
    await prepareMutation(created, f.actor)
    await f.repo.write('src/created.ts', 'export const created = 1\n')
    await recordSuccessfulToolMutation(created, f.actor)
    const receipt = await verifyQuality(f.repo.root, f.owner)
    expect(receipt.finalVerdict).toBe('clean')
    expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/created.ts', operation: 'added', attribution: 'tool-target' })
  })
  it('does not blame or repair concurrent external changes during a direct call', async () => {
    const f = await fixture()
    await prepareMutation(f.file, f.actor)
    await f.repo.write('src/a.ts', 'export const a = 2\n// lint: error fresh new [fixable]\n')
    const external = await f.repo.write('external.ts', '// type: TS2322 external modification\n')
    await recordSuccessfulToolMutation(f.file, f.actor)
    const receipt = await verifyQuality(f.repo.root, f.owner)
    expect(receipt.finalVerdict).toBe('incomplete')
    expect(receipt.newlyIntroducedRegressions).toEqual([])
    expect(receipt.unattributedFindings.length).toBeGreaterThan(0)
    expect(receipt.changedFiles).toEqual(['external.ts', 'src/a.ts'])
    expect(turnEditedFiles(f.owner)).toEqual([f.file])
    expect((await repairTurn(f.repo.root, f.owner)).stoppedBecause).toBe('baseline-unavailable')
    expect(await readFile(external, 'utf8')).toContain('external modification')
  })
  it('connects the baseline to the first dispatch instead of blaming an intervening writer', async () => {
    const f = await fixture()
    await prepareQualityBaseline(f.repo.root, f.owner)
    await f.repo.write('src/a.ts', 'export const a = 1\n// type: TS2322 external before dispatch\n')
    await edit(f, 'export const a = 2\n// type: TS2322 external before dispatch\n')
    const receipt = await verifyQuality(f.repo.root, f.owner)
    expect(receipt.finalVerdict).toBe('incomplete')
    expect(receipt.newlyIntroducedRegressions).toEqual([])
    expect(receipt.evidenceCoverage.reasons).toContain('workspace changed outside an observed execution')
  })
  it('does not credit an external repair or reuse a stale CLEAN receipt', async () => {
    const f = await fixture()
    await edit(f, 'export const a = 2\n// type: TS2322 new error\n')
    expect((await verifyQuality(f.repo.root, f.owner)).finalVerdict).toBe('regression')
    await f.repo.write('src/a.ts', 'export const a = 1\n')
    const receipt = await verifyQuality(f.repo.root, f.owner)
    expect(receipt.finalVerdict).toBe('incomplete')
    expect(receipt.agentFixed).toEqual([])
    expect(receipt.evidenceCoverage.changes.at(-1)).toMatchObject({ attribution: 'unattributed', tool: 'between-checkpoints' })
  })
  it('invalidates a saved CLEAN receipt before a new verification runs', async () => {
    const f = await fixture()
    await edit(f)
    expect((await verifyQuality(f.repo.root, f.owner)).finalVerdict).toBe('clean')
    await f.repo.write('src/a.ts', 'external write')
    expect((await currentQualityReceipt(f.repo.root, f.owner))!.finalVerdict).toBe('incomplete')
    expect(qualityReceipt(f.repo.root, f.owner)!.finalVerdict).toBe('clean') // historical immutable evidence
  })
  it('refuses CLEAN when files change during the final verification sweep', async () => {
    const f = await fixture()
    await edit(f)
    const receipt = await verifyQuality(f.repo.root, f.owner, { provider: { async select(plan, files) {
      await f.repo.write('concurrent.txt', 'changed during checks')
      return staticImpactProvider.select(plan, files)
    } } })
    expect(receipt.finalVerdict).toBe('incomplete')
    expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('throughout verification')
  })
  it('joins the coverage audit to verification start without a concurrent-write gap', async () => {
    const f = await fixture()
    await edit(f)
    const original = evidence.snapshotWorkspace
    vi.spyOn(evidence, 'snapshotWorkspace').mockImplementationOnce(async (...args) => {
      await f.repo.write('between-audit-and-checks.txt', 'external concurrent write')
      return original(...args)
    })
    const receipt = await verifyQuality(f.repo.root, f.owner)
    expect(receipt.finalVerdict).toBe('incomplete')
    expect(receipt.evidenceCoverage.reasons).toContain('workspace changed between coverage audit and verification start')
    expect(receipt.newlyIntroducedRegressions).toEqual([])
  })
  it('rejects symlinks and never modifies their targets', async () => {
    const f = await fixture(), outside = await makeFixtureRepo()
    const external = await outside.write('a.ts', 'external bytes')
    await symlink(outside.root, path.join(f.repo.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    const snapshot = await snapshotWorkspace(f.repo.root)
    expect(snapshot.complete).toBe(false)
    expect(snapshot.files.has('linked/a.ts')).toBe(false)
    await expect(managerForRoot(f.repo.root).fixFile(path.join(f.repo.root, 'linked/a.ts'))).rejects.toThrow(/symlink/)
    expect(await readFile(external, 'utf8')).toBe('external bytes')
  })
  it('records real OS permission denial without changing workspace permissions', async () => {
    const f = await fixture()
    if (process.platform !== 'win32') {
      await chmod(f.file, 0)
      try { expect((await snapshotWorkspace(f.repo.root)).complete).toBe(false) }
      finally { await chmod(f.file, 0o600) }
    } else {
      const sid = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/S-1-[0-9-]+/)![0]
      execFileSync('icacls', [f.file, '/deny', `*${sid}:(R)`])
      try {
        const snapshot = await snapshotWorkspace(f.repo.root)
        expect(snapshot.complete).toBe(false)
        expect(snapshot.reasons.join(' ')).toContain('unreadable')
      } finally { execFileSync('icacls', [f.file, '/remove:d', `*${sid}`]) }
    }
  })
  it.each(['entries', 'bytes', 'file-bytes', 'cancel'])('fails closed on %s budget exhaustion', async (budget) => {
    const f = await fixture()
    if (budget === 'entries') applyConfig({ qualityMaxFiles: 1 })
    if (budget === 'bytes') applyConfig({ trackingMaxBytes: 1 })
    if (budget === 'file-bytes') {
      applyConfig({ trackingMaxFileBytes: 1 })
      for (let i = 0; i < 110; i++) await f.repo.write(`blocked-${i}.txt`, 'over budget')
    }
    const controller = new AbortController()
    if (budget === 'cancel') controller.abort()
    const snapshot = await snapshotWorkspace(f.repo.root, controller.signal)
    expect(snapshot.complete).toBe(false)
    expect(snapshot.reasons.length).toBeGreaterThan(0)
    expect(snapshot.bytes).toBeLessThanOrEqual(budget === 'bytes' ? 1 : 32 * 1024 * 1024)
    if (budget === 'file-bytes') {
      const checkpoint = await beginCheckpoint(f.repo.root, f.owner, 'read')
      await endCheckpoint(checkpoint, 'success')
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.reasons.length).toBeLessThanOrEqual(100)
      expect(coverage.reasons).toContain('reason budget exceeded')
    }
  })
  it('marks overlapping executions uncertain and isolates sessions/workspaces', async () => {
    const f = await fixture(), other = await fixture()
    const a = await beginCheckpoint(f.repo.root, f.owner, 'edit', f.file)
    const b = await beginCheckpoint(f.repo.root, 'other-session', 'bash')
    const overlap = await beginCheckpoint(f.repo.root, f.owner, 'edit', f.file)
    await f.repo.write('src/a.ts', 'export const a = 3')
    await endCheckpoint(overlap, 'success'); await endCheckpoint(a, 'success'); await endCheckpoint(b, 'success')
    expect((await auditCoverage(f.repo.root, f.owner)).status).toBe('incomplete')
    expect((await auditCoverage(f.repo.root, f.owner)).changes.every(c => c.attribution === 'unattributed')).toBe(true)
    await edit(other)
    expect((await verifyQuality(other.repo.root, other.owner)).finalVerdict).toBe('clean')
    expect((await auditCoverage(other.repo.root, f.owner)).changes).toEqual([])
  })
  it('isolates checkpoints for two real Git worktrees sharing one session id', async () => {
    const f = await fixture()
    const git = (args: string[]) => execFileSync('git', args, { cwd: f.repo.root, windowsHide: true, stdio: 'pipe' })
    git(['init', '--quiet'])
    git(['add', 'src/a.ts'])
    git(['-c', 'user.name=Evidence Fixture', '-c', 'user.email=evidence@example.invalid', 'commit', '--quiet', '-m', 'fixture'])
    const worktree = f.repo.root + '-worktree'
    git(['worktree', 'add', '--detach', worktree, 'HEAD'])
    try {
      const a = await beginCheckpoint(f.repo.root, f.owner, 'edit', f.file)
      const otherFile = path.join(worktree, 'src/a.ts')
      const b = await beginCheckpoint(worktree, f.owner, 'edit', otherFile)
      await f.repo.write('src/a.ts', 'first worktree')
      const { writeFile } = await import('node:fs/promises')
      await writeFile(otherFile, 'second worktree')
      await endCheckpoint(a, 'success'); await endCheckpoint(b, 'success')
      expect((await auditCoverage(f.repo.root, f.owner)).status).toBe('complete')
      expect((await auditCoverage(worktree, f.owner)).status).toBe('complete')
      expect(await readFile(f.file, 'utf8')).toBe('first worktree')
      expect(await readFile(otherFile, 'utf8')).toBe('second worktree')
    } finally {
      // These are newly created test fixtures. Do not run worktree remove/reset on user checkouts.
      await rm(worktree, { recursive: true, force: true })
    }
  })
  it('disposes in-flight checkpoints and retains final receipt only through turn/end', async () => {
    const f = await fixture()
    await edit(f)
    const receipt = await verifyQuality(f.repo.root, f.owner)
    const pending = await beginCheckpoint(f.repo.root, f.owner, 'bash')
    handleTurnEnded(f.actor.agent.session)
    await endCheckpoint(pending, 'cancelled')
    expect(qualityReceipt(f.repo.root, f.owner)).toEqual(receipt)
    await edit(f, 'export const a = 4')
    expect((await verifyQuality(f.repo.root, f.owner)).finalVerdict).toBe('clean')
  })
  it('does not report CLEAN with no tracked mutation or an out-of-root request', async () => {
    const f = await fixture()
    await prepareQualityBaseline(f.repo.root, f.owner)
    expect((await verifyQuality(f.repo.root, f.owner)).finalVerdict).toBe('incomplete')
    await edit(f)
    const receipt = await verifyQuality(f.repo.root, f.owner, { files: ['../escape.ts'] })
    expect(receipt.finalVerdict).toBe('incomplete')
    expect(receipt.evidenceCoverage.reasons).toContain('requested file outside workspace scope')
  })
  it('requires canonical commit bytes and rejects concurrent overwrite of the same target', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8')
      const after = 'export const a = 2\n'
      await mounted.execute({ ...f.actor, name: 'edit', arguments: { file_path: 'src/a.ts' } }, async () => {
        await f.repo.write('src/a.ts', after)
        // A concurrent writer wins after the tool committed its own bytes.
        await f.repo.write('src/a.ts', '// type: TS2322 external writer\n')
        return { isError: false, value: { path: f.file, before, after }, content: [] }
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.newlyIntroducedRegressions).toEqual([])
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical commit bytes disagree')
      expect(receipt.evidenceCoverage.changes[0].attribution).toBe('unattributed')
      expect((await repairTurn(f.repo.root, f.owner)).stoppedBecause).toBe('baseline-unavailable')
    } finally { mounted.dispose() }
  })
  it('uses tools/result when a post-dispatch policy fails after a successful file commit', async () => {
    const f = await fixture()
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    let dispose: (() => void) | undefined
    apply({ effect(fn) { dispose = fn() || undefined }, tools: { register() { return () => {} } }, systemPrompt: { section() { return () => {} } },
      on(name, fn) { listeners.set(name, fn); return () => {} },
    }, { autoInject: false, linterPath: { eslint: fakeLinterPath() } })
    const execution = { ...f.actor, name: 'edit', arguments: { file_path: 'src/a.ts' } }
    const before = await readFile(f.file, 'utf8'), after = 'export const a = 3\n'
    try {
      await listeners.get('tools/execute')!(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return { isError: false, value: { path: f.file, before, after } }
      })
      listeners.get('tools/result')!(execution, { isError: true })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ attribution: 'unattributed', outcome: 'failure' })
      expect(turnEditedFiles(f.owner)).toEqual([])
      expect(await readFile(f.file, 'utf8')).toBe(after)
    } finally { dispose?.() }
  })
  it('bounds accumulated event records', async () => {
    const f = await fixture()
    applyConfig({ qualityMaxFiles: 12, completionChecks: false })
    for (let i = 0; i < 14; i++) {
      const checkpoint = await beginCheckpoint(f.repo.root, f.owner, 'edit', f.file)
      await f.repo.write('src/a.ts', String(i))
      await endCheckpoint(checkpoint, 'success')
    }
    const coverage = await auditCoverage(f.repo.root, f.owner)
    expect(coverage.changes.length).toBeLessThanOrEqual(12)
    expect(coverage.reasons).toContain('change evidence event budget exceeded')
  })
  it('proves canonical apply_patch updates and reports newly introduced lint errors', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8')
      const after = 'export const a = 2\n// lint: error old historical debt\n// lint: error fresh-rule patch regression\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      // Verified patch targets are turn-edited immediately after execute success.
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('regression')
      expect(receipt.lint).toBe('regression')
      expect(receipt.evidenceCoverage.status).toBe('complete')
      expect(receipt.evidenceCoverage.reasons).toEqual([])
      expect(receipt.evidenceCoverage.changes).toEqual([expect.objectContaining({ file: 'src/a.ts', operation: 'modified', attribution: 'tool-target', tool: 'apply_patch', outcome: 'success' })])
      expect(receipt.newlyIntroducedRegressions).toEqual([expect.objectContaining({ check: 'lint', identity: expect.stringContaining('fresh-rule|patch regression') })])
      expect(receipt.unattributedFindings).toEqual([])
      expect(receipt.ignoredHistoricalDebt).toEqual([expect.objectContaining({ check: 'lint', identity: expect.stringContaining('old|historical debt') })])
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
    } finally { mounted.dispose() }
  })
  it('proves multi-file apply_patch updates and attributes every committed target', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const second = await f.repo.write('src/b.ts', 'export const b = 1\n// lint: warning old warning\n')
      const beforeA = await readFile(f.file, 'utf8'), beforeB = await readFile(second, 'utf8')
      const afterA = 'export const a = 2\n// lint: error old historical debt\n', afterB = 'export const b = 2\n// lint: warning old warning\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** Update File: src/b.ts\n@@\n-export const b = 1\n+export const b = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', afterA); await f.repo.write('src/b.ts', afterB)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before: beforeA, after: afterA }] }, { path: second, changes: [{ path: second, before: beforeB, after: afterB }] }])
      })
      expect(turnEditedFiles(f.owner)).toEqual([f.file, second])
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('clean')
      expect(receipt.evidenceCoverage.status).toBe('complete')
      expect(receipt.evidenceCoverage.changes.map(({ file, attribution, tool }) => ({ file, attribution, tool }))).toEqual([
        { file: 'src/a.ts', attribution: 'tool-target', tool: 'apply_patch' },
        { file: 'src/b.ts', attribution: 'tool-target', tool: 'apply_patch' },
      ])
      expect(turnEditedFiles(f.owner)).toEqual([f.file, second])
      expect(receipt.ignoredHistoricalDebt.length).toBeGreaterThanOrEqual(2)
    } finally { mounted.dispose() }
  })
  it('proves completed apply_patch moves and deletes from canonical before/after bytes', async () => {
    const f = await fixture(false), mounted = mount()
    try {
      const source = await f.repo.write('src/old.ts', 'export const oldName = 1\n')
      const removed = await f.repo.write('src/remove.ts', 'export const removeMe = 1\n'), beforeDelete = await readFile(removed, 'utf8')
      const before = await readFile(source, 'utf8'), destination = path.join(f.repo.root, 'src/moved.ts'), after = 'export const movedName = 1\n'
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/moved.ts\n@@\n-export const oldName = 1\n+export const movedName = 1\n*** End Patch' } }, async () => {
        await f.repo.write('src/moved.ts', after); await rm(source)
        return patchResult([{ kind: 'move', path: source, destination, changes: [{ path: destination, before: null, after }, { path: source, before, after: null }] }])
      })
      const moved = await auditCoverage(f.repo.root, f.owner)
      expect(moved.status).toBe('complete')
      expect(moved.changes.map(({ file, operation, attribution }) => ({ file, operation, attribution }))).toEqual([
        { file: 'src/moved.ts', operation: 'added', attribution: 'tool-target' },
        { file: 'src/old.ts', operation: 'deleted', attribution: 'tool-target' },
      ])
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Delete File: src/remove.ts\n*** End Patch' } }, async () => {
        await rm(removed)
        return patchResult([{ kind: 'delete', path: removed, changes: [{ path: removed, before: beforeDelete, after: null }] }])
      })
      const deleted = await auditCoverage(f.repo.root, f.owner)
      expect(deleted.status).toBe('complete')
      expect(deleted.changes.at(-1)).toMatchObject({ file: 'src/remove.ts', operation: 'deleted', attribution: 'tool-target', tool: 'apply_patch', outcome: 'success' })
      expect(turnEditedFiles(f.owner)).toEqual([destination])
    } finally { mounted.dispose() }
  })
  it('establishes an authoritative empty baseline before a fully committed apply_patch addition', async () => {
    const f = await fixture(), mounted = mount(), created = path.join(f.repo.root, 'src/created.ts')
    const after = 'export const created = 1\n'
    try {
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: src/created.ts\n+export const created = 1\n*** End Patch' } }, async () => {
        await f.repo.write('src/created.ts', after)
        return patchResult([{ kind: 'add', path: created, changes: [{ path: created, before: null, after }] }])
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('clean')
      expect(receipt.evidenceCoverage.status).toBe('complete')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/created.ts', operation: 'added', attribution: 'tool-target', tool: 'apply_patch' })
    } finally { mounted.dispose() }
  })
  it('proves a canonical apply_patch addition overwriting an observed existing file', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: src/a.ts\n+export const a = 2\n+// lint: error old historical debt\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ kind: 'add', path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('clean')
      expect(receipt.evidenceCoverage.status).toBe('complete')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', operation: 'modified', attribution: 'tool-target', tool: 'apply_patch' })
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
    } finally { mounted.dispose() }
  })
  it('keeps partial apply_patch results incomplete even when some files changed', async () => {
    const f = await fixture(), mounted = mount(), second = await f.repo.write('src/b.ts', 'export const b = 1\n')
    try {
      const beforeA = await readFile(f.file, 'utf8'), afterA = 'export const a = 2\n// lint: error old historical debt\n// lint: error fresh partial regression\n'
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** Update File: src/b.ts\n@@\n-export const b = 1\n+export const b = 2\n*** End Patch' } }, async () => {
        await f.repo.write('src/a.ts', afterA)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before: beforeA, after: afterA }] }, { path: second, status: 'failed', changes: [] }])
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.status).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('apply_patch did not complete every operation')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed', outcome: 'success' })
      expect(receipt.newlyIntroducedRegressions).toEqual([])
      expect(receipt.unattributedFindings.length).toBeGreaterThan(0)
    } finally { mounted.dispose() }
  })
  it('keeps cancelled apply_patch effects incomplete', async () => {
    const f = await fixture(), mounted = mount(), controller = new AbortController()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n// lint: error fresh cancelled regression\n'
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' }, signal: controller.signal }, async () => {
        await f.repo.write('src/a.ts', after); controller.abort()
        return { isError: true, error: { message: 'tool call aborted' }, content: [] }
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed', outcome: 'cancelled' })
      expect(receipt.newlyIntroducedRegressions).toEqual([])
      expect(receipt.lint).toBe('incomplete')
      expect(receipt.reasons.join(' ')).toContain('lint baseline unavailable')
      expect(receipt.unattributedFindings).toEqual([])
    } finally { mounted.dispose() }
  })
  it('does not attribute a successful apply_patch call without canonical commit bytes', async () => {
    const f = await fixture(), mounted = mount()
    try {
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }, async () => {
        await f.repo.write('src/a.ts', 'export const a = 2\n// lint: error old historical debt\n')
        return { isError: false, value: { phase: 'commit' }, content: [] }
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical apply_patch commit payload unavailable')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ attribution: 'unattributed', outcome: 'success' })
    } finally { mounted.dispose() }
  })
  it('rejects apply_patch attribution when an external writer changes the target bytes', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }, async () => {
        await f.repo.write('src/a.ts', after)
        const result = patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
        await f.repo.write('src/a.ts', 'export const a = 3\n// lint: error external writer\n')
        return result
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical commit bytes disagree')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ attribution: 'unattributed', outcome: 'success' })
      expect(receipt.newlyIntroducedRegressions).toEqual([])
      expect(receipt.unattributedFindings.length).toBeGreaterThan(0)
    } finally { mounted.dispose() }
  })
  it('keeps apply_patch attribution incomplete inside an overlapping execution window', async () => {
    const f = await fixture(), mounted = mount()
    const outer = await beginCheckpoint(f.repo.root, f.owner, 'bash')
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('overlapping execution windows')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ attribution: 'unattributed', outcome: 'success' })
    } finally { await endCheckpoint(outer, 'success'); mounted.dispose() }
  })
  it('keeps an apply_patch call that changes the same target twice incomplete', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), middle = 'export const a = 2\n// lint: error old historical debt\n', after = 'export const a = 3\n// lint: error old historical debt\n'
      await mounted.execute({ ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** Update File: src/a.ts\n@@\n-export const a = 2\n+export const a = 3\n*** End Patch' } }, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([
          { path: f.file, changes: [{ path: f.file, before, after: middle }] },
          { path: f.file, changes: [{ path: f.file, before: middle, after }] },
        ])
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('apply_patch targets overlap within one call')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed' })
    } finally { mounted.dispose() }
  })
  it('revokes apply_patch attribution when tools/result reports an authoritative failure', async () => {
    const f = await fixture()
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    let dispose: (() => void) | undefined
    apply({ effect(fn) { dispose = fn() || undefined }, tools: { register() { return () => {} } }, systemPrompt: { section() { return () => {} } },
      on(name, fn) { listeners.set(name, fn); return () => {} },
    }, { autoInject: false, linterPath: { eslint: fakeLinterPath() } })
    const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
    const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
    try {
      await listeners.get('tools/execute')!(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      // Tentative membership is visible until the authoritative result.
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
      listeners.get('tools/result')!(execution, { isError: true })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ attribution: 'unattributed', outcome: 'failure' })
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('authoritative tool result failed after filesystem effects')
      expect(turnEditedFiles(f.owner)).toEqual([])
      expect((await repairStatus(f.repo.root, f.owner)).files).toEqual([])
      expect((await repairTurn(f.repo.root, f.owner)).stoppedBecause).toBe('no-turn-files')
      expect(await readFile(f.file, 'utf8')).toBe(after)
    } finally { dispose?.() }
  })
  it.each([
    ['missing index', (op: Record<string, unknown>) => { delete op.index }],
    ['wrong index', (op: Record<string, unknown>) => { op.index = 5 }],
    ['missing kind', (op: Record<string, unknown>) => { delete op.kind }],
    ['unknown kind', (op: Record<string, unknown>) => { op.kind = 'rename' }],
    ['missing path', (op: Record<string, unknown>) => { delete op.path }],
    ['empty path', (op: Record<string, unknown>) => { op.path = '' }],
    ['missing patchLine', (op: Record<string, unknown>) => { delete op.patchLine }],
    ['zero patchLine', (op: Record<string, unknown>) => { op.patchLine = 0 }],
    ['fractional patchLine', (op: Record<string, unknown>) => { op.patchLine = 1.5 }],
    ['string patchLine', (op: Record<string, unknown>) => { op.patchLine = '2' }],
  ] as Array<[string, (op: Record<string, unknown>) => void]>)('rejects apply_patch operation metadata corruption: %s', async (_name, corrupt) => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const result = patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      corrupt(result.value.operations[0] as unknown as Record<string, unknown>)
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => { await f.repo.write('src/a.ts', after); return result })
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical apply_patch operation metadata unavailable or inconsistent')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed' })
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects apply_patch when operation path disagrees with the committed change path', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const other = path.join(f.repo.root, 'src/other.ts')
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: other, changes: [{ path: f.file, before, after }] }])
      })
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical apply_patch operation metadata unavailable or inconsistent')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed' })
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects a completed move without a destination', async () => {
    const f = await fixture(false), mounted = mount()
    try {
      const source = await f.repo.write('src/old.ts', 'export const oldName = 1\n')
      const before = await readFile(source, 'utf8'), destination = path.join(f.repo.root, 'src/moved.ts'), after = 'export const movedName = 1\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/moved.ts\n@@\n-export const oldName = 1\n+export const movedName = 1\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/moved.ts', after); await rm(source)
        return patchResult([{ kind: 'move', path: source, changes: [{ path: destination, before: null, after }, { path: source, before, after: null }] }])
      })
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('canonical apply_patch operation metadata unavailable or inconsistent')
      expect(coverage.changes.every((change) => change.attribution === 'unattributed')).toBe(true)
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects a move whose destination disagrees with the committed destination change', async () => {
    const f = await fixture(false), mounted = mount()
    try {
      const source = await f.repo.write('src/old.ts', 'export const oldName = 1\n')
      const before = await readFile(source, 'utf8'), destination = path.join(f.repo.root, 'src/moved.ts'), after = 'export const movedName = 1\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/moved.ts\n@@\n-export const oldName = 1\n+export const movedName = 1\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/moved.ts', after); await rm(source)
        return patchResult([{ kind: 'move', path: source, destination: path.join(f.repo.root, 'src/elsewhere.ts'), changes: [{ path: destination, before: null, after }, { path: source, before, after: null }] }])
      })
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('canonical apply_patch operation metadata unavailable or inconsistent')
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects a non-move operation carrying a destination', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, destination: f.file, changes: [{ path: f.file, before, after }] }])
      })
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical apply_patch operation metadata unavailable or inconsistent')
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects an update operation carrying changes for more than its path', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const extra = path.join(f.repo.root, 'src/extra.ts')
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }, { path: extra, before: null, after: 'export const extra = 1\n' }] }])
      })
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical apply_patch operation metadata unavailable or inconsistent')
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects a delete operation whose committed change retains after bytes', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8')
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Delete File: src/a.ts\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await rm(f.file)
        return patchResult([{ kind: 'delete', path: f.file, changes: [{ path: f.file, before, after: 'export const a = 2\n' }] }])
      })
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical apply_patch operation metadata unavailable or inconsistent')
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it.each([
    ['missing entry', () => [] as string[]],
    ['extra entry', (file: string) => [file, path.join(path.dirname(file), 'extra.ts')]],
    ['duplicate entry', (file: string) => [file, file]],
  ] as Array<[string, (file: string) => string[]]>)('rejects apply_patch affectedPaths with %s', async (_name, affected) => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }], affected(f.file))
      })
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('canonical apply_patch affectedPaths disagree with committed changes')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed' })
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('accepts affectedPaths spelled relative to the workspace root when canonical paths agree', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }], ['src/a.ts'])
      })
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('clean')
      expect(receipt.evidenceCoverage.status).toBe('complete')
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
    } finally { mounted.dispose() }
  })
  it.each([
    ['sparse holes', (file: string) => { const affected = [file] as string[]; affected.length = 3; return affected }],
    ['non-string entry', (file: string) => [file, 42 as unknown as string]],
  ] as Array<[string, (file: string) => string[]]>)('rejects malformed affectedPaths without throwing: %s', async (_name, affected) => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await expect(mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }], affected(f.file))
      })).resolves.toBeTruthy()
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed' })
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('keeps patch tracking counts balanced when tracking begins twice for one actor', async () => {
    const f = await fixture()
    const actor = { agent: { session: { id: f.repo.root, header: { cwd: f.repo.root } } } }
    const owner = ownerFromActor(actor)
    beginPatchTracking(actor, owner, [f.file])
    beginPatchTracking(actor, owner, [f.file])
    endPatchTracking(actor)
    expect(finishObservedMutation({ displayPath: f.file }, actor)?.suppressed).toBeUndefined()
  })
  it('keeps an empty operations commit incomplete and unattributed', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => patchResult([], []))
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('apply_patch commit contains no operations; attribution unavailable')
      expect(coverage.changes).toEqual([])
      expect(turnEditedFiles(f.owner)).toEqual([])
      expect((await verifyQuality(f.repo.root, f.owner)).finalVerdict).toBe('incomplete')
    } finally { mounted.dispose() }
  })
  it('does not let a later read claim partial apply_patch candidates as edited', async () => {
    const f = await fixture(), mounted = mount(), second = await f.repo.write('src/b.ts', 'export const b = 1\n')
    try {
      const beforeA = await readFile(f.file, 'utf8'), afterA = 'export const a = 2\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** Update File: src/b.ts\n@@\n-export const b = 1\n+export const b = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', afterA)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before: beforeA, after: afterA }] }, { path: second, status: 'failed', changes: [] }])
      })
      mounted.result(execution, { isError: false })
      mounted.observed({ displayPath: second }, { kind: 'present' }, f.actor)
      mounted.observed({ displayPath: f.file }, { kind: 'present' }, f.actor)
      expect(turnEditedFiles(f.owner)).toEqual([])
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('apply_patch did not complete every operation')
    } finally { mounted.dispose() }
  })
  it('does not let a later read claim cancelled apply_patch candidates as edited', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const result = patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      result.value.cancelled = true
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => { await f.repo.write('src/a.ts', after); return result })
      mounted.result(execution, { isError: false })
      mounted.observed({ displayPath: f.file }, { kind: 'present' }, f.actor)
      expect(turnEditedFiles(f.owner)).toEqual([])
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('apply_patch cancelled; attribution unavailable')
    } finally { mounted.dispose() }
  })
  it('does not let a later read claim skipped candidates from a cancelled commit', async () => {
    const f = await fixture(), mounted = mount(), second = await f.repo.write('src/b.ts', 'export const b = 1\n')
    try {
      const beforeA = await readFile(f.file, 'utf8'), afterA = 'export const a = 2\n// lint: error old historical debt\n'
      const result = patchResult([{ path: f.file, changes: [{ path: f.file, before: beforeA, after: afterA }] }, { path: second, status: 'skipped' }])
      result.value.cancelled = true
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** Update File: src/b.ts\n@@\n-export const b = 1\n+export const b = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => { await f.repo.write('src/a.ts', afterA); return result })
      mounted.result(execution, { isError: false })
      mounted.observed({ displayPath: second }, { kind: 'present' }, f.actor)
      mounted.observed({ displayPath: f.file }, { kind: 'present' }, f.actor)
      expect(turnEditedFiles(f.owner)).toEqual([])
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('apply_patch cancelled; attribution unavailable')
    } finally { mounted.dispose() }
  })
  it('does not mark patch targets during dispatch intents or observations', async () => {
    const f = await fixture(), mounted = mount()
    let intentNextCalled = false, duringDispatch: string[] = []
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 2\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await mounted.editIntent({ displayPath: 'src/a.ts' }, execution, () => { intentNextCalled = true })
        await f.repo.write('src/a.ts', after)
        mounted.observed({ displayPath: 'src/a.ts' }, { kind: 'present' }, execution)
        duringDispatch = [...turnEditedFiles(f.owner)]
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      expect(intentNextCalled).toBe(true)
      expect(duringDispatch).toEqual([])
      // Membership appears only when execute completes with verified targets.
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
      mounted.result(execution, { isError: false })
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
    } finally { mounted.dispose() }
  })
  it('keeps an earlier legitimate edit when a later patch result fails authoritatively', async () => {
    const f = await fixture()
    await edit(f)
    const mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 3\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 2\n+export const a = 3\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      mounted.result(execution, { isError: true })
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.changes.at(-1)).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed', outcome: 'failure' })
    } finally { mounted.dispose() }
  })
  it('keeps an earlier legitimate edit when a later direct result fails authoritatively', async () => {
    const f = await fixture()
    await edit(f)
    const mounted = mount()
    try {
      const before = await readFile(f.file, 'utf8'), after = 'export const a = 3\n// lint: error old historical debt\n'
      const execution = { ...f.actor, name: 'edit', arguments: { file_path: 'src/a.ts' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return { isError: false, value: { path: f.file, before, after } }
      })
      mounted.result(execution, { isError: true })
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.changes.at(-1)).toMatchObject({ file: 'src/a.ts', attribution: 'unattributed', outcome: 'failure' })
    } finally { mounted.dispose() }
  })
})

describe('real shell execution windows', () => {
  const shells = process.platform === 'win32'
    ? [['pwsh', 'pwsh', '-NoProfile'], ['bash', 'C:/Program Files/Git/bin/bash.exe', '-c'], ['shell', 'pwsh', '-NoProfile']]
    : [['bash', 'bash', '-c'], ['shell', 'bash', '-c'], ['pwsh', 'pwsh', '-NoProfile']]
  for (const [tool, binary, flag] of shells) it.each(['success', 'failure', 'cancelled'])(`${tool} preserves effects after %s`, async (outcome) => {
    const f = await fixture(), mounted = mount(), controller = new AbortController()
    const script = binary.includes('pwsh')
      ? `Set-Content -LiteralPath './created.ts' -Value 'export const created = 1'; ${outcome === 'cancelled' ? 'Start-Sleep -Seconds 20' : outcome === 'failure' ? 'exit 7' : 'exit 0'}`
      : `printf 'export const created = 1' > created.ts; ${outcome === 'cancelled' ? 'sleep 20' : outcome === 'failure' ? 'exit 7' : 'exit 0'}`
    const execution = { ...f.actor, name: tool, arguments: { command: script }, signal: controller.signal }
    let poll: ReturnType<typeof setInterval> | undefined, fallback: ReturnType<typeof setTimeout> | undefined
    try {
      await mounted.execute(execution, async () => {
        if (outcome === 'cancelled') {
          poll = setInterval(() => { void access(path.join(f.repo.root, 'created.ts')).then(() => controller.abort()).catch(() => {}) }, 50)
          fallback = setTimeout(() => controller.abort(), 10000)
        }
        const args = flag === '-NoProfile' ? [flag, '-Command', script] : [flag, script]
        const result = await runProcess(binary, args, { cwd: f.repo.root, timeoutMs: 15000, signal: controller.signal })
        clearInterval(poll); clearTimeout(fallback)
        expect(result.spawnError).toBeUndefined()
        if (outcome === 'cancelled') expect(result.cancelled).toBe(true)
        else expect(result.exitCode).toBe(outcome === 'failure' ? 7 : 0)
        return { isError: outcome !== 'success', content: [] }
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.changedFiles).toContain('created.ts')
      expect(receipt.evidenceCoverage.changes).toContainEqual(expect.objectContaining({ file: 'created.ts', attribution: 'unattributed', outcome }))
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { clearInterval(poll); clearTimeout(fallback); mounted.dispose() }
  })
  it('tracks a throwing custom script and background promotion conservatively', async () => {
    const f = await fixture(), mounted = mount()
    try {
      await expect(mounted.execute({ ...f.actor, name: 'custom_script', arguments: {} }, async () => {
        await f.repo.write('partial.ts', 'partial effect')
        throw new Error('script failed')
      })).rejects.toThrow('script failed')
      await mounted.execute({ ...f.actor, name: 'pwsh', arguments: { run_in_background: true } }, async () => ({ isError: false, value: { kind: 'background' } }))
      expect((await verifyQuality(f.repo.root, f.owner)).finalVerdict).toBe('incomplete')
    } finally { mounted.dispose() }
  })
  it('records a canonical nonzero shell exit as failure even when tool dispatch succeeded', async () => {
    const f = await fixture(), mounted = mount()
    try {
      await mounted.execute({ ...f.actor, name: 'pwsh', arguments: {} }, async () => {
        await f.repo.write('partial.js', 'export const partial = 1')
        return { isError: false, value: { kind: 'foreground', exitCode: 7, aborted: false, timedOut: false } }
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.changes[0]).toMatchObject({ file: 'partial.js', outcome: 'failure', attribution: 'unattributed' })
    } finally { mounted.dispose() }
  })
})

describe('apply_patch baseline candidate extraction', () => {
  it('finds update, add, delete and move targets and ignores hunk text that resembles headers', () => {
    const patch = ['*** Begin Patch','*** Update File: src/a.ts','*** Move to: src/b.ts','@@','-old','+new',' *** Update File: not-a-header.ts','*** Add File: src/new.ts','+content','*** Delete File: src/old.ts','*** Update File: src/c.ts','@@',' *** Move to: not-a-move.ts','*** End Patch'].join('\n')
    expect(patchTargetPaths(patch)).toEqual(['src/a.ts', 'src/b.ts', 'src/new.ts', 'src/old.ts', 'src/c.ts'])
    expect(patchTargetPaths('<<EOF\r\n*** Begin Patch\r\n*** Update File: src/a.ts\r\n@@\r\n-old\r\n+new\r\n*** End Patch\r\nEOF')).toEqual(['src/a.ts'])
    expect(patchTargetPaths(undefined)).toEqual([])
    expect(patchTargetPaths('not a patch')).toEqual([])
  })
})

describe('canonical empty apply_patch commits', () => {
  const EMPTY_INPUT = '*** Begin Patch\n*** End Patch'
  function emptyResult() { return patchResult([], []) }
  it('accepts a genuinely empty canonical apply_patch without poisoning coverage', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => emptyResult())
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('complete')
      expect(coverage.reasons).toEqual([])
      expect(coverage.changes).toEqual([])
      expect(turnEditedFiles(f.owner)).toEqual([])
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.evidenceCoverage.status).toBe('complete')
      expect(receipt.evidenceCoverage.reasons).toEqual([])
      expect(receipt.changedFiles).toEqual([])
    } finally { mounted.dispose() }
  })
  it('accepts a genuinely empty canonical apply_patch delivered in a heredoc envelope', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '<<EOF\n*** Begin Patch\n*** End Patch\nEOF' } }
      await mounted.execute(execution, async () => emptyResult())
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('complete')
      expect(coverage.reasons).toEqual([])
      expect(coverage.changes).toEqual([])
    } finally { mounted.dispose() }
  })
  it('records a validated empty commit only from explicit declared-empty checkpoint data', async () => {
    const f = await fixture()
    const checkpoint = await beginCheckpoint(f.repo.root, f.owner, 'apply_patch', undefined, undefined, { patch: true, patchDeclaredTargets: [] })
    confirmPatchCommit(checkpoint, emptyResult())
    expect(checkpoint.emptyPatch).toBe(true)
    expect(checkpoint.commitInvalid).toBeUndefined()
    await endCheckpoint(checkpoint, 'success')
    const coverage = await auditCoverage(f.repo.root, f.owner)
    expect(coverage.status).toBe('complete')
    expect(coverage.reasons).toEqual([])
    expect(coverage.changes).toEqual([])
  })
  it('rejects a direct empty confirm when declared targets are passed explicitly', async () => {
    const f = await fixture()
    const checkpoint = await beginCheckpoint(f.repo.root, f.owner, 'apply_patch', undefined, undefined, { patch: true, patchDeclaredTargets: [] })
    confirmPatchCommit(checkpoint, emptyResult(), ['src/a.ts'])
    expect(checkpoint.emptyPatch).not.toBe(true)
    expect(checkpoint.commitInvalid).toBe(true)
    await endCheckpoint(checkpoint, 'success')
    const coverage = await auditCoverage(f.repo.root, f.owner)
    expect(coverage.status).toBe('incomplete')
    expect(coverage.reasons.join(' ')).toContain('apply_patch commit contains no operations; attribution unavailable')
  })
  it('keeps a valid edit clean when a genuine empty patch follows it in the same turn', async () => {
    const f = await fixture(), mounted = mount()
    try {
      await edit(f)
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => emptyResult())
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('clean')
      expect(receipt.evidenceCoverage.status).toBe('complete')
      expect(receipt.evidenceCoverage.reasons).toEqual([])
      expect(receipt.changedFiles).toEqual(['src/a.ts'])
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
    } finally { mounted.dispose() }
  })
  it('preserves a later valid patch regression verdict after a genuine empty patch', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const emptyExecution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(emptyExecution, async () => emptyResult())
      mounted.result(emptyExecution, { isError: false })
      const before = await readFile(f.file, 'utf8')
      const after = 'export const a = 2\n// lint: error old historical debt\n// lint: error fresh-rule patch regression\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      mounted.result(execution, { isError: false })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('regression')
      expect(receipt.lint).toBe('regression')
      expect(receipt.evidenceCoverage.status).toBe('complete')
      expect(receipt.evidenceCoverage.reasons).toEqual([])
      expect(receipt.newlyIntroducedRegressions).toEqual([expect.objectContaining({ check: 'lint', identity: expect.stringContaining('fresh-rule|patch regression') })])
      expect(turnEditedFiles(f.owner)).toEqual([f.file])
    } finally { mounted.dispose() }
  })
  it('rejects empty operations when the dispatched input declared a target', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => emptyResult())
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('apply_patch commit contains no operations; attribution unavailable')
      expect(coverage.changes).toEqual([])
      expect(turnEditedFiles(f.owner)).toEqual([])
      expect((await verifyQuality(f.repo.root, f.owner)).finalVerdict).toBe('incomplete')
    } finally { mounted.dispose() }
  })
  it.each([
    ['non-empty', () => ['src/a.ts']],
    ['sparse holes', () => { const affected = [] as string[]; affected.length = 2; return affected }],
    ['non-string entry', () => [42 as unknown as string]],
  ] as Array<[string, () => string[]]>)('rejects empty operations with %s affectedPaths', async (_name, affected) => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => patchResult([], affected()))
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toMatch(/affectedPaths|payload unavailable/)
      expect(coverage.changes).toEqual([])
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('keeps a disk change during a genuine empty patch incomplete and unattributed', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => {
        await f.repo.write('external.ts', 'export const external = 1\n')
        return emptyResult()
      })
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toMatch(/empty apply_patch|uncertain authorship/)
      expect(coverage.changes).toEqual([expect.objectContaining({ file: 'external.ts', attribution: 'unattributed', tool: 'apply_patch', outcome: 'success' })])
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects a cancelled empty commit', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const result = emptyResult()
      result.value.cancelled = true
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => result)
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('apply_patch cancelled; attribution unavailable')
      expect(coverage.changes).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects an errored empty result at execute time', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => ({ isError: true, value: { phase: 'commit', cancelled: false, operations: [], affectedPaths: [] }, content: [] }))
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('apply_patch commit contains no operations; attribution unavailable')
      expect(coverage.changes).toEqual([])
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('revokes a genuine empty patch when the authoritative result fails', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => emptyResult())
      mounted.result(execution, { isError: true })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('authoritative apply_patch result failed; attribution unavailable')
      expect(coverage.changes).toEqual([])
    } finally { mounted.dispose() }
  })
  it.each([
    ['missing input', undefined],
    ['empty input', ''],
    ['text that is not a patch', 'not a patch'],
    ['unterminated envelope', '*** Begin Patch\n'],
  ] as Array<[string, string | undefined]>)('rejects a canonical empty result for %s', async (_name, input) => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: input === undefined ? {} : { input } }
      await mounted.execute(execution, async () => emptyResult())
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('apply_patch commit contains no operations; attribution unavailable')
      expect(coverage.changes).toEqual([])
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
  it('rejects a malformed empty result missing canonical fields', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => ({ isError: false, value: { phase: 'commit', cancelled: false, operations: [] }, content: [] }))
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('canonical apply_patch commit payload unavailable or incomplete')
      expect(coverage.changes).toEqual([])
    } finally { mounted.dispose() }
  })
  it('does not let a genuine empty patch clear an already incomplete turn', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const contradictory = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(contradictory, async () => emptyResult())
      mounted.result(contradictory, { isError: false })
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => emptyResult())
      mounted.result(execution, { isError: false })
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('apply_patch commit contains no operations; attribution unavailable')
      expect((await verifyQuality(f.repo.root, f.owner)).finalVerdict).toBe('incomplete')
    } finally { mounted.dispose() }
  })
  it('does not mask work inside an overlapping execution window with a genuine empty patch', async () => {
    const f = await fixture(), mounted = mount()
    const outer = await beginCheckpoint(f.repo.root, f.owner, 'bash')
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: EMPTY_INPUT } }
      await mounted.execute(execution, async () => emptyResult())
      mounted.result(execution, { isError: false })
    } finally {
      await endCheckpoint(outer, 'success')
    }
    try {
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('overlapping execution windows; attribution unavailable')
      expect(coverage.changes).toEqual([])
      expect(turnEditedFiles(f.owner)).toEqual([])
    } finally { mounted.dispose() }
  })
})

describe('apply_patch fail-closed exits and prompt delta gating', () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('invalidates coverage when a nonempty apply_patch fails or aborts without in-root diffs', async () => {
    const f = await fixture(), mounted = mount()
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-lint-outside-'))
    const outsideFile = path.join(outsideDir, 'outside.ts')
    try {
      await edit(f)
      const controller = new AbortController()
      const execution = {
        ...f.actor,
        signal: controller.signal,
        name: 'apply_patch',
        arguments: { input: `*** Begin Patch\n*** Add File: ${outsideFile}\n+export const x = 1\n*** End Patch` },
      }
      await mounted.execute(execution, async () => {
        await writeFile(outsideFile, 'export const x = 1\n')
        controller.abort()
        return { isError: true, content: [] }
      })
      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('incomplete')
      expect(receipt.evidenceCoverage.status).toBe('incomplete')
      expect(receipt.evidenceCoverage.reasons.join(' ')).toContain('apply_patch exited without validated commit evidence')
    } finally {
      mounted.dispose()
      await rm(outsideDir, { recursive: true, force: true })
    }
  })

  it('invalidates coverage when a nonempty or malformed apply_patch throws or errors without disk changes', async () => {
    const f1 = await fixture(), m1 = mount()
    try {
      const throwing = { ...f1.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await expect(m1.execute(throwing, async () => { throw new Error('patch aborted') })).rejects.toThrow('patch aborted')
      const coverage = await auditCoverage(f1.repo.root, f1.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('apply_patch exited without validated commit evidence')
    } finally { m1.dispose() }

    const f2 = await fixture(), m2 = mount()
    try {
      const malformed = { ...f2.actor, name: 'apply_patch', arguments: { input: 'not a patch' } }
      await m2.execute(malformed, async () => ({ isError: true, content: [] }))
      const coverage = await auditCoverage(f2.repo.root, f2.owner)
      expect(coverage.status).toBe('incomplete')
      expect(coverage.reasons.join(' ')).toContain('apply_patch exited without validated commit evidence')
    } finally { m2.dispose() }
  })

  it('does not publish section prompt deltas from suppressed fs/observed when patch attribution fails', async () => {
    const f = await fixture(), mounted = mount({ autoInject: true, settleMs: 10 })
    try {
      const before = await readFile(f.file, 'utf8')
      const patchAfter = 'export const a = 2\n// lint: error old historical debt\n'
      const externalAfter = 'export const a = 3\n// lint: error old historical debt\n// lint: error external-rule concurrent writer error\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', externalAfter)
        mounted.observed({ displayPath: f.file }, { kind: 'present' }, execution)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after: patchAfter }] }])
      })
      mounted.result(execution, { isError: false })
      await wait(120)
      const coverage = await auditCoverage(f.repo.root, f.owner)
      expect(coverage.status).toBe('incomplete')
      expect(turnEditedFiles(f.owner)).toEqual([])
      expect(mounted.sectionText()).not.toContain('introduced')
      expect(mounted.sectionText()).not.toContain('external-rule')
    } finally { mounted.dispose() }
  })

  it('publishes section prompt deltas for verified apply_patch and revokes them on authoritative tools/result failure', async () => {
    const f = await fixture(), mounted = mount({ autoInject: true, settleMs: 10 })
    try {
      const before = await readFile(f.file, 'utf8')
      const after = 'export const a = 2\n// lint: error old historical debt\n// lint: error patch-rule introduced by patch\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        mounted.observed({ displayPath: f.file }, { kind: 'present' }, execution)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      for (let attempt = 0; attempt < 40 && !mounted.sectionText().includes('patch-rule'); attempt++) await wait(25)
      expect(mounted.sectionText()).toContain('introduced by your last edit')
      expect(mounted.sectionText()).toContain('patch-rule')

      mounted.result(execution, { isError: true })
      await wait(60)
      expect(turnEditedFiles(f.owner)).toEqual([])
      expect(mounted.sectionText()).not.toContain('patch-rule')
      expect(mounted.sectionText()).not.toContain('introduced by your last edit')
    } finally { mounted.dispose() }
  })

  it('cancels queued section feedback when authoritative tools/result fails before settle', async () => {
    const f = await fixture(), mounted = mount({ autoInject: true, settleMs: 80 })
    try {
      const before = await readFile(f.file, 'utf8')
      const after = 'export const a = 2\n// lint: error old historical debt\n// lint: error queued-rule should be cancelled\n'
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await f.repo.write('src/a.ts', after)
        return patchResult([{ path: f.file, changes: [{ path: f.file, before, after }] }])
      })
      mounted.result(execution, { isError: true })
      await wait(160)
      expect(turnEditedFiles(f.owner)).toEqual([])
      expect(mounted.sectionText()).not.toContain('queued-rule')
    } finally { mounted.dispose() }
  })

  it('treats active apply_patch actors as patch-owned even when a target missed pre-parsed candidates', async () => {
    const f = await fixture(), mounted = mount({ autoInject: true, settleMs: 10 })
    try {
      const execution = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: ~/unexpanded/src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch' } }
      await mounted.execute(execution, async () => {
        await mounted.editIntent({ displayPath: f.file }, execution, () => undefined)
        await f.repo.write('src/a.ts', 'export const a = 2\n// lint: error old historical debt\n// lint: error tilde-rule unverified\n')
        mounted.observed({ displayPath: f.file }, { kind: 'present' }, execution)
        return { isError: true, content: [] }
      })
      await wait(120)
      expect(turnEditedFiles(f.owner)).toEqual([])
      expect(mounted.sectionText()).not.toContain('tilde-rule')
      expect((await auditCoverage(f.repo.root, f.owner)).status).toBe('incomplete')
    } finally { mounted.dispose() }
  })

  it('excludes verified deleted and move-source paths from per-file lint while retaining change evidence', async () => {
    const f = await fixture(), mounted = mount()
    try {
      const source = await f.repo.write('src/old.ts', 'export const oldName = 1\n')
      const removed = await f.repo.write('src/remove.ts', 'export const removeMe = 1\n')
      const beforeMove = await readFile(source, 'utf8')
      const beforeDelete = await readFile(removed, 'utf8')
      const destination = path.join(f.repo.root, 'src/moved.ts')
      const afterMove = 'export const movedName = 1\n'

      const moveExec = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/moved.ts\n@@\n-export const oldName = 1\n+export const movedName = 1\n*** End Patch' } }
      await mounted.execute(moveExec, async () => {
        await f.repo.write('src/moved.ts', afterMove)
        await rm(source)
        return patchResult([{ kind: 'move', path: source, destination, changes: [{ path: destination, before: null, after: afterMove }, { path: source, before: beforeMove, after: null }] }])
      })
      mounted.result(moveExec, { isError: false })

      const deleteExec = { ...f.actor, name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Delete File: src/remove.ts\n*** End Patch' } }
      await mounted.execute(deleteExec, async () => {
        await rm(removed)
        return patchResult([{ kind: 'delete', path: removed, changes: [{ path: removed, before: beforeDelete, after: null }] }])
      })
      mounted.result(deleteExec, { isError: false })

      const receipt = await verifyQuality(f.repo.root, f.owner)
      expect(receipt.finalVerdict).toBe('clean')
      expect(receipt.lint).toBe('clean')
      expect(receipt.changedFiles).toEqual(['src/moved.ts', 'src/old.ts', 'src/remove.ts'])
      expect(receipt.checksExecuted.filter((c) => c.kind === 'lint').map((c) => c.scope)).toEqual(['src/moved.ts'])
      expect(receipt.evidenceCoverage.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ file: 'src/moved.ts', operation: 'added', attribution: 'tool-target' }),
        expect.objectContaining({ file: 'src/old.ts', operation: 'deleted', attribution: 'tool-target' }),
        expect.objectContaining({ file: 'src/remove.ts', operation: 'deleted', attribution: 'tool-target' }),
      ]))
    } finally { mounted.dispose() }
  })

  it('preserves unrelated cached section diagnostics when revoking a different file', async () => {
    const f = await fixture()
    applyConfig({ autoInject: true, settleMs: 10, linterPath: { eslint: fakeLinterPath() } })
    const section = createLintSection()
    try {
      const second = await f.repo.write('src/b.ts', 'export const b = 1\n')
      ensureBaseline(f.owner, f.file, await managerForRoot(f.repo.root).lintFile(f.file), true)
      ensureBaseline(f.owner, second, [], true)
      await f.repo.write('src/a.ts', 'export const a = 2\n// lint: error old historical debt\n// lint: error rule-a revoked failure\n')
      await f.repo.write('src/b.ts', 'export const b = 2\n// lint: error rule-b still valid\n')

      // Queue both files in the same debounced batch so one shared cache entry holds both diagnostics.
      section.handleObserved(f.file, f.owner)
      section.handleObserved(second, f.owner)

      for (let attempt = 0; attempt < 40 && !(section.text().includes('rule-a') && section.text().includes('rule-b')); attempt++) {
        await wait(25)
      }
      expect(section.text()).toContain('rule-a')
      expect(section.text()).toContain('rule-b')

      section.invalidate([f.file], f.owner)
      expect(section.text()).not.toContain('rule-a')
      expect(section.text()).toContain('rule-b')
      expect(section.text()).toContain('introduced by your last edit')
    } finally { section.dispose() }
  })
})
