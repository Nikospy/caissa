/**
 * Records the README visuals (docs/media/*.gif) from source.html.
 * Headless Chromium only, never a visible window. Needs ffmpeg.
 *
 *   cd scripts/hero && npm i && node record.mts [a|b|c] [light|dark]
 *
 * a = full board walkthrough, b = two timelines, c = close-up of one ticket loop (with a NO round).
 */
import { chromium, type Page } from "playwright";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "../../docs/media");
const WORK = join(here, ".work");
mkdirSync(OUT, { recursive: true });

// Speed knob: shortens every wait/move in the page script. The source stays untouched on disk.
const source = readFileSync(join(here, "source.html"), "utf8").replaceAll("ms * sp", "ms * sp / (window.__SPEED || 1)");

// Larger type so labels survive downscaling to README width.
const BIG_TYPE = `
  .t1{font-size:17px} .t2{font-size:15px} .t3{font-size:14px} .cap{font-size:13px} .big{font-size:24px} #mapup{font-size:13px}
  main{max-width:none !important;padding:20px 24px 16px !important}
  .ctl{display:none !important}
  .board{margin-top:8px !important;overflow:hidden !important}
  svg{min-width:0 !important}
`;
const CAPTION = `
  .steps{display:block !important;margin-top:10px !important;min-height:60px}
  .steps li{display:none;border:0 !important;padding:0 !important;font-size:21px;line-height:30px;color:var(--ink) !important;max-width:none}
  .steps li.on{display:block}
  .steps li::before{display:inline !important;margin-right:12px;color:var(--ink2)}
  .steps li::before{content:attr(data-n) " / 6"}
`;

type Scene = { css: string; keep: (page: Page) => Promise<void>; width: number; out?: number; play: (page: Page) => Promise<void>; speed: number; fps: number };

const keepOnly = (page: Page, idx: number[]) =>
  page.evaluate((keep) => document.querySelectorAll("main > *").forEach((el, i) => { if (!keep.includes(i)) el.remove(); }), idx);

