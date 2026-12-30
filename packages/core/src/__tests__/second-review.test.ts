// Regression tests for the second review of 1.10.0.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookup } from "node:dns/promises";
import { contactTools } from "../tools/crm/contacts.js";
import { customerTools } from "../tools/crm/customers.js";
import { dashboardTools } from "../tools/crm/dashboard.js";
import { financialTools } from "../tools/financial/index.js";
import { financialManagementTools } from "../tools/financial/management.js";
import { memberTools } from "../tools/members/index.js";
import { restoreTools } from "../tools/restore.js";
import { fetchFeedContent, validateFeedUrl } from "../tools/rss/fetcher.js";
import { parseFeed } from "../tools/rss/parser.js";
import { bookmarkTools } from "../tools/rss/bookmarks.js";
import { memoryTools } from "../tools/memory/index.js";
import { projectTools } from "../tools/projects/index.js";
import { fakeDb, type Row } from "./helpers/fake-db.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "93.184.215.14", family: 4 }]) }));

vi.mock("../tools/memory/embed.js", () => ({ embed: async () => [1] }));
vi.mock("../tools/rss/cache.js", async (original) => ({
  ...(await original<object>()),
  getCachedItemByIndex: () => ({ guid: "https://x.com/?a=1&b=2", title: "New title" }),
}));

let tables: Record<string, Row[]>;
let db: any;
const run = (tools: any, name: string, params: any = {}, userId = "vince") =>
  tools[name].handler({ db, companyId: "ott", userId, isSoloMode: false }, params);

beforeEach(() => {
  tables = {};
  db = fakeDb(tables);
});
afterEach(() => vi.unstubAllGlobals());

describe("owner access", () => {
  it("explains a missing member record and names the owners", async () => {
    tables.company_members = [{ id: "m", company_id: "ott", user_id: "sam", is_owner: true, financial_access: "write" }];
    const res = await run(financialManagementTools, "get_financial_access");
    expect(res).toMatchObject({ financial_access: "none", is_owner: false });
    expect(res.note).toMatch(/'vince' has no member record.*Owners on record: sam/);
  });
  it("keeps the usual note for a member without financial access", async () => {
    tables.company_members = [
      { id: "m", company_id: "ott", user_id: "sam", is_owner: true, financial_access: "write" },
      { id: "n", company_id: "ott", user_id: "vince", is_owner: false, financial_access: "none" },
    ];
    expect((await run(financialManagementTools, "get_financial_access")).note).toMatch(/Contact an owner/);
  });
  it("does not record the sample user name as the owner", async () => {
    tables.company_members = [];
    await expect(run(memberTools, "add_member", { user_id: "sam" }, "foundersuser1")).rejects.toThrow(/FOUNDERS_OS_USER_ID/);
    expect(tables.company_members).toEqual([]);
  });
  it("still lets a recorded sample user hand over ownership", async () => {
    tables.company_members = [{ id: "m", company_id: "ott", user_id: "foundersuser1", is_owner: true, financial_access: "write" }];
    expect(await run(memberTools, "add_member", { user_id: "vince" }, "foundersuser1")).toMatchObject({ success: true });
  });
});

describe("customers", () => {
  const contact = (id: string, first_name: string, last_name: string) =>
    ({ id, company_id: "ott", first_name, last_name, is_active: true });
  it.each([
    ["Sarah O'Brien", "a"], ["Sarah O\u2019Brien", "a"], ["José García", "b"], ["山田", "c"], ["(Sarah), O'Brien", "a"],
  ])("search_contacts finds %s", async (query, id) => {
    tables.contacts = [contact("a", "Sarah", "O'Brien"), contact("b", "José", "García"), contact("c", "太郎", "山田")];
    const res = await run(contactTools, "search_contacts", { query });
    expect(res.results.map((r: any) => r.contact.id)).toEqual([id]);
  });
  it("get_dashboard lists only customer tasks, without a list of ids", async () => {
    const task = (id: string) => ({ id, company_id: "ott", scope: "org", status: "todo", title: id, due_date: "2020-01-01" });
    tables.tasks = [task("linked"), task("other")];
    tables.task_links = [
      { task_id: "linked", company_id: "ott", entity_type: "customer" },
      { task_id: "other", company_id: "ott", entity_type: "project" },
    ];
    const res = await run(dashboardTools, "get_dashboard");
    expect(res.overdue_tasks.map((t: Row) => t.id)).toEqual(["linked"]);
  });
  it("get_customer leaves out archived tasks", async () => {
    const task = (id: string, archived_at: string | null) => ({ id, company_id: "ott", scope: "org", status: "todo", archived_at });
    tables.customers = [{ id: "c", company_id: "ott" }];
    tables.tasks = [task("live", null), task("old", "2026-01-01")];
    tables.task_links = ["live", "old"].map((task_id) => ({ task_id, company_id: "ott", entity_type: "customer", entity_id: "c" }));
    const res = await run(customerTools, "get_customer", { customer_id: "c" });
    expect(res.open_tasks.map((t: Row) => t.id)).toEqual(["live"]);
  });
});

