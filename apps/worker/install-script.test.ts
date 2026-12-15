import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * The installer's privilege hand-off, exercised without root: id, useradd, getent, chown and runuser are stubbed, and the
 * portal serves a marker script. What is asserted is the hand-off itself — the account is created, the worker directory
 * is given to it, and the rest of the install runs as that account with the same flags. That hand-off is the reason a
 * worker reports env:* capabilities at all: environments refuse to install as root.
 */

const SCRIPT = readFileSync(path.join(import.meta.dirname, "install.sh"), "utf8");
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function sandbox(opts: { noUser?: boolean; owner?: string; noChown?: boolean; libs?: boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "vs-install-"));
  dirs.push(root);
  const stubs = path.join(root, "stubs");
  const asUser = path.join(root, "stubs-as-user");
  mkdirSync(stubs, { recursive: true });
  mkdirSync(asUser, { recursive: true });
  const actions = path.join(root, "actions.log");
  writeFileSync(actions, "");

  const stub = (dir: string, name: string, body: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, "#!/bin/sh\n" + body);
    chmodSync(file, 0o755);
  };
  // stubs/: this process is root. -u vstest: the account exists.
  // -u with no argument: this process is root. -u vstest: exists unless STUB_NO_USER is set, so the install creates it.
  stub(stubs, "id", 'if [ "$1" = "-u" ]; then\n  if [ -n "${2:-}" ]; then [ -n "${STUB_NO_USER:-}" ] && exit 1; exit 0; fi\n  echo 0; exit 0\nfi\necho root\n');
  stub(stubs, "getent", 'echo "vstest:x:4242:4242::${VSHOME}:/bin/bash"\n');
  stub(stubs, "useradd", 'echo "useradd $*" >> "$ACTIONS"\n');
  // The ownership check (0.23.1) chowns a scratch file and reads its uid back: it works unless STUB_NO_CHOWN is set
  // (an overlay home, where chown says "Operation not permitted").
  stub(
    stubs,
    "chown",
    'case "$*" in *venstudio-chown-probe*) echo "chown-probe" >> "$ACTIONS"; [ -n "${STUB_NO_CHOWN:-}" ] && { echo "chown: Operation not permitted" >&2; exit 1; }; exit 0 ;; esac\necho "chown $*" >> "$ACTIONS"\n',
  );
  stub(stubs, "npx", 'echo "npx $*" >> "$ACTIONS"\nexit 0\n');
  stub(
    stubs,
    "stat",
    'if [ "$1" = "-c" ] && [ "$2" = "%U" ]; then echo "${STUB_OWNER:-root}"; exit 0; fi\n' +
      'if [ "$1" = "-c" ] && [ "$2" = "%u" ]; then case "$3" in *venstudio-chown-probe*) [ -n "${STUB_NO_CHOWN:-}" ] && echo 0 || echo 65534; exit 0 ;; esac; fi\n' +
      'exec /usr/bin/stat "$@"\n',
  );
  // Not every test machine has hostname(1) (the installer's default --name).
  stub(stubs, "hostname", "echo vs-test-host\n");
  // The Chromium library probe reads ldconfig's cache. STUB_LIBS_PRESENT=1 lists every soname the check looks for.
  const CHROMIUM_LIBS = [
    "libnss3.so", "libatk-1.0.so.0", "libatk-bridge-2.0.so.0", "libcups.so.2", "libdrm.so.2", "libgbm.so.1",
    "libasound.so.2", "libpangocairo-1.0.so.0", "libxkbcommon.so.0", "libxcomposite.so.1", "libxdamage.so.1",
    "libxfixes.so.3", "libxrandr.so.2", "libpango-1.0.so.0", "libcairo.so.2", "libatspi.so.0",
  ];
  stub(stubs, "ldconfig", `echo "ldconfig cache"\n[ -n "\${STUB_LIBS_PRESENT:-}" ] && printf '%s\\n' ${CHROMIUM_LIBS.join(" ")}\nexit 0\n`);
  // The hand-off itself: log it, then run the command with a PATH whose id reports an ordinary account, so a script that
  // hands off again would loop here instead of passing silently.
  stub(
    stubs,
    "runuser",
    'echo "runuser $*" >> "$ACTIONS"\n[ "$1" = "-u" ] || exit 9\nshift 2\n[ "${1:-}" = "--" ] && shift\nexec env PATH="$NONROOT:$PATH" "$@"\n',
  );
  stub(asUser, "id", 'if [ "$1" = "-u" ]; then echo 1000; exit 0; fi\necho vstest\n');
  stub(asUser, "getent", 'echo "vstest:x:4242:4242::${VSHOME}:/bin/bash"\n');

  const marker = path.join(root, "marker.sh");
  writeFileSync(marker, '#!/bin/bash\nprintf "MARKER %s\\n" "$*"\nprintf "MARKER service-user=%s\\n" "${VENSTUDIO_SERVICE_USER:-unset}"\nprintf "MARKER home=%s\\n" "$HOME"\n');
  const server = createServer((req, res) => {
    if (req.url !== "/install/install.sh") {
      res.writeHead(404).end();
      return;
    }
    const body = readFileSync(marker);
    res.writeHead(200, { "content-type": "text/plain", "content-length": String(body.length) }).end(body);
  });

  const home = path.join(root, "vshome");
  const env = {
    ...process.env,
    PATH: `${stubs}:${process.env.PATH ?? ""}`,
    ACTIONS: actions,
    NONROOT: asUser,
    VSHOME: home,
    ...(opts.noUser ? { STUB_NO_USER: "1" } : {}),
    ...(opts.owner ? { STUB_OWNER: opts.owner } : {}),
    ...(opts.noChown ? { STUB_NO_CHOWN: "1" } : {}),
    ...(opts.libs ? { STUB_LIBS_PRESENT: "1" } : {}),
  };
  return {
    root,
    stubs,
    actions,
    nonroot: asUser,
    env,
    home,
    async install(args: string[]) {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as AddressInfo;
      try {
        const r = await exec(
          "bash",
          [path.join(root, "install.sh"), "--portal", `http://127.0.0.1:${port}`, "--home", home, ...args],
          { env, encoding: "utf8" },
        );
        return { stdout: r.stdout, stderr: r.stderr, actions: readFileSync(actions, "utf8") };
      } finally {
        server.close();
      }
    },
    /** Like install, but resolves with the exit code instead of rejecting on a non-zero one. */
    async installStatus(args: string[]) {
      try {
        return { code: 0, ...(await this.install(args)) };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "", actions: readFileSync(actions, "utf8") };
      }
    },
  };
}

