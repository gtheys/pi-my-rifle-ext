# PIV flow: work mode vs personal mode (visual map)

This page answers three questions:

1. Which mode am I in, and what decides it?
2. What happens in each phase, per mode?
3. What must **I** run, and what happens by itself?

Prose lives in the sibling docs. This page is the picture layer.

| Doc | Use it for |
| --- | --- |
| [`piv-flow.md`](piv-flow.md) | Canonical reference: commands, loop, escalation, cost, telemetry |
| [`piv-flow-work.md`](piv-flow-work.md) | Work-mode detail (Jira, cluster, PR) |
| [`piv-flow-personal.md`](piv-flow-personal.md) | Personal-mode detail (aven, worktree, PR delivery) |
| this page | Mode split, diagrams, "who acts" tables |

Verified 2026-12-03 against `packages/pi-flow`; the PMR-CPZK autonomous-run claims re-verified 2026-12-05 against the feature branch. Every claim has a `file:line`.

---

## 1. One rule splits the two modes

pi-flow does not ask you for the mode. It derives it from the path, against a **config-driven mode registry** (PMR-M4D5).

```mermaid
flowchart TD
    A["you run a command"] --> B["git rev-parse --show-toplevel<br/>on ctx.cwd"]
    B --> C["mode registry: config modes / defaultMode<br/>merged over BUILTIN_MODES<br/>mode-registry.ts:435"]
    C --> D{"toplevel under any<br/>configured mode's roots?"}
    D -- "yes — first match<br/>in declaration order" --> E["mode = that mode"]
    D -- "no" --> F["mode = defaultMode<br/>(built-in: personal)"]
    E --> G["mode entry: artifactRoot +<br/>per-phase features<br/>(plan / implement / validate / feedback)<br/>+ legacy workRoots alias"]
    F --> G
    G --> H["PI_FLOW_MODE stamped<br/>for workers and spans"]
```

- The rule: `modeForToplevel(toplevel, registry)` — `work-mode.ts:49`. The match is path-segment aware. `/foo/bar` does not match `/foo/barbaz`. Equality also matches. Entries are probed in registry order (config-declared keys in declaration order first, then undeclared built-ins), each entry's roots in array order; no match → `registry.defaultMode` (`work-mode.ts:25-31`).
- The registry: `resolveModeRegistry(config)` — `mode-registry.ts:435`. It merges validated config per-key over `BUILTIN_MODES` (`mode-registry.ts:280`), applies the legacy `workRoots` alias to `modes.work.roots`, and throws naming both paths when `workRoots` and `modes.work.roots` are set with different values (`describeWorkRootsConflict`, `mode-registry.ts:367`). Absent `modes` block = built-in defaults, which reproduce the old work-vs-personal split exactly.
- The wrapper: `resolveModeWithRegistry(pi, cwd)` — `config.ts:871`. It uses the **session cwd** (`ctx.cwd`), not `process.cwd()`; `resolveMode` (`config.ts:884`) stays the thin mode-only wrapper.
- Call sites: `/flow` start (`index.ts:2487`), phase commands (`flow/phase-command.ts:193`), review tool (`review/review.ts:2210`, lazy at `:2732-2740`).
- **One site overrides the session mode.** The deviation gate ignores the model-supplied `mode` param and re-derives mode from the **flow worktree** toplevel — `deriveGateMode`, `tools/deviation.ts:163` (PMR-K74M). A failure there is a hard error. There is no silent fallback.
- **Non-work fallback semantics:** unmigrated `mode === 'work'` sites (yolo work refusal, personal branch ref-injection — the worktree input-kind mechanics at `worktree/index.ts`, tracking/metrics layout) treat any non-work mode as personal-like until their phase migrates to feature flags (`work-mode.ts:33` AIDEV anchor). The OCR-scout skip left this list in PMR-E3HC 3.1: `review/review.ts` `skipOcrScout` reads the journaled validate `ocrScout` flag, keeping the mode literal only as the fail-closed null-journal fallback.

> **ADHD note:** mode = folder. Move the checkout, and you change mode. Nothing else about "work" vs "personal" is a switch you flip.

---

## 2. Where mode-keyed data lives now

Two homes, one rule: **config-owned values live in the mode registry; the one non-configurable mode row (`phases`) stays in `MODE_PROFILE`** (`mode-profile.ts:25`). Prose stays in the prompt modules.

### 2.1 The mode registry (config-owned)

Built-ins: `BUILTIN_MODES` (`mode-registry.ts:280-338`) + `DEFAULT_MODE` (`mode-registry.ts:340`). Every field is optional per key in config (`modes.<mode>.…` and `defaultMode`, `config.ts:267+`) and merges per-key over the built-ins (`resolveModeRegistry`, `mode-registry.ts:435`). Unknown mode keys, unknown phase keys, unknown feature keys, and bad `specPath`/`defaultMode` values are **config errors naming the key path** (strict blocks, `config.ts:578+` — deliberately stricter than the tolerated top level). `workRoots` (`config.ts:253`) is the optional legacy alias for `modes.work.roots`.

