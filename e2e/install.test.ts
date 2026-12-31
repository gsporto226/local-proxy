// install.sh / install.ps1 against a simulated GitHub release. The scripts run
// unmodified: shims put in front of `curl` and of the PowerShell web cmdlets
// only swap the GitHub hosts for a local server, then call the real client.
// Home and install directory are temporary, so the real binary is never touched.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const WINDOWS = process.platform === "win32";
const LATEST = "v9.9.9";
const PINNED = "v1.2.3";
const TIMEOUT = 60_000;

const content = (tag: string, name: string) => `${name} ${tag}\n`;

let server: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
let corrupt = false;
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
      if (pathname === `${api}/tags/${PINNED}`) return new Response(release(PINNED), { headers });
      const asset = pathname.match(/^\/gsporto226\/local-proxy\/releases\/download\/([^/]+)\/([^/]+)$/);
      if (!asset || !assetNames.includes(asset[2])) return new Response("Not Found", { status: 404 });
      const [, tag, file] = asset;
      const name = file.replace(/\.sha256$/, "");
      if (name === file) return new Response(content(tag, name));
      const sum = createHash("sha256")
        .update(corrupt ? "something else" : content(tag, name))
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

describe.skipIf(WINDOWS)("install.sh", () => {
  async function install(args: string[] = [], uname = { s: "Linux", m: "x86_64" }) {
    const shims = join(root, "shims");
    mkdirSync(shims);
    const curl = Bun.which("curl");
    writeFileSync(
      join(shims, "curl"),
      `#!/usr/bin/env bash\nargs=()\nfor a in "$@"; do\n  a="\${a/#https:\\/\\/api.github.com/$TEST_BASE}"\n  args+=("\${a/#https:\\/\\/github.com/$TEST_BASE}")\ndone\nexec ${curl} "\${args[@]}"\n`,
    );
    writeFileSync(join(shims, "uname"), `#!/bin/sh\n[ "$1" = -m ] && echo ${uname.m} || echo ${uname.s}\n`);
    for (const f of ["curl", "uname"]) chmodSync(join(shims, f), 0o755);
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
function Convert-Uri($u) { $u -replace '^https://(api\\.|raw\\.)?github(usercontent)?\\.com', $env:TEST_BASE }
function Invoke-RestMethod { param($Uri, $Headers)
  Microsoft.PowerShell.Utility\\Invoke-RestMethod -Uri (Convert-Uri $Uri) -Headers $Headers -UseBasicParsing }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing)
  if (-not $UseBasicParsing) { throw 'Windows PowerShell prompts without -UseBasicParsing' }
  Microsoft.PowerShell.Utility\\Invoke-WebRequest -Uri (Convert-Uri $Uri) -OutFile $OutFile -UseBasicParsing }
${setup}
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
