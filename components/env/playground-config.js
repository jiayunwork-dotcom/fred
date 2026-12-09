/**
 * Client-side reader for the per-request playground runtime config injected by
 * `OuterLayout` as a JSON data block (`<script type="application/json"
 * id="fred-playground-config">`).
 *
 * The block is only rendered when the preview was started with
 * `FRED_PLAYGROUND_LOCAL=true`. It carries the current startup
 * `FRED_PLAYGROUND_PORT` and the public protocol/hostname derived from the
 * request's `Host` / `X-Forwarded-Proto` headers, which lets the runner URL
 * follow each reverse-proxy address even when several proxies alternate
 * against the same preview process.
 *
 * In remote mode (`FRED_PLAYGROUND_LOCAL` unset or `false`) no block is
 * rendered and the runner keeps targeting the original `*.mdnplay.dev`
 * subdomain via the regular env constants.
 */

export const PLAYGROUND_CONFIG_ELEMENT_ID = "fred-playground-config";

/**
 * @typedef {object} InjectedPlaygroundConfig
 * @property {true} local Marks local runner mode; always `true` in the block
 * @property {number} port Current startup `FRED_PLAYGROUND_PORT`
 * @property {string} protocol Public protocol with trailing colon (`"https:"`)
 * @property {string} hostname Public hostname without port
 * @property {string} [origin] Convenience `${protocol}//${hostname}:${port}`
 */

/**
 * Read and validate the injected config. Returns `undefined` when the block
 * is absent, empty or malformed so callers can fall back to the build/runtime
 * env constants and the page location.
 *
 * @returns {InjectedPlaygroundConfig | undefined}
 */
export function readInjectedPlaygroundConfig() {
  try {
    const doc = globalThis.document;
    const element = doc?.getElementById?.(PLAYGROUND_CONFIG_ELEMENT_ID);
    const text = element?.textContent;
    if (!text) {
      return;
    }
    const parsed = /** @type {unknown} */ (JSON.parse(text));
    if (
      parsed &&
      typeof parsed === "object" &&
      /** @type {InjectedPlaygroundConfig} */ (parsed).local === true &&
      typeof (/** @type {InjectedPlaygroundConfig} */ (parsed).port) ===
        "number" &&
      Number.isFinite(/** @type {InjectedPlaygroundConfig} */ (parsed).port)
    ) {
      return /** @type {InjectedPlaygroundConfig} */ (parsed);
    }
  } catch {
    // Malformed config (or non-browser environment): use the env fallback.
  }
  return;
}
