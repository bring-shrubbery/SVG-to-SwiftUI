import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("CSS source map comments", () => {
  it("never touches a file named by sourceMappingURL in SVG styles", () => {
    const directory = mkdtempSync(join(tmpdir(), "svg-to-swiftui-map-"));
    const mapPath = join(directory, "probe.map");
    writeFileSync(mapPath, JSON.stringify({ version: 3, sources: [], mappings: "" }));
    const accessed: string[] = [];
    try {
      // PostCSS captures the fs functions when it loads, so spy first and load a fresh copy.
      jest.isolateModules(() => {
        const fs = require("node:fs");
        for (const method of ["existsSync", "readFileSync"] as const) {
          const original = fs[method];
          jest.spyOn(fs, method).mockImplementation((...args: unknown[]) => {
            if (String(args[0]) === mapPath) accessed.push(method);
            return original(...args);
          });
        }
        const { convert } = require("../index");
        const output = convert(
          `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
            <style>rect { fill: red }
/*# sourceMappingURL=${mapPath} */</style>
            <rect width="10" height="10" style="stroke: blue; /*# sourceMappingURL=${mapPath} */" />
          </svg>`,
          { structName: "Icon" },
        );
        expect(output).toContain("struct Icon");
      });
    } finally {
      jest.restoreAllMocks();
      rmSync(directory, { recursive: true, force: true });
    }
    expect(accessed).toEqual([]);
  });
});