describe("feed parser", () => {
  const atom = (entry: string) =>
    parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>1</id>${entry}</entry></feed>`).items[0];
  it("keeps CDATA that contains the element's own closing tag", () => {
    const html = "<p>Notes &amp; more</p><details><summary>More</summary>long body</details>";
    expect(atom(`<summary type="html"><![CDATA[${html}]]></summary>`).summary).toBe(html);
  });
  it("takes an Atom link from the entry, not from its content", () => {
    const entry = '<content><![CDATA[<link rel="alternate" href="https://cdn/x.css">]]></content><link href="https://site/post-1"/>';
    expect(atom(entry).link).toBe("https://site/post-1");
  });
});

describe("feed addresses", () => {
  it.each(["localhost.", "x.localhost", "[::]", "[::1]", "[::ffff:10.0.0.1]", "metadata.google.internal.", "100.64.0.1", "2130706433"])(
    "refuses %s", (host) => expect(() => validateFeedUrl(`http://${host}/f`)).toThrow(/private/)
  );
  it.each(["localhost.example.com", "8.8.8.8", "[2606:4700::1111]", "100.128.0.1"])(
    "accepts %s", (host) => expect(() => validateFeedUrl(`http://${host}/f`)).not.toThrow()
  );
  it("refuses a public name that points to a private address", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    vi.mocked(lookup).mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }] as any);
    await expect(fetchFeedContent("https://a.example/f")).rejects.toThrow(/private/);
    expect(fetched).not.toHaveBeenCalled();
  });
  it("follows a redirect with unescaped letters", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      const location = Buffer.from("/日本").toString("latin1");
      return fetched.length === 1 ? new Response(null, { status: 302, headers: { location } }) : new Response("<rss></rss>");
    });
    await fetchFeedContent("https://a.example/f");
    expect(fetched[1]).toBe(new URL("https://a.example/日本").toString());
  });
});

describe("transfers and restores", () => {
  const live = (id: string, name: string, deleted_at: string | null = null) =>
    ({ id, company_id: "ott", name, balance: 0, deleted_at });
  it.each([[undefined, /may have been saved.*list_transactions/], ["23503", /nothing was changed/]])(
    "a failed transfer with code %s says what is known", async (code, message) => {
      tables.financial_accounts = [live("a", "A"), live("b", "B")];
      tables.financial_categories = [live("c", "C")];
      db.rpc = async () => ({ data: null, error: { message: "failed", code } });
      const params = { from_account_id: "a", to_account_id: "b", category_id: "c", amount: 5, date: "2026-12-30", description: "x" };
      await expect(run(financialTools, "transfer_between_accounts", params)).rejects.toThrow(message);
    }
  );
  it("restores an account under a new name when the old one is taken", async () => {
    tables.financial_accounts = [live("new", "Checking"), live("old", "Checking", "2026-12-01")];
    const restore = (new_name?: string) =>
      run(restoreTools, "restore_item", { entity_type: "financial_account", entity_id: "old", new_name });
    expect((await restore()).message).toMatch(/new_name/);
    expect((await restore("Checking")).success).toBe(false);
    expect((await restore("Old checking")).success).toBe(true);
    expect(tables.financial_accounts[1]).toMatchObject({ name: "Old checking", deleted_at: null });
  });
  it("refuses new_name for other types", async () => {
    await expect(run(restoreTools, "restore_item", { entity_type: "task", entity_id: "t", new_name: "x" })).rejects.toThrow(/new_name/);
  });
});

