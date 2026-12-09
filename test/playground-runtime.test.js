import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const ssrBundle = path.join(repoRoot, "out", "static", "ssr", "index.js");
const clientDir = path.join(repoRoot, "out", "static", "client");

/**
 * @param {net.Server} server
 * @returns {number}
 */
function listeningPort(server) {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("server did not bind to a TCP port");
  }
  return address.port;
}

/** @returns {Promise<number>} a free TCP port */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = listeningPort(server);
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

/**
 * Minimal Rari upstream: every request answers with a SpaPlay page so the
 * preview SSR middleware renders the repository Playground page.
 *
 * @returns {Promise<{ server: http.Server, url: string }>}
 */
function startMockRari() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        renderer: "SpaPlay",
        url: "/en-US/play",
        locale: "en-US",
        pageTitle: "Playground",
      }),
    );
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${listeningPort(server)}` });
    });
    server.on("error", reject);
  });
}

/**
 * A tiny reverse proxy that forwards to the preview main listener over plain
 * HTTP while replacing `Host` / `X-Forwarded-Proto` with the public values a
 * real edge proxy would send. Its own listening address is the "proxy address"
 * the test client alternates between.
 *
 * @param {number} targetPort preview main (`FRED_PORT`)
 * @param {string} publicHost public `Host` header value (may include a port)
 * @param {string} publicProto public `X-Forwarded-Proto` value
 * @returns {Promise<{ server: http.Server, port: number }>}
 */
function startHeaderProxy(targetPort, publicHost, publicProto) {
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const proxyReq = http.request(
        {
          host: "127.0.0.1",
          port: targetPort,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            host: publicHost,
            "x-forwarded-proto": publicProto,
          },
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(res);
        },
      );
      proxyReq.on("error", (error) => {
        if (!res.headersSent) {
          res.writeHead(502);
        }
        res.end(String(error));
      });
      proxyReq.end(body);
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: listeningPort(server) });
    });
    server.on("error", reject);
  });
}

/**
 * Spawn the repository preview (`server.js` in production mode) with the
 * given FRED_ runtime environment and wait for its main listener.
 *
 * @param {Record<string, string>} extraEnv
 * @returns {Promise<{
 *   child: import("node:child_process").ChildProcess,
 *   stdout: string,
 *   stderr: string,
 *   stop: () => Promise<void>,
 * }>}
 */
async function startPreview(extraEnv) {
  /** @type {string[]} */
  const stdoutLines = [];
  /** @type {string[]} */
  const stderrLines = [];
  const child = spawn(process.execPath, [path.join(repoRoot, "server.js")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: "production",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => {
    stdoutLines.push(chunk.toString("utf8"));
  });
  child.stderr.on("data", (chunk) => {
    stderrLines.push(chunk.toString("utf8"));
  });

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `preview exited early (${child.exitCode})\n${stderrLines.join("")}`,
      );
    }
    if (stdoutLines.join("").includes("Server started at http://")) {
      // Give the second (playground) listener a moment to bind as well.
      await new Promise((resolve) => setTimeout(resolve, 500));
      return {
        child,
        get stdout() {
          return stdoutLines.join("");
        },
        get stderr() {
          return stderrLines.join("");
        },
        stop: () =>
          new Promise((resolve) => {
            child.on("exit", () => resolve());
            child.kill("SIGTERM");
          }),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill("SIGTERM");
  throw new Error(`preview did not start\n${stderrLines.join("")}`);
}

/**
 * Build a valid compressed `state` query value accepted by the runner
 * (`deflate-raw` + base64), mirroring `compressAndBase64Encode`.
 *
 * @returns {string}
 */
function makeRunnerState() {
  const json = JSON.stringify({ html: "<p>hi</p>", css: "", js: "" });
  return zlib.deflateRawSync(json).toString("base64");
}

/**
 * Extract the injected `fred-playground-config` JSON block from a Playground
 * HTML document.
 *
 * @param {string} html
 * @returns {Record<string, unknown> | null}
 */
function extractPlaygroundConfig(html) {
  const match =
    /<script type="application\/json" id="fred-playground-config">([\s\S]*?)<\/script>/.exec(
      html,
    );
  if (!match?.[1]) {
    return null;
  }
  return JSON.parse(match[1].replaceAll(String.raw`\u003c`, "<"));
}

/**
 * Fetch the Playground page through one proxy and return its injected config
 * plus the raw HTML.
 *
 * @param {{ port: number }} proxy
 * @returns {Promise<{ html: string, config: Record<string, unknown> | null }>}
 */
async function fetchViaProxy(proxy) {
  const response = await fetch(`http://127.0.0.1:${proxy.port}/en-US/play`);
  assert.equal(response.status, 200);
  const html = await response.text();
  return { html, config: extractPlaygroundConfig(html) };
}

