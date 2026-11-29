import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appPaths, packageRoot } from "./runtime.mjs";
import { cloudflaredPath, readTunnelConfig } from "./cloudflared.mjs";

export const CODEX_ALIASES = new Set(["codexcpp", "cxcpp", "tccodex", "ccpp"]);
const RELEASE_API = "https://api.github.com/repos/turtlelnc/Codex.cpp/releases";
const RELEASE_DOWNLOAD =
  "https://github.com/turtlelnc/Codex.cpp/releases/download";
const DOWNLOAD_LIMIT = 128 * 1024 * 1024;

const binDir = () => path.join(appPaths.base, "bin");
export const codexcppBinaryPath = () =>
  path.join(
    binDir(),
    process.platform === "win32" ? "codex-cpp.exe" : "codex-cpp",
  );
const metaFile = () => path.join(binDir(), "codexcpp.json");
const stateFile = () => path.join(appPaths.base, "codexcpp-state.json");

function githubHeaders() {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "msh-codexcpp",
  };
  if (process.env.GITHUB_TOKEN)
    headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

function assetCandidates() {
  if (process.platform === "win32") {
    if (process.arch === "arm64") return ["codex-cpp-windows-arm64.exe"];
    if (process.arch === "ia32") return ["codex-cpp-windows-x86.exe"];
    return ["codex-cpp-windows-x64.exe"];
  }
  if (process.platform === "darwin")
    return [
      process.arch === "arm64"
        ? "codex-cpp-macos-arm64"
        : "codex-cpp-macos-x64",
    ];
  if (process.platform === "linux") {
    const base =
      process.arch === "arm64"
        ? "codex-cpp-linux-arm64"
        : "codex-cpp-linux-x64";
    return process.env.MSH_CODEXCPP_NATIVE === "1"
      ? [`${base}-native`, base]
      : [base, `${base}-native`];
  }
  throw new Error(`Codex.cpp 暂不支持 ${process.platform}/${process.arch}`);
}

function parseTag(value) {
  return String(value || "")
    .replace(/^v/, "")
    .split("-")[0]
    .split(".")
    .map((part) => Number(part) || 0);
}

export function newerTag(latest, current) {
  if (!current) return true;
  const next = parseTag(latest);
  const now = parseTag(current);
  for (let index = 0; index < Math.max(next.length, now.length); index += 1) {
    if ((next[index] || 0) !== (now[index] || 0))
      return (next[index] || 0) > (now[index] || 0);
  }
  return false;
}

export function readCodexcppMeta() {
  try {
    const stat = fs.lstatSync(metaFile());
    if (!stat.isFile() || stat.size > 16 * 1024) return null;
    return JSON.parse(fs.readFileSync(metaFile(), "utf8"));
  } catch {
    return null;
  }
}

export function codexcppInstalled() {
  const binary = codexcppBinaryPath();
  try {
    if (!fs.lstatSync(binary).isFile()) return null;
    if (process.platform !== "win32") fs.accessSync(binary, fs.constants.X_OK);
    return { binary, meta: readCodexcppMeta() };
  } catch {
    return null;
  }
}

