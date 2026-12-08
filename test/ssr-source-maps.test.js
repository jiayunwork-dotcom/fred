import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  relativizeSourceEntry,
  sanitizeInlineSourceMaps,
  sanitizeSourceMap,
} from "../build/plugins/ssr-source-maps.js";
import { isSsrSourceMapRequest } from "../build/ssr-map-guard.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const ssrMapDir = path.join(repoRoot, "out", "static", "ssr");
const builtIndexMap = path.join(ssrMapDir, "index.js.map");

test("relativizeSourceEntry strips build-machine absolute paths", () => {
  const mapDir = "/build/pkg/out/static/ssr";

  assert.equal(
    relativizeSourceEntry("/build/pkg/components/doc/server.js", mapDir),
    "../../../components/doc/server.js",
  );
  assert.equal(
    relativizeSourceEntry("/build/pkg/node_modules/lit/index.js", mapDir),
    "../../../node_modules/lit/index.js",
  );
  // Loader queries are preserved.
  assert.equal(
    relativizeSourceEntry(
      "/build/pkg/components/button/element.css?lit",
      mapDir,
    ),
    "../../../components/button/element.css?lit",
  );
});

test("relativizeSourceEntry converts file: URLs and leaves other entries", () => {
  const mapDir = "/pkg/out/static/ssr";
  const oldBuildPath = "/home/runner/work/fred/fred/components/doc/server.js";

  assert.equal(
    relativizeSourceEntry(`file://${oldBuildPath}`, mapDir),
    path.relative(mapDir, oldBuildPath).split(path.sep).join("/"),
  );
  assert.equal(
    relativizeSourceEntry("./components/doc/server.js", mapDir),
    "components/doc/server.js",
  );
  const dataUrl = "data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==";
  assert.equal(relativizeSourceEntry(dataUrl, mapDir), dataUrl);
});

test("sanitizeSourceMap rewrites sources and removes sourceRoot", () => {
  const map = {
    version: 3,
    file: "index.js",
    sourceRoot: "/build/machine/root",
    sources: ["/workspace/components/doc/server.js", "/workspace/entry.ssr.js"],
    sourcesContent: ["// doc", "// entry"],
    names: [],
    mappings: "AAAA",
  };

  const sanitized = sanitizeSourceMap(
    map,
    path.join(ssrMapDir, "index.js.map"),
  );

  assert.equal(sanitized.sourceRoot, undefined);
  assert.deepEqual(sanitized.sources, [
    "../../../components/doc/server.js",
    "../../../entry.ssr.js",
  ]);
  assert.equal(sanitized.mappings, "AAAA");
  assert.deepEqual(sanitized.sourcesContent, ["// doc", "// entry"]);
  assert.equal(sanitized.version, 3);
  // The input map is not mutated.
  assert.equal(map.sourceRoot, "/build/machine/root");
  assert.equal(map.sources[0], "/workspace/components/doc/server.js");
});

