# Code Review Workflow

Three cooperating slash commands under `packages/pi-flow/` (absorbed from the
retired pi-review package, PMR-W8SG), sharing
`packages/pi-flow/shared/sonarqube-utils.ts`. Review lives in the same package
as planning now, but the modules stay independent domains.

## The three commands and when to use which

| Command | Input | Output |
|---|---|---|
| `/review` | PR / branch / commit / uncommitted / folder / custom instructions | Prompts the **agent** to do a full code review right now |
| `/sonarqube` | PR number (or auto-detect) | Static report: coverage gaps + quality issues from SonarCloud, analysis-only |
| `/pr-quality` | PR number (or auto-detect) | Unified pass: unresolved GitHub review threads **+** SonarCloud issues, triaged and **fixed immediately** |
| `/pr-watch` | (background) | Polls PR checks until green, then auto-triggers `/pr-quality` |

## `/review` — `packages/pi-flow/review/review.ts`

Modes: `/review pr 123`, `/review pr <url>`, `/review uncommitted`,
`/review branch main`, `/review commit <sha>`, `/review folder src docs` (snapshot, not
diff), `/review custom "<instructions>"`. No args → interactive selector (which offers
the ocr-delegate preset below while the `ocrScout` feature flag enables it —
PMR-D5R5).

- When a supported multiplexer is available, `/review` spawns a **`reviewer`
  subagent** via `pi-interactive-subagents`' programmatic API (`launchSubagent`)
  — the review runs in its own pane and findings steer back into the session when
  done. The legacy in-session path remains as fallback (no mux, or spawn failed);
  with a mux, every mode runs in the subagent. `/review commit <sha>` resolves
  the bound flow worktree as review cwd when one exists (PMR-3P3T).
- PR reviews are **worktree-based by default**: with Herdr and a mux available, the
  PR is fetched into a dedicated `review/pr-<n>` branch in its own Herdr worktree,
  the reviewer subagent runs there, and the worktree (+ branch) is auto-removed
  when the review finishes. Fresh worktrees get `yarn install` with `GH_TOKEN`
  propagated (private registries). The main checkout is never touched. Without
  Herdr/mux, the legacy in-place `gh pr checkout` flow requires a clean tree.
- **ocr second opinion:** if the `ocr` binary (OpenCodeReview) is on PATH, every
  diff-based target also spawns a pure-runner **scout** subagent running
  `ocr <args> --format json --output <tmpfile>`: PR → `review --from <base> --to
  <worktree-branch>` in the worktree; base branch → `--from <merge-base> --to HEAD`;
  uncommitted → workspace `review`; commit → `--commit <sha>`; folder → `scan
  --path <paths>` (no diff). The scout cats the file; the JSON steers back as an
  `ocr_result` message (machine-parseable, first line = tmpfile path). `custom`
  and `ocrDelegate` targets get no scout. For PR reviews the worktree stays alive
  until both jobs (reviewer + scout) finish.
- **ocr delegate preset:** "Review with ocr delegate rules" reuses the branch
  selector, then the reviewer subagent itself runs `ocr delegate preview` +
  `ocr delegate rule` (LLM-free spec + resolved rules) and applies the rules to
  the diff — host-agent delegation, no ocr LLM configuration required. The preset
  is offered (and its dispatch accepted) only while the journaled-or-live
  `ocrScout` flag is true; off hides it from the picker and refuses dispatch.
- Injects semantic-tool guidance into the review prompt via
  `buildSemReviewGuidance()`/`getSemToolAvailability()` from `sem-guidance.mjs`: if
  `pi-sem` tools are available, the agent is told to prefer `sem_diff`/`sem_impact`
  over raw `git diff` for entity-level review.
- If a `REVIEW_GUIDELINES.md` file sits next to `.pi/` in the repo, its contents are
  appended to the review prompt — the mechanism for repo-specific review rules
  without editing this extension.
