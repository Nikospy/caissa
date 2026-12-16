import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { manifest } from "./outcome.ts";
import type { Brief } from "./outcome.ts";
import { proposalMarkdown } from "./proposal.ts";
import type { Proposal } from "./proposal.ts";

const lazy = new Map<string, { project: string; state: string; brief: Brief; id: string }>();

/**
 * Stand-in for the digest of a finished `consider`: returns a token that `freshProposal` turns into a real awaiting-go
 * consultation under `state` when the command runs, so state is written only by a launch and always reflects the current sources.
 */
export function proposalFor(project: string, state: string, brief: Brief, id = "job"): string {
  const token = `proposal-${lazy.size}`;
  lazy.set(token, { project, state, brief, id });
  return token;
}

/** Replaces a `proposalFor` token in a `deliver` argv with the digest of the consultation written now. */
export function freshProposal(args: string[]): string[] {
  const at = args.indexOf("--proposal"), prior = at < 0 ? undefined : lazy.get(args[at + 1]!);
  if (!prior) return args;
  return args.map((arg, i) => (i === at + 1 ? seedProposal(prior.project, prior.state, prior.brief, prior.id) : arg));
}

/** Writes a closed awaiting-go consultation for `brief` under `state` and returns its packet digest. Model stages are not exercised. */
export function seedProposal(project: string, state: string, fullBrief: Brief, id = "job"): string {
  // A proposal carries addon selections beside the brief, not inside it.
  const { tools, skills, mcp, ...brief } = fullBrief;
  const selected = (names?: string[]) => (names ?? []).map((name) => ({ name, why: "Selected in the test brief" }));
  const packet = join(state, "deliberation/1/packet");
  mkdirSync(join(packet, "sources"), { recursive: true });
  for (const input of brief.inputs) {
    mkdirSync(dirname(join(packet, "sources", input)), { recursive: true });
    if (existsSync(join(project, input))) copyFileSync(join(project, input), join(packet, "sources", input));
  }
  const sage = { issues: [] };
  const proposal: Proposal = {
    summary: brief.goal, facts: [{ kind: "user", statement: brief.goal, source: "@intent", quote: brief.goal }],
    preserve: [], options: [
      { id: "go", description: "Execute", benefits: ["Done"], costs: ["Work"] },
      { id: "wait", description: "Wait", benefits: ["No risk"], costs: ["Nothing done"] },
    ], recommendation: { optionId: "go", why: "Requested" }, questions: [], acceptance: brief.acceptance,
    sageResponses: [], tools: selected(tools), skills: selected(skills), mcp: selected(mcp), brief,
  };
  const request = { id, project, intent: brief.goal, answers: [], models: {}, trial: true, snapshot: {} };
  const requestBytes = JSON.stringify(request);
  writeFileSync(join(packet, "request.json"), requestBytes);
  writeFileSync(join(packet, "sage.json"), JSON.stringify(sage));
  writeFileSync(join(packet, "proposal.json"), JSON.stringify(proposal));
  writeFileSync(join(packet, "proposal.md"), proposalMarkdown(proposal, sage));
  const digest = manifest(packet).digest;
  writeFileSync(join(state, "deliberation.json"), JSON.stringify({
    version: 1, id, project, revision: 1, phase: "awaiting-go",
    requestDigest: createHash("sha256").update(requestBytes).digest("hex"), packetDigest: digest, token: "discussion", closed: true,
  }));
  return digest;
}

/** `deliver` starts only from a consultation: keep the fixture's brief file and point its launch at a fresh awaiting-go proposal for `brief`. */
export function setBrief(f: { root: string; project: string; state: string; launch: string[] }, brief: object) {
  writeFileSync(join(f.root, "brief.json"), JSON.stringify(brief));
  f.launch[f.launch.indexOf("--proposal") + 1] = proposalFor(f.project, f.state, brief as Brief);
}
