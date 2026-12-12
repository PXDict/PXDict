import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ndjson, stubBackend, type FakeBackend } from "../test/backend";
import { ApiError } from "./http";
import { listDicts, search, searchUrl, suggest, type GatewayDict, type SearchParams } from "./wudict";

let backend: FakeBackend;

beforeEach(() => {
  backend = stubBackend();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function collect<T>(lines: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const line of lines) collected.push(line);
  return collected;
}

it.each<{ params: SearchParams; url: string }>([
  { params: { q: "a b", mode: "fts", dicts: ["d1", "d2"] }, url: "/api/search?q=a+b&mode=fts&dict=d1%2Cd2" },
  { params: { q: "cat", mode: "exact", dicts: [] }, url: "/api/search?q=cat&mode=exact" },
])("encodes the lookup as $url", ({ params, url }) => {
  expect(searchUrl(params)).toBe(url);
});

it("requests NDJSON and yields lookup lines in order", async () => {
  const lines = [
    { t: "begin", slots: [{ dict: "d1", name: "Dict One" }] },
    { t: "hit", i: 0, dict: "d1", name: "Dict One", results: [{ Headword: "cat", Body: "a cat" }] },
    { t: "end" },
  ];
  backend.on("GET", "/api/search", () => ndjson(lines));
  const params = { q: "cat", mode: "exact" } as const;

  expect(await collect(search(params))).toEqual(lines);
  expect(backend.requests.map((request) => [request.url, request.headers.get("Accept")])).toEqual([
    [new URL(searchUrl(params), location.origin).href, "application/x-ndjson"],
  ]);
});

it("preserves the gateway status and code when a lookup fails", async () => {
  backend.on("GET", "/api/search", () =>
    Response.json({ error: { code: "upstream_unavailable", message: "Lookup unavailable" } }, { status: 502 }),
  );

  const result = collect(search({ q: "cat", mode: "exact" }));
  await expect(result).rejects.toBeInstanceOf(ApiError);
  await expect(result).rejects.toMatchObject({ status: 502, code: "upstream_unavailable" });
});

it.each([
  ["ca", "prefix"],
  ["c?t", "wildcard"],
  ["ca*", "wildcard"],
])("requests %s suggestions in %s mode", async (query, mode) => {
  const words = ["cat", "catalog"];
  backend.on("GET", "/api/suggest", () => Response.json({ words }));

  await expect(suggest(query)).resolves.toEqual(words);
  expect(backend.requests.map(({ url }) => {
    const { searchParams } = new URL(url);
    return [searchParams.get("q"), searchParams.get("mode")];
  })).toEqual([[query, mode]]);
});

it("reports rejected suggestion requests as API errors", async () => {
  backend.on("GET", "/api/suggest", () =>
    Response.json({ error: { code: "bad_request", message: "Invalid query" } }, { status: 400 }),
  );

  const result = suggest("ca");
  await expect(result).rejects.toBeInstanceOf(ApiError);
  await expect(result).rejects.toMatchObject({ status: 400 });
});

it("returns only dictionary payloads in stream order", async () => {
  const dicts: GatewayDict[] = [
    { id: "d2", dictId: "two", name: "Dict Two", format: "mdx", entries: 1, caps: {}, enabled: true, trustedRender: false },
    { id: "d1", dictId: "one", name: "Dict One", format: "mdx", entries: 1, caps: {}, enabled: true, trustedRender: false },
  ];
  backend.on("GET", "/api/dicts", () =>
    ndjson([{ t: "begin" }, ...dicts.map((dict) => ({ t: "dict", dict })), { t: "end" }]),
  );

  await expect(listDicts()).resolves.toEqual(dicts);
});

it("reports a failed dictionary listing as an API error", async () => {
  backend.on("GET", "/api/dicts", () =>
    Response.json({ error: { code: "upstream_unavailable", message: "Dictionaries unavailable" } }, { status: 502 }),
  );

  const result = listDicts();
  await expect(result).rejects.toBeInstanceOf(ApiError);
  await expect(result).rejects.toMatchObject({ status: 502, code: "upstream_unavailable" });
});
