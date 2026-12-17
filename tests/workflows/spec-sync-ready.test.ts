// Tests of .github/scripts/spec-sync-ready.sh and how spec-sync.yml runs it. A sync that failed a
// check opens a draft; a later sync whose checks pass marks it ready, unless a maintainer opened
// it as or converted it to a draft, and a failed lookup fails the run instead of passing silently.
//
// The real script runs under bash with a stand-in `gh` that replays spec-sync-ready-gh.json
// (synthetic responses shaped like GitHub's, made-up logins) and only logs `gh pr ready`.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, ".github/scripts/spec-sync-ready.sh");
const WORKFLOW = join(ROOT, ".github/workflows/spec-sync.yml");
const FIXTURE = fileURLToPath(new URL("spec-sync-ready-gh.json", import.meta.url));

interface Response {
  stdout?: string;
  stderr?: string;
  exit?: number;
}
interface Case {
  case: string;
  view: Response;
  timeline?: Response & { pages?: unknown[][] };
  ready?: Response;
  expect: "ready" | "left" | "fail" | "fail-after-ready";
}
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as {
  repository: string;
  pull_requests: Record<string, Case>;
};

// Answers only the exact commands the script runs; anything else exits 99.
const GH_STUB = String.raw`
const fs = require("node:fs");
const fixture = JSON.parse(fs.readFileSync(process.env.GH_FIXTURE, "utf8"));
const repo = fixture.repository;
const args = process.argv.slice(2);
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
function reply(r) {
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
  process.exit(r.exit ?? 0);
}
for (const [n, c] of Object.entries(fixture.pull_requests)) {
  if (same(args, ["pr", "view", n, "--repo", repo, "--json", "isDraft,author", "--jq", '"\\(.isDraft) \\(.author.login)"'])) reply(c.view);
  if (same(args, ["api", "--paginate", "repos/" + repo + "/issues/" + n + "/timeline?per_page=100"])) {
    if (c.timeline.pages) reply({ stdout: c.timeline.pages.map((p) => JSON.stringify(p) + "\n").join("") });
    reply(c.timeline);
  }
  if (same(args, ["pr", "ready", n, "--repo", repo])) {
    fs.appendFileSync(process.env.GH_READY_LOG, args.join(" ") + "\n");
    reply(c.ready ?? {});
  }
}
process.stderr.write("no recorded response for: gh " + args.join(" ") + "\n");
process.exit(99);
`;

function runScript(number: string): { code: number | null; output: string; calls: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "spec-sync-ready-"));
  try {
    writeFileSync(join(dir, "gh.cjs"), GH_STUB);
    const gh = join(dir, "gh");
    writeFileSync(gh, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "gh.cjs")}" "$@"\n`);
    chmodSync(gh, 0o755);
    const log = join(dir, "ready.log");
    const result = spawnSync("bash", [SCRIPT, number], {
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        GITHUB_REPOSITORY: fixture.repository,
        GH_FIXTURE: FIXTURE,
        GH_READY_LOG: log,
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    const output = result.stdout + result.stderr;
    const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    return { code: result.status, output, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("spec-sync-ready.sh", () => {
  for (const [number, c] of Object.entries(fixture.pull_requests)) {
    it(`#${number}: ${c.case} -> ${c.expect}`, () => {
      const { code, output, calls } = runScript(number);
      expect(output).not.toContain("no recorded response");
      const readyCall = [`pr ready ${number} --repo ${fixture.repository}`];
      if (c.expect === "ready" || c.expect === "left") expect(code, output).toBe(0);
      else expect(code, output).not.toBe(0);
      expect(calls, output).toEqual(
        c.expect === "ready" || c.expect === "fail-after-ready" ? readyCall : [],
      );
    });
  }

  it("covers mixed actors, a second page and failed lookups", () => {
    const cases = Object.fromEntries(
      Object.values(fixture.pull_requests).map((c) => [c.case, c.expect]),
    );
    expect(cases).toMatchObject({
      "draft SPEC_SYNC_TOKEN opened, labelled by the workflow token": "ready",
      "draft SPEC_SYNC_TOKEN opened, no workflow label": "left",
      "draft a maintainer opened": "left",
      "draft a maintainer opened and labelled spec-sync-created-draft": "left",
      "automation draft made ready, then converted by a maintainer": "left",
      "labelled automation draft, a maintainer's conversion on the second page": "left",
      "draft lookup fails": "fail",
      "timeline lookup fails on a known draft": "fail",
      "timeline lookup returns an empty object": "fail",
    });
  });
});

describe("spec-sync.yml draft wiring", () => {
  const workflow = readFileSync(WORKFLOW, "utf8");
  const step = (name: string): string => {
    const start = workflow.indexOf(`      - name: ${name}\n`);
    expect(start, name).toBeGreaterThan(-1);
    const end = workflow.indexOf("\n      - name: ", start + 1);
    return workflow.slice(start, end === -1 ? undefined : end);
  };

  it("labels a draft the sync creates with the workflow token", () => {
    const record = step("Record the draft created by this sync");
    expect(record).toContain(
      "if: steps.pr.outputs.pull-request-operation == 'created' && steps.checks.outputs.failed == 'true'",
    );
    expect(record).toContain("GH_TOKEN: ${{ github.token }}");
    expect(record).toContain(
      'gh pr edit "$NUMBER" --repo "$GITHUB_REPOSITORY" --add-label spec-sync-created-draft',
    );
  });

  it("clears the draft only through the script, after passing checks", () => {
    const ready = step("Mark the pull request ready once its checks pass");
    expect(ready).toContain("steps.checks.outputs.failed != 'true'");
    expect(ready).toContain('run: bash .github/scripts/spec-sync-ready.sh "$NUMBER"');
    expect(workflow.match(/gh pr ready/g)).toBeNull();
  });

  it("still fails the run last when a check failed", () => {
    const names = [...workflow.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
    expect(names.at(-1)).toBe("Fail the run when a check failed");
    expect(step("Fail the run when a check failed")).toContain("exit 1");
    expect(names.indexOf("Record the draft created by this sync")).toBe(
      names.indexOf("Open or update the spec sync pull request") + 1,
    );
  });
});
