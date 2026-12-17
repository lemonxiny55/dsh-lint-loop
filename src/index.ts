/**
 * dsh-lint-loop — DeepSeek Harness bundle entry.
 *
 * Registers model-visible lint tools (lint_status / lint_repair /
 * lint_diagnostics / lint_workspace_errors / lint_fix) backed by auto-detected linters (eslint / biome / ruff /
 * golangci-lint / cargo clippy), injects
 * a compact "what your last edit broke" delta into the system prompt, and —
 * when the completion gate is on — steers the agent for another step while
 * files it just edited still carry lint errors.
 */

type Disposer = void | (() => void)

/** Minimal structural Context; the real @deepseek-ai/cordis type is a
 *  runtime dependency we intentionally do not import in the bundle entry. */
interface MinimalContext {
  get?(name: string): unknown
  workingDirectory?: { get(session: object): string }
  effect(fn: () => Disposer): void
  tools: { register(t: unknown): () => void }
  systemPrompt: {
    section(section: {
      name: string
      order: number
      text: string | ((context: unknown) => string)
    }): () => void
  }
  /** Cordis core event service — present on every live harness context. */
  on?(name: string, listener: (...args: unknown[]) => unknown): unknown
}

export const name = 'dsh-lint-loop'

// Public API surface (consumable by other bundles / tests).
export { applyConfig, getConfig, type PluginConfig } from './config.js'
export {
  chooseLinter,
  detectLinters,
  invalidateProbes,
  isLinterConfigBasename,
  probeLinters,
  usableLinters,
  type DetectedLinters,
} from './detect.js'
export {
  capFindings,
  findingFingerprint,
  findingKey,
  filterFindings,
  matchFindings,
  normalizeMessage,
  renderFindings,
  sortFindings,
  type Finding,
  type FindingScope,
  type Severity,
} from './findings.js'
export { clearFrameCache, frameFor, recordFileLines } from './frames.js'
export {
  baselineFor,
  classifyFindings,
  ensureBaseline,
  type BaselineOwner,
  type FindingDelta,
} from './baseline.js'
export { handleTurnStopping, handleTurnEnded, markDirty, steeringCountFor, clearGateState, type TurnStoppingPayload } from './gate.js'
export {
  LINTER_KEYS,
  linterFamilyForExt,
  resolveCommand,
  LINTER_SPECS,
  type LinterKey,
  type LinterScope,
} from './linters.js'
export { LintManager, disposeAllManagers, managerForRoot } from './manager.js'
export { parseEslintJson, parseBiomeJson, parseRuffJson, parseGolangciJson, parseCargoClippyJson } from './parse.js'
export { createLintSection } from './section.js'
export { REPAIR_MAX_ROUNDS, repairStatus, repairTurn, type RepairReceipt } from './repair.js'
export { tools } from './tools.js'
export { findRepoRoot } from './workspace.js'
export { verifyQuality, qualityReceipt, prepareQualityBaseline, type QualityReceipt, type QualityStatus } from './quality.js'
export { discoverQualityPlan, selectImpactedTests, staticImpactProvider, type ImpactProvider, type TestSelection } from './quality-plan.js'

import { applyConfig, getConfig, type PluginConfig } from './config.js'
import { hasTurnEdited, markTurnEdited, ownerFromActor, unmarkTurnEdited, type BaselineOwner } from './baseline.js'
import { invalidateProbes, isLinterConfigBasename } from './detect.js'
import { clearFrameCache } from './frames.js'
import { clearGateState, handleTurnEnded, handleTurnStopping, markDirty, type TurnStoppingPayload } from './gate.js'
import { disposeAllManagers } from './manager.js'
import { createLintSection } from './section.js'
import { tools } from './tools.js'
import { disposeQuality } from './quality.js'
import { prepareQualityBaseline } from './quality.js'
import { beginCheckpoint, endCheckpoint, confirmPatchCommit, confirmToolCommit, finalizeCheckpoint, type ExecutionCheckpoint } from './evidence.js'
import { findWorkspaceRoot } from './workspace.js'
import path from 'node:path'
import {
  beginPatchTracking,
  cancelToolMutation,
  actorCwd,
  bindActorCwd,
  endPatchTracking,
  endMutationDispatch,
  finishObservedMutation,
  patchDeclaredTargets,
  patchTargetPaths,
  prepareIntentMutation,
  prepareMutation,
  preparePatchBaseline,
  recordSuccessfulToolMutation,
} from './regression.js'

export const inject = ['tools', 'systemPrompt'] as const

