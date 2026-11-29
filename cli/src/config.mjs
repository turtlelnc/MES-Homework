import fs from "node:fs";
import { parseEnv } from "node:util";
import {
  appPaths,
  loadConfig,
  readSettings,
  removeConfigKeys,
  settingsFile,
  updateConfig,
  writeSettings,
} from "./runtime.mjs";
import {
  normalizeBlacklist,
  normalizeProtect,
  parseRule,
} from "../../server/traffic-guards.mjs";

export const PROTECTED_ENV = new Set(["APP_SECRET", "DATA_DIR", "NODE_ENV"]);
const PROTECTED_SETTINGS = new Set(["security"]);
const SECRET_KEY = /(SECRET|TOKEN|PASSWORD|API_KEY|_KEY$)/i;

const isEnvKey = (key) => /^[A-Z][A-Z0-9_]*$/.test(key);
const secret = (value) =>
  value === undefined || value === "" ? "" : "<hidden>";

function readExplicit() {
  try {
    const stat = fs.lstatSync(appPaths.config);
    if (!stat.isFile() || stat.size > 1024 * 1024) return {};
    return parseEnv(fs.readFileSync(appPaths.config, "utf8"));
  } catch {
    return {};
  }
}

function settingsValue(key) {
  const parts = key.split(".");
  let value = readSettings();
  for (const part of parts) {
    if (!value || typeof value !== "object" || !(part in value))
      return undefined;
    value = value[part];
  }
  return value;
}

function setSettingsValue(key, value) {
  const parts = key.split(".");
  if (PROTECTED_SETTINGS.has(parts[0]))
    throw new Error(`配置项 ${parts[0]} 由 msh black / msh protect 管理`);
  const next = structuredClone(readSettings());
  let cursor = next;
  for (const part of parts.slice(0, -1)) {
    if (!cursor[part] || typeof cursor[part] !== "object") cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts.at(-1)] = value;
  writeSettings(next);
}

function unsetSettingsValue(key) {
  const parts = key.split(".");
  if (PROTECTED_SETTINGS.has(parts[0]))
    throw new Error(`配置项 ${parts[0]} 由 msh black / msh protect 管理`);
  const next = structuredClone(readSettings());
  let cursor = next;
  for (const part of parts.slice(0, -1)) {
    if (!cursor[part] || typeof cursor[part] !== "object") return false;
    cursor = cursor[part];
  }
  if (!(parts.at(-1) in cursor)) return false;
  delete cursor[parts.at(-1)];
  writeSettings(next);
  return true;
}

function display(key, value) {
  if (value === undefined) return "(未设置)";
  if (typeof value === "object") return JSON.stringify(value);
  return SECRET_KEY.test(key) ? secret(value) : String(value);
}

export function runConfig(t, args) {
  const [action = "list", key, ...rest] = args;
  if (action === "path") {
    process.stdout.write(`${appPaths.config}\n${settingsFile()}\n`);
    return;
  }
  if (action === "list" || action === "ls") {
    let config = {};
    try {
      config = loadConfig();
    } catch {
      config = readExplicit();
    }
    process.stdout.write(`${t("config.title")}\n`);
    process.stdout.write(`  ${appPaths.config}\n`);
    const keys = Object.keys(config)
      .filter((name) => isEnvKey(name))
      .sort();
    for (const name of keys)
      process.stdout.write(`  ${name}=${display(name, config[name])}\n`);
    process.stdout.write(`\n${t("config.preferences")}\n  ${settingsFile()}\n`);
    const settings = readSettings();
    const names = Object.keys(settings).sort();
    if (!names.length) process.stdout.write(`  ${t("config.empty")}\n`);
    for (const name of names)
      process.stdout.write(`  ${name}=${display(name, settings[name])}\n`);
    return;
  }
  if (action === "get") {
    if (!key) throw new Error(t("config.needKey"));
    if (isEnvKey(key)) {
      const explicit = readExplicit();
      const value =
        key in explicit
          ? explicit[key]
          : (() => {
              try {
                return loadConfig()[key];
              } catch {
                return undefined;
              }
            })();
      process.stdout.write(`${display(key, value)}\n`);
      return;
    }
    process.stdout.write(`${display(key, settingsValue(key))}\n`);
    return;
  }
  if (action === "set") {
    if (!key || rest.length === 0) throw new Error(t("config.needValue"));
    const value = rest.join(" ");
    if (isEnvKey(key)) {
      if (PROTECTED_ENV.has(key))
        throw new Error(t("config.protected", { key }));
      if (key === "PORT") {
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
          throw new Error(t("config.badPort"));
      }
      if (/[\r\n]/.test(value)) throw new Error(t("config.badValue"));
      updateConfig({ [key]: value });
      process.stdout.write(`${t("config.saved", { key })}\n`);
      process.stdout.write(`${t("config.restart")}\n`);
      return;
    }
    let parsed = value;
    try {
      parsed = JSON.parse(value);
    } catch {}
    setSettingsValue(key, parsed);
    process.stdout.write(`${t("config.saved", { key })}\n`);
    return;
  }
  if (action === "unset" || action === "delete") {
    if (!key) throw new Error(t("config.needKey"));
    if (isEnvKey(key)) {
      if (PROTECTED_ENV.has(key))
        throw new Error(t("config.protected", { key }));
      removeConfigKeys([key]);
    } else {
      unsetSettingsValue(key);
    }
    process.stdout.write(`${t("config.removed", { key })}\n`);
    return;
  }
  throw new Error(t("config.usage"));
}

