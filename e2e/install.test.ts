// install.sh / install.ps1 against a simulated GitHub release. The scripts run
// unmodified: shims put in front of `curl` and of the PowerShell web cmdlets
// only swap the GitHub hosts for a local server, then call the real client.
// Home and install directory are temporary, so the real binary is never touched.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { authStorePath, BINARY, findFreePort, isolatedConfigDir, removeDir } from "./helpers";
import { mockConfig } from "./mock-upstream";

const ROOT = resolve(import.meta.dir, "..");
const WINDOWS = process.platform === "win32";
const LATEST = "v9.9.9";
const PINNED = "v1.2.3";
const TIMEOUT = 60_000;

const content = (tag: string, name: string) => `${name} ${tag}\n`;

let server: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
let corrupt = false;
let tags = [PINNED];
/** What the release serves as its binary, instead of a text naming it. */
let binary: string | undefined;
let minified = false;
let assetNames: string[] = [];
let root: string;
let installDir: string;

// Same shape as the real API: nested `uploader`, `name` far from
// `browser_download_url`, checksum files before the binaries, free-form body.
function release(tag: string): string {
  const base = `https://github.com/gsporto226/local-proxy/releases/download/${tag}`;
  const json = {
    url: "https://api.github.com/repos/gsporto226/local-proxy/releases/1",
    author: { login: "github-actions[bot]", id: 41898282 },
    tag_name: tag,
    name: tag,
    assets: assetNames.map((name, id) => ({
      url: `https://api.github.com/repos/gsporto226/local-proxy/releases/assets/${id}`,
      id,
      name,
      label: "",
      uploader: { login: "github-actions[bot]", type: "Bot" },
      state: "uploaded",
      browser_download_url: `${base}/${name}`,
    })),
    body: `notes "tag_name": "v0.0.0", "browser_download_url": "https://github.com/evil/local-proxy"`,
  };
  return minified ? JSON.stringify(json) : JSON.stringify(json, null, 2);
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      requests.push(pathname);
      if (pathname === "/install.ps1") {
        return new Response(readFileSync(join(ROOT, "install.ps1")), {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      const api = "/repos/gsporto226/local-proxy/releases";
      const headers = { "content-type": "application/json; charset=utf-8" };
      if (pathname === `${api}/latest`) return new Response(release(LATEST), { headers });
      const tagged = tags.find((tag) => pathname === `${api}/tags/${tag}`);
      if (tagged) return new Response(release(tagged), { headers });
      const asset = pathname.match(/^\/gsporto226\/local-proxy\/releases\/download\/([^/]+)\/([^/]+)$/);
      if (!asset || !assetNames.includes(asset[2])) return new Response("Not Found", { status: 404 });
      const [, tag, file] = asset;
      const name = file.replace(/\.sha256$/, "");
      const bytes = binary ? readFileSync(binary) : content(tag, name);
      if (name === file) return new Response(bytes);
      const sum = createHash("sha256")
        .update(corrupt ? "something else" : bytes)
        .digest("hex");
      // Release assets are served as octet-stream; `*` is sha256sum's binary mark.
      return new Response(`${sum} *${name}\n`, { headers: { "content-type": "application/octet-stream" } });
    },
  });
});

afterAll(() => server.stop(true));

beforeEach(() => {
  requests = [];
  corrupt = false;
  tags = [PINNED];
  binary = undefined;
  minified = false;
  assetNames = ["local-proxy.exe.sha256", "local-proxy.sha256", "local-proxy.exe", "local-proxy"];
  if (root) rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), "installer-test-"));
  installDir = join(root, "home", ".local", "bin");
  mkdirSync(installDir, { recursive: true });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

