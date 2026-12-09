import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * Two deliberately distinctive port pairs. They are never defaults and are
 * chosen so a literal search over build output cannot confuse them with
 * hashes, VLQ mappings or the default 3000/3001 fallbacks.
 */
const GROUP_A = { PORT: "48137", PLAYGROUND_PORT: "48291" };
const GROUP_B = { PORT: "49103", PLAYGROUND_PORT: "49207" };
const MARKERS = [...Object.values(GROUP_A), ...Object.values(GROUP_B)];

const TEXT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".html",
  ".htm",
  ".json",
  ".map",
  ".css",
  ".txt",
  ".xml",
  ".webmanifest",
  ".svg",
]);

/**
 * Recursively collect text-ish files under `dir` (scripts, pages, standalone
 * maps and anything else that can embed a build-time literal). Inline source
 * maps live inside `.js` assets and are scanned with the same read.
 *
 * @param {string} dir
 * @returns {string[]}
 */
function collectTextFiles(dir) {
  /** @type {string[]} */
  const files = [];
  /**
   * @param {string} current
   */
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        files.push(full);
      }
    }
  };
  walk(dir);
  return files;
}

/**
 * Assert that none of the marker port values appear in any text artifact.
 *
 * @param {string} outDir
 * @param {string[]} markers
 * @returns {void}
 */
function assertNoPortValues(outDir, markers) {
  /** @type {string[]} */
  const leaks = [];
  for (const file of collectTextFiles(outDir)) {
    const content = readFileSync(file, "utf8");
    for (const marker of markers) {
      if (content.includes(marker)) {
        leaks.push(`${path.relative(outDir, file)} contains ${marker}`);
      }
    }
  }
  assert.deepEqual(
    leaks,
    [],
    `build output leaks build-time port values:\n${leaks.join("\n")}`,
  );
}

/**
 * Run a production build with the given FRED port group and a shared output
 * root. `BUILD_OUT_ROOT` redirects `FRED_BUILD_ROOT` (see build/env.js) so
 * the two consecutive builds exercise the same directory without touching
 * the repository `out/` used by the runtime e2e tests.
 *
 * @param {string} outRoot
 * @param {{ PORT: string, PLAYGROUND_PORT: string }} group
 */
function runBuild(outRoot, group) {
  const result = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["run", "build"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 240_000,
      env: {
        ...process.env,
        NODE_ENV: "production",
        FRED_RUNTIME_ENV: "true",
        FRED_PORT: group.PORT,
        FRED_PLAYGROUND_PORT: group.PLAYGROUND_PORT,
        BUILD_OUT_ROOT: outRoot,
      },
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `build failed for ${JSON.stringify(group)} (status ${result.status})\n` +
        `STDOUT:\n${result.stdout?.slice(-4000)}\nSTDERR:\n${result.stderr?.slice(-4000)}`,
    );
  }
}

test(
  "two consecutive builds with different FRED_PORT/FRED_PLAYGROUND_PORT never embed either build value in out (scripts, pages, maps)",
  { timeout: 360_000 },
  () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "fred-port-leak-"));
    const outRoot = path.join(root, "out");
    try {
      // First build with group A into the shared output directory.
      runBuild(outRoot, GROUP_A);
      assert.ok(existsSync(path.join(outRoot, "static", "ssr", "index.js")));
      assertNoPortValues(outRoot, Object.values(GROUP_A));

      // Second build with group B into the SAME directory: group B values must
      // be absent, and group A values must not survive as stale artifacts.
      runBuild(outRoot, GROUP_B);
      assertNoPortValues(outRoot, MARKERS);

      // The entry bundles that used to carry the DefinePlugin literal must
      // not contain either group's keys/values even in the main entries.
      const ssrEntry = readFileSync(
        path.join(outRoot, "static", "ssr", "index.js"),
        "utf8",
      );
      for (const marker of MARKERS) {
        assert.ok(!ssrEntry.includes(marker), `SSR entry has ${marker}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

/**
 * End-to-end `npm pack` variant of the leak check, matching the task's exact
 * packaging flow. Enabled explicitly because it runs the prepack build in the
 * repository tree and archives the package:
 *
 *   FRED_PACK_REGRESSION=1 node --test test/playground-pack-leak.test.js
 *
 * It packs twice in the same repository directory with the two port groups,
 * extracts each tarball into a fresh empty directory and scans the packaged
 * `out/`.
 */
test(
  "npm pack twice in the same directory ships out without either build port group",
  { skip: process.env.FRED_PACK_REGRESSION !== "1", timeout: 600_000 },
  () => {
    /**
     * @param {{ PORT: string, PLAYGROUND_PORT: string }} group
     * @param {string} prefix
     * @returns {string} the extracted `package/` directory
     */
    function packAndExtract(group, prefix) {
      const pack = spawnSync(
        process.platform === "win32" ? "npm.cmd" : "npm",
        ["pack", "--silent"],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: 300_000,
          env: {
            ...process.env,
            NODE_ENV: "production",
            FRED_RUNTIME_ENV: "true",
            FRED_PORT: group.PORT,
            FRED_PLAYGROUND_PORT: group.PLAYGROUND_PORT,
          },
        },
      );
      if (pack.status !== 0) {
        throw new Error(
          `npm pack failed for ${JSON.stringify(group)}\n${pack.stderr?.slice(-4000)}`,
        );
      }
      // The package name/version is fixed; pick the freshest tarball in the
      // repository root (consecutive packs overwrite the same file).
      const tarballName = readdirSync(repoRoot)
        .filter((name) => name.endsWith(".tgz"))
        .sort(
          (a, b) =>
            statSync(path.join(repoRoot, b)).mtimeMs -
            statSync(path.join(repoRoot, a)).mtimeMs,
        )[0];
      assert.ok(tarballName, "expected a tarball in the repository root");
      const tarballPath = path.join(repoRoot, tarballName);
      assert.ok(existsSync(tarballPath));

      const extractDir = mkdtempSync(path.join(root, prefix));
      const extract = spawnSync(
        "tar",
        ["-xzf", tarballPath, "-C", extractDir],
        {
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      if (extract.status !== 0) {
        throw new Error(`tar extract failed:\n${extract.stderr}`);
      }
      return path.join(extractDir, "package");
    }

    const root = mkdtempSync(path.join(os.tmpdir(), "fred-pack-leak-"));
    /** @type {string[]} */
    const tarballs = [];
    try {
      const pkgA = packAndExtract(GROUP_A, "pack-a-");
      tarballs.push(
        ...readdirSync(repoRoot)
          .filter((n) => n.endsWith(".tgz"))
          .map((n) => path.join(repoRoot, n)),
      );
      assertNoPortValues(path.join(pkgA, "out"), Object.values(GROUP_A));
      assert.ok(existsSync(path.join(pkgA, "server.js")));
      assert.ok(
        existsSync(path.join(pkgA, "out", "static", "ssr", "index.js")),
      );

      const pkgB = packAndExtract(GROUP_B, "pack-b-");
      tarballs.push(
        ...readdirSync(repoRoot)
          .filter((n) => n.endsWith(".tgz"))
          .map((n) => path.join(repoRoot, n)),
      );
      assertNoPortValues(path.join(pkgB, "out"), MARKERS);
    } finally {
      for (const tgz of new Set(tarballs)) {
        rmSync(tgz, { force: true });
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);