describe("customer names", () => {
  const names = ["O'Brien & Sons, Inc.", "José's Café", "山田商店", "Acme Two"];
  const rows = () => names.map((organization_name, i) => ({ id: String(i), company_id: "ott", organization_name, city: "Zürich", state: null, customer_phase: "lead" }));
  it.each([
    ["O\u2019Brien", ["0"]], ["O'Brien and", []], ["Sons & O'Brien", ["0"]], ["José", ["1"]], ["cafe\u0301", ["1"]],
    ["山田", ["2"]], ["Acme Zürich", ["3"]], ["zürich", ["0", "1", "2", "3"]], ["Acme Two.", ["3"]],
  ])("search_customers finds %s", async (query, ids) => {
    tables.customer_summary = rows();
    const res = await run(customerTools, "search_customers", { query });
    expect(res.results.map((r: Row) => r.id)).toEqual(ids);
  });
  it.each([["O'Brien & Sons Inc", "0"], ["José\u2019s Café", "1"], ["山田商店", "2"], ["Acme Two.", "3"]])(
    "add_customer notices that %s exists", async (organization_name, id) => {
      tables.customers = rows();
      const res = await run(customerTools, "add_customer", { organization_name });
      expect(res.conflict.options[0].value).toEqual({ customer_id: id });
      expect(tables.customers).toHaveLength(4);
    });
  it("add_customer adds a new name", async () => {
    tables.customers = rows();
    expect(await run(customerTools, "add_customer", { organization_name: "García 田中" })).toMatchObject({ success: true });
  });
});

describe("remaining findings", () => {
  it("restore_item says which phase a customer went back to", async () => {
    tables.customers = [{ id: "c", company_id: "ott", organization_name: "Acme", customer_phase: "inactive" }];
    tables.audit_log = [{ company_id: "ott", entity_type: "customer", entity_id: "c", action: "archive_customer", before_state: { customer_phase: "lead" }, created_at: "2026-03-04T10:00:00Z" }];
    const res = await run(restoreTools, "restore_item", { entity_type: "customer", entity_id: "c" });
    expect(JSON.stringify(res)).toMatch(/set back to .*lead.*archived on 2026-03-04/);
    expect(tables.customers[0].customer_phase).toBe("lead");
  });
  it("update_project says when an archived tag has the name", async () => {
    tables.projects = [{ id: "p", company_id: "ott", name: "Site", slug: "site", tag_name: "#site", status: "active" }];
    tables.tag_registry = [
      { id: "t", company_id: "ott", name: "#site", slug: "site" },
      { id: "u", company_id: "ott", name: "shop", slug: "shop", archived: true },
    ];
    const from = db.from;
    db.from = (table: string) => {
      const query = from(table);
      if (table === "tag_registry") query.update = () => ({ eq: () => ({ eq: async () => ({ error: { code: "23505", message: "duplicate" } }) }) });
      return query;
    };
    await expect(run(projectTools, "update_project", { project_id: "p", name: "Shop" })).rejects.toThrow(/archived tag "shop" already exists.*remove_tag/);
    expect(tables.projects[0].name).toBe("Site");
  });
  it.each([["checkpoint", ["store_anyway", "skip"]], ["fact", ["update_existing", "store_anyway", "skip"]]])(
    "a similar %s offers %j", async (kind, keys) => {
      for (const [scope, name, text] of [["org", "memory_store", "content"], ["personal", "memory_summarize_and_store", "session_summary"]]) {
        tables.memories = [{ id: "m", company_id: "ott", created_by: "vince" }];
        db.rpc = async () => ({ data: [{ id: "m", content: "old", score: 0.99 }], error: null });
        const res = await run(memoryTools, name, { [text]: "new", scope, kind });
        expect(res.conflict.options.map((o: Row) => o.key)).toEqual(keys);
      }
    });
  it("bookmark_item reuses a bookmark saved with XML codes in its id", async () => {
    const saved = (id: string, guid: string, user_id = "vince") => ({ id, company_id: "ott", user_id, guid, feed_url: "f" });
    tables.feed_bookmarks = [saved("a", "https://x.com/?a=1&#038;b=2"), saved("b", "https://x.com/?a=1&amp;b=2", "doug")];
    await run(bookmarkTools, "bookmark_item", { feed_url: "f", item_index: 1 });
    expect(tables.feed_bookmarks.slice(0, 2).map((b) => b.guid)).toEqual(["https://x.com/?a=1&b=2", "https://x.com/?a=1&amp;b=2"]);
  });
});
