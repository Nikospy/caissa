import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Test emulator of the Herdr app CLI (hc 0.1.21): terminals live in a JSON state file and every call is logged.
// Shapes and exit codes as observed on a live core (context/changes/q2-herdr-app/research.md): errors are JSON on stderr,
// not_found exits 3, and killing a terminal started with --rm removes it and answers not_found "was removed".
type Terminal = { state?: string; pid: number; created_ms: number; labels?: Record<string, string>; foreground?: { pid: number } };
// fail: command → error kind (exit failCode, default 1); blank: commands that answer exit 0 with empty stdout.
export type HcState = { terminals: Record<string, Terminal & { rm?: boolean; cwd?: string }>; calls: string[][]; sequence: number; fail?: Record<string, string>; failCode?: number; blank?: string[] };

export function writeHcStub(bin: string, state: string, terminals: Record<string, Terminal> = { t9: { pid: 100, created_ms: 1, labels: { "herdr.space": "sp-king" } } }) {
  const initial: HcState = { terminals: Object.fromEntries(Object.entries(terminals).map(([address, terminal]) => [address, { state: "live", foreground: { pid: terminal.pid }, ...terminal }])), calls: [], sequence: 0 };
  writeFileSync(state, JSON.stringify(initial));
  writeFileSync(join(bin, "hc"), `#!${process.execPath}
import {readFileSync,writeFileSync} from 'node:fs';
const file=${JSON.stringify(state)}, s=JSON.parse(readFileSync(file,'utf8')), args=process.argv.slice(2).filter((arg)=>arg!=='--json');
s.calls.push(args);
const save=()=>writeFileSync(file,JSON.stringify(s));
const fail=(kind,message,code)=>{save();console.error(JSON.stringify({error:{kind,message}}));process.exit(code);};
const [command,target]=args, terminal=s.terminals[target];
if(s.fail?.[command]) fail(s.fail[command],'stub failure',s.failCode??1);
if(s.blank?.includes(command)){ save(); process.exit(0); }
let out={};
if(['get','send','kill'].includes(command) && !terminal) fail('not_found','no terminal "'+target+'"',3);
if(command==='get') out={address:target,...terminal};
if(command==='run'){
  const address='t'+(++s.sequence), labels={}, pid=200+s.sequence;
  args.forEach((arg,i)=>{ if(arg==='--label'){ const [key,value]=args[i+1].split('='); labels[key]=value; } });
  s.terminals[address]={state:'live',pid,created_ms:1000+s.sequence,labels,foreground:{pid},rm:args.includes('--rm'),cwd:args[args.indexOf('--cwd')+1]};
  out={address,agent:'bash',state:'live'};
}
if(command==='send') out={started:true,status:'working',turn:0};
if(command==='kill'){ if(terminal.rm){ delete s.terminals[target]; fail('not_found',target+' was removed',3); } terminal.state='finished'; }
if(command==='ls') out={terminals:Object.entries(s.terminals).map(([address,item])=>({address,agent:'bash',state:item.state,status:'idle',cwd:item.cwd??'/'}))};
save(); console.log(JSON.stringify(out));
`);
  chmodSync(join(bin, "hc"), 0o755);
}

export const readHc = (state: string) => JSON.parse(readFileSync(state, "utf8")) as HcState;
export function updateHc(state: string, change: (value: HcState) => void) {
  const value = readHc(state);
  change(value);
  writeFileSync(state, JSON.stringify(value));
}