| Field | work (built-in) | personal (built-in) | Where it is used |
| --- | --- | --- | --- |
| `roots` | `[]` — filled by the legacy `workRoots` alias | `[]` | mode detection (`work-mode.ts:49`) |
| `artifactRoot` | unset = repo-local fallback | unset = repo-local fallback | artifact resolvers (`plan-tools/helpers.ts:105`), brainstorm dir (`brainstorm/paths.ts:16`), publish candidates (`spec-review/publish.ts:35`) |
| `features.plan.jiraRefs` | `true` | `false` | `/flow` entry Jira gate (`index.ts:2492`), brainstorm classify (`brainstorm/refs.ts:34`) |
| `features.plan.avenDirectRead` | `false` | `true` | plan prompt inline ticket-context steps (`plan/prompt.ts:176`, composed at `:439`) |
| `features.plan.epicCreation` | `true` | `true` | plan prompt tree (skill) vs write-the-plan-yourself branch (`plan/prompt.ts:471`) |
| `features.plan.oneshotRouting` | `false` | `true` | plan prompt route section (`plan/prompt.ts:443`), oneshot exemption legs (`tools/phase-complete.ts:385-441`, `tools/spec-approve.ts:195-230`) |
| `features.plan.specPath` | `'jira-spec'` | `'feature-plan'` | plan prompt artifact-layout section (`specPathSection`, `plan/prompt.ts:270`) |
| `features.implement.branchRule` | `true` | `false` | implement prompt branch/commit-subject prose (`branchRules`, `implement/prompt.ts:69`) |
| `features.validate.evidenceComment` | `true` | `false` | Jira evidence-comment step + completion rule vs personal prohibition (`validate/prompt.ts:410,438`) |
| `features.validate.ocrScout` | `true` | `false` | OCR scout + second-opinion delegate in flow reviews (`skipOcrScout` / `ocrDelegate`, `review/review.ts:131,161`; off hides the delegate preset and refuses its dispatch — PMR-D5R5) |
| `features.validate.landingRoute` | `true` | `false` | landing-step prose inside the validate gates (`buildReviewGateSection` `validate/prompt.ts:156`, deviation targets `:267`) |
| `features.validate.humanGate` | `'cluster'` | `'human'` | which validate test ladder composes (`buildValidatePrompt`, `validate/prompt.ts:601`) |
| `features.validate.deviationGate` | `'jira-spec'` | `'feature-plan'` | spec source in the deviation gate (`validate/prompt.ts:252,288`) |
| `features.validate.basePin` | `'recorded-sha'` | `'recorded-sha-integrity'` | shared base pin: 6a diff-base step (`buildBasePinStep`, `validate/prompt.ts:76`) + machine consumers, journaled-or-live (`shared/base-pin.ts`) |
| `features.validate.flowEval` | `false` | `false` | graded eval gate (PMR-XAS2): validate prompt eval step (`buildEvalStep`, `validate/prompt.ts:663,707`), validate-settle eval gate (`retryAfterEval`, `flow/loop-settle.ts:456`), `flow_eval` tool guard (`tools/flow-eval.ts:301`); eval fix rounds resend implement with `evalRoundSuffix` (`flow/phase-prompts.ts:328`) and exhaustion halts `eval_budget_exhausted` |
| `features.validate.shAgenticBackend` | `false` | `false` | platform-backed work delivery (PMR-PEJH): worktree create delegates to `sh-agentic start` (`worktree/index.ts:171-211`), implement branch-rules variant (`implement/prompt.ts:80`), validate landing step (`validate/prompt.ts:316`), `flow_land` backend delivery (`tools/land.ts:225`), feedback `pr-comments` loop (`feedback/prompt.ts:149`) — every reader takes the JOURNALED validate slice via `shAgenticBackendForRef`, fail-closed (`sh-agentic/backend.ts:19-40`); **work-mode-only (PMR-VRE2)** — non-work registry resolution and journal reads are masked false (`resolveModeRegistry` `mode-registry.ts:568`, journal fold `run-state.ts:1917`), prompt composition masks again (`featuresOf` `flow/phase-prompts.ts:199`); a non-work config `true` warns at `/flow` start (`shAgenticBackendMisconfigured`) and behaves as `false`; lifecycle: [`piv-flow-work.md`](piv-flow-work.md) §5.6 |
| `features.feedback.prGate` | `true` | `false` | feedback work PR gate (`workSection`, `feedback/prompt.ts:91`) |
| `features.feedback.prDelivery` | `false` | `true` | feedback PR delivery + wrap-up (`personalPrDeliverySection`, `feedback/prompt.ts:135`) |
| `defaultMode` | — | `'personal'` | detection fallback when no roots match |

The per-phase feature record is **frozen into the run journal at `/flow` start** (run-start `features` snapshot — since PMR-E3HC a per-phase record with `plan`/`implement`/`validate`/`feedback` keys; each phase key is omitted when that phase's set equals the built-in defaults for the journaled mode, and the whole `features` key is omitted when every phase does, so default runs journal byte-identical events and old journals — no `features` key, or a pre-E3HC plan-only record — stay valid; per-phase readers fail closed: `readRunFeatures` (plan slice) / `readRunPhaseFeatures` (all phases), `run-state.ts`). Gates and flow-driven prompts read the journaled sets — a mid-flow config edit never flips a live flow. Resolvers are the documented exception: they read **live config** (standalone tool use has no journal), so a mid-flow `artifactRoot` edit can move only where the next file lands. The PMR-MJ3Q ask-answer policy is a sibling freeze field on the SAME event (`run-start` `askPolicy`, omit-when-empty so default runs stay byte-identical): config resolves it once at `/flow` start, the interceptor and the restart seed read the journal (`flow/ask-policy.ts`, `mergeSeedAskPolicy`), and an absent key means "frozen: never auto-answer" — never a live-config fallback.

### 2.2 The remaining hard-coded row (`MODE_PROFILE`, `mode-profile.ts:25`)

| Field | work | personal | Where it is used |
| --- | --- | --- | --- |
| `phases` | plan, implement, validate, feedback | plan, implement, validate, feedback | `nextPhase` (`flow/orchestrate.ts:36`) |

Both modes run all four phases. Personal `feedback` delivers the PR and
then wraps up (PMR-81SX; delivery is PMR-V31Z). The `landingRoute` row left
the table in PMR-V31Z 1.1 — both modes land through a GitHub PR; only the
owning phase differs (work: validate; personal: feedback). PMR-M4D5 removed
the `acceptsJiraRefs` and `artifactRootEnv` rows: they migrated into the
registry as `features.plan.jiraRefs` and `modes.<mode>.artifactRoot`.

> **PMR-E3HC 5.1 retired the last two decision rows.** `branchRule`
> (verified consumer-less 2026-12-03): the branch behavior it used to
> gesture at is prose + tool choice + the entry gate — `implement/prompt.ts`
> `branchRules` (`implement/prompt.ts:69`), now selected by the implement feature set's
> `branchRule` flag (journaled slice via `featuresOf`); the personal ref
> injection lives in the worktree create path (`worktree/index.ts:178-182`,
> PMR-902B); and which refs reach the work path at all is the `jiraRefs`
> entry gate (`index.ts:2492`). An earlier version of this table cited
> `worktree/branch.ts:184` as the row's consumer — that citation was wrong.
> `baseResolution`: the machine consumers (`tools/deviation.ts` deviation
> gate, `review/review.ts` branch-review base, `tools/code-review-parse.ts`
> tuicr opener) read the validate feature set's `basePin` row instead since
> PMR-E3HC 3.3 — journaled-or-live via `shared/base-pin.ts`: in-flow the
> run journal's frozen validate slice answers (a mid-flow `basePin` config
> edit cannot re-anchor an active gate), standalone tool use resolves the
> live registry value. `buildBasePinStep` (`validate/prompt.ts`) composes
> the 6a prompt step from the same row.

Since PMR-E3HC, every phase's prompt composition is feature-flag-driven — the ten non-plan keys in the §2.1 table select the prose (`branchRule`, `evidenceComment`, `ocrScout`, `landingRoute`, `humanGate`, `deviationGate`, `basePin`, `flowEval`, `prGate`, `prDelivery`), and no mode literal picks prompt sections anymore. What remains genuinely mode-keyed is branch code only:

| Site | Decision |
| --- | --- |
| `flow/loop.ts:251` | `--yolo` is refused in work mode (an unmigrated site per the `work-mode.ts` anchor) |
| `validate/review-gate.ts:28` | the `blockers_count` contract the review gate parses (mode-agnostic) |
| `index.ts:2733,2751` | work-only read of the epic `jira-ref` metadata (tracking) |
| `worktree/index.ts:178-182` | flow ref injected into the personal branch name (worktree input-kind mechanics) |
| `run-state.ts:1177,1320` | mode validation on the run-start event (the union stays pinned to work/personal) |
| `telemetry/index.ts:462-467` | work-only `flow.url` Jira link on spans (`jiraBaseUrl`) |

