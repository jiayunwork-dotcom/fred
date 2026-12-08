/**
 * @import { NextFunction, Request, Response } from "express";
 */

/**
 * Whether an HTTP request path addresses an SSR source map.
 *
 * SSR maps are only used server-side by source-map-support for readable
 * stack traces; they must never be served to clients. This covers the legacy
 * `/static/ssr/index.js.map` URL as well as the map URL referenced by the
 * current SSR script (which is a sibling `*.js.map`).
 *
 * @param {string} pathname URL pathname (malformed percent-encoding is tolerated)
 * @returns {boolean}
 */
export function isSsrSourceMapRequest(pathname) {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Keep the raw path if it contains malformed percent-encoding.
  }
  return /^\/static\/ssr\/.*\.map$/i.test(decoded);
}

/**
 * Express middleware that answers SSR source map requests with 404 instead of
 * serving the map files. It must be registered before the static middleware
 * that serves `FRED_BUILD_ROOT`.
 *
 * @param {Request} req
 * @param {Response} res
 * @param {NextFunction} next
 * @returns {void}
 */
export function blockSsrSourceMaps(req, res, next) {
  if (isSsrSourceMapRequest(req.path)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  next();
}
