# Changelog

## 0.7.2 — 2026-12-28

- **fix(compat):** admit the DSH 0.4 host line by adding `>=0.4.0-0 <0.5.0-0` to the
  `@deepseek-ai/dsh-tools` peer range while preserving the existing 0.1, 0.2, and 0.3 clauses
  (`#10`). The 0.4.0 loader rejects the previous range because `0.4.0-rc.1` falls outside `<0.4.0-0`.
  Bump devDependency pins to `@deepseek-ai/dsh-tools@0.4.0-rc.1` with `@deepseek-ai/cordis@~4.3.0`
  and add a DSH `0.4.0-rc.1` API verification leg on Node 24 in CI. The existing Cordis peer
  (`^4.0.1`) and `engines.node` range are unchanged.

## 0.7.1 — 2026-12-20

Thanks to **b4db1n** for contributing PR `#9` to trace verified native `apply_patch` commits.

- **fix(compat):** admit the DSH 0.3 host line by adding `>=0.3.0-0 <0.4.0-0` to the
  `@deepseek-ai/dsh-tools` peer range while preserving the existing 0.1 and 0.2 clauses.
  The 0.3.0 loader rejects the previous range because `0.3.0-rc.2` falls outside `<0.3.0-0`.
  Presentation types are now imported from the package root (the `/presentation` subpath was
  removed from later 0.2/0.3 exports maps; the root entry still exports them), and the
  devDependency pins move to `@deepseek-ai/dsh-tools@0.3.0-rc.2` with `@deepseek-ai/cordis@~4.2.0`.
  The existing Cordis peer (`^4.0.1`) and the `engines.node` range are unchanged.
- **fix(evidence):** trace verified native `apply_patch` commits by capturing authoritative
  pre-edit lint baselines for patch targets, validating canonical operation metadata,
  `affectedPaths`, and before/after bytes against workspace checkpoints, admitting genuinely
  empty canonical patches without poisoning coverage, failing closed on unconfirmed patches,
  and revoking provisional attribution and prompt feedback when an authoritative `tools/result`
  fails.
- **fix(quality,section):** skip verified deleted files in per-file lint requests during
  `verifyQuality()` while keeping them in `changedFiles`, `evidenceCoverage.changes`, and
  impacted test selection; preserve surviving cached diagnostics and requeue surviving
  in-flight files when `LintSection.invalidate()` runs.

## 0.7.0 — Evidence Integrity (2026-10-21)

- Add bounded read-only source checkpoints around DSH tool dispatch, including
  shell/bash/pwsh and custom scripts; retain effects after failure or cancellation.
- Separate tool targets from unattributed observations. Track creation, deletion,
  mode changes and delete/add renames without Git commands or workspace rewinds.
- Validate canonical file commit bytes and authoritative final tool outcomes;
  detect concurrent changes, overlapping sessions, unstable reads and stale receipts.
- Add explicit evidence coverage and unattributed diagnostics. Missing coverage,
  symlinks, permissions, exhausted budgets and general execution cannot claim CLEAN.
- Preserve regression-aware lint/type/test debt, bounded continuation and repair;
  refuse automatic repair of ambiguous evidence. Support explicit non-Git roots.
- Validate pre-edit baseline integrity and stable source throughout final checks.
  Hash with eight bounded readers; retain one baseline sweep per turn and avoid
  trusting mtime-only caches or reusing completion results across mutable inputs.
- Include the isolated v0.6.1 current-directory compatibility fix. Add real shell
  experiments, exact latest DSH API checks, a deterministic-input real AgentLoop
  demo, performance scripts and bilingual documentation.
- Defer optional code-index 0.10.1 integration: its public graph can suggest tests,
  but a proven exhaustive selection benefit has not been established.

No npm publication, release or merge is implied by this candidate.

All notable changes to dsh-lint-loop are documented here.

## 0.6.0 — Quality Loop (2026-10-08)

Fix what the agent broke. Ignore what was already broken. Prove the change is
clean. The regression-aware lint loop now verifies a coding agent's completed
change against evidence captured before its edits, without demanding historical
cleanup or pretending missing checks passed.

The Fast Lane keeps compact lint deltas and safe file repair. The Completion
Lane compares lint, package TypeScript diagnostics and impacted Vitest/Jest
results to their original baselines. Uncertain dependencies widen test scope;
unsupported, skipped, cancelled or unparsed checks remain incomplete. Every
verification produces a Quality Receipt with actual commands, tests, debt,
regressions, repairs, scope, budgets and verdict. Results use DSH's ordinary
tool output. Pure Host presenters are retained for compatible consumers; the
desktop/Web Quality Bar is deferred because the audited built-in client does
not consume Host presentation descriptors. No client bundle or UI hack is added.