---

## 3. Settings: what gets picked up, and what wins

### 3.1 Config layers

pi-flow reads **three** files. Merge is whole-key, last-writer-wins. There is **no** field-level merge and **no** array concat.

```mermaid
flowchart LR
    A["layer 1 (lowest)<br/>global<br/>getAgentDir() / pi-flow / config.json"] --> D["effective config"]
    B["layer 2<br/>main checkout<br/>CONFIG_DIR_NAME / pi-flow / config.json<br/>read only when cwd is a linked worktree"] --> D
    C["layer 3 (wins)<br/>project<br/>ctx.cwd / CONFIG_DIR_NAME / pi-flow / config.json"] --> D
```

- Loader: `loadConfigWithOrigins` — `config.ts:830`. Worktree detection uses `git rev-parse --git-common-dir` (`config.ts:679`).
- Provenance per key is recorded (`config.ts:817+`), so `flow_land` can name the file that won.
- Validation: missing file = empty layer. Unreadable file, bad JSON, or a TypeBox failure = **throw**. No silent defaults (`readConfigFile`, `config.ts:578`; the `workRoots`/`modes.work.roots` conflict check at `:633`). Inside the new `modes`/`features` blocks unknown keys throw too — the top level still tolerates them.
- No key is required. `workRoots` — formerly the one required key — is optional since PMR-M4D5 (the mode registry supersedes it). When all layers are absent the loader still seeds `workRoots: []` (`config.ts:726`), so every repo resolves through the built-in defaults: no configured roots match → `defaultMode` = `personal`.

### 3.2 Config keys and their mode effect

| Key | Type | Default | Effect | Mode link |
| --- | --- | --- | --- | --- |
| `workRoots` | `string[]` (optional legacy alias) | seeded `[]` (`config.ts:839`) | Fills `modes.work.roots` when that block omits `roots`; both set with different values is a config error naming both paths. First entry is also the devctl-scripts parent | **defines** mode (alias) |
| `modes` | `object` — `work` / `personal` blocks | built-in defaults (`BUILTIN_MODES`, `mode-registry.ts:280`) | Per mode: `roots` (detection prefixes), `artifactRoot` (external flow-doc root), `features` (per-phase: `plan` five flags, `implement` one, `validate` six, `feedback` two). Strict: unknown mode/phase/feature keys are config errors naming the key path | **defines** mode + all four phases' behavior |
| `modes.<mode>.artifactRoot` | `string` | unset = repo-local fallback | External root for the mode's flow documents: `<artifactRoot>/<repo>/…` | resolvers + brainstorm + publish |
| `modes.<mode>.autonomous` | `boolean` | unset = gated runs | Always-on autonomy (PMR-CPZK): `modes.work.autonomous: true` makes **every** work run autonomous — no `--autonomous` flag needed; the flag is the per-run alternative and either alone enables (`resolveAutonomy`, `flow/args.ts:35` — the yolo `flag` OR `config` shape). Mode-scoped read (PMR-ZNDM): the `/flow` entry gate (`index.ts`) reads the scalar only when the resolved mode is `work` — personal runs are **never** gated by it; a plain gated personal `/flow` in a repo with the key set proceeds normally. `modes.personal.autonomous: true` is a **config error** at the `readConfigFile` boundary (`config.ts:675`) — personal mode stays gated; ungated personal runs use `--yolo`. The resolved bit is journaled at run start and epoch-read by the gates (`isAutonomousRunCurrent`, `run-state.ts:1881`) | **work only** — the config arms work runs; the personal `--autonomous` flag refuses (`flow/loop.ts:266`) |
| `modes.work.features.validate.shAgenticBackend` | `boolean` | `false` — built-in default in both modes (`mode-registry.ts:337,368`) | Sh-agentic platform delivery for work runs (PMR-PEJH), default-off rollout: when the frozen run-start validate slice carries it, the worktree tool provisions via `sh-agentic start` (run branch `sh-agentic/<KEY>`) and `flow_land` delivers via a synchronous `sh-agentic finish`; off / absent / unreadable journal = byte-identical to the herdr + push/PR route. Full lifecycle + platform branch dependency: [`piv-flow-work.md`](piv-flow-work.md) §5.6 | **work only** — non-work resolution and journal reads are masked false; a config `true` warns at run start and behaves as `false` (PMR-VRE2) |
| `defaultMode` | `"work" \| "personal"` | `"personal"` (`mode-registry.ts:340`) | Fallback mode when no configured roots match the git toplevel | **defines** mode fallback |
| `avenWorkspace` | `string` | unset | Forces the workspace on every aven call | personal + work |
| `yolo` | `boolean` | unset | Runs without confirmation gates | **personal only** — `--yolo` in work mode refuses the run (`loop.ts:251`) |
| `landTestCommand` | `string[]` | `["bun","run","test"]` | Command `flow_land` runs before it authorizes a landing | both modes |
| `viewerPlacement` | enum | `right` | Pane placement for `/flow-view` | both |
| `telemetry.*` | object | disabled | OTLP export; `jiraBaseUrl` adds ticket links to spans | `jiraBaseUrl` is work-only in effect (`telemetry/index.ts:467`) |
| `runServer.enabled` | `boolean` | `true` | Kill switch for the durable run daemon | both |

Precedence per setting:

| Setting | Winner order |
| --- | --- |
| Any config key | worktree project > main checkout > global |
| Aven workspace | explicit `--workspace` flag > config `avenWorkspace` > per-ref memoized resolution |
| Yolo | explicit `--yolo` flag > config `yolo` (work mode refuses both) |
| Autonomy | `--autonomous` flag OR config `modes.work.autonomous` — either alone enables the work run; the config is read work-scoped only (PMR-ZNDM: personal runs ignore it), and a personal `--autonomous` flag refuses (`flow/loop.ts:266`) |
| Artifact root | the current mode's configured `artifactRoot` (live config read); absent = repo-local fallback |
| Gate mode | the flow worktree toplevel, never the model-supplied param |
| Ref kind | `aven:` / `jira:` prefix > registered aven project prefix > letter-digit heuristic |

### 3.3 Environment variables

Two groups. They never fall back to each other.

