import "./test-home.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { closePane, createPane } from "./runtime.ts";

const previous = { ...process.env };
let root: string | undefined;
afterEach(() => {
  process.env.PATH = previous.PATH;
  for (const key of ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_PANE_ID", "CAISSA_WAKE"]) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

function setup(focusedPane = "king") {
  root = mkdtempSync(join(tmpdir(), "caissa-layout-"));
  const statePath = join(root, "server.json");
  const pane = { pane_id: "king", terminal_id: "king-terminal", tab_id: "king-tab", workspace_id: "workspace", label: "King", rect: { x: 0, y: 0, width: 1000, height: 800 } };
  const other = { ...pane, pane_id: "other", tab_id: "other-tab", workspace_id: "other-workspace" };
  writeFileSync(statePath, JSON.stringify({ panes: [pane, other], tabs: [{ tab_id: "king-tab", label: "King" }], calls: [], sequence: 0, focusedPane }));
  writeFileSync(join(root, "herdr"), `#!${process.execPath}
import {readFileSync,writeFileSync} from 'node:fs';
const file=${JSON.stringify(statePath)};
const state=JSON.parse(readFileSync(file,'utf8')), args=process.argv.slice(2);
state.calls.push(args);
const [group,action,target]=args;
let result={};
if(group==='agent' && action==='list')result={agents:[]};
if(group==='pane' && action==='current')result={pane:state.panes.find(p=>p.pane_id===(target==='--pane'?args[3]:state.focusedPane))};
if(group==='pane' && action==='list')result={panes:state.panes.filter(p=>p.workspace_id===args[args.indexOf('--workspace')+1])};
if(group==='tab' && action==='list')result={tabs:state.tabs.map(t=>({...t,pane_count:state.panes.filter(p=>p.tab_id===t.tab_id).length}))};
if(group==='pane' && action==='layout')result={layout:{panes:state.panes.filter(p=>p.tab_id===state.panes.find(p=>p.pane_id===args.at(-1)).tab_id)}};
if((group==='pane' && action==='split') || (group==='tab' && action==='create')){
 const id=String(++state.sequence);
 let tab, rect;
 if(group==='tab'){
  tab='overflow-'+id;state.tabs.push({tab_id:tab,label:args[args.indexOf('--label')+1]});rect={x:0,y:0,width:1000,height:800};
 }else{
  const from=state.panes.find(p=>p.pane_id===target);tab=from.tab_id;rect={...from.rect};
  if(args[args.indexOf('--direction')+1]==='right'){from.rect.width/=2;rect.width/=2;rect.x+=rect.width;}
  else{from.rect.height/=2;rect.height/=2;rect.y+=rect.height;}
 }
 const pane={pane_id:'pane-'+id,terminal_id:'terminal-'+id,tab_id:tab,workspace_id:group==='tab'?'workspace':state.panes.find(p=>p.pane_id===target).workspace_id,rect};state.panes.push(pane);
 result=group==='tab'?{root_pane:pane,tab:state.tabs.at(-1)}:{pane};
}
if(group==='pane' && action==='rename')state.panes.find(p=>p.pane_id===target).label=args[3];
if(group==='pane' && action==='get')result={pane:state.panes.find(p=>p.pane_id===target)};
if(group==='pane' && action==='process-info')result={process_info:{shell_pid:100,foreground_process_group_id:100}};
if(group==='pane' && action==='close')state.panes=state.panes.filter(p=>p.pane_id!==target);
writeFileSync(file,JSON.stringify(state));console.log(JSON.stringify({result}));
`);
  chmodSync(join(root, "herdr"), 0o755);
  process.env.PATH = root;
  process.env.HERDR_ENV = "1"; process.env.HERDR_SOCKET_PATH = join(root, "socket");
  delete process.env.HERDR_PANE_ID;
  return statePath;
}

test("8a live Herdr occupancy places 1st, 2nd, 3rd and 5th panes and reuses a completed slot", () => {
  const statePath = setup();
  type LayoutPane = { tab_id: string; rect: { x: number; y: number; width: number; height: number } };
  const jobs = Array.from({ length: 7 }, (_, index) => createPane("/player/project", `job-${index + 1}`));
  const server = JSON.parse(readFileSync(statePath, "utf8"));
  const creations: string[][] = server.calls.filter((args: string[]) => (args[0] === "pane" && args[1] === "split") || (args[0] === "tab" && args[1] === "create"));
  expect(creations[0]).toEqual(["pane", "split", "king", "--direction", "right", "--ratio", "0.5", "--cwd", "/player/project", "--no-focus"]);
  expect(creations[1]).toEqual(["pane", "split", jobs[0]!.pane, "--direction", "down", "--ratio", "0.5", "--cwd", "/player/project", "--no-focus"]);
  expect(creations[2]).toEqual(["tab", "create", "--label", "♛ caissa", "--cwd", "/player/project", "--no-focus"]);
  expect(creations[4]).toEqual(["pane", "split", jobs[2]!.pane, "--direction", "down", "--ratio", "0.5", "--cwd", "/player/project", "--no-focus"]);
  expect(creations[6]?.slice(0, 2)).toEqual(["tab", "create"]);
  const overflow = server.panes.filter((p: LayoutPane) => p.tab_id === "overflow-3");
  expect(overflow.map((p: LayoutPane) => p.rect)).toEqual([
    { x: 0, y: 0, width: 500, height: 400 }, { x: 500, y: 0, width: 500, height: 400 },
    { x: 0, y: 400, width: 500, height: 400 }, { x: 500, y: 400, width: 500, height: 400 },
  ]);
  const finished = { ...jobs[0]!, host: hostname(), socket: process.env.HERDR_SOCKET_PATH!, token: "saved", closed: false };
  closePane(finished);
  expect(finished.closed).toBe(true);
  createPane("/player/project", "replacement");
  const updated = JSON.parse(readFileSync(statePath, "utf8"));
  const last = updated.calls.filter((args: string[]) => args[0] === "pane" && args[1] === "split").at(-1);
  expect(last[2]).toBe(jobs[1]!.pane);
  expect(updated.tabs).toHaveLength(3);
  // A manually closed panel is already clean; no foreign panel is closed as a substitute.
  const closedCount = updated.calls.filter((args: string[]) => args[0] === "pane" && args[1] === "close").length;
  closePane({ ...finished, closed: false });
  const final = JSON.parse(readFileSync(statePath, "utf8"));
  expect(final.calls.filter((args: string[]) => args[0] === "pane" && args[1] === "close")).toHaveLength(closedCount);
});

test("createPane follows the caller workspace rather than focus, even with wake disabled", () => {
  const statePath = setup("other");
  process.env.HERDR_PANE_ID = "king";
  process.env.CAISSA_WAKE = "0";
  const job = createPane("/player/project", "caller-job");
  const server = JSON.parse(readFileSync(statePath, "utf8"));
  expect(server.calls.slice(0, 3)).toEqual([
    ["pane", "current", "--pane", "king"],
    ["pane", "list", "--workspace", "workspace"],
    ["pane", "split", "king", "--direction", "right", "--ratio", "0.5", "--cwd", "/player/project", "--no-focus"],
  ]);
  expect(job.herdrWorkspace).toBe("workspace");
});

for (const caller of [undefined, ""]) {
  test(`createPane falls back to focus with ${caller === undefined ? "missing" : "empty"} HERDR_PANE_ID`, () => {
    const statePath = setup();
    if (caller !== undefined) process.env.HERDR_PANE_ID = caller;
    createPane("/player/project", "focus-job");
    const server = JSON.parse(readFileSync(statePath, "utf8"));
    expect(server.calls.slice(0, 3)).toEqual([
      ["pane", "current", "--current"],
      ["pane", "list", "--workspace", "workspace"],
      ["pane", "split", "king", "--direction", "right", "--ratio", "0.5", "--cwd", "/player/project", "--no-focus"],
    ]);
  });
}

test("inspect reports the caller pane instead of the focused pane", () => {
  const statePath = setup("other");
  process.env.HERDR_PANE_ID = "king";
  writeFileSync(join(root!, "git"), '#!/bin/sh\nexec /usr/bin/git "$@"\n');
  chmodSync(join(root!, "git"), 0o755);
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "caissa.ts"), "inspect", join(import.meta.dir, "../../..")], {
    env: { ...process.env }, stdout: "pipe", stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).herdr.caller_pane_id).toBe("king");
  const server = JSON.parse(readFileSync(statePath, "utf8"));
  expect(server.calls).toContainEqual(["pane", "current", "--pane", "king"]);
});