test("sanitizeInlineSourceMaps cleans an embedded data-URI map", () => {
  const inlineMap = {
    version: 3,
    sources: ["/workspace/components/doc/server.js"],
    mappings: "AAAA",
  };
  const payload = Buffer.from(JSON.stringify(inlineMap), "utf8").toString(
    "base64",
  );
  const js = [
    'function Doc() { throw new Error("boom"); }',
    `//# sourceMappingURL=data:application/json;base64,${payload}`,
    "",
  ].join("\n");

  const { source, changed } = sanitizeInlineSourceMaps(
    js,
    path.join(ssrMapDir, "index.js"),
  );

  assert.equal(changed, true);
  const match =
    /sourceMappingURL=data:application\/json(?:;[^,\s'"]*)?;base64,([A-Za-z0-9+/=]+)/.exec(
      source,
    );
  assert.ok(match, "inline sourceMappingURL should remain");
  const inlinePayload = match[1] ?? "";
  const decoded = JSON.parse(
    Buffer.from(inlinePayload, "base64").toString("utf8"),
  );
  assert.deepEqual(decoded.sources, ["../../../components/doc/server.js"]);
  assert.equal(decoded.sourceRoot, undefined);
});

test("isSsrSourceMapRequest matches only SSR map URLs", () => {
  assert.ok(isSsrSourceMapRequest("/static/ssr/index.js.map"));
  assert.ok(isSsrSourceMapRequest("/static/ssr/prism-bash-js.js.map"));
  assert.ok(isSsrSourceMapRequest("/static/ssr/INDEX.JS.MAP"));
  // Percent-encoded dot is decoded before matching.
  assert.ok(isSsrSourceMapRequest("/static/ssr/index.js%2emap"));

  assert.equal(
    isSsrSourceMapRequest("/static/client/index.a1c39c8a44fc864c.js.map"),
    false,
  );
  assert.equal(isSsrSourceMapRequest("/static/ssr/index.js"), false);
  assert.equal(isSsrSourceMapRequest("/static/ssr/"), false);
  assert.equal(isSsrSourceMapRequest("/manifest.json"), false);
});

test(
  "built SSR maps ship without absolute paths or file: URLs",
  { skip: !existsSync(builtIndexMap) },
  () => {
    const mapFiles = readdirSync(ssrMapDir).filter((name) =>
      name.endsWith(".map"),
    );
    assert.ok(
      mapFiles.length > 100,
      `expected many SSR maps, got ${mapFiles.length}`,
    );

    for (const name of mapFiles) {
      const map = JSON.parse(readFileSync(path.join(ssrMapDir, name), "utf8"));
      for (const source of map.sources ?? []) {
        const entry = String(source).split(/[?#]/)[0] ?? "";
        assert.ok(
          !path.isAbsolute(entry),
          `${name}: absolute source entry: ${source}`,
        );
        assert.ok(
          !/^file:/i.test(entry),
          `${name}: file: source entry: ${source}`,
        );
        assert.ok(
          !/\/workspace\//.test(String(source)) &&
            !/\/home\/runner\//.test(String(source)),
          `${name}: build-machine path leaked in source: ${source}`,
        );
      }
      if (map.sourceRoot !== undefined && map.sourceRoot !== null) {
        assert.ok(
          !path.isAbsolute(String(map.sourceRoot)) &&
            !/^file:/i.test(String(map.sourceRoot)),
          `${name}: unsafe sourceRoot: ${map.sourceRoot}`,
        );
      }
    }

    const indexMap = JSON.parse(readFileSync(builtIndexMap, "utf8"));
    assert.ok(
      indexMap.sources.includes("../../../components/doc/server.js"),
      "index.js.map should reference the packaged Doc source relatively",
    );
  },
);

/**
 * The corrupt/missing map scenarios run a child-process fixture
 * (`test/fixtures/ssr-map-fallback-driver.mjs`) against a tiny fake package so
 * the real resilient source-map-support retriever is exercised end to end.
 */
const fallbackDriver = path.join(
  repoRoot,
  "test",
  "fixtures",
  "ssr-map-fallback-driver.mjs",
);

for (const variant of ["corrupt", "missing"]) {
  test(`${variant} SSR map still logs the artifact position`, () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), `fred-ssr-map-fallback-${variant}-`),
    );
    try {
      const result = spawnSync(process.execPath, [fallbackDriver], {
        cwd: repoRoot,
        env: {
          ...process.env,
          BUILD_OUT_ROOT: root,
          FALLBACK_ROOT: root,
          FALLBACK_VARIANT: variant,
        },
        encoding: "utf8",
        timeout: 30_000,
      });

      assert.equal(
        result.status,
        0,
        `driver failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
      const output = result.stdout;
      assert.match(output, /STACK_START/);
      assert.match(output, /Cannot read properties of undefined/);
      // The stack must retain the position inside the bundled artifact.
      assert.match(output, /static[\\/]ssr[\\/]index\.js:1:\d+/);
      // It must not leak a JSON parse failure from source-map-support.
      assert.doesNotMatch(output, /Expected property name|JSON at position/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