| Group | Vars | Who sets them |
| --- | --- | --- |
| Stamped by pi-flow (cleared on terminal transitions) | `PI_FLOW_REF`, `PI_FLOW_PHASE`, `PI_FLOW_MODE`, `PI_FLOW_TRACK_REF`, `PI_FLOW_TRACEPARENT`, `PI_FLOW_YOLO`, `PI_FLOW_SUBTASK` | `flow/attribution.ts:19-33,76,102` (`stampFlowStart`, `stampPhase`, `clearFlowEnv`) |
| Set by you or CI | `PI_FLOW_PUSHGATEWAY_URL`, `PI_FLOW_PUSHGATEWAY_TOKEN`, `PI_FLOW_OTLP_TOKEN`, `HERDR_ENV`, `HERDR_WORKSPACE_ID`, `HERDR_PANE_ID`, `SONARQUBE_TOKEN`, `SONAR_PROJECT_KEY`, `SONAR_ORGANIZATION`, `SONAR_BASE_URL`, `PI_CODING_AGENT_DIR` | your shell, herdr, CI |

> Artifact roots are config, not env: `modes.<mode>.artifactRoot` (repo `AGENTS.md` #paths). The two root env vars this flow used to read — `LLM_NOTES_ROOT` / `PERSONAL_FEATURES` — are retired (PMR-M4D5); setting them today has no effect.

### 3.4 Path ladder (mode registry → resolver)

```mermaid
flowchart TD
    A["resolver called"] --> B["git rev-parse --show-toplevel<br/>(outside a repo: throw — no relative path)" ]
    B --> C["3-layer config → resolveModeRegistry<br/>mode = modeForToplevel(toplevel)" ]
    C --> D{"the current mode's artifactRoot<br/>set?"}
    D -- "yes" --> E["artifactRoot / repo / …<br/>layout suffix per resolver"]
    E --> G{"repo name known?"}
    G -- "origin remote basename, .git stripped" --> L["ok"]
    G -- "no remote" --> M["git toplevel basename"] --> L
    G -- "unknown" --> N["throw — no silent unknown dir"]
    D -- "no (repo-local fallback)" --> F["git toplevel / …<br/>layout suffix per resolver"]
    F --> H{"inside a git repo?"}
    H -- "no" --> P["throw"]
    H -- "yes" --> L
```

Concrete shapes — the layout follows the resolver, and the resolver follows the mode; the old per-mode env columns are gone:

| What | With `artifactRoot` set | Repo-local fallback | Source |
| --- | --- | --- | --- |
| Jira spec (`specPath: 'jira-spec'`) | `<artifactRoot>/<repo>/notes/specs/<JIRA>__<slug>.md` | `<toplevel>/notes/specs/…` | `plan-tools/helpers.ts:132` |
| Feature plan (`specPath: 'feature-plan'`) | `<artifactRoot>/<repo>/<YYYY-MM-DD>-<slug>/plan.md` | `<toplevel>/.pi/plans/<date>-<slug>/plan.md` | `plan-tools/helpers.ts:207` |
| Extra files | — | `scout-context.md`, `review.md` in the plan.md directory | repo `AGENTS.md` flow-doc section |
| Brainstorm | `<artifactRoot>/<repo>/notes/brainstorm/` | `<toplevel>/notes/brainstorm/` | `brainstorm/paths.ts:16` |
| Generic notes | `<artifactRoot>/<repo>/notes[/<subdir>]` — subdir allowlist: `""`, `prs`, `specs`, `research`, `tickets` | `<toplevel>/notes[/<subdir>]` | `helpers.ts:176` |

---

## 4. Phases and state: labels are the run state

There is no flow database. Aven labels **are** the state. `nextPhase` = the first phase whose completion label is missing.

```mermaid
stateDiagram-v2
    [*] --> Plan: /flow ref
    Plan: plan phase
    Plan --> Implement: label planned
    Implement: implement phase
    Implement --> Validate: label active
    Validate --> Feedback: label review-passed
    Feedback --> Done: label done
    Done --> [*]
    Plan --> Plan: paused, plan-state review, no receipt
    Validate --> Implement: blockers or deviations or test fail
    Feedback --> Implement: unresolved findings need code
```

| Phase | Completion label | Who writes it | Gate that must pass first |
| --- | --- | --- | --- |
| plan | `planned` | `flow_phase_complete(phase=plan)` | work: none extra · personal plan route: human approve receipt (PMR-N0D5: bound to the current plan revision; stale answer refuses with a re-answer recovery) · personal oneshot: exempt (run-start snapshot when a journal exists, live label standalone, OR — PMR-AYMZ — an epoch-current ok=true `plan.route-confirmed` step-output journaled in this run together with the live `oneshot` label; a mid-run label alone refuses with the re-run `/flow <ref>` recovery, never the approve answer) — and both exemption legs additionally require the journaled plan feature set to have `oneshotRouting` on (PMR-M4D5; an absent journal `features` key resolves to the built-in defaults for the journaled mode) |
| implement | `active` | `flow_phase_complete(phase=implement)` | all subtask work green and committed; retry budget 3 not exhausted |
| validate | `review-passed` | `flow_phase_complete(phase=validate)` | mode gate chain (section 5 and 6) |
| feedback | `done` | `flow_phase_complete(phase=feedback)` | every finding fixed or ticketed (work) · PR delivered + outcome summary exists (personal) |

Rules that hold in both modes:

- Direct edits of lifecycle labels are blocked in bash (`flow/label-gate.ts`). `flow_phase_complete` is the only writer.
- Labels are created at session start, best effort (`index.ts:1294`, `aven/client.ts:962`): `planned, active, review-passed, done` + types `bug, oneshot, plan` (`phase-state.ts:13-17`).
- Kill the session at any point. Re-run `/flow <ref>`. It resumes at the first missing label. That is also why a completed phase is never re-run.
- On any halt, the loop writes the aven note `flow halted at <phase>: <reason>` and leaves labels untouched (`flow/loop.ts:345`).
- A validate fail path writes a note with `reviewed-at: <ISO now>` for the human AND stops. The loop's route-back is **code, not an agent decision** — and since PMR-RFYW it reads a **first-class journal verdict event**, not that note: the review gate publishes `review-verdict{blockersCount}` (the review tool's delivered-artifact seam) and routes back on the blocker budget; the deviation gate publishes `deviation-verdict{deviationsCount}` (the `deviation_review` tool) and routes back on its OWN budget, unless a `flow_phase_complete` receipt for validate landed after the verdict (the human "accept" route). The note scan (`hasFreshBlockers`) survives only as the fallback for a run whose gate journalled no verdict (`PMR-69V8`/`PMR-4R5W`, `flow/loop-settle.ts`, `run-state.ts:gateVerdictsFromEvents`). Keep the note in any new fail path for the human, but a new GATE must publish a verdict event.
- An autonomous work run (PMR-CPZK) can park on a human business decision: `flow_decision_pause` (`tools/decision-pause.ts:47`) writes the `autonomy-pause:` note and journals `state-change{waiting_human, autonomous_decision_pending}`, then the agent ends its turn. The loop's settle branch (`flow/loop-settle.ts:226-258`) — placed before the plan spec-approval gate, so any phase can pause — converts that line into the paused snapshot (`paused` + `autonomous_decision_pending`) and tears the run down. Recovery: resolve the decision on the ticket, rerun `/flow <ref>` (the fresh run-start re-seeds the autonomy bit).

