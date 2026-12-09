import { readFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";

import cookieParser from "cookie-parser";
import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import openEditor from "open-editor";

import { FRED_BUILD_ROOT } from "./build/env.js";
import { blockSsrSourceMaps } from "./build/ssr-map-guard.js";
import { installSsrSourceMapSupport } from "./build/ssr-source-map-support.js";
import {
  PLAYGROUND_LOCAL,
  PLAYGROUND_PORT,
  PORT,
  WRITER_MODE,
} from "./components/env/index.js";
import { parsePublicOrigin } from "./components/play-runner/url.js";
import { handleRunner } from "./vendor/yari/libs/play/index.js";

import "source-map-support/register.js";

// Make SSR stack traces resilient to a missing or corrupt shipped map, and
// keep mapping errors from breaking the 500 response/logging path.
installSsrSourceMapSupport();

/**
 * @import { Request, Response } from "express";
 * @import { Stats } from "@rspack/core";
 */

let devMode = true;
/** @type {import("./build/render.js").render | undefined} */
let prodRender;

if (process.env.NODE_ENV === "production") {
  devMode = false;
  try {
    const { render } = await import("./build/render.js");
    prodRender = render;
  } catch (error) {
    throw typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ERR_MODULE_NOT_FOUND"
      ? new Error(
          `can't find ${FRED_BUILD_ROOT}/ssr/index.js: did you forget to \`npm run build\`?`,
        )
      : error;
  }
}

/**
 * Build the per-request playground config injected into the page when local
 * runner mode is enabled at startup.
 *
 * Reverse proxies reach this process over plain HTTP but forward the public
 * host and protocol via `Host` and `X-Forwarded-Proto`; the public page port
 * can differ from both listening sockets, so only protocol and hostname are
 * taken from the request while the runner port is always this process's
 * startup `FRED_PLAYGROUND_PORT`. Returning `null` in remote mode means no
 * config block (and no port fields) are emitted into the HTML.
 *
 * @param {Request} req
 * @returns {import("./types/fred.js").PlaygroundRuntimeConfig | null}
 */
function playgroundConfigForRequest(req) {
  if (!PLAYGROUND_LOCAL) {
    return null;
  }
  const origin = parsePublicOrigin(req.headers, {
    protocol: req.protocol === "https" ? "https:" : "http:",
    hostname: req.hostname,
  });
  return {
    local: true,
    port: PLAYGROUND_PORT,
    protocol: origin.protocol,
    hostname: origin.hostname,
    origin: `${origin.protocol}//${origin.hostname}:${PLAYGROUND_PORT}`,
  };
}

/**
 * @param {Request} req
 * @param {Response} res
 * @param {import("@rari").BuiltPage} page
 */
async function serverRenderMiddleware(req, res, page) {
  try {
    let html;
    /** @type {import("@fred").PartialContext} */
    const context = {
      localServer: true,
      ...page,
      playgroundConfig: playgroundConfigForRequest(req),
    };
    if (prodRender) {
      // implies devMode === false
      html = await prodRender(context);
    } else {
      /** @type {Stats} */
      const stats = res.locals.webpack.devMiddleware.stats;

      const compilationStats = stats.toJson().children;
      if (!compilationStats) {
        throw new Error("cannot parse the rspack config, did you modify it?");
      }

      html = await new Promise((resolve, reject) => {
        // use worker so we have a fresh esm cache each page load
        const worker = new Worker(
          new URL("build/server-worker.js", import.meta.url),
          {
            /** @type {import("./build/types.js").WorkerData} */
            workerData: {
              reqPath: req.path,
              context,
              compilationStats,
            },
          },
        );

        worker.on("message", ({ html, error }) => {
          error ? reject(error) : resolve(html);
        });
      });
    }

    res.writeHead(res.statusCode, {
      "Content-Type": "text/html",
    });
    res.end(html);
  } catch (error) {
    // Format the stack ourselves so a broken source map can never prevent the
    // 500 response or drop the artifact position from the logs. With the
    // resilient retriever installed above, a healthy map yields the packaged
    // `components/doc/server.js` location; a missing/corrupt map yields the
    // raw position inside `out/static/ssr/index.js`.
    /** @type {string} */
    let stack;
    try {
      stack =
        error instanceof Error && typeof error.stack === "string"
          ? error.stack
          : String(error);
    } catch (stackError) {
      stack = `SSR render error stack unavailable: ${
        /** @type {Error} */ (stackError).message
      }\n${String(error)}`;
    }
    console.error("SSR render error:", stack);
    if (!res.headersSent) {
      res.writeHead(500);
    }
    res.end();
  }
}

/**
 * @param {import("http").IncomingMessage} stream
 * @returns {Promise<Buffer>}
 */
const streamToBuffer = (stream) =>
  new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });

