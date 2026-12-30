// ============================================================
// Tests for the feed tools, run against an in-memory database
// and made-up feeds
// ============================================================
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Row } from "./helpers/fake-db.js";
import { makeCtx, seedTables } from "./helpers/setup.js";
import { bookmarkTools } from "../tools/rss/bookmarks.js";
import { clearCache } from "../tools/rss/cache.js";
import { feedTools } from "../tools/rss/feeds.js";
import { itemTools } from "../tools/rss/items.js";

const A = "https://a.example/feed";
const B = "https://b.example/feed";

let tables: Record<string, Row[]>;
let ctx: any;
let fetched: string[];
const run = (tools: any, name: string, params: Row = {}): Promise<any> => tools[name].handler(ctx, params);

const item = (title: string, day: number, extra = "") =>
  `<item><guid>${title}</guid><title>${title}</title><link>https://a.example/${title}</link>
   <pubDate>${new Date(Date.UTC(2026, 0, day)).toUTCString()}</pubDate>${extra}</item>`;
const feed = (id: string, url: string, fields: Row = {}): Row => ({
  id, company_id: "ott", user_id: "vince", catalog_id: `cat-${id}`, tags: ["tech"], pinned: false, created_at: id,
  feed_catalog: { url, title: `Feed ${id}` }, ...fields,
});

beforeEach(() => {
  clearCache();
  fetched = [];
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    if (url === B) return new Response("gone", { status: 500 });
    return new Response(`<rss><channel><title>Fetched</title>
      ${item("old", 1, "<description>Short</description>")}
      ${item("new", 2, "<description>Short</description><content:encoded>The whole story</content:encoded>")}</channel></rss>`);
  });
  tables = seedTables();
  tables.feed_catalog = [];
  tables.feed_bookmarks = [];
  tables.feeds = [feed("1", A), feed("2", "https://c.example/feed", { user_id: "ada" })];
  ctx = makeCtx(tables);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("subscriptions", () => {
  it("subscribe_feed reads the feed and stores it for the caller", async () => {
    const url = "https://new.example/feed";
    const result = await run(feedTools, "subscribe_feed", { url, tags: ["news"], pinned: true });
    expect(tables.feed_catalog[0]).toMatchObject({ company_id: "ott", url, title: "Fetched" });
    expect(tables.feeds.at(-1)).toMatchObject({ user_id: "vince", catalog_id: tables.feed_catalog[0].id, tags: ["news"], pinned: true });
    expect(result.message).toContain("Fetched");
  });

  it("subscribe_feed stores nothing when the feed cannot be read", async () => {
    await expect(run(feedTools, "subscribe_feed", { url: B })).rejects.toThrow(/HTTP 500/);
    expect(tables.feed_catalog).toEqual([]);
    expect(tables.feeds).toHaveLength(2);
  });

  it("list_feeds shows the caller's own feeds", async () => {
    tables.feeds.push(feed("0", B, { pinned: true, tags: ["news"] }));
    const ids = async (params = {}) => (await run(feedTools, "list_feeds", params)).feeds.map((f: Row) => f.id);
    expect(await ids()).toEqual(["0", "1"]);
    expect(await ids({ pinned_only: true })).toEqual(["0"]);
    expect(await ids({ tag: "tech" })).toEqual(["1"]);
  });

  it("unpin_feed and unsubscribe_feed only touch the caller's own feeds", async () => {
    tables.feeds.forEach((f) => { f.pinned = true; });
    await run(feedTools, "unpin_feed", { feed_id: "1" });
    await expect(run(feedTools, "unpin_feed", { feed_id: "2" })).rejects.toThrow(/not found/);
    expect(tables.feeds.map((f) => f.pinned)).toEqual([false, true]);
    await expect(run(feedTools, "unsubscribe_feed", { feed_id: "2" })).rejects.toThrow(/not found/);
    await run(feedTools, "unsubscribe_feed", { feed_id: "1" });
    expect(tables.feeds.map((f) => f.id)).toEqual(["2"]);
  });

  it("import_starter_feeds adds each feed once", async () => {
    const first = await run(feedTools, "import_starter_feeds");
    expect(first.imported_count).toBeGreaterThan(0);
    expect(first.error_count).toBe(0);
    const again = await run(feedTools, "import_starter_feeds");
    expect(again).toMatchObject({ imported_count: 0, skipped_count: first.imported_count });
  });
});

describe("reading", () => {
  it("get_feed_items lists the newest first and names feeds that failed", async () => {
    tables.feeds.push(feed("3", B));
    const result = await run(itemTools, "get_feed_items");
    expect(result.items.map((i: Row) => [i.title, i.index, i.has_full_content])).toEqual([["new", 1, true], ["old", 2, false]]);
    expect(result.failed_feeds).toEqual(["Feed 3"]);
    expect(await run(itemTools, "get_feed_items", { limit: 1 })).toMatchObject({ total: 2, showing: 1 });
    expect((await run(itemTools, "get_feed_items", { feed_id: "2" })).items).toEqual([]);
  });

  it("read_feed_item returns the article, or the summary when that is all there is", async () => {
    expect(await run(itemTools, "read_feed_item", { feed_url: A, item_index: 1 }))
      .toMatchObject({ title: "new", content: "The whole story", content_type: "full_article" });
    expect(await run(itemTools, "read_feed_item", { feed_url: A, item_index: 2 }))
      .toMatchObject({ title: "old", summary: "Short", content_type: "summary_only" });
    await expect(run(itemTools, "read_feed_item", { feed_url: A, item_index: 9 })).rejects.toThrow(/not found/);
  });

  it("refresh_feeds fetches again instead of using the saved copy", async () => {
    await run(itemTools, "get_feed_items");
    await run(itemTools, "get_feed_items");
    expect(fetched).toEqual([A]);
    await run(feedTools, "refresh_feeds");
    await run(itemTools, "get_feed_items");
    expect(fetched).toEqual([A, A]);
    expect(await run(feedTools, "refresh_feeds", { feed_id: "1" })).toMatchObject({ items_available: 2 });
    expect(tables.feeds[0].last_fetched_at).toBeTruthy();
    await expect(run(feedTools, "refresh_feeds", { feed_id: "2" })).rejects.toThrow(/not found/);
  });
});

describe("bookmarks", () => {
  it("bookmark_item keeps a copy of the item", async () => {
    await expect(run(bookmarkTools, "bookmark_item", { feed_url: A, item_index: 1 })).rejects.toThrow(/not found in cache/);
    await run(itemTools, "get_feed_items");
    await run(bookmarkTools, "bookmark_item", { feed_url: A, item_index: 1 });
    expect(tables.feed_bookmarks[0]).toMatchObject({
      company_id: "ott", user_id: "vince", guid: "new", title: "new", content: "The whole story", feed_url: A, feed_title: "Feed 1",
    });
  });

  it("list_bookmarks shows the caller's own, newest first", async () => {
    const b = (id: string, fields: Row = {}): Row => ({ id, company_id: "ott", user_id: "vince", title: id, created_at: id, ...fields });
    tables.feed_bookmarks = [b("1"), b("2"), b("3", { user_id: "ada" })];
    const result = await run(bookmarkTools, "list_bookmarks");
    expect(result.bookmarks.map((x: Row) => x.id)).toEqual(["2", "1"]);
    expect(await run(bookmarkTools, "list_bookmarks", { limit: 1, offset: 1 })).toMatchObject({ total: 2, showing: 1, bookmarks: [{ id: "1" }] });
  });
});
