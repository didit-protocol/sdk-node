import { describe, expect, it } from "vitest";

import { render } from "../lib/render.ts";
import { load } from "../lib/spec.ts";
import { naming, openapi, specDir } from "./helpers.ts";

function json(schema: unknown, status = "200") {
  return {
    responses: { [status]: { description: "ok", content: { "application/json": { schema } } } },
  };
}

const PAGE = {
  type: "object",
  properties: {
    count: { type: "integer" },
    next: { type: "string", nullable: true },
    previous: { type: "string", nullable: true },
    results: { type: "array", items: { $ref: "#/components/schemas/Thing" } },
  },
};

const THING = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", readOnly: true },
    kind: { type: "string", enum: ["a", "b", null], nullable: true },
    created_at: { type: "string", format: "date-time" },
    when: { type: "string", format: "date" },
    tags: { type: "array", items: { type: "object", properties: { label: { type: "string" } } } },
    extra: { type: "object", additionalProperties: true, properties: { x: { type: "integer" } } },
    secret: { type: "string", writeOnly: true },
  },
};

function build() {
  const dir = specDir({
    verification: openapi(
      {
        "/v3/things/": {
          get: {
            ...json(PAGE),
            parameters: [{ in: "query", name: "limit", schema: { type: "integer" } }],
          },
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["thing"],
                    properties: { thing: { $ref: "#/components/schemas/Thing" } },
                  },
                },
              },
            },
            parameters: [{ in: "header", name: "Idempotency-Key", schema: { type: "string" } }],
            ...json({ $ref: "#/components/schemas/Thing" }, "201"),
          },
        },
        "/v3/things/{thing_id}/": {
          parameters: [
            { in: "path", name: "thing_id", required: true, schema: { type: "string" } },
          ],
          get: json({ $ref: "#/components/schemas/Thing" }),
          delete: { responses: { "204": { description: "gone" } } },
        },
        "/v3/things/{thing_id}/report/": {
          get: {
            responses: {
              "200": {
                description: "pdf",
                content: { "application/pdf": { schema: { type: "string", format: "binary" } } },
              },
            },
          },
        },
        "/v3/upload/": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: { type: "object", properties: { note: { type: "string" } } },
                },
                "multipart/form-data": {
                  schema: {
                    type: "object",
                    properties: {
                      note: { type: "string" },
                      file: { type: "string", format: "binary" },
                    },
                  },
                },
              },
            },
            ...json({ type: "object", properties: { ok: { type: "boolean" } } }),
          },
        },
        "/v3/organization/{organization_id}/application/{application_id}/cases/": {
          get: json({
            type: "array",
            items: { type: "object", properties: { uuid: { type: "string" } } },
          }),
        },
        "/v3/device/": { get: json({}) },
      },
      { Thing: THING },
    ),
    account: openapi({
      "/login/": {
        post: json({ type: "object", properties: { access_token: { type: "string" } } }),
      },
    }),
    overlay: {
      "GET /v3/things/": naming("things", "list"),
      "POST /v3/things/": naming("things", "create"),
      "GET /v3/things/{thing_id}/": naming("things", "retrieve"),
      "DELETE /v3/things/{thing_id}/": naming("things", "delete"),
      "GET /v3/things/{thing_id}/report/": naming("things.reports", "download"),
      "POST /v3/upload/": naming("uploads", "create"),
      "GET /v3/organization/{organization_id}/application/{application_id}/cases/": naming(
        "cases",
        "list",
        { scope: "application" },
      ),
      "GET /v3/device/": { resource: "device", method: "get", auth: "device_token", server: false },
      "account POST /login/": { resource: "account", method: "login", auth: "none", server: true },
    },
  });
  return render(load(dir));
}

