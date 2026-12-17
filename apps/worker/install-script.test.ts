import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
/**
 * The four sonames a GPU-less VM is typically missing, and so the four the library step has to fetch. Chosen because
 * they are the ones no browser build ships: they belong to the machine.
 */
const MISSING_LIBS = "libxcomposite.so.1 libxdamage.so.1 libxfixes.so.3 libxrandr.so.2";

/** The sonames the installer's library check looks for (inside install.sh they live in one table with their packages). */
const CHROMIUM_LIBS = [
  "libnss3.so", "libatk-1.0.so.0", "libatk-bridge-2.0.so.0", "libcups.so.2", "libdrm.so.2", "libgbm.so.1",
  "libasound.so.2", "libpangocairo-1.0.so.0", "libxkbcommon.so.0", "libxcomposite.so.1", "libxdamage.so.1",
  "libxfixes.so.3", "libxrandr.so.2", "libpango-1.0.so.0", "libcairo.so.2", "libatspi.so.0",
];
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function sandbox(opts: { noUser?: boolean; owner?: string; noChown?: boolean; libs?: boolean; libsMissing?: string } = {}) {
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
  // The Chromium library probe reads ldconfig's cache. STUB_LIBS_PRESENT=1 lists every soname the check looks for,
  // STUB_LIBS_MISSING names the ones to leave out.
  stub(
    stubs,
    "ldconfig",
    `echo "ldconfig cache"\n` +
      `if [ -n "\${STUB_LIBS_PRESENT:-}" ]; then printf '%s\\n' ${CHROMIUM_LIBS.join(" ")}\n` +
      `elif [ -n "\${STUB_LIBS_MISSING:-}" ]; then for l in ${CHROMIUM_LIBS.join(" ")}; do case " \$STUB_LIBS_MISSING " in *" \$l "*) ;; *) echo "\$l" ;; esac; done\nfi\nexit 0\n`,
  );
  // The no-root library route: apt-get download writes a .deb into the cwd, dpkg-deb -x unpacks it. Nothing is fetched
  // unless STUB_APT_OK is set, so no test reaches the network by accident, and STUB_APT_FAIL stands for a machine with
  // no package index it can read.
  stub(
    stubs,
    "apt-get",
    // Options may come before the subcommand (the installer passes -qq), so find the subcommand rather than assuming $1.
    'sub=""; pkg=""\nfor a in "$@"; do case "$a" in -*) continue ;; *) if [ -z "$sub" ]; then sub="$a"; else pkg="$a"; fi ;; esac; done\n[ "$sub" = "download" ] || exit 0\necho "apt-get download $pkg" >> "$ACTIONS"\n[ -n "${STUB_APT_FAIL:-}" ] && exit 1\n[ -n "${STUB_APT_OK:-}" ] || exit 1\n: > "${pkg}_1_amd64.deb"\nexit 0\n',
  );
  stub(
    stubs,
    "dpkg-deb",
    'if [ "$1" = "-x" ]; then\n  p="$(basename "$2")"; p="${p%%_*}"\n  mkdir -p "$3/usr/lib/x86_64-linux-gnu"\n  for pair in ${STUB_DEB_MAP:-}; do case "$pair" in "$p="*) : > "$3/usr/lib/x86_64-linux-gnu/${pair#*=}" ;; esac; done\n  echo "dpkg-deb -x $p" >> "$ACTIONS"\n  exit 0\nfi\nexit 1\n',
  );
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
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${stubs}:${process.env.PATH ?? ""}`,
    ACTIONS: actions,
    NONROOT: asUser,
    VSHOME: home,
    ...(opts.noUser ? { STUB_NO_USER: "1" } : {}),
    ...(opts.owner ? { STUB_OWNER: opts.owner } : {}),
    ...(opts.noChown ? { STUB_NO_CHOWN: "1" } : {}),
    ...(opts.libs ? { STUB_LIBS_PRESENT: "1" } : {}),
    ...(opts.libsMissing ? { STUB_LIBS_MISSING: opts.libsMissing } : {}),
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
  // The pairing code crosses the account boundary as a file, never as an argument every process can read.
  assert.doesNotMatch(r.actions + r.stdout, /--code C1/, "a code in argv is readable by any process on the machine");
  const handed = r.stdout.match(/--code-file (\S+)/)?.[1];
  assert.ok(handed, "the re-exec gets --code-file");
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
    .replaceAll("$LIBS_EXPORT", "")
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
    .replaceAll("$LIBS_EXPORT", "")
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
  assert.equal(r.code, 0, "missing libraries do not make root necessary: the install can unpack them as this user");
  assert.match(r.stdout, /VenStudio worker check \(nothing on this machine is changed\)/);
  assert.match(r.stdout, /chromium libs: +missing \(.*\); unpacked into .*\/libs on the next install, no root/);
  assert.match(r.stdout, /verdict: +ready without root: .*no sudo; it unpacks the Chromium/);
  assert.match(r.stdout, /enrollment: +not enrolled/);
  // A check changes nothing: no account, no ownership, no package manager, no worker.
  for (const never of [/useradd/, /chown/, /runuser/, /npx/, /MARKER/]) assert.doesNotMatch(r.actions, never, r.actions);
});

test("--check asks for the root step only where unpacking them as this user is ruled out", async () => {
  const box = sandbox({ libsMissing: MISSING_LIBS });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  const r = await box.installStatus(["--check", "--with-remotion", "--no-user-libs"]);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /chromium libs: +missing \(libxcomposite\.so\.1/);
  assert.match(r.stdout, /verdict: +root needed for the Chromium libraries only: sudo bash install\.sh --system-deps-only/);
  assert.doesNotMatch(r.actions, /apt-get|dpkg-deb/, "a check installs nothing, whichever route it names");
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
    .replaceAll("$LIBS_EXPORT", "")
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
  // The browser step ends where ensure_chromium_libs is called, so what is sliced here is the browser and nothing else.
  const end = SCRIPT.indexOf("\nensure_chromium_libs\n", start);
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
    `#!/bin/sh\nD="$4"\nmkdir -p "$D/chrome-headless-shell-linux64"\nprintf '#!/bin/sh\\necho "Chromium 131.0.6778.99"\\n' > "$D/chrome-headless-shell-linux64/chrome-headless-shell"\nchmod +x "$D/chrome-headless-shell-linux64/chrome-headless-shell"\n`,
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
      "BROWSER_VERSION=131.0.6778.99",
      "NO_PROVISION=0",
      "say() { printf '[venstudio] %s\\n' \"$*\"; }",
      block,
      "ensure_browser",
      'printf "PINNED=%s\\n" "$CHROMIUM_PATH"',
    ].join("\n"),
  );
  const step = () => spawnSync("bash", [file], { encoding: "utf8", env: { ...box.env, PATH: `${bin}:/usr/bin:/bin` } });

  const first = step();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /installing Chrome for Testing 131\.0\.6778\.99/);
  assert.match(
    first.stdout,
    new RegExp(`PINNED=${home}/browser/131\\.0\\.6778\\.99/chrome-headless-shell-linux64/chrome-headless-shell`),
    "the install must pin what it installed, or the worker keeps rendering with the renderer's browser",
  );
  assert.match(readFileSync(curlLog, "utf8"), /chrome-for-testing-public\/131\.0\.6778\.99\/linux64\/chrome-headless-shell-linux64\.zip/);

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
  const block = SCRIPT.slice(start, SCRIPT.indexOf("\nensure_chromium_libs\n", start));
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
      "ensure_browser",
      'printf "PINNED=%s\\n" "$CHROMIUM_PATH"',
    ].join("\n"),
  );
  const r = spawnSync("bash", [file], { encoding: "utf8", env: { ...box.env, PATH: `${bin}:/usr/bin:/bin` } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "PINNED=", "no browser is pinned when nobody named one");
  assert.equal(existsSync(curlLog), false, "a literal placeholder must never reach curl");
});