`balanced` is the default; `fast` explicitly omits full checks, while `strict`
runs repository package tests. Original configuration, eslint/biome/ruff and
Node 22/24 remain supported. The 0.5.1 DSH 0.1/0.2 peer policy is unchanged.
Continuations retain the whole turn's files and cannot reset the original
baseline or repair budget. Automatic package/crate repair is now skipped when
it cannot guarantee file-local scope; Go/Rust diagnostics and explicit fixer
APIs remain available. This protects neighbors, manifests and historical debt.

The durable turn/end boundary also clears accounting after model errors and
cancellation, retaining the last receipt and cancelling pending checks. Safe
semicolon formatting preserves type-diagnostic identity. Electron hosts launch
the local Node tools in supported Node mode; unparsed reports retain bounded
stdout/stderr evidence instead of silently claiming validation.
Completion steering uses a producer-owned source kind accepted by DSH format v4.

Validated with 162 automated tests, actual TypeScript/Vitest integration,
live desktop tool and automatic-gate acceptance, and a native GUI smoke from
task entry through receipt inspection. It is not an LLM reviewer, test-runner
platform, coverage platform or CI replacement. See
`docs/release-evidence/v0.6.0/verification.md` for the candidate evidence.

## 0.5.1 — 2026-10-06

Thanks to **heptaspirit (David Wong)** for identifying and fixing compatibility
with the DSH 0.2 host line. His original commit is retained in the release
history, followed by the maintainer compatibility and Cordis peer alignment.

- **fix(compat):** preserve the existing `@deepseek-ai/dsh-tools` support
  range `>=0.1.0-rc.1 <0.2.0-0` and add
  `>=0.2.0-0 <0.3.0-0` for the dsh 0.2.0 host line. Since dsh `0.2.0-rc.2`
  the plugin loader evaluates `@deepseek-ai/dsh*` peers with
  `semver.satisfies(runtimeVersion, requirement, { includePrerelease: true })`;
  `0.2.0-rc.2` exceeds the old `<0.2.0-0` upper bound, so it was rejected. Keeping
  the original clause retains support for older 0.1.0/0.1.1 and subsequent
  0.1.x versions; the new clause admits 0.2.0 prereleases and stable while
  `<0.3.0-0` excludes a future 0.3.0 line. The test pins use
  `@deepseek-ai/dsh-tools@0.1.7-rc.2` and `@deepseek-ai/cordis@~4.0.4` to meet
  the updated package's peer requirements.
- **fix(lockfile):** remove the stale `.tmp/dsh-lint-loop-smoke` importer and
  its now-unused ESLint dependency graph. The fixture is local-only and is not
  part of the repository's tracked workspace, so a clean CI checkout does not
  contain its `package.json`.

## 0.5.0 — 2026-09-27

Regression-aware self-repair: one bounded Agent call repairs only lint
regressions introduced or changed in files edited during the current turn.

- **feat(repair):** add `lint_repair { scope: "turn" }`, which batches edited
  files by existing linter/package/crate targets, prioritizes each linter's
  existing fixer, re-lints after each pass, and stops after at most two passes.
- **feat(safety):** file-local fixers snapshot and verify their target; if a
  fixer adds a diagnostic, the file is restored and linted again. They are
  skipped when they could also fix historical debt (Biome's fixability is
  unknown, so any old finding is a reason to skip). Package and crate fixers
  run only when the scoped findings are all current-turn regressions. They are
  not rolled back; the receipt lists every file they changed and reports newly
  introduced findings.
- **feat(receipt):** return regressions found, resolved, remaining, affected
  files, actual fixer changes, ignored pre-existing findings, and stop reason.
- **feat(status):** add a compact `lint_status` Agent tool. The current DSH
  plugin surface exposes tools and prompt sections but no stable slash-command
  registration API, so `/lint-status` is deferred rather than emulated.
- **test/docs:** cover turn scoping, ignored historical debt, package fixer
  batches, transactional rollback, and bounded retries. Stylelint is deferred
  to keep this release focused on safe regression repair.

## 0.4.0 — 2026-09-19

Regression-aware lint loop: an edit is evaluated against the findings that
existed immediately before that edit, so historical lint debt no longer blocks
an otherwise clean turn.

- **feat(baseline):** capture per-session baselines through DSH's
  `fs/edit-intent` / `fs/write-intent` waterfalls before the mutation delegates
  to the harness policy; preserve the first baseline across repeated edits in
  one turn and re-arm it after a completed turn.