---

## 5. Work mode, end to end

Ref: a Jira ID (`DP-71`) or an aven ref. A bare Jira ID pulls in a local epic first.

```mermaid
sequenceDiagram
    autonumber
    participant You
    participant Flow as /flow loop
    participant Agent
    participant Jira
    participant Aven
    participant Cluster as minikube + devctl
    participant GH as GitHub

    You->>Flow: /flow DP-71
    Flow->>Aven: resolve epic (jira-ref metadata, else pull-in)
    Flow->>Agent: inject plan prompt (work branch)
    Agent->>Agent: feature-plan-aven skill: interview, scout, spec file
    Agent->>You: spec ready for review (plan-state review)
    You->>Aven: /flow answer ref approve (receipt)
    Agent->>Aven: spec_approve (reads receipt) then spec_publish
    Agent->>Flow: flow_phase_complete plan -> label planned
    Flow->>Agent: inject implement prompt
    Agent->>Agent: jira_create_branch (parent develop) in a worktree
    loop each subtask, in order
        Agent->>Agent: implement, run tests, commit with Subtask trailer
        Agent->>Flow: flow_run_attempt on every test run
    end
    Agent->>Flow: flow_phase_complete implement -> label active
    Flow->>Agent: inject validate prompt
    Agent->>Cluster: minikube status, connectivity script, SQS queues, devctl deploy
    Agent->>You: manual test checks (pass or fail, with evidence)
    Agent->>Jira: evidence comment via twg (completion rule)
    Agent->>Agent: review tool -> blockers_count, deviation gate
    Agent->>Flow: flow_phase_complete validate -> label review-passed
    Agent->>Flow: flow_land ref (route-free — runs the land test suite)
    Flow->>Agent: authorized: git push + gh pr create
    Agent->>GH: push branch, gh pr create
    Agent->>Jira: comment with the PR URL
    Flow->>Agent: inject feedback prompt
    Agent->>GH: sonarqube + pr_quality, resolve review threads
    Agent->>You: findings that need code (new tickets or fix commits)
    Agent->>Aven: status done
    Agent->>Flow: flow_phase_complete feedback -> label done
```

### 5.1 Work-mode gates per phase

| Phase | Gate | You or agent | Source |
| --- | --- | --- | --- |
| plan | size check | none — the built-in work feature set has `oneshotRouting: false`, so no route section composes | `plan/prompt.ts:443` |
| plan | spec approval | **you**: `/flow answer <ref> approve` | `planApprovalProse` (`plan/prompt.ts:297`); receipt read at `tools/phase-complete.ts:468` |
| implement | retry budget | agent reports every attempt; 3 total, then **you** | `implement/prompt.ts:30-35`, `tools/run-attempt.ts` |
| validate 1 | minikube running | agent, bounded poll | `:672` (the `humanGate: 'cluster'` ladder body) |
| validate 2 | `test-services-connectivity.sh` exit 0 | agent | `:677` |
| validate 3 | `add-sqs-queues.sh` exit 0 | agent | `:678` |
| validate 4 | devctl deploy of affected services | agent (devctl skill) | `:679` |
| validate 5 | manual test checks | **you** answer pass/fail | `:681-683` |
| validate 6 | Jira evidence comment | agent via twg — the phase is not complete until it lands | `:684` (the `evidenceComment` step) |
| validate 7 | review blockers `blockers_count == 0` | reviewer subagent; **you** if it fails twice | `buildReviewGateSection` (`validate/prompt.ts:156`) |
| validate 8 | spec deviation `deviations_count == 0` | reviewer subagent; **you** accept or fix | `buildDeviationGateSection` (`validate/prompt.ts:278`) |
| validate 9 | `flow_land` green suite (route-free since PMR-V31Z) + declared push/PR effects | automatic | `tools/land.ts` (`landDecision` + `declarePushEffects`) |
| feedback | every Sonar + GitHub finding fixed or ticketed | agent, **you** decide scope | `feedback/prompt.ts:91-115` |

Scripts dir rule: `<workRoots[0]>/sh-devctl/scripts` (`validate/paths.ts:14-20`). No `workRoots` = a loud config error, never a guess.

### 5.2 Work mode: what you run

| You run | When | Why |
| --- | --- | --- |
| `/flow <jira-id>` | start, or resume | starts or resumes the run |
| `/flow answer <ref> approve` | plan pause | records the approval receipt |
| pass/fail answers | validate step 5 | manual test results |
| accept/fix answer | deviation gate | deviation decision |
| `/flow <ref>` again | after a halt or a route-back | resumes at the first missing label |
| merge the PR on GitHub | after feedback | pi-flow never merges |

Nothing in work mode merges to main. Landing is always a PR.

### 5.3 Platform-backed delivery (PMR-PEJH, opt-in)

Set `modes.work.features.validate.shAgenticBackend: true` and the work-mode delivery route changes end to end: the worktree tool's create with `jira_id` provisions the workspace via `sh-agentic start` — run branch `sh-agentic/<KEY>`, run id bound to the flow, the `worktree:` aven note carrying a `run:` line (`worktree/index.ts:431-583`); every per-subtask commit is a single plain `git commit`; the validate gates are unchanged; and `flow_land` — after its self-run suite, unchanged as the authoritative landing gate — delivers itself via a synchronous `sh-agentic finish` and returns ok naming the PR URL, with `state.authorized` left null so manual `git push` / `gh pr create` stay blocked (the platform is the only publisher, `tools/land.ts:225`). Feedback becomes `sh-agentic pr-comments <run>` → triage → single plain fix commit → `flow_land` again (finish adopts the new head with fresh trailers) → close-out (`feedback/prompt.ts:149`).

The flag rides the **journaled** run-start validate slice, read fail-closed (`shAgenticBackendForRef`, `sh-agentic/backend.ts:19-40`) — a mid-flow config edit cannot flip a live run, and an off/absent/unreadable read leaves every path byte-identical to §5 above. The built-in default is `false` in both modes. The flag is **work-mode-only** (PMR-VRE2): a non-work mode cannot resolve it true, enforced in three layers — `resolveModeRegistry` masks the merged value false for non-work modes (`mode-registry.ts:568`), the journal fold masks every non-work journal read (`run-state.ts:1917`, covering even legacy journals that carry true), and non-work phase-prompt composition masks again fail-closed (`featuresOf`, `flow/phase-prompts.ts:199`). A raw config `true` under a non-work mode is inert: `shAgenticBackendMisconfigured` (`mode-registry.ts:603`) observes it over the raw config and the `/flow` start seam warns once (`index.ts:3163`) — the run continues flag-off and the journaled snapshot stays byte-identical to the flag-off shape. The single-plain-commit exemption and the platform branch dependency (`feat/SAP-VHSS-allow-agent-commits-in-run`) are documented in [`piv-flow-work.md`](piv-flow-work.md) §5.6.

---

## 6. Personal mode, end to end

