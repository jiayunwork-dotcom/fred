declare module "*.css?lit" {
  const css: import("lit").CSSResult;
  export default css;
}

declare module "*.svg?lit" {
  const svg: import("lit").SVGTemplateResult;
  export default svg;
}

declare module "*.svg" {
  const url: string;
  export default url;
}

declare module "*.ftl" {
  const ftl: string;
  export default ftl;
}

declare module "*?url" {
  const url: string;
  export default url;
}

declare module "*?source" {
  const source: string;
  export default source;
}

declare module "*?source&csp=true" {
  const source: string;
  export default source;
}

declare module "source-map-support" {
  /** Minimal typing for the install hook used by build/ssr-source-map-support.js. */
  export interface SourceMapSupportOptions {
    retrieveSourceMap?: (
      source: string,
    ) => { url: string; map: object | string } | null;
    [key: string]: unknown;
  }
  export function install(options?: SourceMapSupportOptions): void;
  const sourceMapSupport: {
    install: typeof install;
  };
  export default sourceMapSupport;
}