- Tracks a single "review session" via module-level state (`reviewOriginId`,
  `endReviewInProgress`) — only one review can be active at a time, by design; see the
  in-file comment for why this isn't per-session state.

## Validate-phase gate (`deviation_review`) + the ad-hoc `code_review` tool

Beyond `/review`, validate runs one more gate (`packages/pi-flow/tools/`):
- `deviation_review` (`review/deviation.ts`, `validate/deviation-gate.ts`) —
  fresh-context reviewer compares spec text vs the diff; strict artifact
  parsing, parse error = re-run, never 0 deviations. The `> 0` route line in
  the tool result is autonomy-aware (PMR-CPZK): an autonomous run gets the
  route-back-to-implement wording (no human mid-run), everyone else the
  ask-the-human D5 decision (`tools/deviation.ts`, journaled autonomy bit,
  fail-closed read).
- **Journal verdict events (PMR-RFYW).** Each validate gate publishes a
  first-class run-journal event at the seam that parses its own artifact —
  `review-verdict{blockersCount}` from the review tool's delivered-result path
  (`review/verdict.ts:publishReviewVerdict`, pinned reviews only, never an
  unverified one) and `deviation-verdict{deviationsCount}` from
  `deviation_review` — beside the existing `eval-record` ledger. The validate
  settle consumes those events for its route-backs (`run-state.ts:
  gateVerdictsFromEvents`, wired as `FlowLoopDeps.readGateVerdicts`), one
  independent budget per gate: review blockers spend `blockerRetries`,
  deviations spend `deviationRetries`, eval rounds live in the `eval-record`
  ledger. A deviation verdict followed by a `flow_phase_complete` receipt for
  validate counts as accepted (the human D5 "accept" route) and never routes
  back. Aven notes stay the human-facing record of what to fix — the old
  `reviewed-at:` note scan (`aven/client.ts:readFreshBlockers`) is only the
  fail-safe fallback for a run whose gate journalled no verdict. See
  [pi-flow observability](../../docs/pi-flow-observability.md).
- `code_review` (`tools/code-review.ts`, `code-review-parse.ts`) — since
  PMR-V31Z 7.2 a STANDALONE ad-hoc human-review tool, NOT a validate gate:
  no flow phase calls it and its verdict carries no run-journal authority.
  An autonomous run must never call it either — the plan prompt's autonomy
  contract names the prohibition explicitly, because the blocking
  `ask_user_question` would wait on a human that is not there (PMR-CPZK).
  It resolves the ref's worktree (matched by title-derived branch; external
  worktrees accepted, every hit verified) and opens `tuicr` on the stable
  range — the recorded creation-time `flowbasesha..HEAD` for a bound flow
  worktree, integrity-checked — then blocks on `ask_user_question` for the
  human's pass/fail (the only pass route; when the ask tool is unavailable
  it fails closed and points at running tuicr manually). A pass records a
  dated aven note on the ref; a fail records the tuicr findings as an aven
  note and routes back to `/implement`. No receipt and no in-session
  marker is written — PMR-V31Z 7.2 deleted both once their last readers
  (the personal merge gate and the `/flow answer` review gate) were
  removed. `/flow answer <ref> pass|fail` no longer exists: `/flow answer`
  serves ONLY the spec gate (approve/reject).

## `/sonarqube` — `packages/pi-flow/sonarqube/sonarqube.ts`

Rewrite of legacy `salaryhero/opencode/bin/sonar-*` bash scripts as a typed pi
extension. **Analysis only — makes no code changes.**

```
/sonarqube                              # auto-detect PR + sonar-project.properties
/sonarqube 283                          # explicit PR number
/sonarqube 283 --severity=BLOCKER,CRITICAL
/sonarqube 283 --types=BUG,VULNERABILITY
```

Requires `SONARQUBE_TOKEN` env var. Auto-detects the Sonar project key/org from
`sonar-project.properties` if `--config` not given. Reports coverage gaps
(`analyzeCoverage`) and issues (`analyzeIssues`) filtered by severity/type.