test("started as root: creates the account, hands over the worker directory and continues as it", async () => {
  const box = sandbox({ noUser: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  const r = await box.install(["--user", "vstest", "--with-remotion", "--mode", "tick", "--code", "C1", "--name", "T1"]);
  assert.match(r.stdout, /continuing as vstest/);
  assert.match(r.stdout, /chromium system libraries: installed/);
  // the account, then both the worker directory and the fetched copy of the script
  assert.match(r.actions, /useradd -m -s \/bin\/bash vstest/);
  assert.ok(r.actions.indexOf("chown-probe") >= 0 && r.actions.indexOf("chown-probe") < r.actions.indexOf("useradd"), "ownership is checked before the account is made");
  assert.match(r.actions, new RegExp(`chown -R vstest: ${box.home}`));
  // the fetched copy of the script is handed over too, so the account can run it
  assert.equal((r.actions.match(/chown -R vstest:/g) ?? []).length, 2, r.actions);
  // the rest of the install ran as the account, with every flag carried over
  assert.match(r.actions, /runuser -u vstest -- env HOME=.* VENSTUDIO_SERVICE_USER=vstest bash .*install\.sh /);
  assert.match(r.stdout, /MARKER .*--with-remotion/);
  assert.match(r.stdout, /MARKER .*--code C1/);
  assert.match(r.stdout, /MARKER .*--mode tick/);
  assert.match(r.stdout, /MARKER service-user=vstest/);
  assert.match(r.stdout, new RegExp(`MARKER home=${box.home}`));
});

test("started as root on an existing directory: keeps the account that already owns it", async () => {
  const box = sandbox({ owner: "hatch" });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  mkdirSync(box.home, { recursive: true });
  const r = await box.install(["--with-remotion", "--mode", "hold", "--code", "C2"]);
  assert.match(r.stdout, /continuing as hatch/);
  assert.doesNotMatch(r.actions, /useradd/, "an existing install must not get a second account");
  assert.match(r.actions, /chown -R hatch: /);
  assert.match(r.actions, /runuser -u hatch -- env HOME=/);
  assert.match(r.stdout, /MARKER service-user=hatch/);
});

test("--no-provision reaches the worker through the generated run.sh", () => {
  assert.match(SCRIPT, /--no-provision\) NO_PROVISION=1/);
  // The generated value is the default, so a caller that says VENSTUDIO_NO_PROVISION=1 for one run keeps it.
  assert.match(SCRIPT, /export VENSTUDIO_NO_PROVISION="\\\$\{VENSTUDIO_NO_PROVISION:-\$NO_PROVISION\}"/);
  assert.match(SCRIPT, /\[ "\$NO_PROVISION" = 1 \] && _args\+=\(--no-provision\)/, "a root hand-off keeps the flag");
});

test("the generated run.sh hands a root start off to the service account", () => {
  const box = sandbox();
  const start = SCRIPT.indexOf('cat > "$HOME_DIR/run.sh" <<EOF\n') + 'cat > "$HOME_DIR/run.sh" <<EOF\n'.length;
  const end = SCRIPT.indexOf("\nEOF\n", start);
  assert.ok(start > 0 && end > start, "run.sh heredoc not found");
  const body = SCRIPT.slice(start, end)
    .replaceAll("$HOME_DIR", box.home)
    .replaceAll("$NODE_BIN", path.join(box.home, "bin", "node"))
    .replaceAll("$FFMPEG_BIN", path.join(box.home, "bin", "ffmpeg"))
    .replaceAll("$MODE", "hold")
    .replaceAll("$SERVICE_USER", "vstest")
    .replaceAll("${NO_PROVISION}", "0")
    .replaceAll("$NO_PROVISION", "0")
    .replaceAll("\\$", "$");

  mkdirSync(path.join(box.home, "logs"), { recursive: true });
  mkdirSync(path.join(box.home, "bin"), { recursive: true });
  writeFileSync(path.join(box.home, "bin", "node"), '#!/bin/sh\necho NODE-RAN "$@"\n');
  chmodSync(path.join(box.home, "bin", "node"), 0o755);
  const runsh = path.join(box.home, "run.sh");
  writeFileSync(runsh, body);

  assert.equal(spawnSync("bash", ["-n", runsh], { encoding: "utf8" }).status, 0, "generated run.sh must parse");
  const r = spawnSync("bash", [runsh, "hold"], { env: box.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const actions = readFileSync(box.actions, "utf8");
  assert.match(actions, /runuser -u vstest -- env HOME=/);
  assert.match(actions, new RegExp(`bash ${box.home}/run\\.sh hold`));
  // the hand-off happened once, and the worker then ran as the account (run.sh sends its output to the log)
  assert.equal((actions.match(/runuser -u/g) ?? []).length, 1, actions);
  assert.match(readFileSync(path.join(box.home, "logs", "worker.log"), "utf8"), /NODE-RAN .*venstudio-worker\.ts hold/);
});
test("started as root where ownership cannot change (overlay home): stops before the account, apt or chown", async () => {
  const box = sandbox({ noUser: true, noChown: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  mkdirSync(box.home, { recursive: true });
  const r = await box.installStatus(["--user", "vstest", "--with-remotion", "--mode", "hold", "--code", "C3"]);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /this filesystem does not allow handing the worker directory to another account \(overlay home\)/);
  assert.match(r.stderr, /Nothing was changed on this machine/);
  assert.match(r.stderr, /--stay-root \(root-worker mode: no account and no chown; enrollment and config are kept/);
  assert.match(r.actions, /chown-probe/);
  for (const never of [/useradd/, /chown -R/, /runuser/, /npx/]) assert.doesNotMatch(r.actions, never, r.actions);
  assert.deepEqual(readdirSync(box.home), [], "the scratch file is removed");
});

test("an enrolled install with the update key pinned says self-update is its update path", async () => {
  const box = sandbox({ noChown: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  mkdirSync(box.home, { recursive: true });
  const config = JSON.stringify({ portalUrl: "http://x", token: "t", workerId: "w", name: "Muse_01", updateKey: "k" });
  writeFileSync(path.join(box.home, "config.json"), config);
  const r = await box.installStatus(["--mode", "hold"]);
  assert.match(r.stdout, /enrolled and has the update key pinned: signed self-update is its update path .*manual reinstall is not needed/);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /already enrolled with the update key pinned: keep the existing install\. Self-update keeps working; no reinstall is needed\./);
  assert.equal(readFileSync(path.join(box.home, "config.json"), "utf8"), config, "config.json is untouched");
});

test("a root-worker run.sh (--stay-root) runs the worker as root without a hand-off", () => {
  const box = sandbox();
  const start = SCRIPT.indexOf('cat > "$HOME_DIR/run.sh" <<EOF\n') + 'cat > "$HOME_DIR/run.sh" <<EOF\n'.length;
  const end = SCRIPT.indexOf("\nEOF\n", start);
  const body = SCRIPT.slice(start, end)
    .replaceAll("$HOME_DIR", box.home)
    .replaceAll("$NODE_BIN", path.join(box.home, "bin", "node"))
    .replaceAll("$FFMPEG_BIN", path.join(box.home, "bin", "ffmpeg"))
    .replaceAll("$MODE", "hold")
    .replaceAll("$SERVICE_USER", "root")
    .replaceAll("${NO_PROVISION}", "0")
    .replaceAll("$NO_PROVISION", "0")
    .replaceAll("\\$", "$");
  mkdirSync(path.join(box.home, "logs"), { recursive: true });
  mkdirSync(path.join(box.home, "bin"), { recursive: true });
  writeFileSync(path.join(box.home, "bin", "node"), '#!/bin/sh\necho NODE-RAN "$@"\n');
  chmodSync(path.join(box.home, "bin", "node"), 0o755);
  const runsh = path.join(box.home, "run.sh");
  writeFileSync(runsh, body);
  const env: NodeJS.ProcessEnv = { ...box.env };
  delete env.VENSTUDIO_SERVICE_USER;
  const r = spawnSync("bash", [runsh, "hold"], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(readFileSync(box.actions, "utf8"), /runuser/, "no hand-off to root itself (it would loop)");
  const log = readFileSync(path.join(box.home, "logs", "worker.log"), "utf8");
  assert.match(log, /NODE-RAN .*venstudio-worker\.ts hold/);
  assert.doesNotMatch(log, /no service account/);
});

test("--check reports and exits without touching the machine", async () => {
  const box = sandbox();
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  const r = await box.installStatus(["--check", "--with-remotion", "--mode", "hold"]);
  assert.equal(r.code, 1, "without the Chromium libraries the check asks for one root step");
  assert.match(r.stdout, /VenStudio worker check \(nothing on this machine is changed\)/);
  assert.match(r.stdout, /chromium libs: +missing/);
  assert.match(r.stdout, /verdict: +root needed .*--system-deps-only/);
  assert.match(r.stdout, /enrollment: +not enrolled/);
  // A check changes nothing: no account, no ownership, no package manager, no worker.
  for (const never of [/useradd/, /chown/, /runuser/, /npx/, /MARKER/]) assert.doesNotMatch(r.actions, never, r.actions);
});

test("--check says the install needs no root when the libraries are already there", async () => {
  const box = sandbox({ libs: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  const r = await box.installStatus(["--check", "--with-remotion"]);
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /chromium libs: +present/);
  assert.match(r.stdout, /verdict: +ready without root/);
  assert.doesNotMatch(r.actions, /useradd|chown|runuser|npx/);
});

test("--system-deps-only installs the libraries and nothing else", async () => {
  const box = sandbox();
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  const r = await box.installStatus(["--system-deps-only"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /system libraries are in place/);
  assert.match(r.actions, /npx .*install-deps chromium/);
  // The narrow privileged step: no account, no ownership change, no hand-off, no install.
  for (const never of [/useradd/, /chown -R/, /runuser/, /MARKER/]) assert.doesNotMatch(r.actions, never, r.actions);
});

test("--chromium pins the browser in run.sh, and every hand-off keeps the pin", () => {
  assert.match(SCRIPT, /--chromium\) CHROMIUM="\$\{2:-\}"/);
  // The generated value is the default, so a caller that exports VENSTUDIO_CHROMIUM_PATH for one run keeps it.
  assert.match(SCRIPT, /export VENSTUDIO_CHROMIUM_PATH="\\\$\{VENSTUDIO_CHROMIUM_PATH:-\\\$\{CHROMIUM_PATH:-\}\}"/);
  assert.match(SCRIPT, /\[ -n "\$CHROMIUM_PATH" \] && _args\+=\(--chromium "\$CHROMIUM_PATH"\)/, "a root hand-off keeps the pin");
});

test("a pinned browser is still exported by the generated run.sh", () => {
  const box = sandbox();
  const chrome = path.join(box.root, "chrome-131");
  writeFileSync(chrome, "#!/bin/sh\necho 'Chrome 131'\n");
  chmodSync(chrome, 0o755);
  const start = SCRIPT.indexOf('cat > "$HOME_DIR/run.sh" <<EOF\n') + 'cat > "$HOME_DIR/run.sh" <<EOF\n'.length;
  const end = SCRIPT.indexOf("\nEOF\n", start);
  const body = SCRIPT.slice(start, end)
    .replaceAll("$HOME_DIR", box.home)
    .replaceAll("$NODE_BIN", path.join(box.home, "bin", "node"))
    .replaceAll("$FFMPEG_BIN", path.join(box.home, "bin", "ffmpeg"))
    .replaceAll("$MODE", "hold")
    .replaceAll("$SERVICE_USER", "root")
    .replaceAll("${NO_PROVISION}", "0")
    .replaceAll("$NO_PROVISION", "0")
    .replaceAll("$CHROMIUM_PATH", chrome)
    .replaceAll("\\${CHROMIUM_PATH:-}", chrome)
    .replaceAll("\\$", "$");
  mkdirSync(path.join(box.home, "logs"), { recursive: true });
  mkdirSync(path.join(box.home, "bin"), { recursive: true });
  // The worker sees it: this is the whole point of the pin, so assert it at the far end of run.sh.
  writeFileSync(path.join(box.home, "bin", "node"), '#!/bin/sh\necho "NODE-RAN chrome=$VENSTUDIO_CHROMIUM_PATH"\n');
  chmodSync(path.join(box.home, "bin", "node"), 0o755);
  const runsh = path.join(box.home, "run.sh");
  writeFileSync(runsh, body);

  assert.equal(spawnSync("bash", ["-n", runsh], { encoding: "utf8" }).status, 0, "generated run.sh must parse");
  const env = { ...box.env } as NodeJS.ProcessEnv;
  delete env.VENSTUDIO_SERVICE_USER;
  const r = spawnSync("bash", [runsh, "status"], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(path.join(box.home, "logs", "worker.log"), "utf8"), new RegExp(`NODE-RAN chrome=${chrome}`));
});

test("--chromium refuses a path that is not there, and one that cannot be run", async () => {
  const box = sandbox({ libs: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  const missing = await box.installStatus(["--check", "--chromium", path.join(box.root, "nope")]);
  assert.equal(missing.code, 2, "a bad pin must fail before anything is created");
  assert.match(missing.stderr, /--chromium: no such file/);

  const plain = path.join(box.root, "not-executable");
  writeFileSync(plain, "x");
  const r = await box.installStatus(["--check", "--chromium", plain]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--chromium: not executable/);
  assert.doesNotMatch(r.actions, /useradd|chown|runuser|npx/, "a rejected pin changes nothing");
});

test("--check names the browser the render path will run", async () => {
  const box = sandbox({ libs: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  const own = await box.installStatus(["--check"]);
  assert.match(own.stdout, /browser: +the renderer's own \(pass --chromium PATH/);

  const chrome = path.join(box.root, "chrome-131");
  writeFileSync(chrome, "#!/bin/sh\necho 'Chrome 131'\n");
  chmodSync(chrome, 0o755);
  const pinned = await box.installStatus(["--check", "--chromium", chrome]);
  assert.equal(pinned.code, 0, pinned.stdout);
  assert.match(pinned.stdout, /browser: +pinned to .*chrome-131 \(survives a reinstall/);
});

test("the installer fetches the browser the portal names, and pins it only once it runs", () => {
  const box = sandbox();
  const start = SCRIPT.indexOf("# --- the browser the render path runs");
  const marker = "\nensure_browser\n";
  const end = SCRIPT.indexOf(marker, start) + marker.length;
  assert.ok(start > 0 && end > start, "the browser step must be findable in install.sh");
  const block = SCRIPT.slice(start, end);

  const home = path.join(box.root, "bhome");
  const bin = path.join(box.root, "bbin");
  mkdirSync(path.join(home, "browser"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  // curl -o FILE URL: record the URL, write a placeholder archive.
  const curlLog = path.join(box.root, "curl.log");
  writeFileSync(
    path.join(bin, "curl"),
    `#!/bin/sh\nfor a in "$@"; do case "$a" in http*) echo "$a" >> ${curlLog} ;; esac; done\nprintf 'PK' > "$3"\nexit 0\n`,
  );
  // unzip lays down what the archive would contain: a binary that reports the version.
  writeFileSync(
    path.join(bin, "unzip"),
    `#!/bin/sh\nD="$4"\nmkdir -p "$D/chrome-headless-shell-linux64"\nprintf '#!/bin/sh\\necho "Chromium 131.0.6778.264"\\n' > "$D/chrome-headless-shell-linux64/chrome-headless-shell"\nchmod +x "$D/chrome-headless-shell-linux64/chrome-headless-shell"\n`,
  );
  // The box this test runs on need not be x86_64; Chrome for Testing publishes linux64 only, and the guard that says so
  // is exercised again at the end.
  const uname = path.join(bin, "uname");
  writeFileSync(uname, '#!/bin/sh\n[ "$1" = "-m" ] && { echo x86_64; exit 0; }\necho Linux\n');
  chmodSync(path.join(bin, "curl"), 0o755);
  chmodSync(path.join(bin, "unzip"), 0o755);
  chmodSync(uname, 0o755);

  const file = path.join(box.root, "browser-step.sh");
  writeFileSync(
    file,
    [
      "set -euo pipefail",
      `HOME_DIR=${JSON.stringify(home)}`,
      'CHROMIUM_PATH=""',
      "BROWSER_VERSION=131.0.6778.264",
      "NO_PROVISION=0",
      "say() { printf '[venstudio] %s\\n' \"$*\"; }",
      block,
      'printf "PINNED=%s\\n" "$CHROMIUM_PATH"',
    ].join("\n"),
  );
  const step = () => spawnSync("bash", [file], { encoding: "utf8", env: { ...box.env, PATH: `${bin}:/usr/bin:/bin` } });

  const first = step();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /installing Chrome for Testing 131\.0\.6778\.264/);
  assert.match(
    first.stdout,
    new RegExp(`PINNED=${home}/browser/131\\.0\\.6778\\.264/chrome-headless-shell-linux64/chrome-headless-shell`),
    "the install must pin what it installed, or the worker keeps rendering with the renderer's browser",
  );
  assert.match(readFileSync(curlLog, "utf8"), /chrome-for-testing-public\/131\.0\.6778\.264\/linux64\/chrome-headless-shell-linux64\.zip/);

  // Second time round it is here and it runs, so nothing is fetched again.
  rmSync(curlLog, { force: true });
  const second = step();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already here/);
  assert.equal(existsSync(curlLog), false, "a browser that is already here must not be downloaded again");

  // And on a machine Chrome for Testing has no build for, it says so instead of downloading something that cannot run.
  // The guard only matters when a download would be needed, so clear what is here first.
  rmSync(path.join(home, "browser"), { recursive: true, force: true });
  writeFileSync(uname, '#!/bin/sh\necho aarch64\n');
  chmodSync(uname, 0o755);
  const arm = step();
  assert.equal(arm.status, 0, arm.stderr);
  assert.match(arm.stdout, /no build for aarch64/);
});

test("an unsubstituted browser placeholder means no browser is fetched", () => {
  const box = sandbox();
  const start = SCRIPT.indexOf("# --- the browser the render path runs");
  const marker = "\nensure_browser\n";
  const block = SCRIPT.slice(start, SCRIPT.indexOf(marker, start) + marker.length);
  const home = path.join(box.root, "bhome");
  const bin = path.join(box.root, "bbin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const curlLog = path.join(box.root, "curl.log");
  writeFileSync(path.join(bin, "curl"), `#!/bin/sh\necho "$@" >> ${curlLog}\nprintf 'PK' > "$3"\nexit 0\n`);
  chmodSync(path.join(bin, "curl"), 0o755);

  const file = path.join(box.root, "browser-step.sh");
  writeFileSync(
    file,
    [
      "set -euo pipefail",
      `HOME_DIR=${JSON.stringify(home)}`,
      'CHROMIUM_PATH=""',
      'BROWSER_VERSION="{{BROWSER_VERSION}}"',
      "NO_PROVISION=0",
      "say() { printf '[venstudio] %s\\n' \"$*\"; }",
      // The install body is reached through the same case that drops the placeholder in the real script.
      'case "$BROWSER_VERSION" in *"{{"*) BROWSER_VERSION="" ;; esac',
      block,
      'printf "PINNED=%s\\n" "$CHROMIUM_PATH"',
    ].join("\n"),
  );
  const r = spawnSync("bash", [file], { encoding: "utf8", env: { ...box.env, PATH: `${bin}:/usr/bin:/bin` } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "PINNED=", "no browser is pinned when nobody named one");
  assert.equal(existsSync(curlLog), false, "a literal placeholder must never reach curl");
});
