import fs from "node:fs";
import net from "node:net";

// IP blacklist and per-IP request limiting. Configuration lives in msh.json so
// `msh black` / `msh protect` can change it while the server is running.
const DEFAULT_PROTECT = {
  enabled: false,
  windowMs: 60000,
  max: 120,
  blockMs: 60000,
};
const SETTINGS_LIMIT = 64 * 1024;
const RELOAD_MS = 2000;

function number(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function normalizeProtect(value) {
  const input = value && typeof value === "object" ? value : {};
  return {
    enabled: input.enabled === true,
    windowMs: number(input.windowMs, DEFAULT_PROTECT.windowMs, 1000, 3600000),
    max: number(input.max, DEFAULT_PROTECT.max, 1, 1000000),
    blockMs: number(input.blockMs, DEFAULT_PROTECT.blockMs, 1000, 86400000),
  };
}

export function normalizeBlacklist(value) {
  const input = value && typeof value === "object" ? value : {};
  const entries = Array.isArray(input.entries)
    ? input.entries
        .filter((entry) => typeof entry === "string" && parseRule(entry))
        .map((entry) => entry.trim())
    : [];
  return {
    enabled: input.enabled === true,
    entries: [...new Set(entries)],
  };
}

export function readTrafficSettings(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > SETTINGS_LIMIT) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const security =
      parsed && typeof parsed.security === "object" ? parsed.security : {};
    return {
      blacklist: normalizeBlacklist(security.blacklist),
      protect: normalizeProtect(security.protect),
    };
  } catch {
    return null;
  }
}

function ipv4ToInt(value) {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    result = (result << 8) | octet;
  }
  return result >>> 0;
}

export function parseRule(rule) {
  if (typeof rule !== "string") return null;
  const value = rule.trim().toLowerCase();
  if (!value) return null;
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return parseRule(mapped[1]);
  if (net.isIP(value) === 4) return { kind: "v4", value };
  if (net.isIP(value) === 6) return { kind: "v6", value };
  const cidr = value.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/);
  if (cidr) {
    const base = ipv4ToInt(cidr[1]);
    const bits = Number(cidr[2]);
    if (base === null || bits > 32) return null;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return {
      kind: "v4cidr",
      base: (base & mask) >>> 0,
      mask,
      text: `${cidr[1]}/${bits}`,
    };
  }
  return null;
}

function normalizedIp(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/^::ffff:/i, "")
    .replace(/%.*$/, "")
    .toLowerCase();
}

export function ipMatchesRule(ip, rule) {
  const parsed = typeof rule === "string" ? parseRule(rule) : rule;
  if (!parsed) return false;
  const address = normalizedIp(ip);
  if (!address) return false;
  if (parsed.kind === "v4" || parsed.kind === "v6")
    return address === parsed.value;
  const value = ipv4ToInt(address);
  return value !== null && (value & parsed.mask) >>> 0 === parsed.base;
}

export function installTrafficGuards(
  app,
  { settingsFile, now = () => Date.now() } = {},
) {
  if (!settingsFile) throw new Error("settingsFile is required");
  let settings = readTrafficSettings(settingsFile) || {
    blacklist: normalizeBlacklist(),
    protect: normalizeProtect(),
  };
  let checkedAt = 0;
  const buckets = new Map();
  const reload = () => {
    const current = now();
    if (current - checkedAt < RELOAD_MS) return;
    checkedAt = current;
    const next = readTrafficSettings(settingsFile);
    if (next) settings = next;
  };
  const sweep = setInterval(() => {
    const current = now();
    for (const [ip, bucket] of buckets)
      if (bucket.resetAt <= current && bucket.blockedUntil <= current)
        buckets.delete(ip);
  }, 60000);
  sweep.unref?.();

  app.use((req, res, next) => {
    reload();
    const ip = req.ip || req.socket?.remoteAddress || "";
    if (
      settings.blacklist.enabled &&
      settings.blacklist.entries.some((rule) => ipMatchesRule(ip, rule))
    ) {
      res
        .status(403)
        .set("cache-control", "no-store")
        .type("text/plain")
        .send("Forbidden");
      return;
    }
    if (!settings.protect.enabled) return next();
    const current = now();
    let bucket = buckets.get(ip);
    if (!bucket) {
      bucket = {
        count: 0,
        resetAt: current + settings.protect.windowMs,
        blockedUntil: 0,
      };
      buckets.set(ip, bucket);
    }
    if (bucket.blockedUntil > current) {
      res
        .status(429)
        .set(
          "retry-after",
          String(Math.ceil((bucket.blockedUntil - current) / 1000)),
        )
        .set("cache-control", "no-store")
        .type("text/plain")
        .send("Too Many Requests");
      return;
    }
    if (bucket.resetAt <= current) {
      bucket.count = 0;
      bucket.resetAt = current + settings.protect.windowMs;
    }
    bucket.count += 1;
    if (bucket.count > settings.protect.max) {
      bucket.blockedUntil = current + settings.protect.blockMs;
      res
        .status(429)
        .set("retry-after", String(Math.ceil(settings.protect.blockMs / 1000)))
        .set("cache-control", "no-store")
        .type("text/plain")
        .send("Too Many Requests");
      return;
    }
    next();
  });

  return {
    stop() {
      clearInterval(sweep);
    },
    current() {
      reload();
      return settings;
    },
  };
}