## `/pr-quality` — `packages/pi-flow/pr-quality/index.ts`

The "do the work" command — combines both signal sources and expects the agent to act:

1. Fetch unresolved GitHub review threads via inline `gh api graphql`
   (`REVIEW_THREADS_QUERY` — same query as the `gh-unresolved-comments` skill, but
   inlined here so this extension has no shell-script dependency).
2. Fetch SonarCloud coverage + issues for the same PR (shared utils).
3. Send both as one context message to the LLM, which is expected to:
   - Triage each review thread **VALID** or **INVALID**.
   - Auto-resolve INVALID threads via the GraphQL API.
   - Cross-reference VALID comments with Sonar issues by file.
   - **Fix issues immediately** — deliberately no plan file is written for this
     (changed in commit `f68b45b5`; an earlier version wrote a plan file first).

Prerequisites: `gh` CLI authenticated, `SONARQUBE_TOKEN` set,
`sonar-project.properties` present (or `SONAR_PROJECT_KEY`/`SONAR_ORGANIZATION` env
vars).

## `/pr-watch` — same file, background half of the loop

Polls `gh pr view --json statusCheckRollup` on a `setInterval` (not a blocking
`gh pr checks --watch`, replaced in `a30502f6`/`a3fcdae7`/`202b3de7` after a flaky
detached-bash+sentinel-file+`fs.watch` approach) — treats `SKIPPED` checks as
non-blocking. When all relevant checks complete, it automatically triggers
`/pr-quality`. Interval is cleaned up on `session_shutdown`
(`pr-quality/index.ts`), so it doesn't leak across sessions. Since PMR-4B5A, the
watcher also stops fully on ANY poll error: it clears the interval, removes the
poller, and sends one error notification naming what failed — no retry, no
backoff; the user re-runs `/pr-watch` to resume watching.

## PIV integration: review gates validate

Review is no longer a standalone post-step: inside the PIV flow
(`packages/pi-flow`), `/validate` ends with a **review gate**. After the
environment/human gate passes (on an autonomous work run there is no human
gate — the autonomy sections compose over the cluster ladder and the run
answers every step itself, PMR-CPZK), `/review` runs on the change and its verdict
is written as a machine-readable artifact — exactly one `blockers_count: <N>`
line plus `- blocker: <description>` lines. Since `9ae1fce` the pi-flow
review extension emits this verdict natively (`review/verdict.ts`), so the gate
consumes a structured count instead of re-parsing prose. `0` → validate
completes (`flow_phase_complete(validate)`): work lands right there
(`flow_land` → push + PR + Jira comment), personal advances to feedback,
which owns the PR delivery (`personalPrDeliverySection`,
`feedback/prompt.ts` — the final integrity gate, ONE push, ONE
`gh pr create`); `> 0` → blockers recorded as aven notes and the flow routes back to
`/implement`. Parsing is strict: an explicit verdict heading always wins over
`blockers_count` lines inside fenced code blocks (`e9d2d36`), and a missing
or malformed count is an error that forces a `/review` re-run — never a
silent 0 (that would auto-land broken code). See `docs/piv-flow.md` §3.4.

## Recommended loop

```
open PR → /pr-watch (fire and forget) → checks go green →
  /pr-quality auto-fires → agent triages + fixes → you review + commit
```

Or synchronously: `/review pr <n>` for a human-style read-through before merging, and
`/sonarqube <n>` any time you just want the static report without the agent acting on
it. The ocr delegate preset fits between: structured rule coverage without a second
LLM bill.

## See also

- [Extension reference](../architecture/extensions.md#review-absorbed-from-pi-review)
- `skills/engineering/gh-unresolved-comments/SKILL.md` — the standalone skill
  `/pr-quality`'s GraphQL query is derived from.
- `skills/engineering/pr-description/SKILL.md`, `teams-pr-notify/SKILL.md` — adjacent
  PR-lifecycle skills not covered by these extensions.
