import assert from "node:assert/strict";
import { test } from "node:test";

import {
  normalizeProtocol,
  parseHostname,
  parsePublicOrigin,
  resolveRunnerUrl,
} from "../components/play-runner/url.js";

const UUID = "11111111-2222-4333-8444-555555555555";
const STATE = "eJyrVipJLS5RslIyNjK0MjI0ACrPwQ9F";

/**
 * Build the common options for a runner URL.
 *
 * @param {Partial<Parameters<typeof resolveRunnerUrl>[0]>} [overrides]
 * @returns {Parameters<typeof resolveRunnerUrl>[0]}
 */
function runnerOptions(overrides = {}) {
  return {
    uuid: UUID,
    state: STATE,
    local: false,
    baseHost: "mdnplay.dev",
    playgroundPort: 3001,
    pageProtocol: "https:",
    ...overrides,
  };
}

test("remote mode keeps the original uuid subdomain and remote base host", () => {
  const href = resolveRunnerUrl(runnerOptions());
  const url = new URL(href);
  assert.equal(url.protocol, "https:");
  assert.equal(url.hostname, `${UUID}.mdnplay.dev`);
  assert.equal(url.port, "");
  assert.equal(url.pathname, "/runner.html");
  assert.equal(url.searchParams.get("uuid"), UUID);
  assert.equal(url.searchParams.get("state"), STATE);
});

test("remote mode preserves a configured path prefix", () => {
  const href = resolveRunnerUrl(runnerOptions({ prefix: "/en-US/play/" }));
  const url = new URL(href);
  assert.equal(url.pathname, "/en-US/play/runner.html");
  assert.equal(url.searchParams.get("uuid"), UUID);
  assert.equal(url.searchParams.get("state"), STATE);
});

test("remote mode uses the page protocol when no explicit protocol is given", () => {
  const href = resolveRunnerUrl(runnerOptions({ pageProtocol: "http:" }));
  assert.ok(href.startsWith("http://"));
  assert.ok(href.includes(`${UUID}.mdnplay.dev`));
});

test("local mode uses the forwarded public protocol/hostname and the startup playground port", () => {
  const origin = parsePublicOrigin(
    { host: "public-a.example:8443", "x-forwarded-proto": "https" },
    { protocol: "http:", hostname: "127.0.0.1" },
  );
  const href = resolveRunnerUrl(
    runnerOptions({
      local: true,
      playgroundPort: 47_222,
      requestOrigin: { ...origin, port: 47_222 },
      pageProtocol: "http:",
      pageHostname: "127.0.0.1",
    }),
  );
  const url = new URL(href);
  // The public page port (8443) is dropped; the runner port is the
  // startup FRED_PLAYGROUND_PORT (47222), which differs from the public port
  // and from the main listen port.
  assert.equal(url.protocol, "https:");
  assert.equal(url.hostname, "public-a.example");
  assert.equal(url.port, "47222");
  assert.equal(url.pathname, "/runner.html");
  assert.equal(url.searchParams.get("uuid"), UUID);
  assert.equal(url.searchParams.get("state"), STATE);
});

test("two interleaved proxy origins each keep their own protocol and hostname", () => {
  const playgroundPort = 47_222;

  const proxyA = parsePublicOrigin({
    host: "a.play.example:9443",
    "x-forwarded-proto": "https",
  });
  const proxyB = parsePublicOrigin({
    Host: "b.play.example:8080",
    "X-Forwarded-Proto": "http",
  });

  const urlA1 = resolveRunnerUrl(
    runnerOptions({
      local: true,
      playgroundPort,
      requestOrigin: { ...proxyA, port: playgroundPort },
    }),
  );
  const urlB1 = resolveRunnerUrl(
    runnerOptions({
      local: true,
      playgroundPort,
      requestOrigin: { ...proxyB, port: playgroundPort },
    }),
  );
  const urlA2 = resolveRunnerUrl(
    runnerOptions({
      local: true,
      playgroundPort,
      requestOrigin: { ...proxyA, port: playgroundPort },
    }),
  );

  assert.match(urlA1, /^https:\/\/a\.play\.example:47222\/runner\.html/);
  assert.match(urlB1, /^http:\/\/b\.play\.example:47222\/runner\.html/);
  // Alternating requests against one preview process must not stick to the
  // first proxy's origin.
  assert.equal(urlA2, urlA1);
  assert.notEqual(urlA1, urlB1);
  assert.doesNotMatch(urlA1, /9443|47111/);
  assert.doesNotMatch(urlB1, /8080|47111/);
});

test("x-forwarded-proto chains use the first (client-facing) protocol", () => {
  const origin = parsePublicOrigin({
    host: "edge.example",
    "x-forwarded-proto": "https,http",
  });
  assert.equal(origin.protocol, "https:");
});

test("parseHostname strips ports and IPv6 brackets", () => {
  assert.equal(parseHostname("example.com"), "example.com");
  assert.equal(parseHostname("example.com:8443"), "example.com");
  assert.equal(parseHostname("[2001:db8::1]:443"), "2001:db8::1");
  assert.equal(parseHostname("[::1]"), "::1");
  assert.equal(parseHostname("127.0.0.1:47111"), "127.0.0.1");
  // A bare IPv6-ish value without brackets is left untouched.
  assert.equal(parseHostname("2001:db8::1"), "2001:db8::1");
});

test("normalizeProtocol accepts bare and colon-suffixed values", () => {
  assert.equal(normalizeProtocol("https"), "https:");
  assert.equal(normalizeProtocol("HTTPS:"), "https:");
  assert.equal(normalizeProtocol("http"), "http:");
  assert.equal(normalizeProtocol(""), "");
  assert.equal(normalizeProtocol(), "");
});

test("local mode falls back to the page location when no injected origin exists", () => {
  const href = resolveRunnerUrl(
    runnerOptions({
      local: true,
      playgroundPort: 39_001,
      pageProtocol: "http:",
      pageHostname: "localhost",
    }),
  );
  assert.match(href, /^http:\/\/localhost:39001\/runner\.html\?/);
});

test("local mode preserves prefix together with uuid and state", () => {
  const href = resolveRunnerUrl(
    runnerOptions({
      local: true,
      prefix: "src/prefix/",
      playgroundPort: 39_002,
      requestOrigin: { protocol: "https:", hostname: "proxy.example" },
    }),
  );
  const url = new URL(href);
  assert.equal(url.pathname, "/src/prefix/runner.html");
  assert.equal(url.port, "39002");
  assert.equal(url.searchParams.get("uuid"), UUID);
  assert.equal(url.searchParams.get("state"), STATE);
});

test("parsePublicOrigin accepts a Headers instance", () => {
  const headers = new Headers({
    Host: "headers.example:1234",
    "X-Forwarded-Proto": "https",
  });
  assert.deepEqual(parsePublicOrigin(headers), {
    protocol: "https:",
    hostname: "headers.example",
  });
});
