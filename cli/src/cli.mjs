import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  APP_VERSION,
  VERSION_LABEL,
  BUILD_NUMBER,
} from "../../server/version.mjs";
import {
  appPaths,
  databasePath,
  instanceState,
  isProcessAlive,
  launcherEntry,
  loadConfig,
  openBrowser,
  openDatabase,
  packageRoot,
  readSettings,
  runningInstance,
  settingsFile,
  spawnLauncher,
  updateConfig,
} from "./runtime.mjs";
import { normalizeLanguage, translator } from "./i18n.mjs";
import {
  configureApi,
  issueCode,
  listAccounts,
  runCheck,
  setLanguage,
  setWebsite,
} from "./ops.mjs";
import { togglePower } from "./power.mjs";
import {
  configureTunnel,
  installCloudflared,
  readTunnelConfig,
  startTunnel,
} from "./cloudflared.mjs";
import { openAdmin } from "./admin.mjs";
import { runMcpServer } from "./mcp.mjs";
import { runBlack, runConfig, runProtect } from "./config.mjs";
import {
  CODEX_ALIASES,
  clearCodexcppState,
  codexcppInstalled,
  ensureCodexcpp,
  findFreePort,
  installCodexcpp,
  launchCodexcpp,
  readCodexcppState,
  runCodexcppServe,
  startCodexcppWeb,
  stopCodexcppState,
  waitForCodexcpp,
  writeCodexcppState,
} from "./codexcpp.mjs";

const VALUE_FLAGS = new Set(["language", "power"]);
const SKIP_FLAGS = new Set(["headless", "no-browser", "msh"]);
const MES_WEB_MODES = new Map([
  ["local-with-codexcpp", "local"],
  ["lwc", "local"],
  ["cf-with-codexcpp", "cf"],
  ["cwc", "cf"],
  ["all-with-codexcpp", "all"],
  ["awc", "all"],
]);
const MES_COMMANDS = new Set([
  "power",
  "local",
  "all",
  "cf",
  "cfinstall",
  "cfset",
  "website",
  "code",
  "api",
  "list",
  "check",
  "manger",
  "manager",
  "mcp",
  "github",
  "language",
  "version",
  "install",
  "change",
  "stop",
  "status",
  "help",
  "black",
  "protect",
  "config",
  ...MES_WEB_MODES.keys(),
]);

/** msh 命令前可以写 --、- 或什么都不写。 */
function unflag(token) {
  if (typeof token !== "string") return "";
  if (token.startsWith("--")) return token.slice(2);
  if (token.startsWith("-")) return token.slice(1);
  return token;
}

function parse(argv) {
  const options = { flags: new Set(), values: {}, words: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      options.words.push(...argv.slice(index + 1));
      break;
    }
    const name = unflag(token);
    if (token.startsWith("-") && name) {
      if (
        VALUE_FLAGS.has(name) &&
        argv[index + 1] !== undefined &&
        !argv[index + 1].startsWith("-")
      ) {
        options.values[name] = argv[index + 1];
        index += 1;
      } else options.flags.add(name);
    } else options.words.push(token);
  }
  return options;
}

function findNamedCommand(argv, names) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const name = unflag(token);
    if (names.has(name)) return { index, name, args: argv.slice(index + 1) };
    if (token.startsWith("-")) {
      if (SKIP_FLAGS.has(name)) continue;
      if (MES_COMMANDS.has(name)) return null;
      continue;
    }
    return null;
  }
  return null;
}

function commandArgs(options, name) {
  return options.words[0] === name ? options.words.slice(1) : options.words;
}

function optionValue(args, name) {
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (current === name && index + 1 < args.length) return args[index + 1];
    if (current.startsWith(`${name}=`)) return current.slice(name.length + 1);
  }
  return null;
}

