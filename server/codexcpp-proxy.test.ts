import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import express from "express";
import { registerCodexCppProxy } from "./codexcpp-proxy.mjs";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

describe("Codex.cpp WebUI proxy", () => {
  const seen = [];
  let upstream;
  let appServer;

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      seen.push({
        url: req.url,
        host: req.headers.host,
        origin: req.headers.origin,
      });
      if (req.url === "/") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(
          '<link rel="stylesheet" href="/style.css"><script src="/app.js"></script><a href="/">home</a>',
        );
        return;
      }
      if (req.url === "/app.js") {
        res.setHeader("content-type", "text/javascript; charset=utf-8");
        res.end(
          "fetch('/api/me');fetch(\"/api/rpc\");import('/plugin/demo/entry.js');",
        );
        return;
      }
      if (req.url === "/api/me") {
        res.setHeader("content-type", "application/json");
        res.end('{"username":"local"}');
        return;
      }
      res.statusCode = 404;
      res.end("missing");
    });
    await listen(upstream);
    const app = express();
    registerCodexCppProxy(app, {
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      probe: false,
    });
    appServer = await listen(http.createServer(app));
  });

  afterAll(() => {
    upstream?.close();
    appServer?.close();
  });

  const base = () => `http://127.0.0.1:${appServer.address().port}`;

  it("rewrites root-absolute HTML assets under /codexcpp", async () => {
    const response = await fetch(`${base()}/codexcpp/`);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('href="/codexcpp/style.css"');
    expect(body).toContain('src="/codexcpp/app.js"');
    expect(body).toContain('href="/codexcpp/"');
  });

  it("rewrites API and plugin prefixes in scripts", async () => {
    const body = await (await fetch(`${base()}/codexcpp/app.js`)).text();
    expect(body).toContain("fetch('/codexcpp/api/me')");
    expect(body).toContain('fetch("/codexcpp/api/rpc")');
    expect(body).toContain("import('/codexcpp/plugin/demo/entry.js')");
  });

  it("forwards requests with the upstream Host and Origin", async () => {
    const response = await fetch(`${base()}/codexcpp/api/me`, {
      headers: { origin: base() },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ username: "local" });
    const request = seen.at(-1);
    expect(request.url).toBe("/api/me");
    expect(request.host).toBe(`127.0.0.1:${upstream.address().port}`);
    expect(request.origin).toBe(`http://127.0.0.1:${upstream.address().port}`);
  });

  it("requires an authorized session when configured", async () => {
    const app = express();
    registerCodexCppProxy(app, {
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      probe: false,
      authorize: () => false,
    });
    const server = await new Promise((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    try {
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const document = await fetch(`${baseUrl}/codexcpp/`, {
        headers: { accept: "text/html" },
      });
      expect(document.status).toBe(401);
      expect(await document.text()).toContain("请先用教师账号登录");
      const api = await fetch(`${baseUrl}/codexcpp/api/me`);
      expect(api.status).toBe(401);
      expect(await api.json()).toEqual({
        error: "请先用教师账号登录 MES-Homework",
      });
    } finally {
      server.close();
    }
  });

  it("returns 502 when the upstream is gone", async () => {
    const app = express();
    registerCodexCppProxy(app, {
      upstream: "http://127.0.0.1:1",
      probe: false,
    });
    const server = await new Promise((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    try {
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/codexcpp/`,
      );
      expect(response.status).toBe(502);
    } finally {
      server.close();
    }
  });
});