export async function startServer() {
  let app = express();

  if (devMode) {
    const { rspack } = await import("@rspack/core");
    const { default: rspackConfig } = await import("./rspack.config.js");
    const { default: webpackDevMiddleware } = await import(
      "webpack-dev-middleware"
    );
    const { default: webpackHotMiddleware } = await import(
      "webpack-hot-middleware"
    );

    const rspackCompiler = rspack(rspackConfig);

    app.use(
      // @ts-expect-error
      webpackDevMiddleware(rspackCompiler, {
        serverSideRender: true,
        writeToDisk: true,
      }),
    );

    // @ts-expect-error
    app.use(webpackHotMiddleware(rspackCompiler));
  } else {
    const { default: compression } = await import("compression");
    app.use(compression());
  }

  // Never serve SSR source maps over HTTP: they are only used on the server
  // for source-map-support stack traces. This runs before the static handler
  // so both `/static/ssr/index.js.map` and the map referenced by the current
  // SSR script get a 404. Client maps under `/static/client/` are unaffected.
  app.use(blockSsrSourceMaps);

  app.use("/", express.static(FRED_BUILD_ROOT));

  app.get("/", async (_req, res, _next) => {
    res.writeHead(302, {
      Location: "/en-US/",
    });
    res.end();
  });

  const RUMBA_URL = process.env.RUMBA_URL;
  app.all(
    ["/api/*_", "/users/*_"],
    RUMBA_URL
      ? createProxyMiddleware({
          target: RUMBA_URL,
          changeOrigin: true,
          proxyTimeout: 20_000,
          timeout: 20_000,
          headers: {
            Connection: "keep-alive",
          },
        })
      : (_req, res) => {
          res.writeHead(502).end();
        },
  );

  const CF_URL = process.env.CF_URL;
  app.all(
    ["/pong/*_", "/pimg/*_"],
    CF_URL
      ? createProxyMiddleware({
          target: CF_URL,
          changeOrigin: true,
          proxyTimeout: 20_000,
          timeout: 20_000,
          headers: {
            Connection: "keep-alive",
          },
        })
      : (_req, res) => {
          res.writeHead(502).end();
        },
  );

  if (WRITER_MODE) {
    app.get("/_open", async (req, _res) => {
      const { filepath } = req.query;
      const { CONTENT_ROOT, CONTENT_TRANSLATED_ROOT } = process.env;
      if (typeof filepath === "string") {
        const absolutePath = path.resolve(
          (filepath.startsWith("en-us")
            ? CONTENT_ROOT
            : CONTENT_TRANSLATED_ROOT) || "",
          filepath,
        );
        openEditor([absolutePath]);
      }
    });
  }

  const RARI_URL = process.env.RARI_URL || "http://localhost:8083";
  app.use(
    createProxyMiddleware({
      target: RARI_URL,
      changeOrigin: true,
      proxyTimeout: 20_000,
      timeout: 20_000,
      headers: {
        Connection: "keep-alive",
      },
      selfHandleResponse: true,
      on: {
        proxyRes: async (proxyRes, req, res) => {
          const contentType = proxyRes.headers["content-type"] || "";
          const statusCode = proxyRes.statusCode || 500;

          if (req.path === "/sandbox") {
            return serverRenderMiddleware(req, res, {
              // @ts-expect-error
              renderer: "Sandbox",
              pageTitle: "Fred sandbox",
            });
          }

          if (
            (!contentType || contentType.includes("text/plain")) &&
            statusCode === 404
          ) {
            // render 404 page
            res.statusCode = 404;
            const locale = req.url?.match(/[^/]+/)?.[0] ?? "en-us";
            const notFoundRes = await fetch(
              `http://localhost:8083/${locale}/404/index.json`,
            );
            const json = await notFoundRes.json();
            return serverRenderMiddleware(req, res, json);
          }

          if (
            !contentType.includes("application/json") ||
            req.path.endsWith(".json")
          ) {
            // stream assets
            res.writeHead(statusCode, proxyRes.headers);
            proxyRes.pipe(res);
            return;
          }

          const buffer = await streamToBuffer(proxyRes);
          const json = JSON.parse(buffer.toString("utf8"));

          if ("renderer" in json) {
            return serverRenderMiddleware(req, res, json);
          }

          res.writeHead(statusCode, proxyRes.headers);
          res.end(buffer);
        },
      },
    }),
  );

  let play = express();

  play.use(cookieParser());

  play.get(["/*_/runner.html", "/runner.html"], (req, res) => {
    handleRunner(req, res);
  });

  play.get(
    "/shared-assets/*_",
    createProxyMiddleware({
      target: "https://mdn.github.io/shared-assets/",
      pathRewrite: {
        "^/shared-assets/": "/",
      },
      changeOrigin: true,
      autoRewrite: true,
      xfwd: true,
    }),
  );

  // live sample assets
  play.use(
    createProxyMiddleware({
      target: RARI_URL,
      changeOrigin: true,
      proxyTimeout: 20_000,
      timeout: 20_000,
      headers: {
        Connection: "keep-alive",
      },
    }),
  );

  let http2 = false;
  if (process.env.HTTPS === "true") {
    http2 = true;
    // @ts-expect-error
    const { default: spdy } = await import("spdy");
    app = spdy.createServer(
      {
        key: await readFile(
          process.env.HTTPS_CERT_FILE || "build/localhost-privkey.pem",
        ),
        cert: await readFile(
          process.env.HTTPS_KEY_FILE || "build/localhost-cert.pem",
        ),
      },
      app,
    );
    play = spdy.createServer(
      {
        key: await readFile(
          process.env.HTTPS_CERT_FILE || "build/localhost-privkey.pem",
        ),
        cert: await readFile(
          process.env.HTTPS_KEY_FILE || "build/localhost-cert.pem",
        ),
      },
      play,
    );
  }

  const httpServer = app.listen(PORT, () => {
    console.log(
      `Server started at ${http2 ? "https" : "http"}://localhost:${PORT}`,
    );
  });

  const playServer = play.listen(PLAYGROUND_PORT, () => {
    console.log(`Playground backend started on port ${PLAYGROUND_PORT}`);
  });

  return {
    close: async () => {
      httpServer.close();
      playServer.close();
    },
  };
}

await startServer();