function security() {
  const raw = readSettings().security;
  return {
    blacklist: normalizeBlacklist(raw?.blacklist),
    protect: normalizeProtect(raw?.protect),
  };
}

function saveSecurity(next) {
  const current = readSettings();
  writeSettings({
    ...current,
    security: {
      ...(current.security || {}),
      ...next,
    },
  });
}

function formatRule(rule) {
  return rule;
}

export function runBlack(t, args) {
  const [action = "status", ...values] = args;
  const read = () => security().blacklist;
  const current = read();
  const status = () => {
    const state = read();
    process.stdout.write(
      [
        t("black.title"),
        `  ${t("black.enabled")}: ${state.enabled ? t("common.yes") : t("common.no")}`,
        `  ${t("black.entries")}: ${state.entries.length}`,
        ...state.entries.map((rule) => `    ${formatRule(rule)}`),
        "",
        t("black.hint"),
      ].join("\n") + "\n",
    );
  };
  if (["status", "list", "ls"].includes(action)) {
    status();
    return;
  }
  if (action === "on" || action === "off") {
    saveSecurity({
      blacklist: {
        ...current,
        enabled: action === "on",
        updatedAt: new Date().toISOString(),
      },
    });
    process.stdout.write(
      `${t("black.title")}: ${action === "on" ? t("common.yes") : t("common.no")}\n`,
    );
    return;
  }
  if (action === "clear") {
    saveSecurity({
      blacklist: {
        ...current,
        entries: [],
        updatedAt: new Date().toISOString(),
      },
    });
    process.stdout.write(`${t("black.cleared")}\n`);
    return;
  }
  if (action === "add" || action === "remove" || action === "delete") {
    if (!values.length) throw new Error(t("black.needIp"));
    const rules = values.map((value) => {
      if (!parseRule(value)) throw new Error(t("black.badIp", { ip: value }));
      return value.trim().toLowerCase();
    });
    let entries;
    if (action === "add") {
      entries = [...new Set([...current.entries, ...rules])];
    } else {
      const wanted = new Set(rules);
      entries = current.entries.filter((rule) => !wanted.has(rule));
    }
    saveSecurity({
      blacklist: {
        ...current,
        enabled: action === "add" ? true : current.enabled,
        entries,
        updatedAt: new Date().toISOString(),
      },
    });
    process.stdout.write(
      `${t(action === "add" ? "black.added" : "black.removed", {
        count: rules.length,
      })}\n`,
    );
    status();
    return;
  }
  if (parseRule(action)) {
    const rules = [action, ...values].map((value) => {
      if (!parseRule(value)) throw new Error(t("black.badIp", { ip: value }));
      return value.trim().toLowerCase();
    });
    saveSecurity({
      blacklist: {
        ...current,
        enabled: true,
        entries: [...new Set([...current.entries, ...rules])],
        updatedAt: new Date().toISOString(),
      },
    });
    process.stdout.write(`${t("black.added", { count: rules.length })}\n`);
    status();
    return;
  }
  throw new Error(t("black.usage"));
}

export function runProtect(t, args) {
  const [action = "status", ...values] = args;
  const read = () => security().protect;
  const current = read();
  const status = () => {
    const state = read();
    process.stdout.write(
      [
        t("protect.title"),
        `  ${t("protect.enabled")}: ${state.enabled ? t("common.yes") : t("common.no")}`,
        `  ${t("protect.max")}: ${state.max}`,
        `  ${t("protect.window")}: ${state.windowMs / 1000}s`,
        `  ${t("protect.block")}: ${state.blockMs / 1000}s`,
        "",
        t("protect.hint"),
      ].join("\n") + "\n",
    );
  };
  if (["status", "list", "ls"].includes(action)) {
    status();
    return;
  }
  if (action === "on" || action === "off") {
    saveSecurity({
      protect: {
        ...current,
        enabled: action === "on",
        updatedAt: new Date().toISOString(),
      },
    });
    process.stdout.write(
      `${t("protect.title")}: ${action === "on" ? t("common.yes") : t("common.no")}\n`,
    );
    return;
  }
  if (action === "reset") {
    saveSecurity({
      protect: { ...normalizeProtect({}), updatedAt: new Date().toISOString() },
    });
    process.stdout.write(`${t("protect.reset")}\n`);
    return;
  }
  if (action === "set") {
    const max = Number(values[0]);
    const window = Number(values[1]);
    const block =
      values[2] === undefined ? current.blockMs / 1000 : Number(values[2]);
    if (!Number.isInteger(max) || max < 1 || max > 1000000)
      throw new Error(t("protect.badNumbers"));
    if (!Number.isFinite(window) || window < 1 || window > 3600)
      throw new Error(t("protect.badNumbers"));
    if (!Number.isFinite(block) || block < 1 || block > 86400)
      throw new Error(t("protect.badNumbers"));
    saveSecurity({
      protect: normalizeProtect({
        ...current,
        enabled: true,
        max,
        windowMs: Math.round(window * 1000),
        blockMs: Math.round(block * 1000),
      }),
    });
    process.stdout.write(`${t("protect.saved")}\n`);
    status();
    return;
  }
  throw new Error(t("protect.usage"));
}
