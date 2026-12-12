import { render } from "preact";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import type { SearchLine } from "../api/wudict";
import { setDefaultMode } from "../lib/search-prefs";
import { me, methods, ndjson, stubBackend, type FakeBackend } from "../test/backend";

let root: HTMLElement | undefined;
let backend: FakeBackend;

const dictOne = { dict: "d1", name: "Dict One" };
const dictTwo = { dict: "d2", name: "Dict Two" };
const cat = { Headword: "cat", Body: "a cat" };
const miss = { t: "hit", i: 0, ...dictOne } as const;
const hit = { ...miss, results: [cat] };

function mount(path: string): HTMLElement {
  history.replaceState(null, "", path);
  const el = document.createElement("div");
  document.body.append(el);
  render(<App />, el);
  root = el;
  return el;
}

const text = () => root?.textContent ?? "";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function requestQueries(path: string): URLSearchParams[] {
  return backend.requests.map((request) => new URL(request.url))
    .filter((url) => url.pathname === path)
    .map((url) => url.searchParams);
}

function lookupResults(...lines: SearchLine[]): Response {
  return ndjson([{ t: "begin", slots: [dictOne] }, ...lines, { t: "end" }]);
}

async function typeQuery(view: HTMLElement, value: string): Promise<void> {
  // Wait for the initial search view effects before editing the input.
  const input = await vi.waitFor(() => {
    expect(requestQueries("/app-api/me/history")).toHaveLength(1);
    const box = view.querySelector<HTMLInputElement>('input[name="q"]');
    if (!box) throw new Error("Search input is missing");
    return box;
  });
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
}