test(
  "remote mode (FRED_PLAYGROUND_LOCAL=false) hides listen ports from the Playground HTML and keeps the remote runner host",
  { skip: !existsSync(ssrBundle), timeout: 120_000 },
  async () => {
    const mockRari = await startMockRari();
    const mainPort = await getFreePort();
    const playPort = await getFreePort();
    const preview = await startPreview({
      RARI_URL: mockRari.url,
      FRED_PORT: String(mainPort),
      FRED_PLAYGROUND_PORT: String(playPort),
      FRED_PLAYGROUND_LOCAL: "false",
    });

    try {
      const base = `http://127.0.0.1:${mainPort}`;

      // The main listener still serves the Playground page and manifest.
      const page = await fetch(`${base}/en-US/play`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-type") ?? "", /text\/html/);
      const html = await page.text();

      // The startup listen ports must not appear anywhere in the page config.
      assert.ok(!html.includes(String(mainPort)), "main port leaked into HTML");
      assert.ok(
        !html.includes(String(playPort)),
        "playground port leaked into HTML",
      );
      assert.ok(!html.includes("FRED_PORT"), "FRED_PORT key leaked into HTML");
      assert.ok(
        !html.includes("FRED_PLAYGROUND_PORT"),
        "FRED_PLAYGROUND_PORT key leaked into HTML",
      );
      // No per-request local config block in remote mode.
      assert.equal(extractPlaygroundConfig(html), null);
      assert.ok(!html.includes("fred-playground-config"));
      // The runtime bootstrap may still carry the explicit LOCAL=false flag.
      assert.match(html, /"FRED_PLAYGROUND_LOCAL":"false"/);
      // The repository Playground page is actually rendered.
      assert.ok(html.includes("<mdn-playground"));

      const manifest = await fetch(`${base}/manifest.json`);
      assert.equal(manifest.status, 200);
      const manifestJson = await manifest.json();
      assert.equal(manifestJson.name, "MDN Web Docs");

      // The shipped client bundle still targets the original remote subdomain
      // and contains the runner-src wiring (and no build-time port values are
      // baked in — covered exhaustively by the pack leak regression).
      const clientScripts = readdirSync(clientDir).filter((name) =>
        name.endsWith(".js"),
      );
      const combinedClient = clientScripts
        .map((name) => readFileSync(path.join(clientDir, name), "utf8"))
        .join("\n");
      assert.ok(combinedClient.includes("mdnplay.dev"));
      assert.ok(combinedClient.includes("mdn-play-runner-src"));
      assert.ok(combinedClient.includes("fred-playground-config"));

      // The runner service itself is reachable on the startup playground port
      // with the uuid/state contract intact.
      const state = makeRunnerState();
      const runner = await fetch(
        `http://localhost:${playPort}/runner.html?uuid=remote-uuid&state=${encodeURIComponent(state)}`,
        {
          headers: {
            "Sec-Fetch-Dest": "iframe",
            Referer: "https://developer.mozilla.org/en-US/play",
          },
        },
      );
      assert.equal(runner.status, 200);
      assert.match(runner.headers.get("content-type") ?? "", /text\/html/);
      const runnerHtml = await runner.text();
      assert.ok(runnerHtml.includes('typ: "ready"'));
    } finally {
      await preview.stop();
      mockRari.server.close();
    }
  },
);

test(
  "local mode serves per-request runner origins for two interleaved proxies on one preview",
  { skip: !existsSync(ssrBundle), timeout: 120_000 },
  async () => {
    const mockRari = await startMockRari();
    const mainPort = await getFreePort();
    const playPort = await getFreePort();
    const preview = await startPreview({
      RARI_URL: mockRari.url,
      FRED_PORT: String(mainPort),
      FRED_PLAYGROUND_PORT: String(playPort),
      FRED_PLAYGROUND_LOCAL: "true",
    });

    // Two distinct public proxy addresses with different public hosts,
    // protocols and public ports — none equal to the two listen ports.
    const proxyA = await startHeaderProxy(
      mainPort,
      "play-a.public.example:9443",
      "https",
    );
    const proxyB = await startHeaderProxy(
      mainPort,
      "play-b.public.example:8080",
      "http",
    );

    try {
      const sequence = [];
      // Interleave the two proxy addresses against the same preview process.
      for (const proxy of [proxyA, proxyB, proxyA, proxyB]) {
        const { html, config } = await fetchViaProxy(proxy);
        assert.ok(config, "expected the playground config block in local mode");
        sequence.push(config);
        // The config always uses this startup's runner port.
        assert.equal(config?.port, playPort);
        assert.equal(config?.local, true);
        // The public page port (9443/8080) must not replace the runner port.
        assert.ok(!html.includes("9443"), "proxy A public port leaked");
        assert.ok(!html.includes("8080"), "proxy B public port leaked");
      }

      assert.deepEqual(sequence[0], {
        local: true,
        port: playPort,
        protocol: "https:",
        hostname: "play-a.public.example",
        origin: `https://play-a.public.example:${playPort}`,
      });
      assert.deepEqual(sequence[1], {
        local: true,
        port: playPort,
        protocol: "http:",
        hostname: "play-b.public.example",
        origin: `http://play-b.public.example:${playPort}`,
      });
      // Alternation must not sticky to the first proxy's public origin.
      assert.deepEqual(sequence[2], sequence[0]);
      assert.deepEqual(sequence[3], sequence[1]);

      // The rendered HTML carries the resolved per-access runner origin.
      const viaA = await fetchViaProxy(proxyA);
      assert.ok(
        viaA.html.includes(`https://play-a.public.example:${playPort}`),
      );
      const viaB = await fetchViaProxy(proxyB);
      assert.ok(viaB.html.includes(`http://play-b.public.example:${playPort}`));

      // The main listener receives the (proxied) page requests on FRED_PORT.
      const directMain = await fetch(`http://127.0.0.1:${mainPort}/en-US/play`);
      assert.equal(directMain.status, 200);

      // The runner listener receives requests on FRED_PLAYGROUND_PORT with
      // the uuid/state parameters intact (the client appends a path prefix
      // when srcPrefix is set; that construction is covered by unit tests).
      const state = makeRunnerState();
      const runner = await fetch(
        `http://localhost:${playPort}/runner.html?uuid=local-uuid&state=${encodeURIComponent(state)}`,
        { headers: { "Sec-Fetch-Dest": "iframe" } },
      );
      assert.equal(runner.status, 200);
      const runnerHtml = await runner.text();
      // The runner document reads uuid/state from its own query string at
      // runtime and posts a ready message to the parent frame.
      assert.ok(runnerHtml.includes('get("uuid")'));
      assert.ok(runnerHtml.includes('typ: "ready"'));
    } finally {
      await preview.stop();
      proxyA.server.close();
      proxyB.server.close();
      mockRari.server.close();
    }
  },
);
