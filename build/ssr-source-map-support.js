import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import sourceMapSupport from "source-map-support";

import { FRED_BUILD_ROOT } from "./env.js";

const SSR_STATIC_DIR = path.join(FRED_BUILD_ROOT, "static", "ssr");

/**
 * A valid, empty source map used as a safe fallback when the map belonging to
 * an SSR bundle is missing or cannot be parsed. With an empty map
 * `SourceMapConsumer.originalPositionFor` returns no source and
 * source-map-support keeps the original generated position, so stack traces
 * still log the exact location inside the bundled artifact.
 */
const EMPTY_SOURCE_MAP = {
  version: 3,
  sources: [],
  names: [],
  mappings: "",
};

/**
 * Convert a stack-frame file name (an absolute path or a `file:` URL) to a
 * filesystem path.
 *
 * @param {string} fileName
 * @returns {string | null}
 */
function toFilesystemPath(fileName) {
  if (typeof fileName !== "string" || fileName === "") {
    return null;
  }
  if (fileName.startsWith("file:")) {
    try {
      return fileURLToPath(fileName);
    } catch {
      return fileName.replace(/^file:\/\/\/?/, "/");
    }
  }
  return fileName;
}

/**
 * Whether `filePath` is the SSR bundle directory (or one of its files).
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isSsrAsset(filePath) {
  const relative = path.relative(SSR_STATIC_DIR, filePath);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Install a fault-tolerant source-map retriever for the SSR bundles.
 *
 * The production SSR maps are sanitized (relative `sources`) and shipped next
 * to the bundles so server-side errors point at the packaged
 * `components/doc/server.js` source. If the corresponding map was removed or
 * is not valid JSON in the running package, the retriever returns an empty
 * valid map instead of letting `SourceMapConsumer` throw while formatting the
 * stack trace; the logged stack then retains the error and its position in
 * the bundled artifact (e.g. `out/static/ssr/index.js:1:<column>`).
 */
export function installSsrSourceMapSupport() {
  sourceMapSupport.install({
    /**
     * @param {string} source generated file name from a stack frame
     * @returns {{ url: string, map: object | string } | null}
     */
    retrieveSourceMap(source) {
      const jsPath = toFilesystemPath(source);
      if (!jsPath || !jsPath.endsWith(".js") || !isSsrAsset(jsPath)) {
        // Let the default handlers (and any other tooling) handle other files.
        return null;
      }

      // Rspack emits a sibling `<bundle>.js.map` with a matching
      // `sourceMappingURL` comment.
      const mapPath = `${jsPath}.map`;
      /** @type {string} */
      let rawMap;
      try {
        rawMap = readFileSync(mapPath, "utf8");
      } catch {
        // Map missing: defer to the default handler, which reports the
        // original artifact position.
        return null;
      }

      const mapUrl = pathToFileURL(mapPath).href;
      try {
        const map = JSON.parse(rawMap);
        if (
          map?.version !== 3 ||
          !Array.isArray(map.sources) ||
          typeof map.mappings !== "string"
        ) {
          throw new Error("unsupported source map");
        }
        return { url: mapUrl, map };
      } catch {
        // Corrupt map: never throw from stack formatting; fall back to the
        // generated artifact position.
        return { url: mapUrl, map: EMPTY_SOURCE_MAP };
      }
    },
  });
}