async function run(cmd: string[], env: Record<string, string>) {
  const home = join(root, "home");
  const proc = Bun.spawn(cmd, {
    env: { ...process.env, HOME: home, USERPROFILE: home, TEST_BASE: `http://127.0.0.1:${server.port}`, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: out + err };
}

/** A directory for the front of PATH, whose `curl` reaches the simulated GitHub. */
function curlShim() {
  const shims = join(root, "shims");
  mkdirSync(shims);
  const curl = Bun.which("curl");
  writeFileSync(
    join(shims, "curl"),
    `#!/usr/bin/env bash\nargs=()\nfor a in "$@"; do\n  a="\${a/#https:\\/\\/api.github.com/$TEST_BASE}"\n  args+=("\${a/#https:\\/\\/github.com/$TEST_BASE}")\ndone\nexec ${curl} "\${args[@]}"\n`,
  );
  chmodSync(join(shims, "curl"), 0o755);
  return shims;
}

/** The same for PowerShell: functions that stand before the web cmdlets. */
const WEB_SHIMS = `function Convert-Uri($u) { $u -replace '^https://(api\\.|raw\\.)?github(usercontent)?\\.com', $env:TEST_BASE }
function Invoke-RestMethod { param($Uri, $Headers)
  Microsoft.PowerShell.Utility\\Invoke-RestMethod -Uri (Convert-Uri $Uri) -Headers $Headers -UseBasicParsing }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing)
  if (-not $UseBasicParsing) { throw 'Windows PowerShell prompts without -UseBasicParsing' }
  Microsoft.PowerShell.Utility\\Invoke-WebRequest -Uri (Convert-Uri $Uri) -OutFile $OutFile -UseBasicParsing }
`;

describe.skipIf(WINDOWS)("install.sh", () => {
  async function install(args: string[] = [], uname = { s: "Linux", m: "x86_64" }) {
    const shims = curlShim();
    writeFileSync(join(shims, "uname"), `#!/bin/sh\n[ "$1" = -m ] && echo ${uname.m} || echo ${uname.s}\n`);
    chmodSync(join(shims, "uname"), 0o755);
    return run(["bash", join(ROOT, "install.sh"), ...args], {
      PATH: `${shims}:${process.env.PATH}`,
      LOCAL_PROXY_INSTALL_DIR: installDir,
      LOCAL_PROXY_REPO: "",
      LOCAL_PROXY_SKIP_VERIFY: "",
    });
  }
  const installed = () => join(installDir, "local-proxy");

  for (const compact of [false, true]) {
    test(`installs the latest release (${compact ? "minified" : "pretty-printed"} JSON)`, async () => {
      minified = compact;
      const { code, output } = await install();
      expect(output).toContain(LATEST);
      expect(code).toBe(0);
      expect(readFileSync(installed(), "utf8")).toBe(content(LATEST, "local-proxy"));
      expect(statSync(installed()).mode & 0o777).toBe(0o755);
    }, TIMEOUT);
  }

  test("installs a specific tag", async () => {
    expect((await install([PINNED])).code).toBe(0);
    expect(readFileSync(installed(), "utf8")).toBe(content(PINNED, "local-proxy"));
  }, TIMEOUT);

  test("a SHA256 mismatch keeps the existing binary", async () => {
    writeFileSync(installed(), "old");
    corrupt = true;
    const { code, output } = await install();
    expect(code).not.toBe(0);
    expect(output).toContain("SHA256 não confere");
    expect(readFileSync(installed(), "utf8")).toBe("old");
  }, TIMEOUT);

  test("a release without the binary says so", async () => {
    assetNames = ["local-proxy.exe", "local-proxy.exe.sha256"];
    const { code, output } = await install();
    expect(code).not.toBe(0);
    expect(output).toContain(`não encontrado no release ${LATEST}`);
  }, TIMEOUT);

  for (const [s, m] of [["Darwin", "x86_64"], ["Darwin", "arm64"], ["Linux", "aarch64"]]) {
    test(`${s}/${m} is refused before any request`, async () => {
      const { code, output } = await install([], { s, m });
      expect(code).not.toBe(0);
      expect(output).toContain(`Ainda não publicamos binário para ${s.toLowerCase()}/${m}`);
      expect(requests).toEqual([]);
      expect(existsSync(installed())).toBe(false);
    }, TIMEOUT);
  }
});

// Read as ANSI by Windows PowerShell without a BOM, and rejected by the
// documented `irm | iex` with one: only plain ASCII works both ways.
test("install.ps1 is plain ASCII", () => {
  expect(readFileSync(join(ROOT, "install.ps1")).findIndex((b) => b > 0x7f)).toBe(-1);
});

for (const shell of ["powershell", "pwsh"]) {
  // CI must have both; a developer machine may lack PowerShell 7.
  const skip = !WINDOWS || (!process.env.CI && !Bun.which(shell));
  describe.skipIf(skip)(`install.ps1 (${shell})`, () => {
    async function install(command: string, setup = "") {
      const script = join(root, "run.ps1");
      writeFileSync(
        script,
        `$ErrorActionPreference = 'Stop'
if ($HOME -ne $env:USERPROFILE) { throw "HOME is not the temporary one: $HOME" }
${WEB_SHIMS}${setup}
${command}
`,
      );
      return run([shell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], modules);
    }
    // 5.1 started from a PowerShell 7 session inherits its module path, where
    // script cmdlets such as Get-FileHash do not load.
    const pwsh = Bun.which("pwsh");
    const modules: Record<string, string> =
      shell === "powershell" && pwsh ? { PSModulePath: join(dirname(pwsh), "Modules") } : {};
    const script = `& '${join(ROOT, "install.ps1")}'`;
    const installed = () => join(installDir, "local-proxy.exe");

    test("installs a specific tag", async () => {
      const { code, output } = await install(`${script} -Tag ${PINNED} -InstallDir '${installDir}'`);
      expect(output).toContain(`Instalado: ${installed()}`);
      expect(code).toBe(0);
      expect(readFileSync(installed(), "utf8")).toBe(content(PINNED, "local-proxy.exe"));
    }, TIMEOUT);

    test("installs the latest release through `irm | iex`", async () => {
      const { code, output } = await install(
        "Microsoft.PowerShell.Utility\\Invoke-RestMethod \"$env:TEST_BASE/install.ps1\" -UseBasicParsing | iex",
      );
      expect(output).toContain(LATEST);
      expect(code).toBe(0);
      expect(readFileSync(installed(), "utf8")).toBe(content(LATEST, "local-proxy.exe"));
    }, TIMEOUT);

    test("a SHA256 mismatch keeps the existing binary", async () => {
      writeFileSync(installed(), "old");
      corrupt = true;
      const { code, output } = await install(`${script} -Tag ${PINNED}`);
      expect(code).not.toBe(0);
      expect(output).toContain("SHA256 nao confere");
      expect(readFileSync(installed(), "utf8")).toBe("old");
    }, TIMEOUT);

    // PowerShell 7 has read-only $IsWindows/$IsLinux, so only 5.1 can fake them.
    for (const [variable, os, m] of [["IsOSX", "darwin", "x86_64"], ["IsLinux", "linux", "aarch64"]]) {
      test.skipIf(shell === "pwsh")(`${os}/${m} is refused before any request`, async () => {
        const { code, output } = await install(script, `$${variable} = $true; function uname { '${m}' }`);
        expect(code).not.toBe(0);
        expect(output).toContain(`publicamos binario para ${os}/${m}`);
        expect(requests).toEqual([]);
      }, TIMEOUT);
    }
  });
}

describe("installing from the mod", () => {
  for (const name of ["install.sh", "install.ps1"]) {
    test(`the mod carries the root's ${name}`, () => {
      // Line endings are the checkout's business.
      const text = (path: string) => readFileSync(join(ROOT, path), "utf8").replaceAll("\r\n", "\n");
      expect(text(`claude-mod/scripts/${name}`)).toBe(text(name));
    });
  }

  /**
   * The mod's own `install` over a `$` that runs real programs, on a machine
   * with an empty home and no `local-proxy` in PATH. Claude Code's drawing and
   * confirmation are covered by `claude plugin test`.
   */
  async function machine() {
    const state: Record<string, unknown> = {};
    mock.module("claude-code", () => ({
      atom: ({ key }: { key: string }) => key,
      read: async (_: unknown, key: string) => state[key],
      update: async (_: unknown, key: string, change: (value: unknown) => unknown) => { state[key] = change(state[key]); },
    }));
    // Nothing is drawn here, but the import must resolve.
    mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: () => null }));
    // Not a literal: the mod is type-checked against Claude Code's types, not here.
    const mod = await import(join(ROOT, "claude-mod", "hooks", "register.tsx"));
    tags = [`v${mod.REQUIRED_PROXY}`];
    // The mod and the proxy of one commit must speak the same contract.
    expect(readFileSync(join(ROOT, "src", "lib.rs"), "utf8")).toContain(`pub const MOD_API: u32 = ${mod.MOD_API};`);

    const { dir, env: isolated } = isolatedConfigDir();
    const port = await findFreePort();
    writeFileSync(authStorePath(dir), JSON.stringify({ mock_openai: { type: "api", key: "k" } }));
    writeFileSync(join(dir, "config.yaml"), mockConfig("http://127.0.0.1:9").replace("port: 0", `port: ${port}`));
    const serving = () => fetch(`http://127.0.0.1:${port}/admin/status`).then(async (r) => (await r.json()).pid as number, () => undefined);

    const home = join(root, "home");
    const path = (process.env.PATH ?? "").split(delimiter).filter((d) => !Bun.which("local-proxy", { PATH: d }));
    if (!WINDOWS) path.unshift(curlShim());
    const env: Record<string, string | undefined> = {
      ...process.env, ...isolated, PATH: undefined, Path: undefined,
      HOME: home, USERPROFILE: home, LOCAL_PROXY_PORT: "", TEST_BASE: `http://127.0.0.1:${server.port}`,
      // The person's own: neither may change what they confirmed.
      LOCAL_PROXY_REPO: "evil/repo", LOCAL_PROXY_SKIP_VERIFY: "1",
    };
    env.PATH = path.join(delimiter);
    const $ = {
      plugin: { root: join(ROOT, "claude-mod") },
      env: { get: async (name: string) => env[name] },
      fs: { exists: async (file: string) => existsSync(file) },
      session: { machine: async () => ({ sysname: WINDOWS ? "Windows_NT" : "Linux", machine: "x86_64" }) },
      http: { fetch: async (url: string) => {
        const r = await fetch(url);
        return { ok: r.ok, status: r.status, text: await r.text() };
      } },
      process: { run: async (argv: string[], init: { env?: Record<string, string>; cwd?: string }) => {
        const command = Bun.which(argv[0]!, { PATH: env.PATH });
        if (!command) throw new Error(`spawn ${argv[0]} ENOENT`);
        const shimmed = argv.map((arg, i) => argv[i - 1] === "-Command" ? WEB_SHIMS + arg : arg);
        const child = Bun.spawn([command, ...shimmed.slice(1)], { env: { ...env, ...init.env }, cwd: init.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { stdout, stderr, exitCode };
      } },
    };
    const end = async () => {
      const pid = await serving();
      if (pid) process.kill(pid);
      while (await serving()) await Bun.sleep(100);
      await removeDir(dir);
      await removeDir(home);
    };
    return { install: () => mod.install($) as Promise<void>, state, serving, end };
  }
  const installed = () => join(installDir, WINDOWS ? "local-proxy.exe" : "local-proxy");

  test("installs the pinned release and starts the proxy from its place, once for two presses", async () => {
    binary = BINARY;
    const { install, state, serving, end } = await machine();
    try {
      await Promise.all([install(), install()]);
      expect(state).toMatchObject({ proxyState: "running", error: null });
      expect(await serving()).toBeNumber();
      expect(requests.filter((path) => path.includes("/releases/tags/"))).toEqual([`/repos/gsporto226/local-proxy/releases/tags/${tags[0]}`]);
      expect(requests.some((path) => path.endsWith(".sha256"))).toBe(true);
      // Pressed again by a session that did not know: the binary there stays.
      requests = [];
      await install();
      expect(requests).toEqual([]);
    } finally {
      await end();
    }
  }, 120_000);

  test("a download that does not match its SHA256 is told and not installed", async () => {
    corrupt = true;
    const { install, state, end } = await machine();
    await install();
    expect(state.proxyState).toBe("absent");
    expect(state.error).toMatch(/^The install failed: SHA256 n.o confere\. esperado=\w+ obtido=\w+$/);
    expect(existsSync(installed())).toBe(false);
    await end();
  }, TIMEOUT);

  test("a release that is not there is told", async () => {
    const { install, state, end } = await machine();
    tags = [];
    await install();
    expect(state.proxyState).toBe("absent");
    expect(state.error).toMatch(/404/);
    await end();
  }, TIMEOUT);

  test.skipIf(WINDOWS)("installed but unable to start: the panel gets the loader's words", async () => {
    binary = join(root, "broken");
    writeFileSync(binary, "#!/bin/sh\necho 'error while loading shared libraries: libdbus-1.so.3' >&2\nexit 127\n");
    const { install, state, end } = await machine();
    await install();
    expect(state.proxyState).toBe("error");
    expect(state.error).toMatch(/was installed but does not start: .*libdbus-1\.so\.3/);
    await end();
  }, TIMEOUT);
});
