# Caissa: the vision

*How I wanted a workflow with a team of AI agents to look. Written on 2026-10-14, before a restart from scratch. The code and its tests are the source of truth; this document records the intent.*

## Why

I am a solo developer. I want to ship real applications with a team of AI agents and operate them as little as possible. I say **what** and **why**. At the end I accept the result. Everything in between happens without me.

This way of working already succeeded once with no system at all: a hand-built coordinator (Claude Opus) in Herdr, workers in panes (GLM), Codex for fixes, and 10x skills with artifacts in `context/` delivered a real application in a short time. Caissa was meant to be **the same thing, only better**: fewer of my minutes per accepted job, and never slower than the home-made version.

The name: Caissa is the goddess of chess. I am the player above the board, and the agents are the pieces.

## The picture

Herdr is the **board**: one workspace per project, one card per piece (`♛ coordinator`, `♝ worker 1`, `♞ worker 2`, `⚖ arbiter`). I can look at it, but I do not have to. I talk to one session, and the rest of the team works on its own and comes back with results in files.

My day: I open a project and tell the king what I want to achieve. I approve the plan with one "go" for the whole game. In the evening or the morning I get a short report: what was merged, what is stuck and why, what it cost. The team can work through the night without me.

## The pieces

Each piece has one job. A piece is chosen for the kind of task, not for rank.

- **Player (me):** says what and why. Accepts the result. Consents only to effects that cannot be undone: cost, deploy, publishing.
- **King:** the only session I talk to. Owns what and why: the shape of the idea, the PRD, the roadmap, the status. Picks the next piece of work and hands it down. Receives the result, checks it and tells me briefly what it is. Does not code.
- **Sage:** the king's independent advisor, from a different model family. Questions assumptions, looks for gaps and risks, writes acceptance checklists. Writes no code. Called for large and risky things.
- **Queen:** owns how to do one job: the plan, the split into tasks, assignments to workers, gates, the merge, the archive. Reports to the king.
- **Workers:** each gets a fresh context and its own working copy per task. The **bishop** does linear work from a plan, the **knight** does nonlinear work (debugging, research, spikes), the **pawn** does small cheap tasks. A pawn can promote to a stronger piece.
- **Arbiter:** a judge, not a piece. Gives an independent PASS/FAIL verdict. Read-only, from a different family than the worker, and judges exactly the candidate that would be merged.

Model families are a choice for today (Claude, Codex, Grok, GLM) and may change. The rule does not change: whoever judges is from a different family than whoever made it.

## The flow of one job

1. The king and the player settle what and why. The king picks one piece of the roadmap with acceptance criteria.
2. The queen plans and assigns tasks to workers, each in its own copy with a fresh context.
3. A worker does the task and leaves a report in a file.
4. The gates (types, tests) and the arbiter judge the same candidate. A FAIL means a correction round. After two rounds there is triage: a real bug is fixed, the rest becomes a ticket for later.
5. The queen merges after green gates and PASS, then archives and reports upward.
6. The king checks the result and tells the player. The player says "accepted".

Results travel upward as **files**, not conversation. A file can be checked; a conversation cannot.

## Principles

- **The player speaks twice per job:** "do X" and "accepted". Every extra question is a cost. When one is unavoidable, it comes with options and a recommendation.
- **Zero approvals for commands.** The player's consent covers effects only, never individual commands.
- **Proof instead of declarations.** "It works" means someone ran a command and showed the result. An agent's report is a declaration.
- **A new task gets a fresh agent.** The same agent stays only for fixes to its own work. Dirty context ruins results.
- **Cheap guardrails instead of a security kernel.** Work on a copy, not on main. No `--force`. Merge only after tests and the arbiter. At most two correction rounds.
- **A thin layer:** scripts and skills in Markdown, not a custom system that must be maintained.
- **Watching limits:** work is spread across model families before one runs out. A watcher process (not an LLM) wakes the coordinator when someone finishes, gets stuck or stalls.

## Game analysis

After every finished piece of work, Caissa runs a **game analysis**, the way chess.com does after a game. It checks what went well, where the mistakes were, and whether the same result could have come cheaper or faster ("a better move was…"). The facts go to the **book of games** (the ledger), one row per job attempt: piece, model, complexity class, time, tokens, cost, outcome, rounds, takeovers, my interventions. Repeating moves turn into proposals for scripts and skills, but only the king or the player enables them, never automatically.

The ledger grows into **model selection**. For each pair "complexity class × model" it computes the success rate (the lower Wilson bound) and the median time, tokens and cost per correctly closed job. The recommendation is the cheapest model that reliably passes a class, taking the families' current limits into account. When there are too few attempts, the recommendation is "no evidence" and the choice stays with the queen.

## What I learned (what to avoid)

- **v1 grew into a security kernel:** a job registry, confirmations, hashed consents, an auto-consent clock, per-agent isolation, arbiter pairs. In a pilot, 5.5 hours produced 2 merges and 43 manual approvals in 3 hours. A home-made sprint the same day: about 4 hours and 4 merges.
- **Contradictory instructions breed workarounds.** The brief says to commit while the isolation blocks `.git`; the agent then improvises. Instructions must match what the agent is allowed to do.
- **A second arbiter added nothing** and generated most of the clicking. One is enough.
- **Rounds of patching edge cases** (3 to 4 per job) ate time with no value. Hence the two-round limit and triage.
- **A coordinator doing a worker's job** wastes the most expensive context and limit.
- **Building everything at once:** PRD, roadmap, isolation, scripts and roles at the same time produced many documents and little certainty. Better a small piece, verified end to end.

## Measures of success

- My active minutes per accepted job: under 5.
- Manual approvals per job: 0 (except effects).
- Correction rounds: at most 2, typically 1.
- Zero lost work and zero merges without gates and the arbiter.
- At least as fast as the home-made workflow. Otherwise Caissa has no point.