describe("render", () => {
  const { files, methods } = build();
  const things = files.get("src/resources/things.ts")!;
  const types = files.get("src/types/components.ts")!;

  it("generates one method per server operation and nothing for device operations", () => {
    expect(methods.map((m) => `${m.resource}.${m.name}`).sort()).toEqual([
      "account.login",
      "cases.list",
      "things.create",
      "things.delete",
      "things.list",
      "things.reports.download",
      "things.retrieve",
      "uploads.create",
    ]);
    expect([...files.keys()].some((f) => f.includes("device"))).toBe(false);
  });

  it("writes the DO NOT EDIT header on every file", () => {
    for (const [path, content] of files) {
      const header = path.endsWith(".md")
        ? "<!-- Code generated by codegen from openapi/*.json. DO NOT EDIT. -->"
        : "// Code generated by codegen from openapi/*.json. DO NOT EDIT.";
      expect(content.startsWith(header), path).toBe(true);
    }
  });

  it("lists every method with its route, types and notes in api.md", () => {
    const api = files.get("api.md")!;
    expect(api).toContain("8 methods");
    expect(api).toContain("## `didit.things.reports`");
    expect(api).toContain(
      "| `didit.things.retrieve(thingId)` | `GET /v3/things/{thing_id}/` | `Thing` |  |",
    );
    expect(api).toContain("`didit.things.list(params?: ThingsListParams)`");
    expect(api).toContain("page of `Thing`");
    expect(api).toContain(
      "| `didit.things.reports.download(thingId)` | `GET /v3/things/{thing_id}/report/` | `Blob` |",
    );
    expect(api).toMatch(/didit\.cases\.list\(.*application scoped/);
  });

  it("renders typed methods with positional ids, a params object and request options", () => {
    expect(things).toContain(
      "retrieve(thingId: string, options?: RequestOptions): APIPromise<Thing>",
    );
    expect(things).toContain(
      "create(params: ThingsCreateParams, options?: RequestOptions): APIPromise<Thing>",
    );
    expect(files.get("src/types/things.ts")).toMatch(
      /export interface ThingsCreateParams \{\s+thing: ThingParam;\s+\}/,
    );
    expect(things).toContain(
      "list(params: ThingsListParams = {}, options?: RequestOptions): PagePromise<ThingsListResponse, Thing>",
    );
    expect(things).toContain("delete(thingId: string, options?: RequestOptions): APIPromise<void>");
    expect(things).toContain(
      "download(thingId: string, options?: RequestOptions): APIPromise<Blob>",
    );
    expect(things).toContain("readonly reports: ThingsReports = new ThingsReports(this._client);");
    expect(things).toContain("Accepts `options.idempotencyKey`");
  });

  it("describes each operation for the client", () => {
    expect(things).toContain(
      'const THINGS_LIST: OperationSpec = { method: "GET", path: "/v3/things/", query: ["limit"]',
    );
    expect(things).toContain('response: "binary", accept: "application/pdf"');
    expect(things).toContain('response: "none"');
    expect(files.get("src/resources/uploads.ts")).toContain('body: "auto", files: ["file"]');
    expect(files.get("src/resources/cases.ts")).toContain('scope: "application"');
    expect(files.get("src/resources/account.ts")).toContain('api: "account", auth: "none"');
  });

  it("separates response and parameter types where they differ", () => {
    expect(types).toMatch(
      /export interface Thing \{[\s\S]*?id: string;[\s\S]*?created_at\?: Date;[\s\S]*?\}/,
    );
    expect(types).toMatch(
      /export interface ThingParam \{[\s\S]*?created_at\?: string \| Date;[\s\S]*?secret\?: string;[\s\S]*?\}/,
    );
    expect(types).not.toMatch(/export interface ThingParam \{[^}]*\bid:/);
    expect(types).not.toMatch(/export interface Thing \{[^}]*secret/);
  });

  it("uses open enums, nullable unions, date strings, nested names and index signatures", () => {
    expect(types).toContain('kind?: "a" | "b" | (string & {}) | null;');
    expect(types).toContain("when?: string;");
    expect(types).toContain("tags?: ThingTags[];");
    expect(types).toContain("export interface ThingTags {");
    expect(types).toMatch(
      /export interface ThingExtra \{[\s\S]*?x\?: number;[\s\S]*?\[key: string\]: unknown;/,
    );
  });

  it("records where responses have date-times", () => {
    expect(files.get("src/resources/date-plans.ts")).toContain('Thing: {"p":{"created_at":1}},');
    expect(things).toContain('dates: {"p":{"results":{"i":"Thing"}}}');
    expect(things).toContain(
      'const THINGS_RETRIEVE: OperationSpec = { method: "GET", path: "/v3/things/{thing_id}/", dates: "Thing" };',
    );
  });

  it("generates one test per operation across deterministic batched files", () => {
    const tests = [...files.entries()]
      .filter(([path]) => path.startsWith("tests/generated/"))
      .sort(([a], [b]) => a.localeCompare(b));
    expect(tests.map(([path]) => path)).toEqual([
      "tests/generated/batch-1.test.ts",
      "tests/generated/batch-2.test.ts",
      "tests/generated/batch-3.test.ts",
      "tests/generated/batch-4.test.ts",
    ]);
    const count = tests.reduce(
      (n, [, content]) => n + (content.match(/\n {2}it\(/g) ?? []).length,
      0,
    );
    expect(count).toBe(methods.length);
    const describes = tests
      .flatMap(([, content]) => [...content.matchAll(/^describe\("([^"]+)",/gm)].map((m) => m[1]))
      .sort();
    expect(describes).toEqual(["account", "cases", "things", "uploads"]);
  });

  it("balances many resources into four deterministic test files with separate describe blocks", () => {
    const counts = { alpha: 5, beta: 4, gamma: 3, delta: 2, epsilon: 1, zeta: 1 };
    const paths: Record<string, Record<string, unknown>> = {};
    const overlay: Record<string, unknown> = {};
    for (const [resource, n] of Object.entries(counts)) {
      for (let i = 1; i <= n; i++) {
        const route = `/v3/${resource}/${i}/`;
        paths[route] = { get: json({ type: "object", properties: { ok: { type: "boolean" } } }) };
        overlay[`GET ${route}`] = naming(resource, `op_${i}`);
      }
    }
    const dir = specDir({ verification: openapi(paths), overlay });
    const first = render(load(dir));
    const second = render(load(dir));
    const generated = [...first.files.entries()]
      .filter(([path]) => path.startsWith("tests/generated/"))
      .sort(([a], [b]) => a.localeCompare(b));

    expect(generated.map(([path]) => path)).toEqual([
      "tests/generated/batch-1.test.ts",
      "tests/generated/batch-2.test.ts",
      "tests/generated/batch-3.test.ts",
      "tests/generated/batch-4.test.ts",
    ]);
    for (const [path, content] of generated) {
      expect(second.files.get(path)).toBe(content);
    }
    const perBatch = generated.map(([, content]) => (content.match(/\n {2}it\(/g) ?? []).length);
    expect(perBatch.reduce((a, b) => a + b, 0)).toBe(16);
    expect(Math.max(...perBatch) - Math.min(...perBatch)).toBeLessThanOrEqual(1);
    const describes = generated
      .flatMap(([, content]) => [...content.matchAll(/^describe\("([^"]+)",/gm)].map((m) => m[1]))
      .sort();
    expect(describes).toEqual(Object.keys(counts).sort());
  });

  it("emits no empty batch files when fewer than four resources exist", () => {
    const dir = specDir({
      verification: openapi({
        "/v3/one/": { get: json({ type: "object", properties: { id: { type: "string" } } }) },
        "/v3/two/": { delete: { responses: { "204": { description: "gone" } } } },
      }),
      overlay: {
        "GET /v3/one/": naming("one", "get"),
        "DELETE /v3/two/": naming("two", "delete"),
      },
    });
    const rendered = render(load(dir));
    const generated = [...rendered.files.entries()]
      .filter(([path]) => path.startsWith("tests/generated/"))
      .sort(([a], [b]) => a.localeCompare(b));
    expect(generated.map(([path]) => path)).toEqual([
      "tests/generated/batch-1.test.ts",
      "tests/generated/batch-2.test.ts",
    ]);
    // The 204-only batch does not import unused example helpers.
    const twoBatch = generated.find(([, content]) => content.includes('describe("two"'))![1];
    expect(twoBatch).not.toContain("responseExample");
    expect(twoBatch).not.toContain("expectMatchesExample");
  });
});

describe("render deprecated methods", () => {
  const response = (ref: string) => ({
    responses: {
      "200": {
        description: "ok",
        content: { "application/json": { schema: { $ref: `#/components/schemas/${ref}` } } },
      },
    },
  });
  const entry = {
    "x-didit-sdk": naming("old", "list"),
    operation_key: "GET /v3/old/",
    reason: "removed",
    remove_in: "0.5.0",
    operation: response("OldPage"),
    components: {
      OldPage: {
        type: "object",
        properties: { items: { type: "array", items: { $ref: "#/components/schemas/OldItem" } } },
      },
      OldItem: { type: "object", properties: { id: { type: "string" } } },
    },
  };

  it("renders a deprecated method whose schemas left the live spec, keeping their names", () => {
    const { files } = render(load(specDir({ deprecated: { "old.list": entry } })));
    const types = files.get("src/types/components.ts")!;
    expect(types).toMatch(/export interface OldPage \{\s+items\?: OldItem\[\];/);
    expect(types).toContain("export interface OldItem {");
    expect(files.get("src/resources/old.ts")).toContain("@deprecated");
  });

  it("suffixes a deprecated schema whose name a live schema took", () => {
    const live = openapi(
      { "/v3/new/": { get: response("OldItem") } },
      { OldItem: { type: "object", properties: { other: { type: "integer" } } } },
    );
    const { files } = render(
      load(
        specDir({
          verification: live,
          overlay: { "GET /v3/new/": naming("fresh", "list") },
          deprecated: { "old.list": entry },
        }),
      ),
    );
    const types = files.get("src/types/components.ts")!;
    expect(types).toContain("export interface OldItem {");
    expect(types).toMatch(/export interface OldPage \{\s+items\?: OldItemDeprecated\[\];/);
    expect(types).toContain("export interface OldItemDeprecated {");
  });
});

describe("render errors", () => {
  it("refuses a generated type that would shadow a hand-written export", () => {
    const dir = specDir({
      verification: openapi(
        { "/v3/x/": { get: json({ $ref: "#/components/schemas/Didit" }) } },
        { Didit: { type: "string" } },
      ),
      overlay: { "GET /v3/x/": naming("x", "get") },
    });
    expect(() => render(load(dir))).toThrow(/shadow a hand-written export/);
  });

  it("refuses two different types with the same name", () => {
    const dir = specDir({
      verification: openapi(
        {
          "/v3/x/": {
            get: json({
              type: "object",
              properties: {
                a: { type: "object", properties: { b: { type: "string" } } },
                c: { $ref: "#/components/schemas/XGetResponseA" },
              },
            }),
          },
        },
        { XGetResponseA: { type: "object", properties: { z: { type: "string" } } } },
      ),
      overlay: { "GET /v3/x/": naming("x", "get") },
    });
    expect(() => render(load(dir))).toThrow(/both named XGetResponseA/);
  });
});

describe("a component that is an operation's whole request body", () => {
  const LINK = {
    type: "object",
    required: ["entity_type"],
    properties: { entity_type: { type: "string" }, entity_uuid: { type: "string" } },
  };
  const OK = json({ type: "object", properties: { id: { type: "string" } } });

  function body(schema: unknown) {
    return { requestBody: { required: true, content: { "application/json": { schema } } } };
  }

  function generate(schemas: Record<string, unknown>, linkBody: unknown) {
    const dir = specDir({
      verification: openapi(
        {
          "/v3/links/": { post: { ...body(linkBody), ...OK } },
          "/v3/things/": {
            post: {
              ...body({
                type: "object",
                properties: {
                  links: {
                    type: "array",
                    items: { $ref: "#/components/schemas/LinksCreateParams" },
                  },
                },
              }),
              ...OK,
            },
          },
        },
        schemas,
      ),
      overlay: {
        "POST /v3/links/": naming("links", "create"),
        "POST /v3/things/": naming("things", "create"),
      },
    });
    return render(load(dir)).files;
  }

  it("is the params type: declared once, in components, used by the method", () => {
    const files = generate(
      { LinksCreateParams: LINK },
      { $ref: "#/components/schemas/LinksCreateParams" },
    );
    const all = [...files.entries()].filter(([path]) => path.startsWith("src/types/"));
    const declared = all.filter(([, text]) => /export interface LinksCreateParams\b/.test(text));
    expect(declared.map(([path]) => path)).toEqual(["src/types/components.ts"]);
    expect(files.get("src/resources/links.ts")).toContain("LinksCreateParams");
  });

  it("still refuses two different types with one name", () => {
    expect(() =>
      generate(
        { LinksCreateParams: LINK },
        { type: "object", properties: { other: { type: "string" } } },
      ),
    ).toThrow(/Two different types are both named LinksCreateParams/);
  });
});
