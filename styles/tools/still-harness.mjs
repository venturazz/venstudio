#!/usr/bin/env node
/**
 * still-harness.mjs — drive a self-contained WebGL page in headless Chrome, and get frames out of
 * it three ways: a JPEG per timestamp, a whole MP4 through ffmpeg, or a JSON answer from code
 * evaluated inside the live page.
 *
 * The point of the probe mode is that a render can be *measured* instead of eyeballed. The page
 * exposes its scene as a function of time, so any question — where is the model on screen, how far
 * off centre is it, did the wheel touch the ground — becomes a number with a timestamp on it.
 *
 *   node tools/still-harness.mjs stills 4 8 12 16 --web ../voxel-plane/web
 *   node tools/still-harness.mjs probe 8 'window.K.silhouette(8)'
 *   node tools/still-harness.mjs final --fps 30 --seconds 40 --file out/preview.mp4
 *
 * Page contract (nothing else is required):
 *   /index.html?w=<W>&h=<H>
 *   window.K.load()                  -> Promise / value; anything with .duration is used as the length
 *   window.K.frame(t, opts)          -> data:image/jpeg;base64,...  (opts.hud, opts.quality optional)
 *   window.K.duration                -> seconds, if load() is not informative
 *
 * Deliberately dependent on nothing but puppeteer-core (optional) and one Chrome binary. Frames go
 * to ffmpeg over a pipe rather than to disk, so a two-minute render does not write 3 600 JPEGs.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};

const mode = argv[0];
const USAGE = `usage:
  still-harness.mjs stills <t...>  [--web DIR] [--out DIR] [--w N] [--h N]
  still-harness.mjs final          [--web DIR] [--out DIR] [--fps N] [--seconds S] [--file NAME]
  still-harness.mjs probe <t> <js> [--web DIR] [--w N] [--h N]
options:
  --web DIR      directory served at / (default ./web)
  --three DIR    optional: serve a three.js checkout at /three/
  --out DIR      where stills and video go (default ./out)
  --chrome PATH  Chrome/Chromium binary (else $CHROME_PATH, else a kit json, else common paths)`;

if (!["stills", "final", "probe"].includes(mode)) {
  console.error(USAGE);
  process.exit(2);
}

const WEB = path.resolve(opt("web", "web"));
const OUT = path.resolve(opt("out", "out"));
const THREE = opt("three", null) ? path.resolve(opt("three")) : null;
const W = Number(opt("w", 1920));
const H = Number(opt("h", 1080));
const PREVIEW = path.join(OUT, "preview");
// Repeatable --mount /prefix=dir: a page that needs a shared module (the measure adapter) rather
// than everything in one folder. The studio's captureHtml mounts one root as well, so keep it explicit.
const MOUNTS = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] !== "--mount" || !argv[i + 1]) continue;
  const at = argv[i + 1].indexOf("=");
  if (at < 1) continue;
  const prefix = argv[i + 1].slice(0, at);
  MOUNTS.push({ prefix: prefix.endsWith("/") ? prefix : prefix + "/", dir: path.resolve(argv[i + 1].slice(at + 1)) });
}

const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png", ".wasm": "application/wasm",
};

function serve() {
  const srv = http.createServer((req, rsp) => {
    const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file;
    const mount = MOUNTS.find(m => url.startsWith(m.prefix));
    if (mount) file = path.join(mount.dir, url.slice(mount.prefix.length));
    else if (THREE && url.startsWith("/three/")) file = path.join(THREE, url.slice(7));
    else if (url === "/" || url === "/index.html") file = path.join(WEB, "index.html");
    else file = path.join(WEB, url.replace(/^\/web\//, ""));
    // Refuse to escape the served roots: a page must not be able to read /etc through the harness.
    const roots = [WEB, THREE, ...MOUNTS.map(m => m.dir)].filter(Boolean);
    if (!roots.some(root => file === root || file.startsWith(root + path.sep))) {
      rsp.writeHead(403); rsp.end(); return;
    }
    fs.readFile(file, (err, data) => {
      if (err) { rsp.writeHead(404); rsp.end("not found " + url); return; }
      rsp.writeHead(200, { "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store" });
      rsp.end(data);
    });
  });
  return new Promise(res => srv.listen(0, "127.0.0.1", () => res(srv)));
}

/** Chrome: explicit flag, then env, then the kit manifests, then the usual install paths. */
function findChrome() {
  const explicit = opt("chrome", process.env.CHROME_PATH);
  const candidates = [
    explicit,
    "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable", "/snap/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  const home = process.env.HOME ?? "";
  for (const c of [home + "/.roblox-claude-kit.json", home + "/.config/still-harness.json"]) {
    try {
      const json = JSON.parse(fs.readFileSync(c, "utf8"));
      candidates.push(json.chrome);
    } catch { /* no manifest, keep going */ }
  }
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  throw new Error("no Chrome found: pass --chrome /path/to/chrome or set CHROME_PATH");
}

async function main() {
  let puppeteer;
  try {
    puppeteer = (await import("puppeteer-core")).default;
  } catch {
    throw new Error("puppeteer-core is not installed. `npm i -D puppeteer-core` in this repo, or run this from a directory that has it.");
  }

  const srv = await serve();
  const port = srv.address().port;
  const t0 = Date.now();

  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    args: [
      "--ignore-gpu-blocklist", "--enable-gpu-rasterization", "--use-gl=angle", "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader", "--enable-webgl", "--no-sandbox", "--disable-dev-shm-usage",
      "--hide-scrollbars", `--window-size=${W},${H}`,
    ],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
  page.on("console", m => { const text = m.text(); if (m.type() === "error" || text.startsWith("[K]")) console.log("page:", text); });
  page.on("pageerror", e => console.log("PAGE ERROR:", e.message));

  try {
    await page.goto(`http://127.0.0.1:${port}/index.html?w=${W}&h=${H}`, { waitUntil: "load" });

    // A page written for the studio exposes window.VENSTUDIO { init(props), renderFrame(frame) } and
    // nothing else. Adapt rather than make the page carry two contracts: frame(t) becomes
    // renderFrame(round(t * fps)), and the picture is whatever the page's own canvas holds.
    if (!(await page.evaluate(() => !!window.K))) {
      const propsPath = opt("props", null);
      const props = propsPath ? fs.readFileSync(path.resolve(propsPath), "utf8") : "{}";
      await page.evaluate(async (propsJson, fps) => {
        const V = window.VENSTUDIO;
        if (!V) throw new Error("page exposes neither window.K nor window.VENSTUDIO");
        const p = JSON.parse(propsJson);
        await V.init?.(p);
        window.K = {
          load() { return { duration: p.durationSec ?? V.duration ?? V.props?.durationSec ?? 0, contract: "VENSTUDIO" }; },
          frame(t) {
            V.renderFrame(Math.round(t * fps));
            const c = document.querySelector("canvas");
            if (!c) throw new Error("VENSTUDIO.renderFrame drew no canvas");
            return c.toDataURL("image/jpeg", 0.92);
          },
        };
      }, props, Number(opt("fps", 30)));
    }
    const info = await page.evaluate(() => window.K.load());
    const duration = Number(info?.duration ?? (await page.evaluate(() => window.K.duration)) ?? 0);
    console.log(`loaded ${duration}s  ${JSON.stringify(info)}`);
    console.log(`setup ${((Date.now() - t0) / 1000).toFixed(1)} s`);

    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(PREVIEW, { recursive: true });

    if (mode === "stills") {
      // Walk the arguments rather than filter them: --w 960 --h 540 used to be read as two timestamps.
      const times = [];
      for (let i = 1; i < argv.length; i++) {
        if (argv[i].startsWith("--")) { i++; continue; }
        const n = Number(argv[i]);
        if (!Number.isNaN(n)) times.push(n);
      }
      for (const t of times) {
        const dataUrl = await page.evaluate(tt => window.K.frame(tt, { hud: true, quality: 0.92 }), t);
        const file = path.join(PREVIEW, `still_${t.toFixed(2)}.jpg`);
        fs.writeFileSync(file, Buffer.from(dataUrl.split(",")[1], "base64"));
        console.log("wrote", file);
      }
    } else if (mode === "probe") {
      // The timestamp positions the scene; the expression is then evaluated in the same live page,
      // so anything the page can see (camera, projected boxes, pixel readback) is fair game.
      const t = Number(argv[1]);
      const expr = argv[2];
      if (!Number.isFinite(t) || !expr) throw new Error("probe needs <t> <expr>");
      await page.evaluate(tt => window.K.frame(tt, { hud: false }), t);
      const value = await page.evaluate(async code => {
        const r = await eval(code);                                   // eslint-disable-line no-eval
        return typeof r === "object" && r !== null ? JSON.parse(JSON.stringify(r)) : r;
      }, expr);
      console.log(JSON.stringify(value, null, 1));
    } else {
      const fps = Number(opt("fps", 30));
      const seconds = Math.min(Number(opt("seconds", duration)), duration || Number(opt("seconds", 0)));
      const frames = Math.ceil(seconds * fps);
      if (!frames) throw new Error("nothing to render: the page reported no duration, pass --seconds");
      const file = path.join(OUT, opt("file", "video_only.mp4"));
      // Write under a .part name and rename only after ffmpeg exits 0. A render that is 12 minutes
      // long is long enough for something to read the final name while the file is still growing;
      // the portal states the same rule for its jobs ("render to a temporary name, then rename").
      const part = file + ".part";
      fs.rmSync(part, { force: true });
      // -f mp4 is required: the ".part" suffix gives ffmpeg nothing to infer a muxer from, and
      // without it the whole render fails at open time with a bare "Invalid argument".
      // Frames go straight into the encoder's stdin: no intermediate JPEG directory to clean up.
      const ff = spawn("ffmpeg", [
        "-y", "-v", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-",
        "-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p", "-f", "mp4", part,
      ], { stdio: ["pipe", "inherit", "inherit"] });
      const tR = Date.now();
      try {
        for (let i = 0; i < frames; i++) {
          const dataUrl = await page.evaluate((t, q) => window.K.frame(t, { hud: true, quality: q }), i / fps, 0.92);
          if (!ff.stdin.write(Buffer.from(dataUrl.split(",")[1], "base64"))) {
            await new Promise(r => ff.stdin.once("drain", r));
          }
          if (i % 30 === 0) {
            const ms = 1000 * (Date.now() - tR) / (i + 1);
            process.stdout.write(`\rframe ${i}/${frames}  ${((Date.now() - tR) / 1000).toFixed(0)} s  (${ms.toFixed(0)} ms/frame)`);
          }
        }
        ff.stdin.end();
      } catch (e) {
        // A page error half way through must not leave a .part that looks like work in progress.
        ff.kill("SIGKILL");
        fs.rmSync(part, { force: true });
        throw e;
      }
      const code = await new Promise(r => ff.on("close", r));
      if (code !== 0) {
        fs.rmSync(part, { force: true });
        throw new Error(`ffmpeg exited ${code}; ${path.basename(part)} removed, ${path.basename(file)} untouched`);
      }
      fs.renameSync(part, file);
      console.log(`\nwrote ${file}  ${frames} frames in ${((Date.now() - tR) / 1000).toFixed(1)} s`);
    }
  } finally {
    await browser.close();
    srv.close();
  }
}

main().catch(e => { console.error(e.message ?? e); process.exit(1); });