async function submitQuery(view: HTMLElement, value: string): Promise<void> {
  await typeQuery(view, value);
  const form = view.querySelector('form[role="search"]');
  if (!form) throw new Error("Search form is missing");
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

beforeEach(() => {
  backend = stubBackend();
  backend.on("GET", "/app-api/auth/methods", () => Response.json(methods));
  backend.on("GET", "/app-api/me", () => Response.json(me));
  backend.on("GET", "/api/dicts", () =>
    ndjson([
      { t: "begin" },
      ...[dictOne, dictTwo].map(({ dict, name }) => ({
        t: "dict",
        dict: { id: dict, dictId: `${dict}-stable`, name, format: "mdx", enabled: true, entries: 1, caps: {}, trustedRender: false },
      })),
      { t: "end" },
    ]),
  );
  backend.on("GET", "/app-api/me/favorites", () => Response.json({ favorites: [] }));
  backend.on("GET", "/app-api/me/history", () => Response.json({ entries: [], nextCursor: null }));
});

afterEach(() => {
  if (root) render(null, root);
  root = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  localStorage.clear();
  setDefaultMode("exact");
  delete document.documentElement.dataset.font;
  delete document.documentElement.dataset.theme;
});

it("trims a submitted word, navigates to its lookup and shows the article", async () => {
  backend.on("GET", "/api/search", () => lookupResults(hit));
  const view = mount("/");
  await submitQuery(view, "  cat ");

  await vi.waitFor(() => {
    expect(location.search).toBe("?q=cat");
    expect(requestQueries("/api/search").map((query) => query.get("q"))).toEqual(["cat"]);
    expect(view.querySelector(".dict summary")?.textContent).toContain("Dict One");
    expect(view.querySelector("article.entry .headword")?.textContent).toContain("cat");
  });
});

it.each([{ label: "empty", value: "" }, { label: "blank", value: "   " }])(
  "does not navigate or look up a $label submission",
  async ({ value }) => {
    const view = mount("/");
    const initialHistoryLength = history.length;
    await submitQuery(view, value);
    await tick();

    expect(location.pathname + location.search).toBe("/");
    expect(history.length).toBe(initialHistoryLength);
    expect(requestQueries("/api/search")).toEqual([]);
  },
);

it("shows a no-results message when the dictionary has no match", async () => {
  backend.on("GET", "/api/search", () => lookupResults(miss));
  mount("/?q=cat");

  await vi.waitFor(() => {
    expect(text()).toContain("No results for “cat”.");
  });
});

it("explains when the result is for a lemma", async () => {
  backend.on("GET", "/api/search", () => lookupResults(miss, { t: "morph", from: "cats", to: "cat", lang: "en" }, hit));
  mount("/?q=cats");

  await vi.waitFor(() => {
    expect(text()).toContain("No entry for “cats”; showing “cat”.");
  });
});

it("shows five articles initially and reveals the rest on request", async () => {
  const results = Array.from({ length: 7 }, (_, i) => ({ ...cat, Body: `Definition ${String(i + 1)}` }));
  backend.on("GET", "/api/search", () => lookupResults({ ...hit, results }));
  const view = mount("/?q=cat");

  const more = await vi.waitFor(() => {
    expect(view.querySelectorAll("article.entry")).toHaveLength(5);
    const button = view.querySelector<HTMLButtonElement>("button.more");
    if (!button) throw new Error("Show more button is missing");
    expect(button.textContent).toBe("Show 2 more");
    return button;
  });
  more.click();

  await vi.waitFor(() => {
    expect(view.querySelectorAll("article.entry")).toHaveLength(7);
  });
});

it("retries a deferred dictionary as a dictionary-specific lookup", async () => {
  backend.on("GET", "/api/search", (request) => {
    const selected = new URL(request.url).searchParams.get("dict");
    return ndjson([
      { t: "begin", slots: selected ? [dictTwo] : [dictOne, dictTwo] },
      ...(selected ? [{ ...hit, ...dictTwo }] : [hit, { t: "hit", i: 1, ...dictTwo, deferred: true }]),
      { t: "end" },
    ]);
  });
  const view = mount("/?q=cat");

  const retry = await vi.waitFor(() => {
    const button = [...view.querySelectorAll<HTMLButtonElement>(".results button")]
      .find((candidate) => candidate.textContent === "Search it now");
    if (!button) throw new Error("Deferred dictionary retry button is missing");
    return button;
  });
  retry.click();

  await vi.waitFor(() => {
    expect(location.search).toBe("?q=cat&dict=d2");
    expect(requestQueries("/api/search").map((query) => [query.get("q"), query.get("dict")])).toEqual([
      ["cat", null],
      ["cat", "d2"],
    ]);
  });
});

it("explains that an offline lookup is unavailable on this device", async () => {
  backend.on("GET", "/api/search", () => {
    throw new TypeError("Network unavailable");
  });
  mount("/?q=cat");

  await vi.waitFor(() => {
    expect(text()).toContain("You are offline and this lookup is not saved on this device.");
  });
});

it("shows a generic server message when the gateway returns 502", async () => {
  backend.on("GET", "/api/search", () =>
    Response.json({ error: { code: "upstream_unavailable", message: "Lookup unavailable" } }, { status: 502 }),
  );
  mount("/?q=cat");

  await vi.waitFor(() => {
    expect(text()).toContain("The server had a problem. Please try again later.");
  });
});

it("shows suggestions for typed text and looks up the picked word", async () => {
  backend.on("GET", "/api/suggest", () => Response.json({ words: ["cat", "catalog"] }));
  backend.on("GET", "/api/search", () => lookupResults(miss));
  const view = mount("/");
  await typeQuery(view, "ca");

  const catalog = await vi.waitFor(() => {
    const options = [...view.querySelectorAll('#suggestions [role="option"]')];
    expect(options.map((option) => option.textContent)).toEqual(["cat", "catalog"]);
    const option = options.find((option) => option.textContent === "catalog");
    if (!option) throw new Error("Catalog suggestion is missing");
    return option;
  });
  expect(requestQueries("/api/suggest").map((query) => query.get("q"))).toContain("ca");
  catalog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));

  await vi.waitFor(() => {
    expect(location.search).toBe("?q=catalog");
    expect(requestQueries("/api/search").map((query) => query.get("q"))).toEqual(["catalog"]);
  });
});

it("runs the current query again after changing the search mode", async () => {
  backend.on("GET", "/api/search", () => lookupResults(hit));
  const view = mount("/?q=cat");

  const mode = await vi.waitFor(() => {
    expect(requestQueries("/api/search").map((query) => query.get("mode"))).toEqual(["exact"]);
    const select = view.querySelector<HTMLSelectElement>('form[role="search"] select');
    if (!select) throw new Error("Search mode selector is missing");
    expect(select.value).toBe("exact");
    return select;
  });
  mode.value = "prefix";
  mode.dispatchEvent(new Event("change", { bubbles: true }));

  await vi.waitFor(() => {
    expect(location.search).toBe("?q=cat&mode=prefix");
    expect(requestQueries("/api/search").map((query) => [query.get("q"), query.get("mode")])).toEqual([
      ["cat", "exact"],
      ["cat", "prefix"],
    ]);
  });
});