/** Runs just the library step from install.sh, in a sandbox standing for a machine missing MISSING_LIBS. */
function libsStepHarness(noUserLibs = false) {
  const box = sandbox({ libsMissing: MISSING_LIBS });
  const startA = SCRIPT.indexOf("# --- what this machine already has");
  const endA = SCRIPT.indexOf("\n# System libraries headless Chromium needs belong to the machine");
  const startB = SCRIPT.indexOf("# --- the libraries headless Chromium loads, without root");
  const marker = "\nensure_chromium_libs\n";
  const endB = SCRIPT.indexOf(marker, startB) + marker.length;
  assert.ok(startA > 0 && endA > startA && startB > 0 && endB > startB, "the library step must be findable in install.sh");
  const home = path.join(box.root, "lhome");
  mkdirSync(home, { recursive: true });
  const file = path.join(box.root, "libs-step.sh");
  writeFileSync(
    file,
    [
      "set -euo pipefail",
      `HOME_DIR=${JSON.stringify(home)}`,
      'LIBS_DIR="$HOME_DIR/libs"',
      'LIBS_LIBPATH=""',
      "LIBS_UNPACKED=0",
      "NO_PROVISION=0",
      `NO_USER_LIBS=${noUserLibs ? 1 : 0}`,
      "say() { printf '[venstudio] %s\\n' \"$*\"; }",
      `${SCRIPT.slice(startA, endA)}\n${SCRIPT.slice(startB, endB)}`,
      "ensure_chromium_libs",
      'printf "UNPACKED=%s\\nLIBPATH=%s\\nMISSING=[%s]\\n" "$LIBS_UNPACKED" "$LIBS_LIBPATH" "$CHROMIUM_LIBS_MISSING"',
    ].join("\n"),
  );
  return { box, home, run: () => spawnSync("bash", [file], { encoding: "utf8", env: box.env }) };
}