Ref: an aven ref only. A Jira ID is refused with "Jira IDs are work-mode only" (`index.ts:2491-2496`).

```mermaid
sequenceDiagram
    autonumber
    participant You
    participant Flow as /flow loop
    participant Agent
    participant Aven
    participant WT as git worktree
    participant GH as GitHub

    You->>Flow: /flow PMR-AB12
    Flow->>Agent: inject plan prompt (personal branch)
    Agent->>Aven: aven show ref, aven context ref --full
    Agent->>You: size check verdict: oneshot or plan
    You->>Agent: confirm the route
    alt oneshot
        Agent->>Aven: label oneshot, status todo, description is the plan
        Agent->>Flow: flow_phase_complete plan -> label planned (no receipt)
    else plan route
        Agent->>Agent: feature-plan-aven: scout, planner, plan.md
        Agent->>Aven: plan-state review
        Note over Flow: loop pauses: snapshot paused, state cleared
        You->>Aven: /flow answer ref approve (receipt)
        You->>Flow: /flow ref (restart; auto-resume is PMR-DMHH)
        Agent->>Aven: spec_approve then spec_publish
        Agent->>Flow: flow_phase_complete plan -> label planned
    end
    Flow->>Agent: inject implement prompt
    Agent->>WT: worktree tool -> branch feat/REF-slug (ref injected)
    loop each subtask
        Agent->>WT: implement, run tests, commit type scope [REF] subject
        Agent->>Flow: flow_run_attempt on every test run
    end
    Agent->>Flow: flow_phase_complete implement -> label active
    Flow->>Agent: inject validate prompt
    Agent->>You: composed human test steps (pass or fail)
    Agent->>Agent: review tool -> blockers_count (base = recorded flowbasesha, integrity-checked)
    Agent->>Agent: deviation gate (spec = plan.md, or the description for oneshot)
    Agent->>Flow: flow_phase_complete validate -> label review-passed
    Note over Flow,WT: validate lands NOTHING — no flow_land, no push
    Flow->>Agent: inject feedback prompt (PR delivery + wrap-up)
    Agent->>Flow: flow_land ref (final integrity gate: label + blockers + land suite)
    Flow->>WT: authorized: ONE git push + ONE gh pr create
    Agent->>GH: push branch, gh pr create (TL;DR body per PERSONAL_PR_BODY_SPEC)
    Agent->>GH: gh pr view verifies the URL
    Agent->>Aven: prUrl note + flow_submit deliver-pr prMerged=false
    Agent->>Aven: outcome summary note, review-feedback tickets
    Agent->>Aven: status done
    Agent->>Flow: flow_phase_complete feedback -> label done
    Flow->>WT: cleanup worktree (automatic) — branch kept while the PR is open
    Note over GH: you merge the PR on GitHub; then the branch is removed too
```

### 6.1 Personal-mode gates per phase

| Phase | Gate | You or agent | Source |
| --- | --- | --- | --- |
| plan | size-check route confirm | **you** | `routeConfirmStep` (`plan/prompt.ts:212`), composed at `:467` |
| plan | oneshot exemption | automatic — no receipt, no `plan.md`: the run-start snapshot, or mid-run an epoch-current ok=true `plan.route-confirmed` step-output journaled with `flow_submit` plus the live `oneshot` label (PMR-AYMZ); both legs also require the journaled plan feature set to have `oneshotRouting` on (PMR-M4D5); the label alone mid-run refuses — re-run `/flow <ref>`, never the approve answer | plan-gate block (`tools/phase-complete.ts:385-470`); oneshot branch (`plan/prompt.ts:469`) |
| plan | spec approval | **you**: `/flow answer <ref> approve` | `planApprovalProse` (`plan/prompt.ts:297`), plan receipt gate (`tools/phase-complete.ts:450-470`) |
| implement | worktree, never the main checkout | agent | `implement/prompt.ts:29` |
| implement | retry budget 3 | agent reports; **you** on escalation | `tools/run-attempt.ts` |
| validate 1 | human runs the composed test steps | **you** | `composeHumanTest` (`validate/personal.ts:39`), personal prompt branch (`validate/prompt.ts:633-660`) |
| validate 2 | review blockers `== 0` | reviewer subagent | `buildReviewGateSection('personal')` |
| validate 3 | deviations `== 0` | reviewer subagent; **you** accept or fix | `buildDeviationGateSection('personal')` |
| validate 4 | phase completes at the gates — no landing, no `flow_land` call | automatic | `buildValidatePrompt` (`validate/prompt.ts:575`) personal branch |
| feedback 1 | PR delivery: `flow_land` final integrity gate (review-passed + blockers + land suite), then ONE push + ONE `gh pr create` | automatic after the gate; **you** merge the PR on GitHub | `personalPrDeliverySection` (`feedback/prompt.ts:135`), `tools/land.ts` |
| feedback 2 | outcome summary note exists before `done`; `review-feedback` tickets | agent; **you** if a section is empty | `feedback/triage.ts` (`canClose`, `outcomeSummary`) |
| cleanup | worktree removed at done; branch kept while the PR is open, deleted once it merges | automatic | `decideAutoBranchDelete` (`worktree/remove-guards.ts:55`) over `ghPrState` (`worktree/index.ts:550`) |

Base rule: personal BASE_SHA = the **recorded creation-time SHA** (`branch.<branch>.flowbasesha`, written at worktree create), integrity-checked: `git merge-base HEAD <flowbase>` must EQUAL it. Main advancing alone never moves that check; an early rebase or a base-merge makes it diverge and every personal gate refuses fail-closed with recovery. Never the base's upstream ref either: upstream can drift independently of the recorded base (`buildBasePinStep` `validate/prompt.ts:76`, `shared/stable-range.ts`; the pin selection is the validate feature set's `basePin` row, default `recorded-sha-integrity` — journaled-or-live via `shared/base-pin.ts`, PMR-E3HC 3.3).

### 6.2 Personal mode: what you run

| You run | When | Why |
| --- | --- | --- |
| `/flow <aven-ref>` | start | starts the run |
| confirm the route | plan | oneshot vs plan |
| `/flow answer <ref> approve` then `/flow <ref>` | plan pause | approve, then restart (see PMR-DMHH) |
| the test steps, then pass/fail | validate 1 | you are the test environment |
| `/flow <ref>` again | after any halt or route-back | resume at the first missing label |
| merge the PR on GitHub | after feedback | the open PR is the end state — merging is manual |

You never merge locally. Feedback delivers the PR (`flow_land` → one push →
one `gh pr create`), the run ends with the PR open and the worktree removed —
the branch is kept until you merge it on GitHub
(`decideAutoBranchDelete`, `worktree/remove-guards.ts:55`). If `flow_land`
refuses (missing label, red suite), feedback stops with a `reviewed-at`
note and the loop routes back to implement.

---

## 7. Side by side: same phase, different action