function codexWebArgs(args) {
  const reserved = new Set(["root", "port", "host", "web-dir"]);
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    const name = unflag(args[index]);
    if (reserved.has(name)) {
      index += 1;
      continue;
    }
    if ([...reserved].some((option) => name.startsWith(`${option}=`))) continue;
    if (SKIP_FLAGS.has(name)) continue;
    result.push(args[index]);
  }
  return result;
}

function help(t) {
  const rows = [
    ["--local", t("help.describe.local")],
    ["--all", t("help.describe.all")],
    ["--cf", t("help.describe.cf")],
    ["--cfinstall", t("help.describe.cfinstall")],
    ["--cfset", t("help.describe.cfset")],
    ["--website", t("help.describe.website")],
    ["--code", t("help.describe.code")],
    ["--api", t("help.describe.api")],
    ["--list", t("help.describe.list")],
    ["--check", t("help.describe.check")],
    ["--manger", t("help.describe.manger")],
    ["--mcp", t("help.describe.mcp")],
    ["--github", t("help.describe.github")],
    ["--language <zh|en> [--msh]", t("help.describe.language")],
    ["--version", t("help.describe.version")],
    ["--install [codexcpp]", t("help.describe.install")],
    ["--change [codexcpp]", t("help.describe.change")],
    ["--stop", t("help.describe.stop")],
    ["--status", t("help.describe.status")],
    ["--power [on|off]", t("help.describe.power")],
    ["--black [add|remove|list|on|off]", t("help.describe.black")],
    ["--protect [on|off|set|status]", t("help.describe.protect")],
    ["--config [list|get|set|unset]", t("help.describe.config")],
  ];
  const codexRows = [
    ["--codexcpp | --cxcpp | --tccodex | --ccpp", t("help.codex.cli")],
    ["--local-with-codexcpp | --lwc [--root DIR]", t("help.codex.local")],
    ["--cf-with-codexcpp | --cwc [--root DIR]", t("help.codex.cf")],
    ["--all-with-codexcpp | --awc [--root DIR]", t("help.codex.all")],
    ["--codexcpp web --root DIR [--port N]", t("help.codex.web")],
    ["--codexcpp serve [--state-dir DIR]", t("help.codex.serve")],
    ["--codexcpp serve cf | all", t("help.codex.serveMode")],
    ["--install codexcpp", t("help.codex.install")],
  ];
  const lines = [
    "",
    `  ${t("cli.title")}  ${VERSION_LABEL}`,
    "",
    `  ${t("help.intro")}`,
    "",
    `  ${t("help.usage")}:  msh <command>`,
    `  ${t("help.prefixNote")}`,
    "",
    `${t("help.commands")}:`,
    ...rows.map(([flag, text]) => `  ${flag.padEnd(40)}${text}`),
    "",
    `${t("help.examples")}:`,
    "  msh local",
    "  msh --lwc",
    "  msh codexcpp web --root .",
    "  msh install codexcpp",
    "",
    t("help.codex.title"),
    ...codexRows.map(([flag, text]) => `  ${flag.padEnd(46)}${text}`),
    "",
    t("help.codex.note"),
    "",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function registryJson(url) {
  try {
    const result = spawnSync(
      "curl",
      ["-sS", "-L", "--fail", "--max-time", "30", url],
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
    if (result.status !== 0) throw new Error("curl failed");
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function newerVersion(latest, current) {
  const parse = (value) =>
    String(value || "")
      .replace(/^v/, "")
      .split("-")[0]
      .split(".")
      .map((part) => Number(part) || 0);
  const next = parse(latest);
  const now = parse(current);
  for (let index = 0; index < 3; index += 1)
    if (next[index] !== now[index]) return next[index] > now[index];
  return false;
}

function version(t, config) {
  const installed = codexcppInstalled();
  process.stdout.write(
    [
      `${t("version.label")}: ${APP_VERSION} (build${BUILD_NUMBER})`,
      `${t("version.node")}: ${process.versions.node}`,
      `${t("version.platform")}: ${process.platform}/${process.arch}`,
      `${t("version.config")}: ${appPaths.config}`,
      `${t("version.data")}: ${config?.DATA_DIR || path.join(appPaths.base, "data")}`,
      `${t("version.codexcpp")}: ${
        installed?.meta?.tag || t("codexcpp.notInstalled")
      }`,
      "",
    ].join("\n"),
  );
}

async function waitForHealth(url, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${url}/api/health`, {
        signal: AbortSignal.timeout(800),
      });
      if (response.ok) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

async function startServer(
  config,
  t,
  {
    host,
    port,
    tunnel = false,
    headless = false,
    noBrowser = false,
    env = {},
    openPath = "",
  } = {},
) {
  if (host && host !== "0.0.0.0" && host !== "::" && host !== config.HOST)
    updateConfig({ HOST: host });
  const servePort = Number(port || config.PORT);
  const url = `http://127.0.0.1:${servePort}`;
  const existing = runningInstance();
  if (existing) {
    process.stdout.write(
      `${t("status.running", { pid: existing.pid, url: existing.url || url })}\n`,
    );
    return 0;
  }
  if (tunnel) {
    const tunnelConfig = readTunnelConfig();
    if (!tunnelConfig) throw new Error(t("cf.missing"));
  }
  process.stdout.write(`${t("common.starting")}\n`);
  const silent = headless || noBrowser || Boolean(openPath);
  const portOverride = port
    ? { MSH_PORT: String(servePort), MSH_PORT_STRICT: "1" }
    : {};
  const child = spawnLauncher(silent ? ["--headless"] : [], {
    MSH_SETTINGS_FILE: settingsFile(),
    ...(host ? { MSH_HOST: host } : {}),
    ...(tunnel ? { TRUST_PROXY_HOPS: config.TRUST_PROXY_HOPS || "1" } : {}),
    ...portOverride,
    ...env,
  });
  let tunnelChild = null;
  if (tunnel) {
    void waitForHealth(url).then((ok) => {
      if (!ok) {
        process.stderr.write(`${t("common.browserHint", { url })}\n`);
        return;
      }
      try {
        tunnelChild = startTunnel(t, { port: servePort });
        tunnelChild.on("exit", () => {
          if (child.exitCode === null) child.kill("SIGTERM");
        });
      } catch (error) {
        process.stderr.write(`${error.message}\n`);
      }
    });
  } else if (openPath && !headless && !noBrowser) {
    void waitForHealth(url).then((ok) => {
      if (ok) openBrowser(`${url}${openPath}`);
      else process.stderr.write(`${t("common.browserHint", { url })}\n`);
    });
  }
  const code = await new Promise((resolve) =>
    child.on("exit", (value) => resolve(value ?? 0)),
  );
  tunnelChild?.kill("SIGTERM");
  return code;
}

function mesUrls(mode, t) {
  if (mode === "cf") {
    const tunnel = readTunnelConfig();
    if (tunnel) {
      const base = `https://${tunnel.domain}`;
      return [
        t("codexcpp.mesUrl", { url: base }),
        t("codexcpp.statusUrl", { url: `${base}/status` }),
        t("codexcpp.webUrl", { url: `${base}/codexcpp` }),
      ].join("\n");
    }
  }
  return [
    t("codexcpp.mesUrl", { url: "http://127.0.0.1:12306" }),
    t("codexcpp.statusUrl", { url: "http://127.0.0.1:12306/status" }),
    t("codexcpp.webUrl", { url: "http://127.0.0.1:12306/codexcpp" }),
  ].join("\n");
}

async function startWebWithCodex(
  t,
  config,
  { mode, rawArgs, headless, noBrowser },
) {
  if (runningInstance()) throw new Error(t("codexcpp.stopFirst"));
  const root = path.resolve(optionValue(rawArgs, "--root") || process.cwd());
  const installed = await ensureCodexcpp(t);
  stopCodexcppState();
  const port = await findFreePort(12307);
  const child = startCodexcppWeb({
    binary: installed.binary,
    root,
    port,
    args: codexWebArgs(rawArgs),
    t,
  });
  writeCodexcppState({
    pid: child.pid,
    port,
    url: `http://127.0.0.1:${port}`,
    root,
    startedAt: new Date().toISOString(),
  });
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  const stopAll = () => {
    try {
      spawnSync(process.execPath, [launcherEntry, "--stop"], {
        stdio: "ignore",
      });
    } catch {}
    if (child.exitCode === null) child.kill("SIGTERM");
  };
  process.once("SIGINT", stopAll);
  process.once("SIGTERM", stopAll);
  try {
    const ready = await waitForCodexcpp(port);
    if (!ready || exited) throw new Error(t("codexcpp.notReady", { port }));
    process.stdout.write(
      `${t("codexcpp.ready", { url: `http://127.0.0.1:${port}` })}\n`,
    );
    process.stdout.write(`${mesUrls(mode, t)}\n`);
    return await startServer(config, t, {
      host: mode === "all" ? "0.0.0.0" : "127.0.0.1",
      port: 12306,
      tunnel: mode === "cf",
      headless: true,
      noBrowser: noBrowser || headless,
      openPath: "/codexcpp",
      env: {
        CODEXCPP_URL: `http://127.0.0.1:${port}`,
        ...(mode === "local" ? {} : { CODEXCPP_REQUIRE_AUTH: "1" }),
      },
    });
  } finally {
    process.off("SIGINT", stopAll);
    process.off("SIGTERM", stopAll);
    if (child.exitCode === null) child.kill("SIGTERM");
    clearCodexcppState();
  }
}

export async function main(argv = process.argv.slice(2)) {
  // 允许 `msh --rubbish | head` 这类用法提前关闭管道而不打印堆栈。
  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
  });
  const options = parse(argv);
  const stored = readSettings();
  let config = null;
  const language = normalizeLanguage(
    stored.cliLanguage || process.env.MSH_LANGUAGE || "zh",
  );
  const t = translator(language);

  const has = (...names) =>
    names.some(
      (name) => options.flags.has(name) || Object.hasOwn(options.values, name),
    );
  const headless = has("headless") || has("no-browser");
  const codexInvocation = findNamedCommand(argv, CODEX_ALIASES);
  const webInvocation = findNamedCommand(argv, new Set(MES_WEB_MODES.keys()));
  const command =
    options.words[0] ||
    [...options.flags].find((flag) => MES_COMMANDS.has(flag)) ||
    [...options.flags].find((flag) => flag !== "msh") ||
    "";

  // 彩蛋：不写进帮助与文档，也不读取配置。
  if (has("rubbish")) {
    const words =
      "rubbish beach dish peach biscuit booger cue-beach beach-airlines lzc j**";
    process.stdout.write(
      `${Array.from({ length: 10000 }, (_, index) => `${index + 1} ${words}`).join("\n")}\n`,
    );
    return;
  }
  if (has("lzc")) {
    process.stdout.write("lzc like j\n".repeat(10000));
    return;
  }
  if (has("tz")) {
    process.stdout.write("520\n".repeat(520));
    return;
  }
  if (has("wwx")) {
    process.stdout.write("zyy\n");
    return;
  }
  if (argv.filter((value) => value === "--version").length >= 5) {
    process.stdout.write("版本号念五遍，那就把 Claude Code 装上。\n");
    spawnSync("npm", ["install", "-g", "@anthropic-ai/claude-code"], {
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    return;
  }

  if (
    has("install") ||
    has("change") ||
    command === "install" ||
    command === "change"
  ) {
    if (has("help") || has("h")) {
      help(t);
      return;
    }
    const codexTarget =
      options.words
        .filter((word) => word !== "install" && word !== "change")
        .some((word) => CODEX_ALIASES.has(unflag(word))) ||
      [...options.flags].some((flag) => CODEX_ALIASES.has(flag));
    if (codexTarget) {
      try {
        await installCodexcpp(t, { force: has("change") || has("force") });
      } catch (error) {
        process.stderr.write(`${t("common.error")}: ${error.message}\n`);
        process.exitCode = 1;
      }
      return;
    }
    const current = APP_VERSION.replace(/^v/, "");
    const registry = "https://registry.npmjs.org/@turtlelnc%2fmsh/latest";
    let latest = "";
    try {
      const response = await fetch(registry, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      latest = String((await response.json()).version || "");
    } catch (error) {
      const fallback = registryJson(registry);
      if (!fallback) throw new Error(`无法从 npmjs 检查更新：${error.message}`);
      latest = String(fallback.version || "");
    }
    process.stdout.write(`当前版本：${current}\n最新版本：${latest}\n`);
    const newer = newerVersion(latest, current);
    if (!newer && !has("change")) {
      process.stdout.write("已经是最新版本，无需更新。\n");
      return;
    }
    process.stdout.write(
      `${newer ? "发现新版本，正在更新…" : "重新安装最新版本…"}\n`,
    );
    const result = spawnSync(
      "npm",
      ["install", "-g", "@turtlelnc/msh@latest"],
      {
        stdio: "inherit",
        shell: process.platform === "win32",
      },
    );
    if (result.status !== 0)
      throw new Error(
        "更新失败，请手动运行 npm install -g @turtlelnc/msh@latest",
      );
    process.stdout.write("更新完成，重新打开终端后生效。\n");
    return;
  }

  const isHelp =
    (!command || has("help") || has("h") || options.words[0] === "help") &&
    !codexInvocation;
  const isVersion =
    (has("version") || command === "version") && !codexInvocation;
  const configCommand = ["black", "protect", "config"].includes(command);
  let loadError = null;
  if (!isHelp && !isVersion && !codexInvocation && !configCommand) {
    try {
      config = loadConfig();
    } catch (error) {
      loadError = error;
    }
  }
  const openDb = () => openDatabase(config);

  try {
    if (loadError) throw loadError;
    if (isHelp) {
      help(t);
      return;
    }
    if (isVersion) {
      version(t, config);
      return;
    }
    if (codexInvocation) {
      const args = codexInvocation.args;
      if (unflag(args[0] || "") === "serve") {
        const modeArg = unflag(args[1] || "");
        const mode =
          modeArg === "cf" ? "cf" : modeArg === "all" ? "all" : "serve";
        const rest = mode === "serve" ? args.slice(1) : args.slice(2);
        process.exitCode = await runCodexcppServe(t, { mode, args: rest });
        return;
      }
      process.exitCode = await launchCodexcpp(t, args);
      return;
    }
    if (webInvocation) {
      process.exitCode = await startWebWithCodex(t, config, {
        mode: MES_WEB_MODES.get(webInvocation.name),
        rawArgs: webInvocation.args,
        headless,
        noBrowser: has("no-browser"),
      });
      return;
    }
    if (has("black") || command === "black") {
      runBlack(t, commandArgs(options, "black"));
      return;
    }
    if (has("protect") || command === "protect") {
      runProtect(t, commandArgs(options, "protect"));
      return;
    }
    if (has("config") || command === "config") {
      runConfig(t, commandArgs(options, "config"));
      return;
    }
    if (has("github") || command === "github") {
      openBrowser("https://github.com/turtlelnc/MES-Homework");
      process.stdout.write("https://github.com/turtlelnc/MES-Homework\n");
      return;
    }
    if (has("check") || command === "check") {
      const db = openDb();
      const ok = await runCheck(db, config, t);
      db?.close();
      process.exitCode = ok ? 0 : 1;
      return;
    }
    if (has("language") || command === "language") {
      const value =
        options.values.language || commandArgs(options, "language")[0] || "";
      const result = setLanguage(value, { cliOnly: has("msh") }, t);
      const next = translator(result.lang);
      process.stdout.write(
        `${result.cliOnly ? next("lang.cli", { lang: result.lang }) : next("lang.server", { lang: result.server })}\n`,
      );
      return;
    }
    if (has("code") || command === "code") {
      const db = openDb();
      if (!db) throw new Error(`${t("common.error")}: ${databasePath(config)}`);
      await issueCode(db, t);
      db.close();
      return;
    }
    if (has("api") || command === "api") {
      const db = openDb();
      if (!db) throw new Error(`${t("common.error")}: ${databasePath(config)}`);
      await configureApi(db, config, t);
      db.close();
      return;
    }
    if (has("list") || command === "list") {
      const db = openDb();
      listAccounts(db, t);
      db?.close();
      return;
    }
    if (has("power") || command === "power") {
      const explicit = options.values.power || commandArgs(options, "power")[0];
      process.stdout.write(`${togglePower(t, explicit)}\n`);
      return;
    }
    if (has("stop") || command === "stop") {
      process.stdout.write(`${t("common.stopping")}\n`);
      stopCodexcppState();
      const result = spawnSync(process.execPath, [launcherEntry, "--stop"], {
        stdio: "inherit",
      });
      process.exitCode = result.status ?? 1;
      return;
    }
    if (has("status") || command === "status") {
      const state = instanceState();
      const alive = state && isProcessAlive(state.pid);
      process.stdout.write(
        `${alive ? t("status.running", { pid: state.pid, url: state.url }) : t("status.stopped")}\n`,
      );
      const codex = readCodexcppState();
      if (codex && isProcessAlive(codex.pid))
        process.stdout.write(
          `${t("codexcpp.statusRunning", { url: codex.url })}\n`,
        );
      return;
    }
    if (has("cfinstall") || command === "cfinstall") {
      await installCloudflared(t);
      return;
    }
    if (has("cfset") || command === "cfset") {
      await configureTunnel(t, Number(config.PORT));
      return;
    }
    if (
      has("manger", "manager") ||
      command === "manger" ||
      command === "manager"
    ) {
      const db = openDb();
      if (!db) throw new Error(`${t("common.error")}: ${databasePath(config)}`);
      await openAdmin(db, config, t);
      return;
    }
    if (has("mcp") || command === "mcp") {
      const db = openDb();
      runMcpServer({ db, config, instance: runningInstance() });
      return;
    }
    if (has("website") || command === "website") {
      const db = openDb();
      if (!config.APP_ORIGIN) await setWebsite(config, t);
      else
        process.stdout.write(
          `${t("website.current", { origin: config.APP_ORIGIN })}\n`,
        );
      db?.close();
      process.exitCode = await startServer(loadConfig(), t, {
        host: "127.0.0.1",
      });
      return;
    }
    if (has("all") || command === "all") {
      process.stdout.write(`${t("all.mode")}\n${t("all.warning")}\n`);
      process.exitCode = await startServer(config, t, {
        host: "0.0.0.0",
        headless,
      });
      return;
    }
    if (has("cf") || command === "cf") {
      process.stdout.write(`${t("local.mode")}\n`);
      process.exitCode = await startServer(config, t, {
        host: "127.0.0.1",
        headless,
        tunnel: true,
      });
      return;
    }
    if (has("local") || command === "local") {
      process.stdout.write(`${t("local.mode")}\n`);
      process.exitCode = await startServer(config, t, {
        host: "127.0.0.1",
        headless,
      });
      return;
    }
    process.stderr.write(`${t("common.unknownCommand", { cmd: command })}\n`);
    help(t);
    process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${t("common.error")}: ${error.message}\n`);
    process.exitCode = 1;
  }
}