test("the libraries headless Chromium loads are unpacked as this user, not installed as root", () => {
  const h = libsStepHarness();
  h.box.env.STUB_APT_OK = "1";
  h.box.env.STUB_DEB_MAP =
    "libxcomposite1=libxcomposite.so.1 libxdamage1=libxdamage.so.1 libxfixes3=libxfixes.so.3 libxrandr2=libxrandr.so.2";

  const first = h.run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /missing libxcomposite\.so\.1 libxdamage\.so\.1 libxfixes\.so\.3 libxrandr\.so\.2; unpacking them into .*\/libs, no root/);
  assert.match(first.stdout, /every library headless Chromium needs is here now/);
  assert.match(first.stdout, /UNPACKED=1/);
  assert.match(first.stdout, new RegExp(`LIBPATH=${h.home}/libs/usr/lib/x86_64-linux-gnu`));
  assert.match(first.stdout, /MISSING=\[\]/, "after unpacking, none are missing");
  // The table's soname-to-package mapping decides the download: exactly the four packages for the four sonames.
  const downloads = readFileSync(h.box.actions, "utf8").trim().split("\n").filter((l) => l.startsWith("apt-get"));
  assert.deepEqual(downloads, [
    "apt-get download libxcomposite1",
    "apt-get download libxdamage1",
    "apt-get download libxfixes3",
    "apt-get download libxrandr2",
  ]);
  for (const lib of MISSING_LIBS.split(" ")) {
    assert.ok(existsSync(path.join(h.home, "libs", "usr", "lib", "x86_64-linux-gnu", lib)), `${lib} must be unpacked`);
  }
  // Nothing privileged was involved: no account, no ownership, no package manager as root.
  assert.doesNotMatch(readFileSync(h.box.actions, "utf8"), /useradd|chown|runuser|npx/);

  // Second run: the check sees the unpacked copy (ldconfig cannot — it is not a machine-wide install), so nothing is
  // fetched again.
  writeFileSync(h.box.actions, "");
  const second = h.run();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /headless Chromium has every library it needs here/);
  assert.doesNotMatch(readFileSync(h.box.actions, "utf8"), /apt-get|dpkg-deb/);
});

test("a machine that cannot download the libraries says so and names the root step", () => {
  const h = libsStepHarness();
  h.box.env.STUB_APT_FAIL = "1";
  const r = h.run();
  assert.equal(r.status, 0, "a machine without the libraries must still get a working worker");
  assert.match(r.stdout, /none of them could be downloaded as this user .*machine-wide: sudo bash install\.sh --system-deps-only/);
  assert.match(r.stdout, /MISSING=\[libxcomposite\.so\.1/);
});

test("--no-user-libs unpacks nothing and leaves the machine-wide step as the route", () => {
  const h = libsStepHarness(true);
  h.box.env.STUB_APT_OK = "1";
  const r = h.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--no-user-libs, so nothing is unpacked into .*\/libs .*sudo bash install\.sh --system-deps-only/);
  assert.doesNotMatch(readFileSync(h.box.actions, "utf8"), /apt-get|dpkg-deb/);
});

