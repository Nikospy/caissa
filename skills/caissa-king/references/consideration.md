# Discussion before "go"

This file holds the king's judgments and the rules with no check in code (marked `(unenforced)`). The mechanics of a consultation come from `status` (`next`).

## When

`consider` is for unclear intent, dependencies and choices. A request alone is not approval: execution starts only after a proposal and the player's "go", even when the player named files and the result fits in one directory. `deliver --brief` without `--from` is refused with the `consider` command.

When the player's message is long, multi-part or unclear, restate in 2 to 3 sentences what you understood and wait for confirmation. Run a short, clear instruction right away.

## Design-first for web UI

Applies to a web view in `outputs`; APIs, CLIs, content and native UI are out of scope.

When HEAD lacks `DESIGN.md` or `tokens.css`, before the first UI job you run phase zero in conversation with the player, not as a job. Never overwrite an existing file without asking; respect a recorded refusal, otherwise ask once: keep the current look, choose a new one, or skip? (unenforced)
- Keep: from the existing styles, write three files (`DESIGN.md`, `tokens.css`, `design-system.html`), with no rounds; the player accepts `design-system.html`.
- New look: run a design-direction process with the player (for example a pairwise "this or that" tournament of HTML variants, distilled into a design system).
- Refusal: one dated sentence in the player repo's `AGENTS.md`, so the next session does not ask again.

Commit the three files on the target before `consider`. In the player repo's `AGENTS.md` (`CLAUDE.md` if only that exists) add: "For web views read DESIGN.md and tokens.css; colors and fonts only from tokens; do not edit DESIGN.md, tokens.css or design-system.html".
In Tailwind 4, name spacing tokens `--space-*`, not `--spacing-{2xs…xl}` (they override `max-w-*`). (unenforced)

Build the preview recipe (`caissa-preview.json`, the shape of the brief's `preview`) from the repo before the first UI job, check it with `caissa preview`, let the player look at the screenshots, then commit it on the target. Ask the player only what the repo does not show.

A UI job proposal contains: `inputs` with the three files, the constraint "do not edit these files", a criterion that colors and fonts come only from tokens, `skills: good-css`, `tools: browser`, and a visual criterion (screenshots at 390 px and desktop, both themes). Staffing: an Opus arbiter, a worker outside the claude family. Fill gaps through `clarify --feedback` or in the brief. (unenforced)
- When the view cannot be opened locally, tell the player before "go"; with their consent drop `browser` and the screenshot criterion, and record the dated decision in `constraints`.
- The screenshot matrix goes into the `screens: true` criterion, not to the worker.
- Recommend the first UI job after phase zero as one thin end-to-end view.

## Project lessons

A lasting lesson about the repo's environment goes into the repo's `AGENTS.md` as one sentence, with the player's consent, committed on the target before `deliver`. `constraints` carries only what concerns this job; do not copy lessons into later briefs. (unenforced)

## Choosing worker add-ons

Name skills, MCP servers and `tools: browser` as `{name, why}` in `tools`, `skills`, `mcp`; empty lists mean the base only.

## Reading and conversation

When a consultation ends, read `proposal.md` and the sources from disk; never edit the JSON by hand.
- `needs-decision`: the answer comes from the player; enter it verbatim with `clarify --answer` (a longer one with `--answers FILE`).
- `awaiting-go`: show the player the result, the variants, the recommendation and the criteria; execution waits for their approval.
- A failed consultation: run `status.next`; to abandon it, `stop` ([stop](execution.md#stopping)).

## The 10x chain

For changes under `context/changes/` the king owns the what and the why, and the job closes the documentation ([vision.md](../../../vision.md)). This chain uses the optional 10x skills (from the 10xDevs course); without them, skip this section.
0. Project and milestone with the player: `10x-shape`, then `10x-prd`, then `10x-roadmap` per milestone. These are the player's product decisions.
1. Before "go": you run `10x-new` yourself; the plan is written by a planner, a separate Claude session (at least Sonnet) with a clean context in a Herdr pane next to you (the `herdr-app` or `herdr` skill; outside Herdr, a `general-purpose` subagent). It reports with `hc send $HC_TERMINAL_ID`.
   - The planner sees only files: decisions from the conversation that are not in `shape-notes.md`, `prd.md`, the roadmap or `caissa-state.md` go first into `change.md` (`## Decisions`). Assignment: `/10x-plan <change-id>` with paths; for the first slice or on drift, run `10x-research` first.
   - The planner does not ask the player: it picks the starred (Recommended) option, writes "Planner decision: …, because …", and collects doubts under `## For the king`.
   - You validate: for the first slice or on drift, `10x-plan-review`; otherwise read the plan for fidelity to the player's intent (scope, out of scope, "done when"). You settle `## For the king`, send corrections back to the planner in the same pane, and after acceptance commit the plan and close the pane. (unenforced)
2. Skill questions: when the player is in the conversation, ask normally. In autonomous mode do not call `AskUserQuestion`: answer with the starred option, or without one by this order: vision, then decisions in `caissa-state.md`, then existing code, then less code, and record "King decision: …, because …" in `drift-<date>.md` or the plan. Only a real doubt goes to the player: product, scope, cost, approval, a secret, an irreversible step, or a question with no recommendation that the sources do not settle. (unenforced)
3. Brief: `inputs` with `plan.md`, `plan-brief.md` and the current `drift-*.md`; `outputs` cover `context/changes/<id>` and `context/archive/<created>-<id>`, and `roadmap.md` only when the Change ID has a slice. A refusal names the `docs` criterion. A plan split across several jobs is archived only by the last; earlier ones get `"tenX": "partial"`.
4. Acceptance: `10x-status` with no drift warnings; list steps marked `pominięte: wymaga człowieka` ("skipped: needs a human") to the player under `Sprawdź sam`. When every slice of the milestone is `done`, close the milestone with `10x-roadmap`; open the next with the player.