| Step | work | personal |
| --- | --- | --- |
| Ref you type | Jira ID or aven ref | aven ref only |
| Jira ID handling | local epic, `jira-ref` metadata, dep-linked to the synced ticket (`flow/jira-ref.ts`) | refused (`index.ts:2492-2497`) |
| Plan artifact | `notes/specs/<JIRA>__<slug>.md` | `<repo>/<date>-<slug>/plan.md` |
| Plan skill | `feature-plan-aven` (no route gate — built-in `oneshotRouting: false`) | route gate first (built-in `oneshotRouting: true`), then the same skill |
| Oneshot escape | none | yes (`oneshot` label, no receipt — run-start snapshot or a journaled `plan.route-confirmed` step-output with the live label, PMR-AYMZ; both legs require the journaled `oneshotRouting` feature, PMR-M4D5) |
| Branch | `jira_create_branch` tool, parent `develop` | `feat/<REF>-<slug>` via the worktree tool |
| Worktree | always | always |
| Commit message | conventional, Jira link | `type(scope): [REF] subject` |
| Validate evidence | minikube, scripts, devctl deploy, manual checks, Jira comment | human runs composed steps |
| Diff base | recorded `flowbasesha` (validate `basePin: recorded-sha`) | recorded `flowbasesha` + merge-base integrity check, never upstream (validate `basePin: recorded-sha-integrity`) |
| Review gate | review tool + deviation gate, then `flow_land` lands | review tool + deviation gate — phase ends, lands nothing |
| Land | validate's landing step: `flow_land` → authorized `git push` + `gh pr create` | feedback's delivery section: `flow_land` → authorized `git push` + `gh pr create` |
| Push | yes, one push | yes, one push (PMR-V31Z; only in feedback, only after `flow_land`) |
| PR | yes, plus a Jira comment with the URL | yes, TL;DR body per `PERSONAL_PR_BODY_SPEC` — no Jira |
| Feedback | Sonar + PR threads → fix or new task | deliver the PR, then outcome summary, review-feedback tickets, `done` |
| End state | open PR, you merge it | open PR, you merge it; worktree already removed, branch kept until the merge |
| `--yolo` | refused | allowed; skips approval and human-test gates; same PR delivery in feedback |
| Telemetry ticket link | `jiraBaseUrl` on spans | aven ref only |

---

## 8. You vs the machine

```mermaid
flowchart LR
    subgraph Automatic
        A1["phase advance on agent_settled + label present"]
        A2["route-back: validate fail re-runs implement"]
        A3["retry budget enforcement"]
        A4["land test suite inside flow_land"]
        A5["label writes via flow_phase_complete"]
        A6["worktree cleanup at done — branch kept while the PR is open"]
        A7["effect journal declare-before-authorize"]
    end
    subgraph Human
        H1["/flow answer approve or reject (spec gate — the only answer kind)"]
        H2["size-check route confirm (personal)"]
        H3["validate manual test answers"]
        H4["deviation accept or fix"]
        H5["escalation: after 3 failed attempts"]
        H6["merge the PR on GitHub (both modes)"]
    end
```

The loop never answers a gate on your behalf. The model never sequences phases by itself. That split is the design.

**Two known ceremony costs:**

1. Paused at plan means the loop is torn down. Today you restart it with `/flow <ref>` after you approve. See ticket PMR-DMHH.
2. The loop only wakes on a real model turn. Slash commands (including `/flow answer`) are deliberately **not** a model turn (`flow/answer.ts:1-6`).

---

## 9. Yolo: a third shape, personal only

```mermaid
flowchart TD
    A["/flow ref --yolo<br/>or config yolo true"] --> B{"mode"}
    B -- work --> C["refuse to start<br/>loop.ts:251"]
    B -- personal --> D["yolo journaled from your CLI call<br/>not agent-writable, run-state.ts:1531-1541"]
    D --> E["plan: no ask, verdict journaled,<br/>spec_approve without receipt, same turn"]
    E --> F["implement: normal, worktree"]
    F --> G["validate: run_tests tool instead of you,<br/>gates run, deviations over 0 still route back,<br/>phase completes without landing"]
    G --> H["feedback: same ONE delivery section —<br/>flow_land, one push, one gh pr create"]
    H --> I["PR is the end state.<br/>Merge stays manual."]
```

- `isYoloRun(ref)` reads the journaled projection. Absent or unreadable = not yolo (fail-closed, `run-state.ts:1534`).
- The yolo route gate composes only when `oneshotRouting` is on: `--yolo` with a custom config that turns `oneshotRouting` off composes the standard receipt-gated approval prose instead, and the flow pauses at plan-state review (documented edge case — `plan/prompt.ts:420-424`).
- Yolo personal mode delivers through the SAME PR section as non-yolo: PMR-V31Z converged
  `personalSection` + `yoloPersonalFeedbackSection` into ONE `personalPrDeliverySection`
  (`feedback/prompt.ts:135`, picked by `buildFeedbackPrompt` at `:234-241`). The yolo copy keeps
  its autonomy prefix; the delivery steps — `flow_land`, one push, one PR, verify, journal,
  wrap-up — are identical. The open PR is the end state.

### 9.1 Autonomous: the work-mode sibling (PMR-CPZK)

Same no-human shape, mirrored side: yolo is personal-only and skips gates; autonomy is
work-only and keeps every gate but answers them itself, logging each self-made decision.

```mermaid
flowchart TD
    A["/flow ref --autonomous<br/>or config modes.work.autonomous true"] --> B{"mode"}
    B -- "personal: flag or seed" --> C["refuse to start<br/>loop.ts:266"]
    B -- "personal: config alone" --> C2["normal gated run — the config<br/>never arms a personal gate (PMR-ZNDM)"]
    B -- work --> D["autonomy journaled at run start<br/>resolveAutonomy: flag OR config, flow/args.ts:35<br/>never agent-writable — epoch-read, run-state.ts:1881"]
    D --> E["plan: decisions log beside the artifact,<br/>self-approved-at audit note, then spec_approve +<br/>flow_phase_complete plan receipt-free, same turn"]
    E --> F["implement: normal, worktree,<br/>PI_FLOW_AUTONOMOUS stamped for workers"]
    F --> G["validate: no human test gate, no pass/fail ask —<br/>deviations always route back to implement"]
    G --> H{"undecidable business<br/>question?"}
    H -- "yes" --> I["flow_decision_pause: autonomy-pause note on the ticket,<br/>waiting_human with reason autonomous_decision_pending,<br/>run pauses — resolve it, rerun /flow ref"]
    I --> G
    H -- no --> J["feedback: same ONE delivery section —<br/>flow_land, one push, one gh pr create"]
    J --> K["PR is the end state.<br/>Merge stays manual."]
```

