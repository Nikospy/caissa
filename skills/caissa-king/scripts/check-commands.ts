// Which shell commands are a full run of a brief check. Shared by the controller's measurement (delivery.ts) and the
// worker's check guard (omp-check-guard.ts), so both name the same runs. No imports: omp loads the guard in place.

// Simple commands of a shell line without redirections, quotes and wrappers (time, nohup, timeout N); env assignments stay in front. A worker bash call with
// exactly the words of a check's command is a full run of that command; an extra argument (file, filter) is a targeted one.
const assignment = (word: string) => /^[A-Za-z_]\w*=/.test(word);
export function simpleCommands(script: string): string[] {
  return script.replace(/\d*>&\d+|\d*>>?\s*[^\s;&|()]+|<\s*[^\s;&|()]+/g, " ").split(/\|\||&&|[;|&()\n]/).map((part) => {
    let words = part.replace(/["']/g, "").trim().split(/\s+/).filter(Boolean);
    const start = words.findIndex((word) => !assignment(word) && !["{", "}", "then", "do", "else", "!", "time", "nohup", "exec", "command", "env"].includes(word));
    const env = words.slice(0, Math.max(start, 0)).filter(assignment);
    words = start < 0 ? [] : words.slice(start);
    if (words[0] === "timeout") words = words.slice(words.findIndex((word, index) => index > 0 && !word.startsWith("-")) + 1);
    return words.length ? [...env, ...words].join(" ") : "";
  }).filter(Boolean);
}
// Every non-trivial command of a `sh -c` check counts, not only the last (Grok, 2026-10-31: "npm run test:race && echo done"); setup commands such as
// `npx supabase db reset` count too, so a row names its command instead of claiming a full check.
const trivialCommand = (command: string) => /^(echo|printf|true|false|:|cd|source|\.|export|unset|exit|sleep|set|trap|kill|wait|test|\[|break|continue|for|while|until|if|case|done|fi|esac|lsof|seq|tail|head|grep)(\s|$)|^docker (info|ps)(\s|$)/.test(command.split(" ").filter((word) => !assignment(word)).join(" "));
export function checkCommands(check: { argv: string[] }): string[] {
  const own = /(^|\/)(ba|z)?sh$/.test(check.argv[0] ?? "") && /^-l?c$/.test(check.argv[1] ?? "") ? simpleCommands(check.argv[2] ?? "").filter((command) => !trivialCommand(command)) : [check.argv.join(" ")];
  return [...new Set(own)];
}
// An assignment in front narrows the run (RACE_ONLY=24 npm run test:race in client-app), so it counts only when the check's command has the same one.
export function sameRun(run: string, command: string): boolean {
  const [runEnv, checkEnv] = [run, command].map((line) => line.split(" ").filter(assignment));
  return run.split(" ").filter((word) => !assignment(word)).join(" ") === command.split(" ").filter((word) => !assignment(word)).join(" ") && runEnv.every((word) => checkEnv.includes(word));
}
