import http from "node:http";

// Codex.cpp's WebUI uses root-absolute URLs. It is mounted under /codexcpp by
// rewriting HTML asset references and the two URL prefixes its scripts fetch.
// Everything under the mount is forwarded to the loopback Codex.cpp server.
const MOUNT = "/codexcpp";
const REWRITE_LIMIT = 4 * 1024 * 1024;

function rewriteHtml(body) {
  return body.replace(/\b(href|src|action)="\/(?!\/)/g, '$1="/codexcpp/');
}

function rewriteScript(body) {
  return body
    .replace(/(["'])\/api\//g, "$1/codexcpp/api/")
    .replace(/(["'])\/plugin\//g, "$1/codexcpp/plugin/");
}

function hopByHop(headers) {
  const next = { ...headers };
  for (const name of [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ])
    delete next[name];
  return next;
}

export function registerCodexCppProxy(
  app,
  { upstream = process.env.CODEXCPP_URL, probe = true, authorize } = {},
) {
  if (!upstream) return null;
  let target;
  try {
    target = new URL(upstream);
  } catch {
    return null;
  }
  if (target.protocol !== "http:" || !target.hostname) return null;
  const state = { ok: false, at: 0, error: "not probed" };
  const upstreamOrigin = target.origin;
  const upstreamHost = target.host;

  const mark = (ok, error = "") => {
    state.ok = ok;
    state.at = Date.now();
    state.error = error;
  };

  const proxy = (req, res) => {
    if (typeof authorize === "function" && !authorize(req)) {
      res.set("cache-control", "no-store");
      const document =
        req.method === "GET" &&
        (req.url === "/" || req.url.startsWith("/?")) &&
        String(req.headers.accept || "").includes("text/html");
      if (document)
        res
          .status(401)
          .type("html")
          .send(
            '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>请先用教师账号登录 MES-Homework</title><body style="font:16px/1.6 system-ui,sans-serif;max-width:36rem;margin:12vh auto;padding:0 1.5rem"><h1>请先用教师账号登录 MES-Homework</h1><p>Codex.cpp 工作台与本机文件系统相连，仅在教师或学校管理员登录 MES-Homework 后开放。</p><p><a href="/">前往登录</a>，登录后返回 <code>/codexcpp</code>。</p></body>',
          );
      else res.status(401).json({ error: "请先用教师账号登录 MES-Homework" });
      return;
    }
    const headers = hopByHop(req.headers);
    // Codex.cpp checks Host and Origin against its own authority.
    headers.host = upstreamHost;
    if (headers.origin) headers.origin = upstreamOrigin;
    if (headers.referer) {
      try {
        const referer = new URL(headers.referer);
        headers.referer = upstreamOrigin + referer.pathname + referer.search;
      } catch {
        delete headers.referer;
      }
    }
    const upstreamReq = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        method: req.method,
        path: req.url || "/",
        headers,
        agent: false,
      },
      (upstreamRes) => {
        const type = String(upstreamRes.headers["content-type"] || "");
        const rewrite = type.includes("text/html")
          ? rewriteHtml
          : type.includes("javascript")
            ? rewriteScript
            : null;
        const responseHeaders = hopByHop(upstreamRes.headers);
        responseHeaders["x-msh-codexcpp"] = "1";
        if (!rewrite || upstreamRes.statusCode !== 200) {
          mark(true);
          res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
          upstreamRes.pipe(res);
          return;
        }
        const chunks = [];
        let size = 0;
        let failed = false;
        upstreamRes.on("data", (chunk) => {
          size += chunk.length;
          if (size > REWRITE_LIMIT) {
            failed = true;
            upstreamRes.destroy();
            if (!res.headersSent) {
              mark(false, "WebUI asset is too large to rewrite");
              res
                .writeHead(502, { "content-type": "text/plain; charset=utf-8" })
                .end("Codex.cpp WebUI asset is too large");
            }
            return;
          }
          chunks.push(chunk);
        });
        upstreamRes.on("end", () => {
          if (failed) return;
          const body = rewrite(Buffer.concat(chunks).toString("utf8"));
          delete responseHeaders["content-length"];
          responseHeaders["content-length"] = Buffer.byteLength(body);
          mark(true);
          res.writeHead(upstreamRes.statusCode, responseHeaders);
          res.end(body);
        });
        upstreamRes.on("error", (error) => {
          if (failed) return;
          failed = true;
          mark(false, error.message);
          if (!res.headersSent)
            res
              .writeHead(502, { "content-type": "text/plain; charset=utf-8" })
              .end("Codex.cpp WebUI response failed");
          else res.destroy();
        });
      },
    );
    upstreamReq.on("error", (error) => {
      mark(false, error.message);
      if (!res.headersSent)
        res
          .writeHead(502, { "content-type": "text/plain; charset=utf-8" })
          .end("Codex.cpp WebUI is not running");
      else res.destroy();
    });
    req.on("aborted", () => upstreamReq.destroy());
    req.pipe(upstreamReq);
  };

  app.use(MOUNT, proxy);

  const probeOnce = () => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        method: "GET",
        path: "/api/protocol",
        headers: { host: upstreamHost, accept: "application/json" },
        agent: false,
        timeout: 3000,
      },
      (reply) => {
        reply.resume();
        mark(reply.statusCode === 200, `HTTP ${reply.statusCode}`);
      },
    );
    req.on("timeout", () => req.destroy(new Error("probe timed out")));
    req.on("error", (error) => mark(false, error.message));
    req.end();
  };
  if (probe) {
    const timer = setInterval(probeOnce, 15000);
    timer.unref?.();
    probeOnce();
  }

  return {
    upstream: upstreamOrigin,
    component() {
      const stale = Date.now() - state.at > 40000;
      const ok = state.ok && !stale;
      return {
        id: "codexcpp",
        group: "扩展服务",
        groupEn: "Extensions",
        name: "Codex.cpp 工作台",
        nameEn: "Codex.cpp workspace",
        detail: ok
          ? "WebUI 已连接"
          : stale
            ? "WebUI 状态未知"
            : `WebUI 未连接：${state.error || "未知原因"}`,
        detailEn: ok
          ? "WebUI connected"
          : stale
            ? "WebUI status unknown"
            : `WebUI unavailable: ${state.error || "unknown"}`,
        ok,
      };
    },
  };
}
