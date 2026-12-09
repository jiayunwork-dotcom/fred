/**
 * Pure helpers for building the MDN Playground runner URL.
 *
 * The runner is served by the dedicated playground listener
 * (`FRED_PLAYGROUND_PORT`), while the page itself is served by the main
 * listener (`FRED_PORT`). In local mode a deployment is often reached through
 * one or more reverse proxies whose public host/port differ from both
 * listening sockets: the public protocol and hostname come from the request's
 * `X-Forwarded-Proto` and `Host` headers, while the runner port is always the
 * current process's startup `FRED_PLAYGROUND_PORT`.
 *
 * This module has no framework or DOM imports, so the exact same resolution is
 * used by the Lit element in the browser, by the server-side config adapter
 * and by the Node regression tests.
 */

/**
 * @typedef {object} PublicOrigin
 * @property {string} protocol URL-style protocol including the trailing colon, e.g. `"https:"`
 * @property {string} hostname Bare hostname without a port or IPv6 brackets
 */

/**
 * @typedef {object} RunnerUrlOptions
 * @property {string} [prefix] Path prefix configured through `src-prefix` / session state
 * @property {string} uuid Per-page isolation id (random UUID or permalink hash)
 * @property {string} state Compressed playground state
 * @property {boolean} local Whether local runner mode (`FRED_PLAYGROUND_LOCAL`) is enabled
 * @property {string} baseHost Remote playground subdomain base (default `mdnplay.dev`)
 * @property {number} playgroundPort Current startup `FRED_PLAYGROUND_PORT`
 * @property {(PublicOrigin & { port?: number | string }) | null | undefined} [requestOrigin]
 *   Per-request public origin derived from proxy headers and injected into the page
 * @property {string} [pageProtocol] Fallback page protocol, e.g. `location.protocol`
 * @property {string} [pageHostname] Fallback page hostname, e.g. `location.hostname`
 */

/**
 * Normalize a protocol value (`"https"`, `"https:"`, `"HTTPS"`) to URL form
 * (`"https:"`). Returns an empty string for empty/unknown input.
 *
 * @param {string | null | undefined} [value]
 * @returns {string}
 */
export function normalizeProtocol(value) {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!raw) {
    return "";
  }
  return raw.endsWith(":") ? raw : `${raw}:`;
}

/**
 * Extract the bare hostname from a `Host` header value, stripping any port
 * and IPv6 brackets. The public port carried by `Host` is intentionally not
 * returned: in local mode the runner port is always `FRED_PLAYGROUND_PORT`.
 *
 * @param {string | null | undefined} host
 * @returns {string}
 */
export function parseHostname(host) {
  const raw = String(host ?? "").trim();
  if (!raw) {
    return "";
  }
  // IPv6 literal, optionally followed by a port: `[2001:db8::1]` / `[::1]:443`.
  if (raw.startsWith("[")) {
    const closingBracket = raw.indexOf("]");
    if (closingBracket !== -1) {
      return raw.slice(1, closingBracket);
    }
  }
  // Regular `host:port` (or a bare host). Only treat the final colon as a
  // port separator when the part before it contains no other colon (so an
  // unbracketed IPv6 literal is left untouched) and what follows is numeric.
  const lastColon = raw.lastIndexOf(":");
  if (
    lastColon !== -1 &&
    !raw.slice(0, lastColon).includes(":") &&
    /^\d+$/.test(raw.slice(lastColon + 1))
  ) {
    return raw.slice(0, lastColon);
  }
  return raw;
}

/**
 * Derive the public page protocol/hostname from reverse-proxy headers.
 * `X-Forwarded-Proto` may be a comma-separated chain; its first entry is the
 * protocol used by the original client. The `Host` header carries the public
 * host (and possibly a public port, which is dropped by {@link parseHostname}).
 *
 * Accepts either a plain header record (Node/Express style, keys may be
 * lowercase or mixed case) or a `Headers` instance.
 *
 * @param {Record<string, string | string[] | undefined> | Headers | undefined | null} headers
 * @param {{ protocol?: string, hostname?: string }} [fallback]
 * @returns {PublicOrigin}
 */
export function parsePublicOrigin(headers, fallback = {}) {
  /** @type {string | undefined} */
  let forwardedProto;
  /** @type {string | undefined} */
  let hostHeader;

  if (headers && typeof (/** @type {Headers} */ (headers).get) === "function") {
    const webHeaders = /** @type {Headers} */ (headers);
    forwardedProto = webHeaders.get("x-forwarded-proto") ?? undefined;
    hostHeader = webHeaders.get("host") ?? undefined;
  } else if (headers) {
    const record =
      /** @type {Record<string, string | string[] | undefined>} */ (headers);
    const forwarded =
      record["x-forwarded-proto"] ?? record["X-Forwarded-Proto"];
    forwardedProto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const host = record.host ?? record.Host;
    hostHeader = Array.isArray(host) ? host[0] : host;
  }

  const firstProto = String(forwardedProto ?? "")
    .split(",")[0]
    ?.trim();
  const protocol =
    normalizeProtocol(firstProto) ||
    normalizeProtocol(fallback.protocol) ||
    "http:";
  const hostname =
    parseHostname(hostHeader) ||
    parseHostname(fallback.hostname) ||
    "localhost";

  return { protocol, hostname };
}

/**
 * Build the runner document URL for the playground.
 *
 * Remote mode (`local === false`): the runner is served from the original
 * isolated remote subdomain `<uuid>.<baseHost>` (default
 * `mdnplay.dev`), preserving the historical `mdn-play-runner-src` target.
 *
 * Local mode: the runner is served on the current process's
 * `FRED_PLAYGROUND_PORT`, but the public protocol and hostname are preserved
 * from the per-request proxy origin (or the page location), so two proxy
 * addresses alternating against one preview process each produce their own
 * public runner origin while sharing the same runner listener.
 *
 * The configured path prefix is always preserved (trailing slashes trimmed),
 * and the `uuid` (postMessage isolation) and `state` (compressed code) query
 * parameters are always set.
 *
 * @param {RunnerUrlOptions} options
 * @returns {string} the absolute runner URL with `uuid` and `state`
 */
export function resolveRunnerUrl(options) {
  const {
    prefix = "",
    uuid,
    state,
    local,
    baseHost,
    playgroundPort,
    requestOrigin,
    pageProtocol,
    pageHostname,
  } = options;

  const pathPrefix = String(prefix || "").replace(/\/+$/, "");
  const runnerPath = `${pathPrefix}/runner.html`;

  /** @type {string} */
  let baseOrigin;
  if (local) {
    const protocol =
      normalizeProtocol(requestOrigin?.protocol) ||
      normalizeProtocol(pageProtocol) ||
      "http:";
    const hostname =
      parseHostname(requestOrigin?.hostname) ||
      parseHostname(pageHostname) ||
      "localhost";
    const port =
      requestOrigin?.port !== undefined && requestOrigin?.port !== null
        ? requestOrigin.port
        : playgroundPort;
    baseOrigin = `${protocol}//${hostname}:${port}`;
  } else {
    const protocol = normalizeProtocol(pageProtocol) || "https:";
    baseOrigin = `${protocol}//${uuid}.${baseHost}`;
  }

  const url = new URL(runnerPath, baseOrigin);
  url.searchParams.set("uuid", uuid);
  url.searchParams.set("state", state);
  return url.href;
}
