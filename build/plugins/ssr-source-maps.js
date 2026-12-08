import path from "node:path";
import { fileURLToPath } from "node:url";

import { Compilation, rspack } from "@rspack/core";

/**
 * @import { Compiler } from "@rspack/core";
 */

const FILE_SCHEME_RE = /^file:(?:\/\/)?/i;
const DATA_URL_RE = /^data:/i;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Split a `?query` / `#fragment` suffix off a source entry. Source entries
 * such as `components/button/element.css?lit` carry a loader query that has
 * to be preserved while the path itself is rewritten.
 *
 * @param {string} entry
 * @returns {{ path: string, suffix: string }}
 */
function splitSuffix(entry) {
  const match = /[?#].*$/.exec(entry);
  if (!match || match.index === undefined) {
    return { path: entry, suffix: "" };
  }
  return { path: entry.slice(0, match.index), suffix: match[0] };
}

/**
 * Convert a filesystem path to a POSIX-style relative path.
 *
 * @param {string} value
 * @returns {string}
 */
function toPosix(value) {
  return value.split(path.sep).join("/");
}

/**
 * Rewrite one source-map `sources` entry so it no longer exposes the build
 * machine's absolute path or a `file:` URL.
 *
 * Every filesystem source is expressed relative to the directory of the map
 * file. Because the package ships the same `out/static/ssr/` layout, a path
 * like `/build/components/doc/server.js` in
 * `out/static/ssr/index.js.map` becomes `../../../components/doc/server.js`
 * both on the build machine and inside an extracted package, so
 * source-map-support can still resolve stack frames to the shipped source.
 *
 * Entries that are already relative, `data:` URLs or unrelated URL schemes are
 * returned unchanged (apart from normalizing `./` segments).
 *
 * @param {string} entry raw `sources` entry
 * @param {string} mapDir absolute directory containing the map file
 * @returns {string} sanitized entry
 */
export function relativizeSourceEntry(entry, mapDir) {
  if (typeof entry !== "string" || entry === "") {
    return entry;
  }
  if (DATA_URL_RE.test(entry)) {
    return entry;
  }

  const { path: rawPath, suffix } = splitSuffix(entry);
  let fsPath = rawPath;

  if (FILE_SCHEME_RE.test(fsPath)) {
    try {
      fsPath = fileURLToPath(fsPath);
    } catch {
      fsPath = fsPath.replace(FILE_SCHEME_RE, "");
      if (!fsPath.startsWith("/")) {
        fsPath = `/${fsPath}`;
      }
    }
  } else if (URL_SCHEME_RE.test(fsPath)) {
    // Schemes such as `webpack:///abs/path/...` can embed the build root.
    try {
      const url = new URL(fsPath);
      if (url.pathname && path.isAbsolute(url.pathname)) {
        fsPath = decodeURIComponent(url.pathname);
      } else {
        return entry;
      }
    } catch {
      return entry;
    }
  }

  if (!path.isAbsolute(fsPath)) {
    return `${toPosix(path.normalize(fsPath))}${suffix}`;
  }

  return `${toPosix(path.relative(mapDir, fsPath))}${suffix}`;
}

/**
 * Sanitize a parsed source map: rewrite every `sources` entry relative to the
 * map location and remove `sourceRoot` (the relative sources already resolve
 * against the map URL). `mappings`, `names` and `sourcesContent` are left
 * untouched so stack traces keep their exact line/column accuracy.
 *
 * @param {Record<string, unknown>} map parsed source map
 * @param {string} mapPath absolute path of the map file
 * @returns {Record<string, unknown>} a sanitized copy of the map
 */
export function sanitizeSourceMap(map, mapPath) {
  const mapDir = path.dirname(mapPath);
  /** @type {Record<string, unknown>} */
  const sanitized = { ...map };

  if (Array.isArray(map.sources)) {
    sanitized.sources = map.sources.map((source) =>
      relativizeSourceEntry(String(source), mapDir),
    );
  }

  delete sanitized.sourceRoot;
  return sanitized;
}

/**
 * Decode the payload of an inline `sourceMappingURL=data:` comment.
 *
 * @param {string} payload
 * @param {boolean} base64
 * @returns {string}
 */
function decodeDataMapPayload(payload, base64) {
  if (base64) {
    return Buffer.from(payload, "base64").toString("utf8");
  }
  return decodeURIComponent(payload);
}

/**
 * Rewrite inline source maps (`//# sourceMappingURL=data:application/json,...`)
 * embedded in a JavaScript asset. External map references are left alone;
 * those map assets are sanitized separately.
 *
 * @param {string} source JavaScript asset contents
 * @param {string} jsPath absolute path of the JavaScript asset
 * @returns {{ source: string, changed: boolean }}
 */
export function sanitizeInlineSourceMaps(source, jsPath) {
  const mapDir = path.dirname(jsPath);
  let changed = false;

  const result = source.replaceAll(
    /(sourceMappingURL=)(data:application\/json)([^,\s'"]*),([^\s'"]+)/g,
    (_match, prefix, mediaType, parameters, payload) => {
      const base64 = /;base64$/i.test(parameters);
      let map;
      try {
        map = JSON.parse(decodeDataMapPayload(payload, base64));
      } catch {
        // Not a JSON source map (or corrupt): leave the comment untouched so
        // the runtime error handling can report the artifact position.
        return _match;
      }
      const sanitized = sanitizeSourceMap(
        map,
        path.join(mapDir, "inline.js.map"),
      );
      const encoded = Buffer.from(JSON.stringify(sanitized), "utf8").toString(
        "base64",
      );
      changed = true;
      // Always re-encode as base64 with explicit JSON media parameters.
      return `${prefix}${mediaType};charset=utf-8;base64,${encoded}`;
    },
  );

  return { source: result, changed };
}

/**
 * Rspack plugin that strips build-machine absolute paths and `file:` URLs
 * from every SSR source map emitted by the compilation. It runs at the
 * summarize stage, after source maps have been generated, so the sanitized
 * maps are what gets packed and served from `out/static/ssr/`.
 */
export class SsrSourceMapSanitizerPlugin {
  /**
   * @param {Compiler} compiler
   */
  apply(compiler) {
    compiler.hooks.compilation.tap(
      "SsrSourceMapSanitizerPlugin",
      (compilation) => {
        compilation.hooks.processAssets.tap(
          {
            name: "SsrSourceMapSanitizerPlugin",
            stage: Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE,
          },
          (assets) => {
            const outputPath = compilation.options.output.path ?? process.cwd();

            for (const [assetName, asset] of Object.entries(assets)) {
              const assetPath = path.resolve(outputPath, assetName);
              const raw = asset.source();
              const text =
                typeof raw === "string"
                  ? raw
                  : Buffer.from(raw).toString("utf8");

              if (assetName.endsWith(".map")) {
                let map;
                try {
                  map = JSON.parse(text);
                } catch {
                  // A non-JSON `.map` asset is not a source map we own;
                  // leave it as-is.
                  continue;
                }
                const sanitized = sanitizeSourceMap(map, assetPath);
                compilation.updateAsset(
                  assetName,
                  new rspack.sources.RawSource(JSON.stringify(sanitized)),
                );
              } else if (assetName.endsWith(".js")) {
                const { source: sanitized, changed } = sanitizeInlineSourceMaps(
                  text,
                  assetPath,
                );
                if (changed) {
                  compilation.updateAsset(
                    assetName,
                    new rspack.sources.RawSource(sanitized),
                  );
                }
              }
            }
          },
        );
      },
    );
  }
}
