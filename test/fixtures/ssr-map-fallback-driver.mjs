// Child-process fixture for test/ssr-source-maps.test.js.
//
// Creates a tiny fake SSR package under FALLBACK_ROOT whose
// out/static/ssr/index.js throws a Doc-like error, with either a corrupt or
// missing index.js.map, then installs the production resilient
// source-map-support retriever and prints the formatted stack. This proves
// that a broken map never loses the artifact position from the logs.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { installSsrSourceMapSupport } from "../../build/ssr-source-map-support.js";

const root = process.env.FALLBACK_ROOT;
const variant = process.env.FALLBACK_VARIANT;
if (!root || (variant !== "corrupt" && variant !== "missing")) {
  throw new Error(
    "FALLBACK_ROOT and FALLBACK_VARIANT=corrupt|missing are required",
  );
}

const ssrDir = path.join(root, "static", "ssr");
mkdirSync(ssrDir, { recursive: true });

// Single-line bundle, like the minified production SSR artifact.
const bundle =
  `function DocRender(){throw new TypeError("Cannot read properties of undefined (reading 'pageTitle')")}` +
  `DocRender();//# sourceMappingURL=index.js.map`;
writeFileSync(path.join(ssrDir, "index.js"), bundle);

if (variant === "corrupt") {
  writeFileSync(path.join(ssrDir, "index.js.map"), "{not valid json");
}
// variant === "missing": deliberately do not write the map.

installSsrSourceMapSupport();

try {
  await import(pathToFileURL(path.join(ssrDir, "index.js")).href);
} catch (error) {
  const stack = error instanceof Error ? error.stack : String(error);
  process.stdout.write(`STACK_START\n${stack ?? String(error)}\nSTACK_END\n`);
}