function curl(args, { encoding = "utf8" } = {}) {
  const result = spawnSync("curl", args, {
    encoding,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const message = String(result.stderr || result.stdout || "").trim();
    throw new Error(message || `curl 退出码 ${result.status}`);
  }
  return result.stdout;
}

function curlJson(url, headers) {
  const args = ["-sS", "-L", "--fail", "--max-time", "30"];
  for (const [name, value] of Object.entries(headers))
    args.push("-H", `${name}: ${value}`);
  args.push(url);
  return JSON.parse(curl(args));
}

async function requestJson(url, headers, timeout = 15000) {
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      if (response.status === 403)
        throw new Error("GitHub API 限流，请稍后重试或设置 GITHUB_TOKEN");
      throw new Error(`GitHub 返回 HTTP ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    try {
      return curlJson(url, headers);
    } catch {
      throw error;
    }
  }
}

async function requestText(url, headers, timeout = 15000) {
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } catch (error) {
    try {
      const args = ["-sS", "-L", "--fail", "--max-time", "30"];
      for (const [name, value] of Object.entries(headers))
        args.push("-H", `${name}: ${value}`);
      args.push(url);
      return curl(args);
    } catch {
      throw error;
    }
  }
}

async function releaseInfo(tag = "latest") {
  const url =
    tag === "latest"
      ? `${RELEASE_API}/latest`
      : `${RELEASE_API}/tags/${encodeURIComponent(tag)}`;
  const release = await requestJson(url, githubHeaders());
  if (!release || !Array.isArray(release.assets))
    throw new Error("GitHub Release 数据不完整");
  return release;
}

async function digestFor(release, asset) {
  if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:"))
    return asset.digest.slice(7);
  const sums = release.assets.find((item) => item.name === "SHA256SUMS.txt");
  if (!sums) throw new Error("Release 缺少 SHA-256 摘要");
  const text = await requestText(sums.browser_download_url, {
    "user-agent": "msh-codexcpp",
  });
  const found = text
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find((parts) => parts[1] === asset.name);
  if (!found || !/^[a-f0-9]{64}$/i.test(found[0]))
    throw new Error(`SHA256SUMS 中没有 ${asset.name}`);
  return found[0].toLowerCase();
}

function pickAsset(release) {
  const names = assetCandidates();
  for (const name of names) {
    const asset = release.assets.find((item) => item.name === name);
    if (asset) return { asset, name };
  }
  throw new Error(
    `Release 中没有适用于 ${process.platform}/${process.arch} 的 Codex.cpp 文件`,
  );
}

function verifyDownload(temp, sha256, target) {
  const size = fs.statSync(temp).size;
  if (size < 1024 || size > DOWNLOAD_LIMIT) {
    fs.rmSync(temp, { force: true });
    throw new Error("Codex.cpp 下载文件异常");
  }
  const bytes = fs.readFileSync(temp);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== sha256) {
    fs.rmSync(temp, { force: true });
    throw new Error("Codex.cpp 下载校验失败，文件可能不完整");
  }
  if (process.platform === "win32") fs.rmSync(target, { force: true });
  fs.renameSync(temp, target);
  if (process.platform !== "win32") fs.chmodSync(target, 0o755);
  return bytes.length;
}

async function downloadAsset(asset, sha256, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomBytes(6).toString("hex")}.part`;
  try {
    const response = await fetch(asset.browser_download_url, {
      headers: { "user-agent": "msh-codexcpp" },
      signal: AbortSignal.timeout(300000),
    });
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
    if (!response.body) throw new Error("下载响应为空");
    const handle = await fs.promises.open(temp, "wx", 0o700);
    try {
      for await (const chunk of response.body) {
        if (fs.fstatSync(handle.fd).size > DOWNLOAD_LIMIT)
          throw new Error("Codex.cpp 文件过大");
        await handle.write(chunk);
      }
    } finally {
      await handle.close();
    }
    return verifyDownload(temp, sha256, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    try {
      curl(
        [
          "-sS",
          "-L",
          "--fail",
          "--max-time",
          "300",
          "-A",
          "msh-codexcpp",
          "-o",
          temp,
          asset.browser_download_url,
        ],
        { encoding: "buffer" },
      );
      return verifyDownload(temp, sha256, target);
    } catch {
      throw error;
    }
  }
}

export async function installCodexcpp(
  t,
  { force = false, tag = "latest", quiet = false } = {},
) {
  if (!quiet) process.stdout.write(`${t("codexcpp.checking")}\n`);
  const release = await releaseInfo(tag);
  const { asset, name } = pickAsset(release);
  const sha256 = await digestFor(release, asset);
  const installed = codexcppInstalled();
  const current = installed?.meta?.tag || "";
  if (!quiet)
    process.stdout.write(
      `${t("codexcpp.release", { tag: release.tag_name, asset: name })}\n`,
    );
  if (
    !force &&
    installed &&
    installed.meta?.sha256 === sha256 &&
    installed.meta?.tag === release.tag_name
  ) {
    if (!quiet)
      process.stdout.write(`${t("codexcpp.upToDate", { tag: current })}\n`);
    ensureMshSkill();
    return { binary: installed.binary, tag: release.tag_name, updated: false };
  }
  if (!quiet)
    process.stdout.write(
      `${t("codexcpp.downloading", { tag: release.tag_name })}\n`,
    );
  const binary = codexcppBinaryPath();
  const size = await downloadAsset(asset, sha256, binary);
  const meta = {
    tag: release.tag_name,
    asset: name,
    sha256,
    size,
    platform: process.platform,
    arch: process.arch,
    downloadedAt: new Date().toISOString(),
  };
  fs.mkdirSync(binDir(), { recursive: true, mode: 0o700 });
  const temp = `${metaFile()}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, metaFile());
  if (!quiet)
    process.stdout.write(
      `${t("codexcpp.installed", { tag: release.tag_name, file: binary })}\n`,
    );
  ensureMshSkill();
  return { binary, tag: release.tag_name, updated: true };
}

let ensurePromise = null;
export async function ensureCodexcpp(t) {
  const installed = codexcppInstalled();
  if (installed) {
    ensureMshSkill();
    return installed;
  }
  if (!ensurePromise) {
    process.stdout.write(`${t("codexcpp.firstRun")}\n`);
    ensurePromise = installCodexcpp(t, { quiet: true })
      .then((result) => {
        ensureMshSkill();
        return { binary: result.binary, meta: readCodexcppMeta() };
      })
      .finally(() => {
        ensurePromise = null;
      });
  }
  return ensurePromise;
}

export async function withCodexcpp(t, action) {
  const installed = await ensureCodexcpp(t);
  return action(installed);
}

export function launchCodexcpp(t, args) {
  return withCodexcpp(
    t,
    (installed) =>
      new Promise((resolve, reject) => {
        const child = spawn(installed.binary, args, {
          stdio: "inherit",
          cwd: process.cwd(),
          env: codexcppEnv(),
        });
        const onTerm = () => {
          if (child.exitCode === null) child.kill("SIGTERM");
        };
        process.once("SIGTERM", onTerm);
        const finish = (callback) => (value) => {
          process.off("SIGTERM", onTerm);
          callback(value);
        };
        child.on("error", finish(reject));
        child.on(
          "exit",
          finish((code) => resolve(code ?? 0)),
        );
      }),
  );
}

function ensureMshShim() {
  try {
    const entry = path.join(packageRoot, "cli/bin/msh.mjs");
    if (!fs.existsSync(entry)) return;
    const file = path.join(
      binDir(),
      process.platform === "win32" ? "msh.cmd" : "msh",
    );
    const body =
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`;
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === body) return;
    fs.mkdirSync(binDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, body, { mode: 0o755 });
  } catch {}
}

function codexcppEnv() {
  return {
    ...process.env,
    MSH_CODEXCPP: "1",
    PATH: `${binDir()}${path.delimiter}${process.env.PATH || ""}`,
  };
}

export function ensureMshSkill() {
  ensureMshShim();
  try {
    const source = path.join(
      packageRoot,
      "cli/assets/codex-skills/msh-config/SKILL.md",
    );
    if (!fs.existsSync(source)) return;
    const text = fs.readFileSync(source, "utf8");
    if (!text.includes("msh-managed-skill")) return;
    const target = path.join(os.homedir(), ".codex/skills/msh-config/SKILL.md");
    if (fs.existsSync(target)) {
      const existing = fs.readFileSync(target, "utf8");
      if (!existing.includes("msh-managed-skill") || existing === text) return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, text, { mode: 0o600 });
  } catch {}
}

export function findFreePort(preferred, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      const server = net.createServer();
      server.once("error", (error) => {
        if (error.code === "EADDRINUSE" && port !== 0) tryPort(0);
        else reject(error);
      });
      server.listen(port, host, () => {
        const actual = server.address().port;
        server.close((error) => (error ? reject(error) : resolve(actual)));
      });
    };
    tryPort(preferred);
  });
}

