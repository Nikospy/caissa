# Caissa

**You approve outcomes, not commands.** Caissa is a personal orchestrator for AI coding agents. You tell one session, the king, *what* you want and *why*. Worker agents in Herdr terminal panes do the work in isolated Git worktrees, a judge from a different model family reviews the exact commit that would land, and the result is merged locally with `--ff-only`. You speak twice per job: "go" and "accepted".


<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/c-dark.gif">
    <img src="docs/media/c-light.gif" alt="One Caissa ticket: workers build in parallel, a program runs every check, an arbiter from another model family says NO, the work is fixed, then YES and a local fast-forward merge." width="960">
  </picture>
</p>

## The belief it overturns

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/b-dark.gif">
  <img src="docs/media/b-light.gif" alt="Agents today: you are the loop, nine steps. With Caissa: you say go, the loop runs without you, you accept." width="960">
</picture>

Supervising agents is usually sold as approving every command. In practice that produced the opposite of safety: in the pilot that led to this design, a permission-heavy first version spent 5.5 hours for 2 merges and 43 manual approvals, while a hand-run sprint the same day finished 4 merges in about 4 hours (the numbers are from the author's own notes in [vision.md](vision.md), not a benchmark).

Caissa's bet is the reverse:

- Consent is for **effects** (cost, push, deploy, publishing), never for individual commands. Push, deploy and publishing always need a separate "yes".
- Safety comes from cheap structure: work happens on a copy, never on main; no `--force`; at most two correction rounds; a merge only after green checks and a PASS from a read-only arbiter.
- Whoever judges is from a different model family than whoever built.

## What a session looks like

```text
you   > Make the export endpoint stream instead of buffering. It times out on big accounts.
king    reads the repo, restates the goal, runs `caissa consider` (recon, then a sage critique, then feasibility)
king  > Proposal: 2 tasks, 3 checks, arbiter from another family. Risk: the client expects a single JSON body. Go?
you   > go
        ... queen plans, workers commit in their own worktrees, controller runs your checks, arbiter judges the SHA ...
king  > PASS, landed locally on main (ff-only). Not pushed. Check yourself: the 3 MB case in the browser.
you   > accepted
```

That is an illustration of the flow, not a recorded transcript. The commands behind it are real and listed below.

## Why this one

1. **The judge is never the builder.** The arbiter is read-only and from another model family than the worker, and judges the exact SHA that would be merged, not the worker's report.
2. **Reports are declarations, files are evidence.** Results travel upward as files and checks the controller runs itself; "it works" means a command ran and showed output.
3. **A hard stop on polishing.** Two correction rounds, then triage: a real bug gets fixed, the rest becomes a ticket. Edge-case patching loops are what ate hours in the author's first version.
4. **A thin layer.** Scripts plus skills written in Markdown, no database. Job state is plain files under `<git-common-dir>/caissa/<id>/`, and a job can be resumed, stopped or taken over with `--from`.
5. **It learns from its own ledger.** Every finished attempt is a row in a "book of games" (`caissa ksiega`): piece, model, time, cost, outcome. The vision is to drive model selection from it; today `ksiega` prints the table and period comparisons.

## Commands

You rarely type these; the king does. Full syntax: `caissa --help`.

| Command | What you get |
|---|---|
| `caissa init` | A read-only check of the project: Git state, omp logins and models, Claude Code, Herdr, the skill link, `caissa` on PATH |
| `caissa start` | A fresh king session in the current terminal, with project context |
| `caissa consider` | Recon, sage critique, feasibility and a proposal. No worker runs and nothing is approved |
| `caissa clarify` | A new consultation round after your answer, feedback or changed sources |
| `caissa deliver ... --go` | Plan, workers, checks, arbiter, local merge (`--candidate-only` leaves just a branch) |
| `caissa status [--id ID \| --all]` | An inbox: in progress, to accept, needs a decision, failed. Each item comes with one next command |
| `caissa resume` / `stop` / `close` | Recover after a crash, abandon a job, close a finished pane |
| `caissa preview` | Run a project's preview recipe without a model and print screenshots |
| `caissa prune [--dry-run]` | Delete finished `caissa/*` branches and worktrees |
| `caissa ksiega [--raport]` | The ledger of finished jobs and period comparisons |

## Architecture

```mermaid
%% focus: G, L
flowchart LR
  P([Player]) -- "what and why" --> K[King<br/>Claude Code]
  K --> C[consider: recon, sage, feasibility]
  C -- proposal --> K
  K -- "go" --> Q[Queen: plan]
  Q --> W1[Worker]
  Q --> W2[Worker]
  W1 --> G{Checks +<br/>arbiter<br/>other family}
  W2 --> G
  G -- FAIL, max 2 rounds --> Q
  G -- PASS --> L[Local ff-only landing]
  L --> K
  K -- "accepted?" --> P
```

Pieces run through omp or native clients, inside Herdr panes. Model catalog and families: [skills/caissa-king/models.json](skills/caissa-king/models.json). Role prompts: [skills/caissa-king/references/](skills/caissa-king/references/). The intent behind all of it: [vision.md](vision.md).

## Requirements

- [Bun](https://bun.sh), Git (the project needs at least one commit and a named branch)
- Herdr (the older TUI or the Herdr app with `hc`)
- omp with logged-in providers, and Claude Code
- Optional: the 10x skills (only for the 10x plan chain), any quota tooling you already use

## Quickstart

```sh
# 1. clone and put `caissa` on PATH (installs into ~/.bun/bin)
git clone <this-repo> ~/caissa && cd ~/caissa/skills/caissa-king && bun install && bun link
# 2. link the skill for Claude Code and omp (~/.claude/skills/caissa-king)
caissa install
# 3. in any Git project: report what is missing, write nothing
cd ~/your-project && caissa init
# 4. open a king session in a Herdr pane and describe what you want
caissa start
```

Update with `git pull` in the clone; every project uses the same package. `caissa uninstall` removes only the skill link.

## Tests

```sh
cd skills/caissa-king && bun install && bun run typecheck && bun run test
```

The suite is large (about 24k lines of TypeScript including tests) and runs on stubs of the clients and of Herdr, with no real models. See "Status" for the result of the last run.

## Status and limitations

- **A personal tool made public.** It is built around one person's setup (Herdr, omp, Claude Code, subscription logins) and has not been tested by anyone else. Expect sharp edges.
- **Mostly Polish inside.** The documentation, role prompts and CLI help are in English, but many runtime messages, prompt fragments in the code, test names and the ledger subcommand names (`ksiega`, `--raport`) are still Polish. Strings such as `Prawdziwy przebieg` ("what actually ran") and `Sprawdź sam` ("check yourself") are produced by the code.
- **Environment assumptions.** Some paths and names reflect the author's machine: the always-included base skill `skrypty` (ignored if you do not have it), the optional 10x skills, and `~/.agents/skills` discovery.
- **No benchmark.** The ledger and the numbers in the vision document are the author's own observations.
- Model names in `models.json` are the catalog as of writing and will drift.

## License

MIT, see [LICENSE](LICENSE).