- **Enablement is flag OR config, work mode only.** `resolveAutonomy(flag, mode, configEnabled)`
  (`flow/args.ts:35`) returns `refused` for personal mode (the message names `--yolo` as the
  personal alternative), `enabled` when the `--autonomous` flag or the `modes.work.autonomous`
  config is set, `off` otherwise. Since PMR-ZNDM the entry gate reads the config work-scoped:
  the scalar arms the gate only on work runs, so a personal `/flow` in a repo with
  `modes.work.autonomous: true` proceeds as a normal gated run (the flag still refuses, and
  `modes.personal.autonomous: true` stays a config error — nothing silently inert without
  notice). The loop re-checks at start (`flow/loop.ts:266`), and a work
  config whose validate `humanGate` is `'human'` conflicts with autonomy — the run refuses at
  start (`index.ts:2921`): an autonomous run answers no human test gate.
- **The bit is journaled, never agent-writable.** The gates read epoch currency, not the live
  flag: `autonomousRunCurrentFromEvents` / `isAutonomousRunCurrent` (`run-state.ts:1842,1881`)
  — a bit from a previous run epoch, or a halted/done loop, fails closed, so a stale bit can
  never self-approve into a fresh run. Workers see `PI_FLOW_AUTONOMOUS=1` (`flow/attribution.ts:36,116`).
- **Decisions log.** The plan prompt's autonomous tail — and the feedback continuation — require
  every self-made decision to be appended to a decisions log beside the plan artifact:
  `decisions.md` beside `plan.md` (feature-plan layout) or `<JIRA>__<slug>.decisions.md` beside
  the spec (jira-spec layout), derived by `decisionsLogPath` (`plan-tools/decisions.ts:23`) with
  the four-field entry contract `DECISIONS_FORMAT` (`plan-tools/decisions.ts:15`), plus one
  linking aven note on the ticket.
- **Self-approval — the receipt-gate 4th exemption leg.** In place of your
  `/flow answer <ref> approve` receipt, the run writes the audit note `self-approved-at:
  <plan-revision>` on the ticket — the pin is the sha256 of the plan file's CURRENT content,
  re-written after any plan edit (`selfApprovedRevisionFromNotes` / `readSelfApprovedRevision`,
  `aven/client.ts:849,874`). On a current autonomous run BOTH plan gates accept it:
  `flow_phase_complete(plan)` (`tools/phase-complete.ts:485`) and `spec_approve`
  (`tools/spec-approve.ts:276`). A missing, stale, or unreadable pin refuses fail-closed with
  the self-approval recovery; `/flow answer <ref> approve` stays the human override; the
  autonomous path never mints a spec-answer receipt.
- **Pause, don't invent.** A genuinely undecidable business question routes to
  `flow_decision_pause` (`tools/decision-pause.ts:47`): it writes the `autonomy-pause:` note
  (question, context, recovery), journals the `waiting_human` + `autonomous_decision_pending`
  line, and the agent must END ITS TURN — the settle branch pauses the run
  (`flow/loop-settle.ts:253`) and it surfaces on the Waiting-on-me board. Recovery: resolve the
  decision, rerun `/flow <ref>`.
- **Error labels fire like yolo:** the halt and the run-attempt escalation apply the `error`
  type label on yolo OR autonomous runs (`flow/loop.ts:376`, `tools/run-attempt.ts:281`).

---

## 10. Command cheat sheet

| Command | Mode | What it does |
| --- | --- | --- |
| `/flow <ref>` | both | run the remaining phases (loop, `index.ts:1110`) |
| `/flow` | both | open the gate picker for all open gates |
| `/flow --yolo` | personal | same, without confirmation gates |
| `/flow <ref> --autonomous` | work | self-driving run, this run only; `modes.work.autonomous: true` makes every work run autonomous (`resolveAutonomy`, `flow/args.ts:35`) |
| `/flow answer <ref> approve\|reject` | both | spec-gate receipt (`flow/answer.ts:19-30`) — the only answer kind; the review pass/fail answers are gone (PMR-V31Z 7.1) |
| `/flow dashboard` | both | pin the flow dashboard |
| `/plan`, `/implement`, `/validate`, `/feedback` | both | one phase only; no loop armed (`registerPhaseCommands`, `flow/phase-command.ts:241`) |
| `/brainstorm <topic>` | both | explore, then a confirm-gated ticket (Jira in work, aven in personal) |
| `/flow-view`, `/flow-view-replay` | both | inspect journal state |
| `/flow-cost <ref>` | both | per-ticket cost rollup |

Prefixes force ref kind when a name is ambiguous: `aven:PMR-AB12`, `jira:DP-71` (`flow/ref-kind.ts:39-59`).

---

## 11. Where the mode can bite you (gotchas)

| Symptom | Cause | Fix |
| --- | --- | --- |
| `/flow DP-71` says "Jira IDs are work-mode only" | your toplevel matches no configured mode roots, so you are in `defaultMode` (`personal`) — or the resolved mode's `jiraRefs` feature is off | add the prefix to `workRoots` / `modes.work.roots`, or use an aven ref |
| validate stops with a config error about scripts | `workRoots` is empty, so `sh-devctl/scripts` will not resolve | set `workRoots[0]` to the parent of `sh-devctl` |
| Plans land inside the repo instead of your notes root | no `artifactRoot` configured for your mode | set `modes.<mode>.artifactRoot` in the pi-flow config, or accept the repo-local fallback |
| Config load throws naming `workRoots` and `modes.work.roots` | both are set with different values — never a silent precedence (PMR-M4D5) | keep one: the alias fills `modes.work.roots` when the block omits `roots` |
| Notes land in `<root>/unknown/` — no, they throw | repo name cannot be derived (no origin remote, no toplevel) | add a remote or run inside the checkout |
| `aven show --json` shows no metadata | aven 0.1.39 omits it — pi-flow parses the `--full` heredoc blocks instead | always use `aven show <ref> --full` |
| deviation gate refuses with "cannot resolve the flow worktree" | the bound worktree moved, or you run it from the session checkout | re-bind by `/flow <ref>`; never retry with a hand-written diff |
| config change has no effect | a closer layer pins the same key | whole-key replacement: check `pi-flow/config.json` in the worktree, then the main checkout, then global |
| `git push` is blocked in a personal flow | correct while the run is active: only `flow_land` authorizes the one delivery push | let feedback run: `flow_land` ok → the agent pushes and opens the PR; merging is then yours on GitHub |
| flow will not advance after approval | the loop is paused, not dead-waiting | re-run `/flow <ref>` |

---

## 12. See also

- `packages/pi-flow/mode-registry.ts` — the mode registry + built-in defaults, first file to read (`mode-profile.ts` keeps only the non-configurable `phases` lifecycle row)
- `docs/piv-flow.md` §1, §5, §6 — mode detection, landing, the loop
- `docs/piv-flow-work.md` — work-mode detail
- `docs/piv-flow-personal.md` — personal-mode detail
- `docs/herdr-flow-integration.md` — panes, worktrees, viewer
- Ticket PMR-DMHH — auto-resume on the approval receipt (removes ceremony step 8.1)
