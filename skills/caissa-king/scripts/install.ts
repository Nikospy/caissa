// caissa install|uninstall (once per computer) and init (read-only check of one project).
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { herdrContext } from "./runtime.ts";
import { entry, launcher } from "./shared.ts";
import { inspectGit } from "./workspace.ts";

const skill = realpathSync(resolve(dirname(launcher), ".."));
// Claude Code and omp both read ~/.claude/skills/*/SKILL.md, so one link serves the king and the figures.
const link = () => join(process.env.HOME || homedir(), ".claude", "skills", "caissa-king");

// A dangling link (moved clone) is ours to replace; a live foreign link or a directory is not.
function linkState(): "ours" | "missing" | "dangling" | "foreign" {
  const path = link();
  try { lstatSync(path); } catch { return "missing"; }
  if (!lstatSync(path).isSymbolicLink()) return "foreign";
  if (!existsSync(path)) return "dangling";
  return resolve(dirname(path), readlinkSync(path)) === skill ? "ours" : "foreign";
}

function install() {
  const state = linkState();
  if (state === "foreign") throw new Error(`${link()} już istnieje i nie jest linkiem do ${skill}; usuń go ręcznie albo zostaw.`);
  if (state === "dangling") unlinkSync(link());
  if (state !== "ours") {
    mkdirSync(dirname(link()), { recursive: true });
    symlinkSync(skill, link());
  }
  console.log(`${state === "ours" ? "Już zainstalowane" : "Zainstalowane"}: ${link()} → ${skill}`);
  if (entry() !== "caissa") console.log(`Komendy caissa nie ma w PATH: cd ${JSON.stringify(skill)} && bun install && bun link`);
}

function uninstall() {
  const state = linkState();
  if (state === "ours" || state === "dangling") unlinkSync(link());
  console.log(state === "ours" || state === "dangling" ? `Usunięte: ${link()}` : state === "missing" ? "Nic do usunięcia." : `${link()} nie jest linkiem Caissy; zostaje.`);
}

function ompProviders(): string[] {
  const omp = Bun.which("omp");
  if (!omp) return ["✗ omp: brak w PATH → zainstaluj omp"];
  const catalog: Record<string, { models: Record<string, unknown> }> = JSON.parse(readFileSync(join(skill, "models.json"), "utf8"));
  return Object.entries(catalog).map(([provider, { models }]) => {
    const result = Bun.spawnSync([omp, "models", provider, "--json"], { stdout: "pipe", stderr: "pipe", timeout: 15000 });
    let available: string[] = [];
    try { available = JSON.parse(result.stdout.toString()).models.map((model: { selector: string }) => model.selector); } catch { /* reported below */ }
    const found = Object.keys(models).filter((id) => available.includes(`${provider}/${id}`)).length;
    return found ? `✓ omp ${provider}: ${found}/${Object.keys(models).length} modeli` : `✗ omp ${provider}: brak modeli → omp login ${provider}`;
  });
}

// Pasteable fix: the branch at HEAD, else main/master, else any local branch.
function switchCommand(project: string): string {
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", project, ...args], { stdout: "pipe", stderr: "pipe" }).stdout.toString().split("\n").filter(Boolean);
  const local = git("for-each-ref", "--format=%(refname:short)", "refs/heads/");
  const branch = git("for-each-ref", "--points-at", "HEAD", "--format=%(refname:short)", "refs/heads/")[0] ?? ["main", "master"].find((name) => local.includes(name)) ?? local[0];
  const sh = (value: string) => /^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
  return `git -C ${sh(project)} switch ${branch ? sh(branch) : "-c main"}`;
}

function init(project: string) {
  const rows: string[] = [];
  try { rows.push(`✓ git: gałąź ${inspectGit(project).baseBranch}`); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    rows.push(`✗ git: ${message.startsWith("Detached HEAD") ? `odłączony HEAD → ${switchCommand(project)}` : message.startsWith("Git jobs require") ? "to podkatalog repo → uruchom init w korzeniu repozytorium" : message}`);
  }
  rows.push(...ompProviders());
  rows.push(Bun.which("claude") ? "✓ Claude Code" : "✗ Claude Code: brak komendy claude w PATH");
  const herdrTool = herdrContext()?.kind === "app" ? "hc" : "herdr";
  rows.push(!herdrContext() ? "✗ Herdr: uruchom króla w panelu Herdr (stare TUI albo Herdr app)" : !Bun.which(herdrTool) ? `✗ Herdr: brak komendy ${herdrTool} w PATH` : "✓ Herdr");
  const state = linkState();
  rows.push(state === "ours" ? "✓ skill podpięty" : state === "foreign" ? `✗ skill: ${link()} nie jest linkiem Caissy; usuń go ręcznie, potem caissa install` : `✗ skill: ${state === "dangling" ? "martwy link" : "brak"} → caissa install`);
  rows.push(entry() === "caissa" ? "✓ caissa w PATH" : `✗ caissa nie jest w PATH → cd ${JSON.stringify(skill)} && bun install && bun link`);
  const missing = rows.filter((row) => row.startsWith("✗")).length;
  console.log([...rows, "", "Modele figur wybierasz jawnie przy consider/deliver (--models PLIK); własny models.json projektu jest opcjonalny.",
    missing ? `Braki: ${missing}. Init niczego nie zapisuje w projekcie.` : "Gotowe. Init niczego nie zapisał w projekcie."].join("\n"));
  if (missing) process.exitCode = 1;
}

export function installMain(args: string[]) {
  const [command, location] = args;
  if (command === "install" && args.length === 1) install();
  else if (command === "uninstall" && args.length === 1) uninstall();
  else if (command === "init" && args.length <= 2) init(realpathSync(resolve(location ?? process.cwd())));
  else throw new Error("Use install, uninstall or init [project].");
}