export function apply(ctx: MinimalContext, pluginConfig?: PluginConfig) {
  applyConfig(pluginConfig)
  ctx.effect(() => {
    const config = getConfig()
    // Tracking is internal to turn-scoped repair; it remains active even when
    // prompt injection and the completion gate are disabled.
    const gateEnabled = config.gate && (config.autoInject || pluginConfig?.gate === true)
    const disposers: Array<() => void> = []
    console.log('[dsh-lint-loop] plugin loaded')
    for (const tool of tools) {
      disposers.push(ctx.tools.register(tool))
      console.log(`[dsh-lint-loop] registered tool: ${tool.name}`)
    }

    const section = config.autoInject ? createLintSection() : null
    if (section) {
      disposers.push(section.dispose)
      disposers.push(
        ctx.systemPrompt.section({
          name: 'lint:findings',
          order: 75, // right after lsp:diagnostics (70), before tool guidance (100–199)
          text: () => section.text(),
        }),
      )
    }

    if (typeof ctx.on === 'function') {
      const executions = new WeakMap<object, ExecutionCheckpoint>()
      const directRollbacks = new WeakMap<object, { owner: BaselineOwner | undefined; abs: string; wasEdited: boolean }>()
      const patchRollbacks = new WeakMap<object, { owner: BaselineOwner | undefined; targets: Array<{ abs: string; wasEdited: boolean }> }>()
      const rollbackDirect = (execution: object): void => {
        const pending = directRollbacks.get(execution)
        if (pending) {
          if (!pending.wasEdited) unmarkTurnEdited(pending.owner, pending.abs)
          section?.invalidate([pending.abs], pending.owner)
        }
        directRollbacks.delete(execution)
      }
      const rollbackPatch = (execution: object): void => {
        const pending = patchRollbacks.get(execution)
        if (pending) {
          for (const target of pending.targets) if (!target.wasEdited) unmarkTurnEdited(pending.owner, target.abs)
          section?.invalidate(pending.targets.map((target) => target.abs), pending.owner)
        }
        patchRollbacks.delete(execution)
      }
      const offEnded = ctx.on('session/event', (...args: unknown[]) => {
        const session = args[0]
        const event = args[1] as { type?: string } | undefined
        if (session && typeof session === 'object' && event?.type === 'turn/end') handleTurnEnded(session)
      }) as (() => void) | undefined
      if (offEnded) disposers.push(offEnded)

      const onToolExecute = async (...args: unknown[]): Promise<unknown> => {
        const execution = args[0] as { name?: string; arguments?: unknown; agent?: { session?: object }; signal?: AbortSignal } | undefined
        const next = args[1]
        if (!execution || typeof next !== 'function') {
          return typeof next === 'function' ? (next as () => unknown)() : undefined
        }
        const session = execution.agent?.session
        const workingDirectory = (typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory) as MinimalContext['workingDirectory']
        if (session && workingDirectory) bindActorCwd(execution, workingDirectory.get(session))
        if (!execution.name || /^(?:quality_|lint_)/.test(execution.name)) return (next as () => unknown)()
        const callArgs = execution.arguments && typeof execution.arguments === 'object'
          ? execution.arguments as { file_path?: unknown; file?: unknown; input?: unknown }
          : undefined
        const filePath = typeof callArgs?.file_path === 'string'
          ? callArgs.file_path
          : typeof callArgs?.file === 'string'
            ? callArgs.file
            : undefined
        const direct = execution.name === 'edit' || execution.name === 'write'
        const patch = execution.name === 'apply_patch'
        const patchPaths = patch ? patchTargetPaths(callArgs?.input) : []
        const declaredPatchTargets = patch ? patchDeclaredTargets(callArgs?.input) : undefined
        const cwd = actorCwd(execution)
        const root = cwd ? await findWorkspaceRoot(cwd) : undefined
        // Preserve v0.6 direct-tool semantics. Broader observations never enter repair scope.
        if (direct && filePath) await prepareMutation(filePath, execution, true).catch(() => undefined)
        else if (root) await prepareQualityBaseline(root, ownerFromActor(execution), execution.signal).catch(() => undefined)
        // A patch can change several files before its result arrives; capture
        // authoritative baselines for every candidate without registering
        // pending mutations that later observations could claim as edits.
        if (patch && root) {
          const candidates: string[] = []
          for (const target of patchPaths) {
            const abs = await preparePatchBaseline(target, execution).catch(() => null)
            if (abs) candidates.push(abs)
          }
          beginPatchTracking(execution, ownerFromActor(execution), candidates)
        }
        if (direct && filePath) {
          const owner = ownerFromActor(execution), abs = path.resolve(cwd ?? process.cwd(), filePath)
          directRollbacks.set(execution, { owner, abs, wasEdited: hasTurnEdited(owner, abs) })
        }
        const checkpoint = root ? await beginCheckpoint(root, ownerFromActor(execution), execution.name,
          direct && filePath ? path.resolve(cwd!, filePath) : undefined, execution.signal, patch ? { patch: true, patchDeclaredTargets: declaredPatchTargets } : undefined).catch(() => undefined) : undefined
        if (checkpoint) executions.set(execution, checkpoint)
        let outcome: 'success' | 'failure' | 'cancelled' = 'failure'

        // tools/execute wraps the actual file tool: capture before dispatch,
        // then track only a successful mutation. Lint failures never block it.
        try {
          const result = await (next as () => Promise<unknown>)()
          const isError = !!result && typeof result === 'object'
            && (result as { isError?: unknown }).isError === true
          if (isError) {
            if (direct) await cancelToolMutation(filePath, execution).catch(() => undefined)
            if (patch) for (const target of patchPaths) await cancelToolMutation(target, execution).catch(() => undefined)
            rollbackDirect(execution)
            return result
          }
          outcome = 'success'
          if (!direct && result && typeof result === 'object') {
            const value = (result as { value?: { exitCode?: unknown; signal?: unknown; aborted?: unknown; timedOut?: unknown } }).value
            if (value?.aborted === true) outcome = 'cancelled'
            else if (value?.timedOut === true || typeof value?.signal === 'string' || typeof value?.exitCode === 'number' && value.exitCode !== 0) outcome = 'failure'
          }
          if (direct && checkpoint) confirmToolCommit(checkpoint, result)
          if (patch && checkpoint) confirmPatchCommit(checkpoint, result)
          const mutation = direct ? await recordSuccessfulToolMutation(filePath, execution).catch(() => null) : null
          if (mutation) {
            if (isLinterConfigBasename(basenameOf(mutation.abs))) invalidateProbes()
            section?.handleObserved(mutation.abs, mutation.owner)
            markDirty(mutation.abs, mutation.owner)
          }
          return result
        } catch (error) {
          if (direct) await cancelToolMutation(filePath, execution).catch(() => undefined)
          if (patch) for (const target of patchPaths) await cancelToolMutation(target, execution).catch(() => undefined)
          rollbackDirect(execution)
          throw error
        } finally {
          endMutationDispatch(execution)
          endPatchTracking(execution)
          if (checkpoint) {
            const changes = await endCheckpoint(checkpoint, execution.signal?.aborted ? 'cancelled' : outcome).catch(() => [])
            const provisionalPatchTargets: Array<{ abs: string; wasEdited: boolean }> = []
            for (const change of changes) {
              const abs = path.resolve(root!, change.file)
              if (isLinterConfigBasename(basenameOf(abs))) invalidateProbes()
              if (patch && change.attribution === 'tool-target' && change.operation !== 'deleted') {
                // Preserve execute-time visibility of verified targets:
                // mark tentatively now (recording prior membership) and
                // revoke on an authoritative tools/result failure.
                const owner = ownerFromActor(execution)
                provisionalPatchTargets.push({ abs, wasEdited: hasTurnEdited(owner, abs) })
                markTurnEdited(owner, abs)
                section?.handleObserved(abs, owner)
              }
              markDirty(abs, ownerFromActor(execution))
            }
            if (provisionalPatchTargets.length) patchRollbacks.set(execution, { owner: ownerFromActor(execution), targets: provisionalPatchTargets })
          }
        }
      }
      const offToolExecute = ctx.on('tools/execute', onToolExecute) as (() => void) | undefined
      if (offToolExecute) disposers.push(offToolExecute)
      const offToolResult = ctx.on('tools/result', (...args: unknown[]) => {
        const execution = args[0]
        if (!execution || typeof execution !== 'object') return
        const checkpoint = executions.get(execution)
        if (checkpoint) finalizeCheckpoint(checkpoint, args[1])
        executions.delete(execution)
        const failed = !!args[1] && typeof args[1] === 'object' && (args[1] as { isError?: unknown }).isError === true
        if (failed) {
          // An authoritative failure revokes repair eligibility recorded at
          // dispatch time unless the file was already edited this turn.
          rollbackDirect(execution)
          rollbackPatch(execution)
          return
        }
        directRollbacks.delete(execution)
        patchRollbacks.delete(execution)
      }) as (() => void) | undefined
      if (offToolResult) disposers.push(offToolResult)

      const onMutationIntent = (...args: unknown[]): unknown => {
        const target = args[0] as { displayPath?: string } | undefined
        const actor = args[1]
        const next = args[2]
        // Compatibility path for older integrations where this listener owns
        // the fs intent slot. Current DSH policies may short-circuit it.
        return prepareIntentMutation(target?.displayPath, actor)
          .catch(() => undefined)
          .then(() => typeof next === 'function' ? (next as () => unknown)() : undefined)
      }
      const offEdit = ctx.on('fs/edit-intent', onMutationIntent) as (() => void) | undefined
      if (offEdit) disposers.push(offEdit)
      const offWrite = ctx.on('fs/write-intent', onMutationIntent) as (() => void) | undefined
      if (offWrite) disposers.push(offWrite)

      // fs/observed fires after read/read_image/write/edit commit — reads of
      // unchanged files are intentionally ignored in the modern lifecycle;
      // legacy harnesses without an intent hook still use the old fallback.
      const off = ctx.on('fs/observed', (...args: unknown[]) => {
        const target = args[0] as { displayPath?: string } | undefined
        const observation = args[1] as { kind?: string } | undefined
        const actor = args[2]
        if (observation?.kind !== 'present') return
        const displayPath = target?.displayPath
        if (process.env.DSH_LINT_DEBUG === '1') console.log('[dsh-lint-loop][debug] fs/observed', observation?.kind, displayPath)
        const observed = finishObservedMutation(target, actor)
        // Patch-candidate observations during dispatch still feed dirty
        // tracking and probe invalidation, but must neither mark files edited
        // nor publish prompt deltas before attribution is verified.
        if (observed?.suppressed) {
          if (displayPath && isLinterConfigBasename(basenameOf(displayPath))) invalidateProbes()
          markDirty(observed.abs, observed.owner)
          return
        }
        // A target with an intent is a real write/edit. Undefined actor is the
        // compatibility path used by pre-0.4 harnesses and unit integrations.
        if (!observed?.mutation && actor !== undefined) return
        const owner = observed?.owner ?? ownerFromActor(actor)
        const observedPath = observed?.abs ?? displayPath
        // A linter config file just changed → the probe cache is stale.
        if (displayPath && isLinterConfigBasename(basenameOf(displayPath))) invalidateProbes()
        section?.handleObserved(observedPath, owner)
        markDirty(observedPath, owner)
      }) as (() => void) | undefined
      if (off) disposers.push(off)

      // Turn-scoped repair needs the turn boundary to drop its baseline even
      // when auto-injection and the completion gate are both disabled.
      {
        const offTurn = ctx.on('agent/turn-stopping', (...args: unknown[]) => {
          const payload = args[0] as TurnStoppingPayload | undefined
          // The seam is an awaited serial checkpoint: return the promise so the
          // harness waits for the lint + steer before it commits the boundary.
          // A fire-and-forget call races the turn close and the steer is lost.
          if (payload?.agent) return handleTurnStopping(payload).then(() => undefined)
        }) as (() => void) | undefined
        if (offTurn) {
          disposers.push(offTurn)
          console.log(
            gateEnabled
              ? '[dsh-lint-loop] completion gate armed (agent/turn-stopping)'
              : '[dsh-lint-loop] baseline lifecycle armed (agent/turn-stopping)',
          )
        } else {
          console.log(
            gateEnabled
              ? '[dsh-lint-loop] agent/turn-stopping unavailable — completion gate disabled (tools and section still work)'
              : '[dsh-lint-loop] agent/turn-stopping unavailable — baseline cleanup deferred until plugin unload',
          )
        }
      }
    } else {
      console.log(
        '[dsh-lint-loop] ctx.on unavailable — turn repair tracking, completion gate, and edit-triggered injection unavailable (tools still work)',
      )
    }

    return () => {
      const errors: unknown[] = []
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch (error) {
          errors.push(error)
        }
      }
      clearGateState()
      disposeQuality()
      clearFrameCache()
      void disposeAllManagers().catch((error) => {
        console.log(`[dsh-lint-loop] store cleanup error: ${(error as Error).message}`)
      })
      console.log('[dsh-lint-loop] plugin unloaded')
      if (errors.length > 0) throw new AggregateError(errors, 'failed to unload dsh-lint-loop')
    }
  })
}

function basenameOf(displayPath: string): string {
  const index = Math.max(displayPath.lastIndexOf('/'), displayPath.lastIndexOf('\\'))
  return index === -1 ? displayPath : displayPath.slice(index + 1)
}
