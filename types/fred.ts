import { BuiltPage } from "@mdn/rari";
import { L10nFunction } from "./fluent-2.js";
import { StatsCompilation } from "@rspack/core";

export type Context<T = BuiltPage> = PartialContext<T> &
  L10nContext & {
    pageTitle?: string;
    path: string;
  };

/**
 * Per-request runner configuration injected into the Playground page when
 * `FRED_PLAYGROUND_LOCAL=true`. The protocol/hostname are the public values
 * supplied by the reverse proxy (`Host` / `X-Forwarded-Proto`); `port` is the
 * current startup `FRED_PLAYGROUND_PORT`.
 */
export type PlaygroundRuntimeConfig = {
  local: true;
  port: number;
  protocol: string;
  hostname: string;
  origin?: string;
};

export type PartialContext<T = BuiltPage> = T & {
  localServer?: boolean;
  playgroundConfig?: PlaygroundRuntimeConfig | null;
};

export type L10nContext = {
  locale: string;
  l10n: L10nFunction;
};

export type CompilationStats = {
  client: StatsCompilation;
  legacy: StatsCompilation;
};
