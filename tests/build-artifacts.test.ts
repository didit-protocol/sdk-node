// tsup loads tsup.config.ts by bundling it to tsup.config.bundled_<random>.mjs
// next to it and deleting that file once loaded. CI runs `eslint .` and
// `prettier --check .` beside `pnpm build` in one checkout, so both tools must
// skip that short-lived file, or a lint run that lists it fails with ENOENT
// when the build deletes it first. The real config must still be checked.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getFileInfo } from "prettier";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const at = (name: string) => fileURLToPath(new URL(`../${name}`, import.meta.url));

// ESLint 10 requires Node ^20.19 || ^22.13 || >=24 (and eslint.config.js reads
// import.meta.dirname, absent before Node 20.11), so it is never imported
// statically: the CI Node 18 job must still load this file.
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
const eslintSupported =
  (major === 20 && minor >= 19) || (major === 22 && minor >= 13) || major >= 24;

const bundles = ["tsup.config.bundled_7yp3fobshn.mjs", "tsup.config.bundled_abc123.cjs"];

describe("tsup's temporary config bundle", () => {
  it("is listed in the ESLint config's ignores", () => {
    expect(readFileSync(at("eslint.config.js"), "utf8")).toContain('"tsup.config.bundled_*"');
  });

  describe.skipIf(!eslintSupported)("with ESLint", () => {
    it.each(bundles)("is ignored by ESLint: %s", async (name) => {
      const { ESLint } = await import("eslint");
      expect(await new ESLint({ cwd: root }).isPathIgnored(at(name))).toBe(true);
    });

    it("does not hide the real tsup config from ESLint", async () => {
      const { ESLint } = await import("eslint");
      expect(await new ESLint({ cwd: root }).isPathIgnored(at("tsup.config.ts"))).toBe(false);
    });
  });

  it.each(bundles)("is ignored by Prettier: %s", async (name) => {
    const info = await getFileInfo(at(name), { ignorePath: at(".prettierignore") });
    expect(info.ignored).toBe(true);
  });

  it("is never committed", () => {
    expect(readFileSync(at(".gitignore"), "utf8").split(/\r?\n/)).toContain(
      "tsup.config.bundled_*",
    );
  });

  it("does not hide the real tsup config from Prettier", async () => {
    const info = await getFileInfo(at("tsup.config.ts"), { ignorePath: at(".prettierignore") });
    expect(info.ignored).toBe(false);
  });
});