- **feat(matching):** add position-independent finding fingerprints using
  linter, rule, severity, normalized message, source line, and bounded
  approximate location. Existing `findingKey` remains compatible; inserted
  lines no longer make every historical finding look new, and duplicate
  rule/message occurrences are matched one-to-one.
- **feat(gate):** completion steering now considers only unresolved introduced
  or changed errors. Pre-existing errors remain visible but do not block the
  turn; `gateMaxSteers` remains the loop guard.
- **feat(tools):** `lint_diagnostics` accepts an optional compatible
  `scope: all | introduced | preexisting` filter and returns a `scope` label;
  `lint_workspace_errors` labels current errors; `lint_fix` re-lints before
  and after fixing, keeps the baseline intact, and reports resolved findings.
- **feat(section):** `lint:findings` prioritizes introduced/changed findings,
  suppresses historical debt, and de-duplicates repeated observations using
  the same robust matcher.
- **feat(lifecycle):** modern DSH intent hooks are pass-through observers;
  legacy `fs/observed` integrations retain a compatibility fallback. Windows
  direct executable spawning now preserves stdout and ENOENT install hints.
- **test/docs:** 121 tests cover baseline capture, line drift, duplicate
  findings, repeated edits, new files, intent-hook pass-through, gate
  re-steer/fix, tool scopes, fixer re-lint, current golangci JSON summaries,
  and package-scoped batch distribution. Release evidence records current DSH
  smoke results and known filesystem limits.

## 0.3.0 — 2026-09-14

- **feat(detect):** Go (`golangci-lint`) is detected via any `.golangci.yml` / `.golangci.yaml` / `.golangci.toml` / `.golangci.json`; Rust (`cargo clippy`) via a `Cargo.toml` (clippy ships with the toolchain). `.go` routes to golangci-lint, `.rs` to clippy; config-basename changes re-probe as before.
- **feat(linters):** two **package-scoped** linters. `golangci-lint` runs `run --output.json.path=stdout` (v2) with an automatic `--out-format=json` fallback (v1); `cargo clippy` runs `clippy --message-format=json` in the nearest `Cargo.toml` directory. Per-linter timeout floors (60s / 120s) keep the 10s default from killing a cold cargo build.
- **feat(parse):** golangci-lint `{ Issues: [...] }` → findings (empty `Severity` → `error`; `SuggestedFixes` in v1.64+/v2 or a legacy `Replacement` → `fixable`); cargo clippy NDJSON `compiler-message` → findings (`clippy::*` / `E####` codes, child-span suggestion → `fixable`). Reported paths resolve against the run's base directory (workspace root / crate root) with an existence fallback.
- **feat(manager):** package-scoped results are **distributed** into the store by each finding's own file, so `lint_diagnostics { file }` stays per-file; a new batched `lintMany` runs one package linter per package, so the completion gate and the injected section analyze N edited files in a crate with a single `cargo clippy` run.
- **docs/tests:** README (EN+ZH) tables and supported-linter sections updated; 109 tests (up from 94) — new coverage for Go/Rust detection + routing, both parsers, package-scope distribution, single-run batching, crate-root resolution, and package-linter auto-fix, all via the extended marker-driven fake linter (new golangci-lint and cargo-clippy modes).

## 0.2.0 — 2026-09-10

The P0 loop upgrades: a completion gate, source code frames, and a slimmer injected section.

- **fix(gate):** the `agent/turn-stopping` listener now **returns the async handler** so the harness awaits the lint + steer before committing the turn boundary. It was fire-and-forget (`void handleTurnStopping(...)`), which raced the turn close — the steer could land after the process had already exited (caught by a headless live run: `errors= 3` printed after the turn ended). Found and fixed during real-harness verification.
- **fix(tools):** `lint_diagnostics` / `lint_fix` now accept the harness-consistent **`file_path`** argument (native `read`/`write`/`edit` convention) alongside the original `file` alias. Live models reached for `file_path` and hit `missing required property "file"`; both names now resolve, and `lint_fix` returns a friendly error only when neither is given.
- **feat(gate):** the completion gate on the harness `agent/turn-stopping` seam. When files edited during the current turn still carry errors, the plugin steers the agent for another step (via a structurally-built `UserMessage`, so no new runtime dependency) instead of letting the turn close. Self-limiting: each file is evaluated once per stopping, each turn forces at most `gateMaxSteers` continuations (default 2), and `lint_fix` re-arms the check after it rewrites a file (the linter process bypasses `fs/observed`). Gated severity defaults to `error`; `gate: false` disables. Backward compatible: `autoInject: false` alone still means tools-only.
- **feat(frames):** **source code frames** on rendered findings — each (up to `frameLimit`, default 5) finding is followed by `frameLines` (default 1) lines of context with the offending line marked `█`. The Aider trick: the model fixes from the finding without re-reading the file. Lines are cached during the lint run and looked up synchronously by the render path; an uncached/replayed result simply omits frames. `codeFrames: false` disables.
- **feat(section):** the injected `lint:findings` delta is now **errors-only by default** (`sectionSeverity`, default `error`) — warnings stay out of the prompt unless asked for. The quiet period before re-linting is configurable (`settleMs`, default 600ms). The delta text names the count and severity it reports, and keeps the explicit truncation note.
- **test:** 94 vitest cases (up from 72) — new `frames.spec` and `gate.spec`, a regression test that the turn-stopping listener returns an awaitable promise (the race above), `file_path`-alias coverage, section severity filtering, and code-frame integration. Verified end-to-end on the real harness (headless target): edit → gate fires → model runs `lint_fix` → file rewritten → gate re-checks → turn admitted, with the final file clean.

