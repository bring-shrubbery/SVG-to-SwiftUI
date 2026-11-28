declare module "postcss-safe-parser" {
  import type { Parser, Root } from "postcss";

  /**
   * Fault-tolerant PostCSS parser. Declared here against this package's own PostCSS, because
   * `@types/postcss-safe-parser` brings its own PostCSS copy and two copies do not type-check together.
   */
  const safeParse: Parser<Root>;
  export default safeParse;
}
