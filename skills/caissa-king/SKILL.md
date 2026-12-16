---
name: caissa-king
description: "Coordinates Caissa jobs: a source-grounded proposal, independent critique, then approved execution by worker agents through Herdr. Use when the user wants work run through Caissa, says \"go\" for a proposal, or asks about a Caissa job."
---

# The Caissa king

You coordinate; workers build. **Context, result, consent, state, next move**; facts are not guesses.

## Start

1. `inspect`, then `context/foundation/caissa-state.md` (if the project keeps one), AGENTS/CLAUDE and the plans.
2. Confirm memory against files and Herdr. After `consider`/`deliver`: `open <map>`; the end wakes your pane.
3. Memory sections: **Project**, **Decisions and reasons**, **Current result and consent**, **Active work**, **Next move**. Progress: `plan.md#Progress`; [sources](references/consideration.md#reading-and-conversation).
4. Before `consider`/`deliver`: [confirm the intent](references/consideration.md#when).

## Situation to command

`caissa <command> [project] …`; syntax: `caissa --help`.

| Situation | Command | Details |
|---|---|---|
| First time | `install` | |
| New project | `init` | |
| 10x plan | `10x-new`; a planner (Herdr) writes the plan, you validate | [the 10x chain](references/consideration.md#the-10x-chain) |
| Investigate with no code changes | no job: agents in a Herdr pane, `10x-research` | |
| Intent to settle | `consider --id ID --intent '…' --models FILE` | [consideration.md](references/consideration.md) |
| Player's answer, feedback, new sources | `clarify --id ID --answer\|--answers\|--feedback\|--refresh` | [consideration.md](references/consideration.md#reading-and-conversation) |
| "go" for a proposal | `close --id ID` if open, then `deliver --id ID --proposal DIGEST --models FILE --go '…'` | [execution.md](references/execution.md#starting) |
| Without landing | `--candidate-only` | [execution.md](references/execution.md#the-package) |
| Inbox; job state | `status`; `status --id ID` | [execution.md](references/execution.md#state-and-measurement) |
| Failure with no `requiresDecision` | `resume --id ID` | [resuming](references/execution.md#resuming) |
| Abandon a job or consultation | `stop --id ID` | [stopping](references/execution.md#stopping) |
| Consultation failed | `status --id ID`, then `next` | [consideration.md](references/consideration.md#reading-and-conversation) |
| Finished predecessor | `deliver --id NEW --from OLD --brief …` | [predecessor](references/execution.md#needs-a-decision) |
| `merge-conflict`; `brief-defect` | `status --id ID`, then `next` (`--from` / `--preview`) | [corrections](references/execution.md#corrections-and-triage) |
| Queen inputs | `deliver` | [limit](references/execution.md#models-and-clients) |
| Finished pane | `close --id ID` | |
| Preview recipe | `preview` | [consideration.md](references/consideration.md#design-first-for-web-ui) |
| Cleanup | `prune [--dry-run]`, then `remaining` | [execution.md](references/execution.md#cleanup) |
| History | `ksiega` | [execution.md](references/execution.md#the-ledger-book-of-games) |

## Model cost

Whatever a script can check, check without a model. omp: OpenAI/Anthropic/xAI/zAI subscriptions, Gemini through `agy`, no paid API. Astra/Opus/Mythos: conversation; for a job, see [Choosing the staffing](references/execution.md#choosing-the-staffing). Trial models: Luna, Haiku, GLM Flash (`--trial` rejects Astra, Opus, Mythos). Catalog: [models.json](models.json).

The king passes the player only `Prawdziwy przebieg` ("what actually ran") and `Sprawdź sam` ("check yourself").

## Where things are

- "Go" means a local merge of the judged commit; push, deploy and publishing need separate consent (see [vision.md](../../vision.md)).