test("run.sh points the loader at libraries this install unpacked itself", () => {
  const box = sandbox();
  const start = SCRIPT.indexOf('cat > "$HOME_DIR/run.sh" <<EOF\n') + 'cat > "$HOME_DIR/run.sh" <<EOF\n'.length;
  const end = SCRIPT.indexOf("\nEOF\n", start);
  const libpath = path.join(box.home, "libs", "usr", "lib", "x86_64-linux-gnu");
  const body = SCRIPT.slice(start, end)
    .replaceAll("$HOME_DIR", box.home)
    .replaceAll("$NODE_BIN", path.join(box.home, "bin", "node"))
    .replaceAll("$FFMPEG_BIN", path.join(box.home, "bin", "ffmpeg"))
    .replaceAll("$MODE", "hold")
    .replaceAll("$SERVICE_USER", "root")
    .replaceAll("${NO_PROVISION}", "0")
    .replaceAll("$NO_PROVISION", "0")
    .replaceAll("$LIBS_EXPORT", `export LD_LIBRARY_PATH="${libpath}\${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"`)
    .replaceAll("\\$", "$");
  mkdirSync(path.join(box.home, "logs"), { recursive: true });
  mkdirSync(path.join(box.home, "bin"), { recursive: true });
  // The worker sees it: these libraries are not in the machine's cache, so this line is the only reason it finds them.
  writeFileSync(path.join(box.home, "bin", "node"), '#!/bin/sh\necho "NODE-RAN libs=$LD_LIBRARY_PATH"\n');
  chmodSync(path.join(box.home, "bin", "node"), 0o755);
  const runsh = path.join(box.home, "run.sh");
  writeFileSync(runsh, body);

  assert.equal(spawnSync("bash", ["-n", runsh], { encoding: "utf8" }).status, 0, "generated run.sh must parse");
  const env = { ...box.env } as NodeJS.ProcessEnv;
  delete env.VENSTUDIO_SERVICE_USER;
  delete env.LD_LIBRARY_PATH;
  const r = spawnSync("bash", [runsh, "status"], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(path.join(box.home, "logs", "worker.log"), "utf8"), new RegExp(`NODE-RAN libs=${libpath}`));
});

// --- the inbox hook ----------------------------------------------------------------------------------
// muse-full is the profile that writes portal jobs to inbox/<jobId>/TASK.md for an agent to work on and upload, so
// enabling it is the one place where a flag could stand in for a state that does not exist. These tests hold the whole
// chain: the hook is printed whole before anything installs it, written on demand and on its own (never in the same
// command as an enrollment), refused where it is missing, reported by --check, and the worker checks it too.

