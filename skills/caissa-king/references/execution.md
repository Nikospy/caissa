# Executing a result

The code (`scripts/`) describes the mechanics, and `status`, `next` and the handoff give the command. This file keeps only the king's judgments and the rules with no check in code, marked `(unenforced)`. Command table: [SKILL.md](../SKILL.md).

## Repository and `.env`

No repository or commit is refused with one ready command. Real `.env*` files never enter a commit; production data does not belong in the package.

## The package

`brief.json` is self-sufficient: write the requirements from the conversation into it. Fields and refusals come from `deliver --from OLD --brief` (`--brief` appears only with `--from`; a new request goes through `consider` and `--proposal`).
- Criteria and `constraints` do not tell the worker to repeat the brief's long checks; the controller runs them after a round. Repeating a flaky check is its `argv`, not a criterion. (unenforced)
- Extra fields for a 10x plan: [The 10x chain](consideration.md#the-10x-chain); for UI: [Design-first](consideration.md#design-first-for-web-ui).

## Models and clients

`models.json` has entries `queen`, `worker`, `arbiter` (`client`, `model` from the [catalog](../models.json)); optionally `fallback`, `prewalkInto`, `thinking`, `maps`, `docs`. `client`: `omp`, native `claude`, or native `agy` (Gemini, family `gemini`, a model from the catalog's `antigravity` entry, no `thinking`); `agy` only in roles with no write access: `arbiter`, `queen`, `sage` (player decision 2026-12-05), enforced by validation. The arbiter is from a different family than the worker. A consultation uses the keys `king`, `sage`, `queen`.

### Choosing the staffing

Choose the staffing yourself, do not ask about it, and state it in one line with the reason. (unenforced)
1. Before every `consider` and `deliver`, check the remaining quota of each account (Caissa ships no quota tool; use whatever you have). An account with no headroom, or a state other than `ok`, is out. When the lookup fails, say so in the line and keep to the player's last decision. (unenforced)
2. Worker: `model` plans up to the first edit, `prewalkInto` finishes the work. Pick the start for the task's difficulty and the target for the account with the most headroom. For hard logic (database, time, concurrency) do not pick a weak target.
3. Choose the arbiter after the pair: a different family than the start and the target (for example Gemini through `agy`, Grok, GLM).
4. The queen is at least Sonnet; Opus judges design. The controller fills `maps` and `docs` itself with light models.
5. The player's "for now" decisions hold as long as their reason lasts. Quota shows an account's headroom, not a model's, so take model preferences from the player's decisions.

## Starting

`deliver` needs a Herdr pane. If `status --id` shows `overlaps`, decide: wait for the landing, stop the new job, or order them.

## Herdr panes

Call `status`, `resume`, `stop` and `close` from the Herdr in which the job started. Pane layout: the king gets one pane, each piece its own card.

## Worktree and environment

The controller assigns environment slots. Do manual work on a local database (migrations, `db reset`, psql, seed) only on a free slot (`status`), never on a live job's slot. (unenforced)

## Plan and candidate

The queen plans, the worker commits, the controller merges and checks the candidate. A red check is a FAIL with no arbiter. Never edit job state by hand.

### Worker and player report

Pass the player the `Prawdziwy przebieg` ("what actually ran") and `Sprawdź sam` ("check yourself") sections of the handoff. Look at UI results yourself on the screenshots in `evidence/screens-*/` before handing over. (unenforced)

## Corrections and triage

After a FAIL the limit is two correction rounds. A brief-defect in the preview alone: `next` proposes `resume --preview`. A change to a criterion, check, `argv`, `auth` or `reset` goes through `deliver --from` with the player's consent.

## Landing

After PASS the controller lands the result locally with `--ff-only`. Push, deploy and publishing need the player's separate consent. After `candidate-only`, acceptance is `git -C <project> merge --ff-only caissa/<id>/integration`.

## State and measurement

State lives in `<git-common-dir>/caissa/<id>/`: `run.json`, `handoff.md`, `evidence/`. Read it through `status`.

### The job map

`<job directory>/mapa.html` shows the game; its path is in `status --id`, field `map`.

### The ledger ("book of games")

`caissa ksiega [--raport]` compares periods. The first line of the report names the thresholds that were exceeded.

## Resuming

`resume` only after a failure with no `requiresDecision`; do not resume a job the player stopped. After a stage timeout, first check whether the laptop slept during the stage window (on macOS: `pmset -g log | rg -i sleep`), and only then change `timeouts`. (unenforced)

## Stopping

`stop` abandons the job: it stops the processes and records `blocked`; branches and worktrees stay, and the work can be taken over through `deliver --from`.

## Cleanup

After the player's "accepted" or a manual merge, run `prune`. Report "cleaned up" only when `remaining` says "Nic nie zostało" ("nothing left"). (unenforced)

## Needs a decision

A finished job with `requiresDecision` continues through `deliver --id NEW --from OLD --brief … --go '<the player's words>'`; write `--go` from their words.
- After `worker-blocked`, first fix the environment or the decision that blocked the work.
- When two consecutive jobs of one family (the `--from` chain) end with the same `reason` code, do not start another `-revised`; ask the player. (unenforced)
