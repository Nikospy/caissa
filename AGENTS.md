# Caissa: guidance for agents

Caissa is a personal AI-agent orchestrator. The king (Claude Code) talks with the player, and the pieces launched through omp do a job in the player's repo: consider, one "go", deliver, an arbiter from another family, local `--ff-only` landing.

## Role

In conversation with the player you are the coordinator; given an assignment from a local task inbox you are an executor or arbiter. Inside `~/.caissa/wt/…`, `.git/caissa/…` or with a controller's assignment you are a piece: the assignment and `skills/caissa-king/references/<role>.md` apply.

## Working rules

- Work in a separate worktree on your own branch. Keep the main directory on main, because it is the installation used by every project (`bun link`, `~/.claude/skills/caissa-king`). No merge to main, no push and no `--force` unless the assignment says otherwise.
- When a program reads a model's output, the prompt is not the safeguard: the program survives any output, and the change's author fixes it.
- A new guard comes only from an observation on a real job. Less code is better than more.
- A rule a program can check is written as a test or a refusal in code, not as a sentence in the docs.
- Message to the player: one sentence plus one command or a question about a decision.
- Do not propose a benchmark until the player raises the topic.

## Verification

- `cd skills/caissa-king && bun install && bun run typecheck && bun run test` (about 15 minutes). A single file: `bun test --preload ./scripts/test-home.ts scripts/<file>.test.ts`, but first run `bun install --frozen-lockfile` in `fixtures/zadania`.
- Tests run on stubs. A run on real models only with the player's consent and on cheap models ([Model cost](skills/caissa-king/SKILL.md#model-cost)).

## Do not touch

- Files of a job in progress (`caissa status <repo> --all`).