const scenes: Record<string, Scene> = {
  // A: whole board, the six steps as captions. Opens on the still "poster" state, then plays one full run.
  a: {
    width: 1100, out: 860, speed: 2.1, fps: 10,
    css: BIG_TYPE + CAPTION + `h1{font-size:34px;line-height:40px;max-width:none;margin:0 0 6px !important}
      main>section{margin-top:0 !important} main>section>.label,main>section>h2,main>section>.lede{display:none}`,
    keep: async (p) => { await keepOnly(p, [1, 4]); },
    play: async (p) => {
      await p.evaluate(() => { (window as any).__SPEED = 2.1; step(1); });
      await p.waitForTimeout(1600); // poster frame
      await p.evaluate(() => { play(); });
      await p.waitForFunction(() => document.querySelector("#ret")!.classList.contains("lit"), null, { timeout: 120000 });
      await p.waitForTimeout(2600);
    },
  },
  // B: the two timelines, built up tick by tick.
  b: {
    width: 1100, speed: 1, fps: 12,
    css: `main{max-width:none !important;padding:28px 40px 24px !important} main>section{margin-top:0 !important}
      main>section>.label{display:none} h2{margin-top:0 !important;font-size:30px}
      .lines{margin-top:36px !important;row-gap:56px !important;grid-template-columns:170px repeat(9,minmax(0,1fr)) !important}
      .lines .name{font-size:18px;line-height:20px} .lines .name small{font-size:16px;line-height:22px}
      .tick b{font-size:18px;line-height:24px} .run{font-size:18px;line-height:24px}
      .tick,.name,.run{opacity:0;transition:opacity 260ms}
      .tick.on,.name.on,.run.on{opacity:1}
      .run::before{transform:scaleX(0);transform-origin:left;transition:transform 2400ms cubic-bezier(.4,0,.2,1)}
      .run.on.grow::before{transform:scaleX(1)}
      .run span{opacity:0;transition:opacity 300ms}.run.grow span{opacity:1}`,
    keep: async (p) => {
      await keepOnly(p, [3]);
      await p.evaluate(() => {
        document.querySelectorAll(".run").forEach((r) => (r.innerHTML = `<span>${r.textContent}</span>`));
        // Poster frame = the complete final state (transitions off so it is there from frame 0).
        const st = document.createElement("style"); st.id = "notr"; st.textContent = "*,*::before{transition:none !important}"; document.head.append(st);
        document.querySelectorAll(".lines > *").forEach((e) => e.classList.add("on"));
        document.querySelector(".run")!.classList.add("grow");
      });
      await p.waitForTimeout(150);
      await p.evaluate(() => document.getElementById("notr")!.remove());
    },
    play: async (p) => {
      const on = (sel: string, nth: number) => p.evaluate(([s, n]) => document.querySelectorAll(s as string)[n as number].classList.add("on"), [sel, nth] as const);
      await p.waitForTimeout(2200); // hold the poster
      await p.evaluate(() => { document.querySelectorAll(".lines > *").forEach((e) => e.classList.remove("on", "grow")); });
      await p.waitForTimeout(700);
      const rows = await p.evaluate(() => [...document.querySelectorAll(".lines > *")].map((e) => e.className));
      const els = (i: number) => p.evaluate((k) => document.querySelectorAll(".lines > *")[k].classList.add("on"), i);
      await els(0); // "Agents today"
      for (let i = 1; i <= 9; i++) { await p.waitForTimeout(430); await els(i); }
      await p.waitForTimeout(900);
      await els(10); // "With Caissa"
      await p.waitForTimeout(500);
      await els(11); // go
      await p.waitForTimeout(500);
      await els(12); // run bar
      await p.evaluate(() => document.querySelector(".run")!.classList.add("grow"));
      await p.waitForTimeout(2300);
      await els(13); // accept
      await p.waitForTimeout(2200);
      void rows; void on;
    },
  },
  // C: close-up of one ticket: build -> check -> verdict -> NO -> fix -> YES -> merged. Banner shape.
  c: {
    width: 960, speed: 1.15, fps: 12,
    css: BIG_TYPE + `main{padding:0 !important} main>*{display:none} main>section{display:block;margin:0 !important}
      main>section>*:not(.board){display:none}
      .board{margin:0 !important} svg{background:var(--bg)}
      #road,#plan,#proof,#you,#ask,#go,#ret,#next,.rail,#railok,.st{display:none}
      #cap{font:600 21px/30px system-ui,sans-serif;color:var(--ink);padding:10px 16px 14px;min-height:54px}
      #cap small{color:var(--ink2);font-weight:400}`,
    keep: async (p) => {
      await keepOnly(p, [4]);
      await p.evaluate(() => {
        const svgEl = document.getElementById("board")!;
        svgEl.setAttribute("viewBox", "262 188 976 394");
        const cap = document.createElement("div");
        cap.id = "cap";
        document.querySelector(".board")!.append(cap);
        const say = (t: string) => { if (cap.dataset.t !== t) { cap.dataset.t = t; cap.textContent = t; } };
        const q = (s: string) => document.querySelector(s)!;
        (function loop() {
          if (!svgEl.classList.contains("still")) {
            if (q("#no").classList.contains("lit") && !q("#workers").classList.contains("busy1") && !q("#arb").classList.contains("think")) say("NO: back to the worker. At most two correction rounds.");
            else if (q("#yes").classList.contains("lit")) say("YES: merged locally, fast-forward only. Not pushed.");
            else if (q("#arb").classList.contains("think")) say("A judge from another model family reads the exact commit.");
            else if (!q("#tick").classList.contains("undone")) say("The program runs every check. It is not an AI.");
            else if (q("#workers").classList.contains("busy") || q("#workers").classList.contains("busy1")) say("Workers build in parallel, each in its own worktree.");
            else say("The queen splits the work into tasks.");
          } else say("One ticket, inside the board. You are not in this loop.");
          requestAnimationFrame(loop);
        })();
      });
    },
    play: async (p) => {
      await p.waitForTimeout(1700); // poster
      await p.evaluate(async () => {
        (window as any).__SPEED = 1.15;
        const g = ++gen; running = true; reset(); sp = 1;
        await job(g, 0, true, false);
      });
      await p.waitForTimeout(1600);
    },
  },
};

async function record(name: string, scheme: "light" | "dark") {
  const s = scenes[name];
  const mk = async (rec: boolean, height: number) => {
    const ctx = await browser.newContext({
      viewport: { width: s.width, height }, colorScheme: scheme, reducedMotion: "reduce", deviceScaleFactor: 1,
      ...(rec ? { recordVideo: { dir: WORK, size: { width: s.width, height } } } : {}),
    });
    const page = await ctx.newPage();
    const t0 = Date.now();
    await page.setContent(source, { waitUntil: "load" });
    await page.addStyleTag({ content: s.css });
    await s.keep(page);
    await page.waitForTimeout(150);
    return { ctx, page, offset: (Date.now() - t0) / 1000 };
  };
  // pass 1: measure the page height so the video has no dead space
  const m = await mk(false, 900);
  let h = await m.page.evaluate(() => Math.ceil(document.documentElement.getBoundingClientRect().height));
  await m.ctx.close();
  h += h % 2;
  const { ctx, page, offset } = await mk(true, h);
  await s.play(page);
  const video = page.video()!;
  await ctx.close();
  const file = await video.path();
  const out = join(OUT, `${name}-${scheme}.gif`);
  const vf = `fps=${s.fps},scale=${s.out ?? Math.min(s.width, 960)}:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff:max_colors=64[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`;
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", (offset + 0.15).toFixed(2), "-i", file, "-vf", vf, "-loop", "0", out]);
  rmSync(file, { force: true });
  console.log(out, `${h}px tall`, `${(statSync(out).size / 1e6).toFixed(2)} MB`);
}

const only = process.argv[2]?.split(",") ?? Object.keys(scenes);
const schemes = (process.argv[3]?.split(",") ?? ["light", "dark"]) as ("light" | "dark")[];
mkdirSync(WORK, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const n of only) for (const sc of schemes) await record(n, sc);
} finally {
  await browser.close();
  for (const f of readdirSync(WORK)) rmSync(join(WORK, f), { force: true });
}
