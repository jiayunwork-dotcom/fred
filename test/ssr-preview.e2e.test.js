import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const ssrBundle = path.join(repoRoot, "out", "static", "ssr", "index.js");
const clientDir = path.join(repoRoot, "out", "static", "client");

/**
 * Read the bound port from a listening server, narrowing Node's
 * `AddressInfo | string | null` return type.
 *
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

/**
 * @returns {Promise<number>} a free TCP port
 */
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
 * Minimal Rari upstream: every JSON request answers with a `Doc` page that
 * is missing the required `doc` field, which makes `Doc.render` throw.
 *
 * @returns {Promise<{ server: http.Server, url: string }>}
 */
function startMockRari() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    // A realistic Doc page payload, but deliberately without the `doc`
    // field so Doc.render fails on `context.doc.pageTitle`.
    res.end(
      JSON.stringify({
        renderer: "Doc",
        url: "/en-US/docs/DoesNotExist",
      }),
    );
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const port = listeningPort(server);
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
    server.on("error", reject);
  });
}

test(
  "preview keeps client maps/redirect/manifest, hides SSR maps, and logs the Doc error",
  { skip: !existsSync(ssrBundle), timeout: 90_000 },
  async () => {
    const mockRari = await startMockRari();
    const port = await getFreePort();
    const playgroundPort = await getFreePort();

    /** @type {string[]} */
    const stderrLines = [];
    /** @type {string[]} */
    const stdoutLines = [];

    const preview = spawn(
      process.execPath,
      [path.join(repoRoot, "server.js")],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          NODE_ENV: "production",
          RARI_URL: mockRari.url,
          // components/env reads the FRED_-prefixed runtime variables.
          FRED_PORT: String(port),
          FRED_PLAYGROUND_PORT: String(playgroundPort),
          PORT: String(port),
          PLAYGROUND_PORT: String(playgroundPort),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stderr = "";
    preview.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderr += text;
      stderrLines.push(...text.split("\n"));
    });
    preview.stdout.on("data", (chunk) => {
      stdoutLines.push(chunk.toString("utf8"));
    });

    /**
     * Wait until the preview server reports it is listening.
     * @param {number} deadline
     */
    const waitForReady = async (deadline) => {
      while (Date.now() < deadline) {
        if (stdoutLines.join("").includes(`Server started at http://`)) {
          return;
        }
        if (preview.exitCode !== null) {
          throw new Error(
            `preview exited early (code ${preview.exitCode})\n${stderr}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(`preview did not start in time\n${stderr}`);
    };

    try {
      await waitForReady(Date.now() + 30_000);
      const base = `http://127.0.0.1:${port}`;

      // Root path still redirects to the English locale.
      const root = await fetch(`${base}/`, { redirect: "manual" });
      assert.equal(root.status, 302);
      assert.equal(root.headers.get("location"), "/en-US/");

      // The repo-shipped public/manifest.json is still served.
      const manifest = await fetch(`${base}/manifest.json`);
      assert.equal(manifest.status, 200);
      assert.match(
        manifest.headers.get("content-type") ?? "",
        /application\/json|text\/json/,
      );
      const manifestJson = await manifest.json();
      assert.equal(manifestJson.name, "MDN Web Docs");

      // Client scripts and their originally readable maps keep being served.
      const clientEntry = readdirSync(clientDir).find(
        (name) => /^index\.[^/]+\.js$/.test(name) && !name.endsWith(".map"),
      );
      assert.ok(clientEntry, "expected a hashed client index script");
      const clientJs = await fetch(`${base}/static/client/${clientEntry}`);
      assert.equal(clientJs.status, 200);
      assert.match(clientJs.headers.get("content-type") ?? "", /javascript/);
      const clientMap = await fetch(`${base}/static/client/${clientEntry}.map`);
      assert.equal(clientMap.status, 200, "client source map should be served");
      const clientMapJson = await clientMap.json();
      assert.ok(Array.isArray(clientMapJson.sources));

      // The legacy SSR map URL is no longer exposed.
      const legacyMap = await fetch(`${base}/static/ssr/index.js.map`);
      assert.equal(legacyMap.status, 404);

      // The map URL referenced by the current SSR script is blocked too.
      const ssrJsResponse = await fetch(`${base}/static/ssr/index.js`);
      assert.equal(ssrJsResponse.status, 200);
      const ssrJs = await ssrJsResponse.text();
      const reference =
        /sourceMappingURL=([^\s'"]+)/.exec(ssrJs)?.[1] ?? "index.js.map";
      const referencedMapUrl = new URL(
        reference,
        `${base}/static/ssr/index.js`,
      );
      const referencedMap = await fetch(referencedMapUrl);
      assert.equal(
        referencedMap.status,
        404,
        `referenced SSR map ${referencedMapUrl.pathname} must not be served`,
      );

      // A Doc JSON without `doc` makes SSR rendering fail with HTTP 500.
      const docResponse = await fetch(`${base}/en-US/docs/DoesNotExist`);
      assert.equal(docResponse.status, 500);

      // The server log must locate the real error in the packaged Doc source
      // at its original line/column (components/doc/server.js:9:37).
      const deadline = Date.now() + 10_000;
      let matched = false;
      while (Date.now() < deadline) {
        if (/components[\\/]doc[\\/]server\.js:9:37\b/.test(stderr)) {
          matched = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      assert.ok(
        matched,
        `expected mapped Doc location in server logs:\n${stderr}`,
      );
      assert.match(stderr, /Cannot read properties of undefined/);

      // The sanitized map must not have redirected the frame to the original
      // build machine path (when running from the repo tree the mapped path
      // is the repo itself; the packed-package check covers the other machine).
      assert.doesNotMatch(stderr, /\/home\/runner\//);
    } finally {
      preview.kill("SIGTERM");
      await new Promise((resolve) => preview.on("exit", resolve));
      mockRari.server.close();
    }
  },
);
