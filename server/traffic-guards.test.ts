import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import {
  installTrafficGuards,
  ipMatchesRule,
  normalizeBlacklist,
  normalizeProtect,
  parseRule,
} from "./traffic-guards.mjs";

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function settingsFile(security) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "msh-guards-"));
  const file = path.join(dir, "msh.json");
  fs.writeFileSync(file, JSON.stringify({ security }));
  return file;
}

describe("traffic guard rules", () => {
  it("accepts IPv4, IPv6 and CIDR entries and rejects garbage", () => {
    expect(parseRule("203.0.113.7")).toMatchObject({ kind: "v4" });
    expect(parseRule("10.0.0.0/8")).toMatchObject({ kind: "v4cidr" });
    expect(parseRule("2001:db8::1")).toMatchObject({ kind: "v6" });
    expect(parseRule("999.1.1.1")).toBeNull();
    expect(parseRule("10.0.0.0/33")).toBeNull();
    expect(parseRule("not-an-ip")).toBeNull();
  });

  it("matches exact addresses and CIDR ranges", () => {
    expect(ipMatchesRule("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(ipMatchesRule("11.1.2.3", "10.0.0.0/8")).toBe(false);
    expect(ipMatchesRule("224.1.2.3", "224.0.0.0/4")).toBe(true);
    expect(ipMatchesRule("240.1.2.3", "224.0.0.0/4")).toBe(false);
    expect(ipMatchesRule("::ffff:203.0.113.7", "203.0.113.7")).toBe(true);
    expect(ipMatchesRule("203.0.113.7", "2001:db8::1")).toBe(false);
  });

  it("normalizes unsafe configuration values", () => {
    expect(normalizeProtect({ max: 0, windowMs: 1 })).toMatchObject({
      enabled: false,
      max: 1,
      windowMs: 1000,
    });
    expect(
      normalizeBlacklist({ enabled: true, entries: ["10.0.0.0/8", "bad", 3] }),
    ).toEqual({ enabled: true, entries: ["10.0.0.0/8"] });
  });
});

describe("traffic guard middleware", () => {
  it("blocks blacklisted addresses", async () => {
    const file = settingsFile({
      blacklist: { enabled: true, entries: ["127.0.0.1"] },
    });
    const app = express();
    installTrafficGuards(app, { settingsFile: file });
    app.get("/", (_req, res) => res.send("ok"));
    const server = await listen(app);
    try {
      const url = `http://127.0.0.1:${server.address().port}/`;
      const response = await fetch(url);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("Forbidden");
    } finally {
      server.close();
    }
  });

  it("limits requests per IP and reports Retry-After", async () => {
    const file = settingsFile({
      protect: { enabled: true, max: 2, windowMs: 60000, blockMs: 60000 },
    });
    const app = express();
    installTrafficGuards(app, {
      settingsFile: file,
      now: () => Date.now(),
    });
    app.get("/", (_req, res) => res.send("ok"));
    const server = await listen(app);
    try {
      const url = `http://127.0.0.1:${server.address().port}/`;
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(url)).status).toBe(200);
      const blocked = await fetch(url);
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      server.close();
    }
  });

  it("does nothing while disabled", async () => {
    const file = settingsFile({
      blacklist: { enabled: false, entries: ["127.0.0.1"] },
      protect: { enabled: false, max: 1, windowMs: 60000, blockMs: 60000 },
    });
    const app = express();
    installTrafficGuards(app, { settingsFile: file });
    app.get("/", (_req, res) => res.send("ok"));
    const server = await listen(app);
    try {
      const url = `http://127.0.0.1:${server.address().port}/`;
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(url)).status).toBe(200);
    } finally {
      server.close();
    }
  });
});
