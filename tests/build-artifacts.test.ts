// tsup loads tsup.config.ts by bundling it to tsup.config.bundled_<random>.mjs
// next to it and deleting that file once loaded. CI runs `eslint .` and
// `prettier --check .` beside `pnpm build` in one checkout, so both tools must
// skip that short-lived file, or a lint run that lists it fails with ENOENT
// when the build deletes it first. The real config must still be checked.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { getFileInfo } from "prettier";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const at = (name: string) => fileURLToPath(new URL(`../${name}`, import.meta.url));

const bundles = ["tsup.config.bundled_7yp3fobshn.mjs", "tsup.config.bundled_abc123.cjs"];

describe("tsup's temporary config bundle", () => {
  const eslint = new ESLint({ cwd: root });

  it.each(bundles)("is ignored by ESLint: %s", async (name) => {
    expect(await eslint.isPathIgnored(at(name))).toBe(true);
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

  it("does not hide the real tsup config from ESLint or Prettier", async () => {
    expect(await eslint.isPathIgnored(at("tsup.config.ts"))).toBe(false);
    const info = await getFileInfo(at("tsup.config.ts"), { ignorePath: at(".prettierignore") });
    expect(info.ignored).toBe(false);
  });
});