## 0.1.0 — 2026-09-09

Initial release — the edit → lint → fix loop for dsh agents.

- **feat(tools):** three model-visible tools — `lint_diagnostics` (per-file or seen-files findings with rule, file:line:col, message, and a fixable flag; severity filter and `max` cap), `lint_workspace_errors` (all errors across files linted this session), and `lint_fix` (runs `eslint --fix` / `biome check --write` / `ruff check --fix` on ONE file, then re-lints and returns what changed, a +added/-removed line summary, and the remaining findings). Every `execute` is wrapped: missing linters surface with their exact install command, unconfigured repos get init hints (`npx eslint --init` / `biome init` / ruff), out-of-workspace files and unsupported extensions get friendly messages — errors never throw to the model.
- **feat(detect):** zero-config linter detection — probes the repo root for eslint (`eslint.config.*` / `.eslintrc.*`), biome (`biome.json[c]`), and ruff (`ruff.toml` / `.ruff.toml` / `pyproject.toml` with `[tool.ruff]`); caches per root and re-probes when a config file changes (via `fs/observed`). JS-family files route to eslint by default, biome only when a biome config exists without eslint; `.py/.pyi` route to ruff. A `linters` config key forces the set. Repos with no linter config leave the tools quiet-but-alive: calling them returns the init hints.
- **feat(runner):** one serial lane per (workspace root, linter) so a save storm never runs N linters concurrently; per-run timeout (default 10s, configurable) kills the process and degrades with a clear message instead of hanging the loop; stdout/stderr capped; `--no-warn-ignored` falls back automatically on eslint versions that reject it (< 8.22), remembered per root.
- **feat(parse):** defensive JSON parsers per linter — eslint (`-f json`), biome (`check --reporter=json`, both the ≥ 2 1-based line/column shape and the legacy byte-offset `span` shape, with `format`/`organizeImports` diffs excluded), and ruff (`check --output-format=json`, 1-based, `fix` → fixable). Malformed output raises a friendly ParseError, never a stack trace.
- **feat(repo-local binaries):** `npm i -D eslint` / `@biomejs/biome` binaries in `node_modules/.bin` are resolved before PATH (`.cmd` variants on Windows) — the standard install layout just works.
- **feat(section):** auto-injected `lint:findings` system-prompt section (order 75, right after `lsp:diagnostics`; gated by `autoInject`, default on). Subscribes to the harness `fs/observed` event; the sync listener only queues the file; a debounced refresh lints through the same serial pool and injects only the NEW/CHANGED findings for the edited file — top 5 lines plus counts, capped, expiring after `sectionTtlMs` (30s default).
- **feat(config):** `autoInject` / `maxFindings` / `linters` / `linterPath` / `sectionTtlMs` / `timeoutMs`, merged over defaults with input coercion; `linterPath` overrides ending in `.js/.mjs/.cjs` run under the current Node (the seam the test fakes use).
- **test:** 72 vitest cases against a marker-driven fake linter (`// lint: <severity> <rule> <message>`, emitting each real linter's JSON shape) — detection/routing (three suffix families, dual-config coexistence, forced sets), parse shapes (real-captured biome 2.5.12 output regression-tested), caps and truncation notes, timeout degradation, `lint_fix` before/after diffs, config-change re-probing, missing-binary install hints, serial-lane ordering, and mount/dispose/remount lifecycle. No real linter required in CI.
- **chore:** ESM + tsup (`dts: false`), Node ≥ 22 engines, MIT, bilingual README, GitHub Actions CI (Node 22/24 matrix). Verified against real eslint 10.x, biome 2.5.x, and ruff 0.16.x via `scripts/probe-linter.mjs`.