export function waitForCodexcpp(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const attempt = () => {
      fetch(`http://127.0.0.1:${port}/api/protocol`, {
        signal: AbortSignal.timeout(800),
      })
        .then((response) => {
          response.body?.cancel?.();
          if (response.ok) done(true);
        })
        .catch(() => {})
        .finally(() => {
          if (settled) return;
          if (Date.now() >= deadline) return done(false);
          setTimeout(attempt, 250);
        });
    };
    attempt();
  });
}

export function startCodexcppWeb({ binary, root, port, args = [], t }) {
  const child = spawn(
    binary,
    ["web", "--root", root, "--port", String(port), ...args],
    {
      stdio: "inherit",
      cwd: root,
      env: codexcppEnv(),
    },
  );
  child.on("error", (error) => {
    process.stderr.write(`${t("common.error")}: ${error.message}\n`);
  });
  return child;
}

export function readCodexcppState() {
  try {
    const stat = fs.lstatSync(stateFile());
    if (!stat.isFile() || stat.size > 4096) return null;
    return JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  } catch {
    return null;
  }
}

export function writeCodexcppState(value) {
  fs.mkdirSync(appPaths.base, { recursive: true, mode: 0o700 });
  const temp = `${stateFile()}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.renameSync(temp, stateFile());
}

export function clearCodexcppState() {
  fs.rmSync(stateFile(), { force: true });
}

export function stopCodexcppState() {
  const state = readCodexcppState();
  if (!state || !Number.isInteger(state.pid)) return false;
  try {
    process.kill(state.pid, "SIGTERM");
    clearCodexcppState();
    return true;
  } catch {
    clearCodexcppState();
    return false;
  }
}

function optionValue(args, name) {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && index + 1 < args.length) return args[index + 1];
    if (args[index].startsWith(`${name}=`))
      return args[index].slice(name.length + 1);
  }
  return null;
}

function hasOption(args, name) {
  return args.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

function writeServeTunnel(t, port) {
  const config = readTunnelConfig();
  if (!config) throw new Error(t("cf.missing"));
  const binary = cloudflaredPath();
  if (!binary) throw new Error(t("cf.missing"));
  const text = fs.readFileSync(config.file, "utf8");
  const rewritten = text.replace(
    /^(\s*(?:-\s*)?service:\s*)https?:\/\/\S+.*$/gm,
    `$1http://127.0.0.1:${port}`,
  );
  const file = path.join(appPaths.base, "cloudflared", "codexcpp.yml");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, rewritten, { mode: 0o600 });
  return { binary, file, domain: config.domain };
}