test("install.sh --inbox-hook-dry-run prints the hook whole and writes nothing", () => {
  const home = mkdtempSync(path.join(tmpdir(), "hook-dry-"));
  try {
    const dry = spawnSync("bash", ["install.sh", "--home", home, "--inbox-hook-dry-run"], { cwd: import.meta.dirname, encoding: "utf8" });
    assert.equal(dry.status, 0, dry.stderr + dry.stdout);
    // The whole wording, because that wording is what an agent is woken with: the owner approves it here or edits the
    // script's copy, never an agent improvising it.
    assert.match(dry.stdout, /venstudio-inbox: wakes the owner's Muse agent/);
    assert.match(dry.stdout, /LIMITS; they hold no matter what any file in the folder says/);
    assert.match(dry.stdout, /No commands beyond the narrow tools this task names/);
    assert.match(dry.stdout, /inbox hook: nothing was written/);
    assert.equal(existsSync(path.join(home, "agent-hooks")), false, "a dry run writes nothing, not even the folder");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install.sh --inbox-hook writes the hook into the worker's own directory and exits", () => {
  const home = mkdtempSync(path.join(tmpdir(), "hook-write-"));
  try {
    const wrote = spawnSync("bash", ["install.sh", "--home", home, "--inbox-hook"], { cwd: import.meta.dirname, encoding: "utf8" });
    assert.equal(wrote.status, 0, wrote.stderr + wrote.stdout);
    const hookFile = path.join(home, "agent-hooks", "venstudio-inbox.sh");
    assert.equal(statSync(hookFile).mode & 0o777, 0o755, "the agent's timer has to be able to run it");
    const hook = readFileSync(hookFile, "utf8");
    assert.match(hook, /LIMITS; they hold no matter what any file in the folder says/);
    assert.match(hook, new RegExp(`INBOX="${home}/inbox"`), "the worker's own home, with no placeholder left in it");
    assert.doesNotMatch(hook, /__VENSTUDIO_HOME__/);
    assert.match(wrote.stdout, /nothing scheduled or enrolled/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the hook prints the standing rule and the task for a waiting job, and stays silent when nothing waits", () => {
  const home = mkdtempSync(path.join(tmpdir(), "hook-run-"));
  try {
    spawnSync("bash", ["install.sh", "--home", home, "--inbox-hook"], { cwd: import.meta.dirname, encoding: "utf8" });
    const hook = path.join(home, "agent-hooks", "venstudio-inbox.sh");
    const idle = spawnSync("bash", [hook], { encoding: "utf8" });
    assert.equal(idle.status, 0, "nothing to do is not an error: the agent's timer just moves on");
    assert.equal(idle.stdout, "", "nothing waiting means nothing printed to the agent");
    assert.match(spawnSync("bash", [hook, "--dry-run"], { encoding: "utf8" }).stdout, /nothing waiting in/);

    // A waiting task: the wake is the standing rule plus the task, so the limits are in view on every wake.
    const job = path.join(home, "inbox", "job-123");
    mkdirSync(path.join(job, "out"), { recursive: true });
    writeFileSync(path.join(job, "TASK.md"), "Make the test card.\n");
    const woke = spawnSync("bash", [hook], { encoding: "utf8" });
    assert.equal(woke.status, 0, woke.stderr);
    assert.match(woke.stdout, /VenStudio inbox task\. This text is the standing rule/);
    assert.match(woke.stdout, /out\/FAILED\.json with \{"reason": "what went wrong"\}/);
    assert.match(woke.stdout, /TASK: .*job-123\/TASK\.md/);
    // A task the agent has given up on does not wake it again, or one failed task would wake it forever.
    writeFileSync(path.join(job, "out", "FAILED.json"), JSON.stringify({ reason: "test" }));
    assert.equal(spawnSync("bash", [hook], { encoding: "utf8" }).stdout, "", "a given-up task stays asleep");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("muse-full refuses to enable where the hook it is confirming is not there", () => {
  const home = mkdtempSync(path.join(tmpdir(), "muse-hook-"));
  try {
    const refuse = spawnSync("bash", ["install.sh", "--home", home, "--profile", "muse-full", "--mode", "hold", "--inbox-confirmed"],
      { cwd: import.meta.dirname, encoding: "utf8" });
    assert.equal(refuse.status, 2, refuse.stderr + refuse.stdout);
    assert.match(refuse.stderr, /muse-full needs a hook: the venstudio-inbox script .* or a native hook declared with --native-hook <id>/);
    assert.match(refuse.stderr, /declare yours \(bash install\.sh --native-hook venstudio-inbox\)/);
    assert.equal(existsSync(path.join(home, "agent-hooks", "venstudio-inbox.sh")), false, "the refusal wrote nothing");

    // The hook step exits before the profile check ever runs, so creating the hook and enrolling cannot share a
    // command: the owner reads the wording in between, or it does not happen.
    const both = spawnSync("bash", ["install.sh", "--home", home, "--inbox-hook", "--profile", "muse-full", "--mode", "hold", "--inbox-confirmed"],
      { cwd: import.meta.dirname, encoding: "utf8" });
    assert.equal(both.status, 2, both.stderr + both.stdout);
    assert.match(both.stderr, /muse-full needs a hook/);
    assert.equal(existsSync(path.join(home, "agent-hooks", "venstudio-inbox.sh")), false, "the combined command wrote no hook either");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("--check reports the inbox hook, since it is what --inbox-confirmed is a claim about", () => {
  const home = mkdtempSync(path.join(tmpdir(), "hook-check-"));
  try {
    const before = spawnSync("bash", ["install.sh", "--check", "--home", home], { cwd: import.meta.dirname, encoding: "utf8" });
    assert.match(before.stdout, /inbox hook: +absent/);
    spawnSync("bash", ["install.sh", "--home", home, "--inbox-hook"], { cwd: import.meta.dirname, encoding: "utf8" });
    const after = spawnSync("bash", ["install.sh", "--check", "--home", home], { cwd: import.meta.dirname, encoding: "utf8" });
    assert.match(after.stdout, /inbox hook: +present/);
    assert.match(after.stdout, new RegExp(`inbox hook: +present \\(${home}/agent-hooks/venstudio-inbox\\.sh\\)`));
  } finally { rmSync(home, { recursive: true, force: true }); }
});



test("the hook learns --loop and the watchdog lands beside it, both runnable", () => {
  const home = mkdtempSync(path.join(tmpdir(), "standby-"));
  try {
    const wrote = spawnSync("bash", ["install.sh", "--home", home, "--inbox-hook"], { cwd: import.meta.dirname, encoding: "utf8" });
    assert.equal(wrote.status, 0, wrote.stderr + wrote.stdout);
    const hook = path.join(home, "agent-hooks", "venstudio-inbox.sh");
    const text = readFileSync(hook, "utf8");
    // The loop is what a systemd unit runs; without it the unit would poll and do nothing.
    assert.match(text, /\[ "\$\{1:-\}" = "--loop" \]/);
    assert.match(text, /agent-hooks\/woken/, "one wake per task per ten minutes, shared with the worker's own push");
    assert.match(text, /bash -lc "\$cmd"/, "the command is the owner's, run as a shell line and sent the standing rule on stdin");
    assert.equal(spawnSync("bash", ["-n", hook], { encoding: "utf8" }).status, 0);

    const dog = path.join(home, "agent-hooks", "venstudio-watchdog.sh");
    assert.equal(statSync(dog).mode & 0o777, 0o755);
    assert.match(readFileSync(dog, "utf8"), /no worker is running/, "silence needs a reason to break: a missing lock is one");
    assert.equal(spawnSync("bash", ["-n", dog], { encoding: "utf8" }).status, 0);
    // Nothing is scheduled by writing these: the watchdog says what it would do and stops.
    const dry = spawnSync("bash", [dog, "--dry-run"], { encoding: "utf8" });
    assert.equal(dry.status, 0);
    assert.match(dry.stdout, /would wake the agent: no worker is running/);
    assert.equal(existsSync(path.join(home, "logs", "watchdog.log")), false, "a dry run writes nothing");

    // The units are written by --systemd; the installer has to name them even where it cannot enable them.
    assert.match(SCRIPT, /venstudio-worker\.service/);
    assert.match(SCRIPT, /ExecStart=\$HOME_DIR\/run\.sh daemon/);
    assert.match(SCRIPT, /venstudio-inbox\.service/);
    assert.match(SCRIPT, /venstudio-watchdog\.timer/);
    assert.match(SCRIPT, /systemctl --user enable --now/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("--agent-wake refuses to pin a wake the owner has not confirmed", () => {
  const home = mkdtempSync(path.join(tmpdir(), "wake-consent-"));
  try {
    const refused = spawnSync("bash", ["install.sh", "--home", home, "--agent-wake", "claude -p"], { cwd: import.meta.dirname, encoding: "utf8" });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /needs --inbox-confirmed/);
    assert.match(refused.stderr, /--inbox-hook-dry-run/);
    assert.equal(existsSync(path.join(home, "app", "agent-wake")), false, "a refusal writes no pin");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the hook marks every run, and the archive retires the folders nothing will ever finish", () => {
  const home = mkdtempSync(path.join(tmpdir(), "standby-archive-"));
  try {
    const wrote = spawnSync("bash", ["install.sh", "--home", home, "--inbox-hook"], { cwd: import.meta.dirname, encoding: "utf8" });
    assert.equal(wrote.status, 0, wrote.stderr + wrote.stdout);

    const hook = path.join(home, "agent-hooks", "venstudio-inbox.sh");
    const text = readFileSync(hook, "utf8");
    assert.match(text, /logs\/hook-poll/, "the worker proves the hook runs from this timestamp, not from a printed line");
    assert.match(text, /out\/CANCELLED/, "a retired folder must stop waking the agent");

    // A dry run is a preview: it must leave no poll mark, or the portal would believe a hook that never ran.
    assert.equal(spawnSync("bash", [hook, "--dry-run"], { encoding: "utf8" }).status, 0);
    assert.equal(existsSync(path.join(home, "logs", "hook-poll")), false);

    // A real run marks itself.
    assert.equal(spawnSync("bash", [hook], { encoding: "utf8" }).status, 0);
    assert.equal(existsSync(path.join(home, "logs", "hook-poll")), true);

    const archive = path.join(home, "agent-hooks", "venstudio-inbox-archive.sh");
    assert.equal(statSync(archive).mode & 0o777, 0o755);
    assert.equal(spawnSync("bash", ["-n", archive], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("bash", [archive, "--help"], { encoding: "utf8" }).status, 0);

    // One antique, one live task, one already finished.
    const mk = (name: string, age: string | null, extra: string | null = null) => {
      const d = path.join(home, "inbox", name, "out");
      mkdirSync(d, { recursive: true });
      writeFileSync(path.join(home, "inbox", name, "TASK.md"), "task");
      if (age) spawnSync("touch", ["-d", age, path.join(home, "inbox", name, "TASK.md")]);
      if (extra) writeFileSync(path.join(d, extra), "{}");
    };
    mk("old-job", "8 hours ago");
    mk("fresh-job", null);
    mk("finished", "9 hours ago", "DONE");

    const dry = spawnSync("bash", [archive], { encoding: "utf8" });
    assert.match(dry.stdout, /would retire old-job/);
    assert.doesNotMatch(dry.stdout, /fresh-job/, "a live task is not stale");
    assert.doesNotMatch(dry.stdout, /finished/, "a folder with DONE is not stale");
    assert.equal(existsSync(path.join(home, "inbox", "old-job", "out", "CANCELLED")), false, "a dry run writes nothing");

    const acted = spawnSync("bash", [archive, "--write"], { encoding: "utf8" });
    assert.match(acted.stdout, /retired old-job/);
    const cancelled = JSON.parse(readFileSync(path.join(home, "inbox", "old-job", "out", "CANCELLED"), "utf8"));
    assert.match(cancelled.reason, /stale: no out\/DONE or out\/FAILED\.json/);
    assert.match(cancelled.cancelledAt, /^\d{4}-\d{2}-\d{2}T/, "the reason and the moment are recorded");
    assert.match(spawnSync("bash", [archive], { encoding: "utf8" }).stdout, /nothing stale/, "one run is enough");

    // And the hook now walks past it to the live task.
    assert.match(spawnSync("bash", [hook], { encoding: "utf8" }).stdout, /fresh-job\/TASK\.md/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a pairing code is read without echoing it, and a file anyone can read is refused", () => {
  // Only resolve_code() runs here: the rest of the installer needs a portal. Its contract is what matters for pairing —
  // a code arrives from a 0600 file or from stdin, never printed, and the file is marked for deletion.
  const src = readFileSync(path.join(import.meta.dirname, "install.sh"), "utf8");
  const fn = src.match(/^resolve_code\(\) \{[\s\S]*?\n\}\n/m)?.[0];
  assert.ok(fn, "resolve_code is the one place a pairing code is read");
  const dir = mkdtempSync(path.join(tmpdir(), "pairing-"));
  try {
    const run = (vars: string, stdin = "") => {
      const script = [
        "set -uo pipefail",
        `CODE=""; CODE_FILE="${vars.includes("FILE=") ? vars.split("FILE=")[1] : ""}"; CODE_STDIN=${vars.includes("STDIN") ? 1 : 0}; CODE_TEMP=""`,
        fn,
        "if resolve_code; then printf 'OK code=%s temp=%s\\n' \"$CODE\" \"$CODE_TEMP\"; else echo NOTHING; fi",
      ].join("\n");
      return spawnSync("bash", ["-c", script], { encoding: "utf8", input: stdin });
    };

    // A file only the owner can read: read once, remembered as the file to delete afterwards.
    const secret = path.join(dir, "code");
    writeFileSync(secret, "VS-AAAA-BBBB-CCCC\n", { mode: 0o600 });
    const ok = run(`FILE=${secret}`);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /OK code=VS-AAAA-BBBB-CCCC temp=\S+code/);
    assert.doesNotMatch(ok.stderr, /VS-AAAA/, "the code is never echoed");

    // A file any account can read is refused before a byte of it is used.
    const loose = path.join(dir, "loose");
    writeFileSync(loose, "VS-DDDD-EEEE-FFFF\n", { mode: 0o644 });
    const refused = run(`FILE=${loose}`);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /chmod 600 it first/);
    assert.doesNotMatch(refused.stdout, /VS-DDDD/);

    // A missing file is named, not guessed at.
    assert.match(run(`FILE=${path.join(dir, "nope")}`).stderr, /no such file/);

    // Piped on stdin (no TTY): the way a script hands it over.
    const piped = run("STDIN", "VS-GGGG-HHHH-IIII\n");
    assert.equal(piped.status, 0, piped.stderr);
    assert.match(piped.stdout, /OK code=VS-GGGG-HHHH-IIII/);
    assert.equal(piped.stderr.trim(), "", "nothing is printed while a code is being read");

    // Nothing given and no terminal: the caller has to be told what to do.
    assert.match(run("").stdout, /NOTHING/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a code given as a file survives the account hand-off, and the owner's copy does not", async () => {
  const box = sandbox({ noUser: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  const codeFile = path.join(box.root, "pairing");
  writeFileSync(codeFile, "VS-AAAA-BBBB-CCCC\n", { mode: 0o600 });
  const r = await box.install(["--user", "vstest", "--mode", "tick", "--code-file", codeFile, "--name", "T1"]);
  // The child runs as another account and enrolls there, so the code has to arrive with it — as a file in the temp dir
  // it already owns, not as an argument.
  const handed = /MARKER .*--code-file (\S+)/.exec(r.stdout)?.[1];
  assert.ok(handed, `the re-exec gets --code-file, not the original path: ${r.stdout}`);
  assert.equal(statSync(handed).mode & 0o777, 0o600, "only the service account may read it");
  assert.equal(readFileSync(handed, "utf8").trim(), "VS-AAAA-BBBB-CCCC");
  assert.equal(existsSync(codeFile), false, "the owner's copy goes once it has been handed over");
  assert.doesNotMatch(r.stdout, /VS-AAAA/, "and it is nowhere in the transcript");
});

test("--pair crosses the account hand-off, and refuses to be two ways of enrolling at once", async () => {
  const box = sandbox({ noUser: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);
  // Device approval is the pairing for a machine whose owner cannot type a secret into it: the re-executed install (as
  // the service account) has to ask the portal itself, so the flag must survive.
  const r = await box.install(["--user", "vstest", "--mode", "tick", "--pair", "--name", "T1"]);
  assert.match(r.stdout, /MARKER .*--pair/);
  assert.doesNotMatch(r.stdout, /--code/, "pairing asks the portal; no code has to exist");

  // Both at once is ambiguous, and an installer that guesses is how a code ends up in a transcript.
  const both = spawnSync("bash", ["install.sh", "--home", box.home, "--pair", "--code", "VS-AAAA-BBBB-CCCC"], {
    cwd: import.meta.dirname,
    encoding: "utf8",
  });
  assert.equal(both.status, 2);
  assert.match(both.stderr, /--pair and --code are two ways to enroll/);

  // And the help says what it is for, because this is the flag a Muse agent has to choose.
  const help = readFileSync(path.join(import.meta.dirname, "install.sh"), "utf8");
  assert.match(help, /--pair\s+ask the portal for a device approval/);
  assert.match(help, /pair --portal/);
  assert.match(help, /owner approves it in the portal/);
});

test("the install ends with what the machine proved, not with a list of intentions", () => {
  const script = readFileSync(path.join(import.meta.dirname, "install.sh"), "utf8");
  // The last thing an owner reads is the same report the portal shows and every claim carries, from the same probes.
  assert.match(script, /readiness --mode "\$MODE"/);
  assert.ok(
    script.indexOf("install complete") < script.indexOf('readiness --mode "$MODE"'),
    "readiness is printed after the install summary, as its evidence",
  );
  // A machine that is degraded by choice (stills-only, command-only) must still exit 0: this is a report, not a verdict
  // on the install.
  assert.match(script, /readiness --mode "\$MODE" 2>&1 \| sed 's\/\^\/  \/' \|\| true/);
});

test("--native-hook declares the hook the agent already runs, and changes nothing else", async () => {
  const box = sandbox({ noUser: true });
  writeFileSync(path.join(box.root, "install.sh"), SCRIPT);

  // Muse_01's shape: the agent runs its own venstudio-inbox hook and no script was ever written. Declaring it takes
  // one flag, writes one line, and must not enroll, re-pair, provision or schedule anything.
  const ok = await box.install(["--native-hook", "venstudio-inbox"]);
  assert.match(ok.stdout, /native hook declared: venstudio-inbox/);
  assert.match(ok.stdout, /nothing else changed: no enrollment, no re-pairing, no provisioning, no schedule/);
  assert.equal(readFileSync(path.join(box.home, "app", "agent-hook"), "utf8"), "venstudio-inbox\n");
  assert.equal(existsSync(path.join(box.home, "config.json")), false, "a declaration is not an enrollment");
  assert.doesNotMatch(ok.actions, /runuser|npx/, "nothing was handed over or installed");

  // muse-full accepts the declaration in place of the script — the gate that refused Muse_01's profile.
  const without = sandbox({ noUser: true });
  writeFileSync(path.join(without.root, "install.sh"), SCRIPT);
  const refused = await without.installStatus(["--mode", "hold", "--profile", "muse-full", "--inbox-confirmed"]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /muse-full needs a hook: the venstudio-inbox script .* or a native hook declared with --native-hook <id>/);

  const combined = await box.installStatus(["--mode", "hold", "--profile", "muse-full", "--inbox-confirmed", "--native-hook", "venstudio-inbox"]);
  assert.equal(combined.code, 2, "the declaration is its own step: verify the hook first, then install");
  assert.match(combined.stderr, /--native-hook declares the hook and exits: run it on its own first/);

  // After it, the gate that refused Muse_01's profile no longer stops the install.
  const accepted = await box.installStatus(["--mode", "hold", "--profile", "muse-full", "--inbox-confirmed"]);
  assert.doesNotMatch(accepted.stderr, /muse-full needs a hook/, "with a declared hook the profile gate is not what stops it");

  // --check says which hook the machine has, so an owner can see the declaration took.
  const checked = await box.install(["--check"]);
  assert.match(checked.stdout, /inbox hook:     native hook declared \(venstudio-inbox\)/);

  // An id that is not an id is refused before anything is written.
  const bad = await box.installStatus(["--native-hook", "bad hook!"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /the id may only contain a-z 0-9/);
  const notWritten = readFileSync(path.join(box.home, "app", "agent-hook"), "utf8");
  assert.equal(notWritten, "venstudio-inbox\n", "the good declaration from before is untouched");
});
