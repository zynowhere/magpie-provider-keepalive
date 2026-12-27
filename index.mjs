import { execFile, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3495;
const VERSION = "0.1.0";

function resolvePort(options, env = process.env) {
  for (const v of [options?.port, env.MAGPIE_KEEPALIVE_PORT]) {
    const p = Number(v);
    if (Number.isInteger(p) && p > 0 && p < 65536) return p;
  }
  return DEFAULT_PORT;
}

function resolveMagpieDir(input, env = process.env) {
  if (input?.magpie && isAbsolute(input.directory || "")) return input.directory;
  if (env.MAGPIE_CONFIG_DIR && isAbsolute(env.MAGPIE_CONFIG_DIR)) return env.MAGPIE_CONFIG_DIR;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");
}

const windowsLaunchScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$environment = [string[]] ([Environment]::GetEnvironmentVariables().GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" })
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16] 0; EnvironmentVariables = $environment }
$command = '"' + $env:ComSpec + '" /d /v:on /s /c ""!KA_EXEC!" "!KA_ENTRY!" >> "!KA_LOG!" 2>&1"'
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; ProcessStartupInformation = $startup }
if ($result.ReturnValue -ne 0) { throw "Win32_Process.Create failed: $($result.ReturnValue)" }
`;

async function checkHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.plugin === "magpie-provider-keepalive" ? data : null;
  } catch {
    return null;
  }
}

async function ensureService(port, magpieDir) {
  const existing = await checkHealth(port);
  if (existing && existing.version === VERSION) return existing;

  if (existing && existing.version !== VERSION) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/handoff`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Magpie-Keepalive": "1" },
        body: JSON.stringify({ version: VERSION }),
        signal: AbortSignal.timeout(3000),
      });
      await delay(500);
    } catch {
      // ignore and attempt fresh start
    }
  }

  const dataDir = join(magpieDir, "keepalive");
  mkdirSync(dataDir, { recursive: true });
  const logFile = join(dataDir, "service.log");
  const entry = join(__dirname, "server.mjs");

  const env = {
    ...process.env,
    MAGPIE_KEEPALIVE_PORT: String(port),
    MAGPIE_KEEPALIVE_DIR: magpieDir,
  };
  for (const proxyKey of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    env[proxyKey] = "";
  }

  if (process.platform === "win32") {
    const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-Command", windowsLaunchScript], {
      windowsHide: true,
      timeout: 8000,
      env: { ...env, KA_EXEC: process.execPath, KA_ENTRY: entry, KA_LOG: logFile },
    });
  } else {
    const logFd = openSync(logFile, "a", 0o600);
    const child = spawn(process.execPath, [entry], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env,
    });
    closeSync(logFd);
    child.unref();
  }

  for (let i = 0; i < 30; i++) {
    await delay(150);
    const ok = await checkHealth(port);
    if (ok) return ok;
  }
  return null;
}

export const ProviderKeepalivePlugin = async (input, options) => {
  const port = resolvePort(options);
  const magpieDir = resolveMagpieDir(input);
  ensureService(port, magpieDir).catch((err) => {
    console.error("[magpie-provider-keepalive]", err?.message || err);
  });
  return {};
};

export default ProviderKeepalivePlugin;