export async function runCodexcppServe(t, { mode = "serve", args = [] } = {}) {
  const installed = await ensureCodexcpp(t);
  const explicitPort = optionValue(args, "--port");
  const explicitHost = optionValue(args, "--host");
  const explicitState = optionValue(args, "--state-dir");
  let port = explicitPort ? Number(explicitPort) : 8766;
  if (!explicitPort) port = await findFreePort(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("端口必须是 1..65535");
  const stateDir =
    explicitState || path.join(appPaths.base, "codexcpp", "team");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const host = explicitHost || (mode === "all" ? "0.0.0.0" : "127.0.0.1");
  const forwarded = args;
  const launchArgs = ["serve"];
  if (!hasOption(args, "--state-dir")) launchArgs.push("--state-dir", stateDir);
  if (!hasOption(args, "--host")) launchArgs.push("--host", host);
  if (!hasOption(args, "--port")) launchArgs.push("--port", String(port));
  launchArgs.push(...forwarded);
  const child = spawn(installed.binary, launchArgs, {
    stdio: "inherit",
    cwd: process.cwd(),
    env: codexcppEnv(),
  });
  let tunnel = null;
  let tunnelInfo = null;
  const management =
    hasOption(args, "--add-user") || hasOption(args, "--revoke-user");
  const stop = () => {
    tunnel?.kill("SIGTERM");
    if (child.exitCode === null) child.kill("SIGTERM");
  };
  const onSignal = () => stop();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    if (!management && mode === "cf") {
      const ready = await waitForCodexcpp(port);
      if (!ready) throw new Error(t("codexcpp.serveNotReady"));
      tunnelInfo = writeServeTunnel(t, port);
      process.stdout.write(
        `${t("cf.startingTunnel")} (${tunnelInfo.domain})\n`,
      );
      tunnel = spawn(
        tunnelInfo.binary,
        ["--config", tunnelInfo.file, "tunnel", "run"],
        { stdio: "inherit" },
      );
      tunnel.on("exit", () => {
        if (child.exitCode === null) child.kill("SIGTERM");
      });
    }
    if (!management)
      process.stdout.write(
        `${t("codexcpp.serveStarted", {
          url:
            mode === "cf"
              ? `https://${tunnelInfo?.domain || ""}`
              : `http://${host}:${port}`,
        })}\n${t("codexcpp.serveAccounts", { dir: stateDir })}\n`,
      );
    return await new Promise((resolve) => {
      child.on("error", () => resolve(1));
      child.on("exit", (code) => resolve(code ?? 0));
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    tunnel?.kill("SIGTERM");
    if (child.exitCode === null) child.kill("SIGTERM");
  }
}
