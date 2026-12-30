// ============================================================
// Tests for reports, filters, failed reads and renames giving
// correct answers (1.10.0 audit fixes).
// ============================================================
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { contactTools } from "../tools/crm/contacts.js";
import { customerTools } from "../tools/crm/customers.js";
import { dashboardTools } from "../tools/crm/dashboard.js";
import { interactionTools } from "../tools/crm/interactions.js";
import { financialTools } from "../tools/financial/index.js";
import { playbookTools } from "../tools/playbooks/index.js";
import { projectTools } from "../tools/projects/index.js";
import { restoreTools } from "../tools/restore.js";
import { briefingTools } from "../tools/rss/briefing.js";
import { feedTools } from "../tools/rss/feeds.js";
import { fetchFeedContent } from "../tools/rss/fetcher.js";
import { surfaceTools } from "../tools/surfaces/index.js";
import { taskTools } from "../tools/tasks/index.js";
import { fakeDb, type Row } from "./helpers/fake-db.js";

const base = { company_id: "ott", deleted_at: null };
const OLD = "2026-01-01T00:00:00Z";

let tables: Record<string, Row[]>;
let ctx: any;

const task = (id: string, fields: Row = {}): Row => ({
  ...base, id, title: id, status: "todo", priority: "medium", scope: "org", created_by: "vince",
  assigned_to: null, due_date: null, tags: [], archived_at: null, updated_at: OLD, blocked_by_task_id: null, ...fields,
});
const link = (task_id: string, entity_id = "acme"): Row => ({ ...base, id: `l-${task_id}`, task_id, entity_type: "customer", entity_id });
const run = (tools: any, name: string, params: Row = {}): Promise<any> => tools[name].handler(ctx, params);

/** Makes every query on one table fail, or only the given operation. */
function failOn(table: string, op?: "update" | "insert") {
  const from = ctx.db.from;
  ctx.db.from = (name: string) => {
    const query: any = from(name);
    if (name !== table) return query;
    const fail = () => { query.then = (ok: any) => Promise.resolve({ data: null, count: null, error: { message: "timeout" } }).then(ok); };
    if (!op) fail();
    else {
      const original = query[op].bind(query);
      query[op] = (v: any) => { original(v); fail(); return query; };
    }
    return query;
  };
}

beforeEach(() => {
  tables = {
    company_members: [{ id: "m1", company_id: "ott", user_id: "vince", is_owner: true, financial_access: "write" }],
    customers: [{ ...base, id: "acme", organization_name: "Acme", customer_type: "client", customer_phase: "customer", tags: [] }],
    tasks: [], task_links: [], task_notes: [], contacts: [], interactions: [], projects: [], tag_registry: [],
    financial_transactions: [], financial_accounts: [], financial_categories: [], audit_log: [], memories: [],
    playbooks: [], playbook_steps: [], playbook_runs: [], feeds: [],
  };
  const db = fakeDb(tables);
  ctx = { db, admin: db, companyId: "ott", userId: "vince", identityMode: "env", isSoloMode: false };
});

describe("get_pl_report", () => {
  const tx = (id: string, date: string, amount: number, fields: Row = {}): Row => ({
    ...base, id, date, amount, archived: false, exclude_from_reports: false, customer_id: null,
    financial_categories: { name: "Sales", type: "income" }, ...fields,
  });
  beforeEach(() => {
    tables.financial_transactions = [
      tx("1", "2026-03-02", 800), tx("2", "2026-03-20", 60), tx("3", "2026-03-31", 40),
      tx("4", "2026-03-25", 500, { exclude_from_reports: true }), tx("5", "2026-03-25", 500, { archived: true }),
    ];
    tables.financial_pl_summary = [
      { company_id: "ott", month: "2026-03-01", category: "Sales", category_type: "income", total: 900 },
    ];
  });

  it("counts only the days asked for in part of a month", async () => {
    expect(await run(financialTools, "get_pl_report", { from_date: "2026-03-15", to_date: "2026-03-31" })).toMatchObject({ total_income: 100 });
  });
  it("reads every page of transactions", async () => {
    tables.financial_transactions = Array.from({ length: 2500 }, (_, i) => tx(String(i).padStart(5, "0"), "2026-03-20", 1));
    expect(await run(financialTools, "get_pl_report", { from_date: "2026-03-15", to_date: "2026-03-31" })).toMatchObject({ total_income: 2500 });
  });
  it("uses the monthly totals for whole months", async () => {
    expect(await run(financialTools, "get_pl_report", { from_date: "2026-03-01", to_date: "2026-03-31" })).toMatchObject({ total_income: 900 });
  });

  // 700 customers with income and an expense in one month: 1,400 rows.
  const customerRows = () => Array.from({ length: 700 }, (_, i) => String(i)).flatMap((id) => [
    { company_id: "ott", month: "2026-03-01", category: "Sales", category_type: "income", total: 100, customer_id: id, customer_name: id },
    { company_id: "ott", month: "2026-03-01", category: "Hosting", category_type: "expense", total: -40, customer_id: id, customer_name: id },
  ]);
  it("counts every customer when there are more rows than one response holds", async () => {
    tables.financial_pl_by_customer_summary = customerRows();
    const out = await run(financialTools, "get_pl_report", { from_date: "2026-03-01", to_date: "2026-03-31", group_by_customer: true });
    expect(out).toMatchObject({ total_income: 70_000, total_expenses: 28_000, net: 42_000 });
    expect(out.by_customer).toHaveLength(700);
  });
  it("counts every category when there are more rows than one response holds", async () => {
    tables.financial_pl_summary = customerRows();
    expect(await run(financialTools, "get_pl_report", { from_date: "2026-03-01", to_date: "2026-03-31" }))
      .toMatchObject({ total_income: 70_000, total_expenses: 28_000, net: 42_000 });
    const year = new Date().getUTCFullYear();
    tables.financial_pl_summary = customerRows().map((r) => ({ ...r, month: `${year}-01-01` }));
    expect(await run(financialTools, "get_financial_summary", {}))
      .toMatchObject({ ytd_income: 70_000, ytd_expenses: 28_000, ytd_net: 42_000 });
  });
  it.each(["financial_pl_summary", "financial_pl_by_customer_summary"])("reports an error when %s cannot be read", async (view) => {
    failOn(view);
    const params = { from_date: "2026-03-01", to_date: "2026-03-31", group_by_customer: view.includes("customer") };
    await expect(run(financialTools, "get_pl_report", params)).rejects.toThrow(/timeout/);
  });
});

describe("list_tasks", () => {
  it("applies the other filters to a customer's tasks", async () => {
    tables.tasks = [task("a", { priority: "high" }), task("b"), task("c", { priority: "high" })];
    tables.task_links = [link("a"), link("b")];
    const out = await run(taskTools, "list_tasks", { entity_type: "customer", entity_id: "acme", priority: "high" });
    expect(out.tasks.map((t: Row) => t.id)).toEqual(["a"]);
  });
  it("says how many exist when the list is cut short", async () => {
    tables.tasks = ["a", "b", "c"].map((id) => task(id));
    const out = await run(taskTools, "list_tasks", { limit: 2 });
    expect(out).toMatchObject({ count: 2, total_count: 3 });
    expect(out.render.tier_3.markdown).toContain("Showing 2 of 3");
  });
});

describe("failed reads", () => {
  it.each([
    ["get_task_summary", taskTools, "tasks", {}],
    ["get_stuck_list", surfaceTools, "tasks", {}],
    ["get_dashboard", dashboardTools, "customers", {}],
    ["get_customer", customerTools, "contacts", { customer_id: "acme" }],
    ["get_entity_card", surfaceTools, "task_links", { entity_type: "customer", entity_id: "acme" }],
    ["list_deleted", restoreTools, "tag_registry", {}],
  ] as [string, any, string, Row][])("%s reports an error instead of an empty result", async (name, tools, table, params) => {
    failOn(table);
    await expect(run(tools, name, params)).rejects.toThrow(/timeout/);
  });

  it.each([
    ["remove_account", "financial_accounts", { account_id: "x" }],
    ["remove_category", "financial_categories", { category_id: "x" }],
  ] as [string, string, Row][])("%s deletes nothing when transactions cannot be counted", async (name, table, params) => {
    tables[table] = [{ ...base, id: "x", name: "X", type: "income", archived: false }];
    failOn("financial_transactions");
    await expect(run(financialTools, name, { ...params, resolution: "confirm" })).rejects.toThrow(/nothing was changed/);
    expect(tables[table][0].deleted_at).toBeNull();
  });
});

describe("search", () => {
  it("search_customers applies phase to name matches", async () => {
    tables.customer_summary = [
      { company_id: "ott", id: "1", organization_name: "Acme One", customer_phase: "lead" },
      { company_id: "ott", id: "2", organization_name: "Acme Two", customer_phase: "churned" },
    ];
    const out = await run(customerTools, "search_customers", { query: "acme", customer_phase: "churned" });
    expect(out.results.map((r: Row) => r.id)).toEqual(["2"]);
  });
  it("search_contacts needs every word to match", async () => {
    const contact = (id: string, first_name: string, last_name: string) => ({ ...base, id, first_name, last_name, is_active: true });
    tables.contacts = [contact("1", "John", "Smith"), contact("2", "John", "Doe"), contact("3", "Ann", "Smith")];
    const out = await run(contactTools, "search_contacts", { query: "john smith" });
    expect(out.results.map((r: Row) => r.contact.id)).toEqual(["1"]);
  });
  it("list_interactions includes the whole end day", async () => {
    tables.interactions = [{ ...base, id: "i", customer_id: "acme", interaction_date: "2026-03-31T15:00:00Z" }];
    expect(await run(interactionTools, "list_interactions", { customer_id: "acme", to_date: "2026-03-31" })).toMatchObject({ count: 1 });
  });
});

describe("projects", () => {
  beforeEach(() => {
    tables.projects = [{ ...base, id: "p", name: "Site", slug: "site", tag_name: "#site", status: "active", description: null }];
    tables.tag_registry = [{ ...base, id: "t", name: "#site", slug: "site" }];
  });

  it("refuses a name with no usable letters", async () => {
    await expect(run(projectTools, "update_project", { project_id: "p", name: "日本" })).rejects.toThrow(/empty slug/);
    expect(tables.projects[0].slug).toBe("site");
  });
  it("does not rename the project when its tag cannot be renamed", async () => {
    failOn("tag_registry", "update");
    await expect(run(projectTools, "update_project", { project_id: "p", name: "Shop", cascade: true })).rejects.toThrow(/not renamed/);
    expect(tables.projects[0]).toMatchObject({ name: "Site", tag_name: "#site" });
  });
  it("keeps every requested change in the open-tasks confirmation", async () => {
    tables.tasks = [task("a", { tags: ["#site"] })];
    const out = await run(projectTools, "update_project", { project_id: "p", description: "New", status: "archived" });
    const confirm = out.conflict.options.find((o: Row) => o.value.resolution === "confirm");
    expect(confirm.value).toMatchObject({ description: "New", status: "archived" });
  });
  it("does not call an archived project's tag an orphan", async () => {
    tables.projects[0].status = "archived";
    const out = await run(projectTools, "list_projects");
    expect(JSON.stringify(out)).not.toContain("#site");
  });
});

describe("run_playbook", () => {
  const start = (params: Row = {}) => run(playbookTools, "run_playbook", { playbook_id: "onboard", start_date: "2026-12-30", ...params });
  beforeEach(() => {
    tables.playbooks = [{ ...base, id: "pb", slug: "onboard", name: "Onboard", archived: false }];
    tables.playbook_steps = [{
      ...base, id: "s", playbook_id: "pb", order_index: 1, type: "native_task", title: "Call {{customer.name}}",
      description: null, params: null, fallback_task: null, due_offset: 1, priority: "medium", archived: false,
    }];
  });

  it("refuses an archived playbook", async () => {
    tables.playbooks[0].archived = true;
    expect(await start({ customer_id: "acme" })).toMatchObject({ success: false, message: expect.stringContaining("archived") });
  });
  it("asks for a customer when a step needs one", async () => {
    expect(await start()).toMatchObject({ success: false, message: expect.stringContaining("customer_id") });
    expect(tables.tasks).toEqual([]);
  });
  it("keeps the note in the saved log", async () => {
    await start({ customer_id: "acme", notes: "rush" });
    expect(tables.playbook_runs[0].execution_log[0]).toEqual({ note: "rush" });
    expect(tables.tasks[0].title).toBe("Call Acme");
  });
  it("reports a task that could not be linked", async () => {
    failOn("task_links", "insert");
    expect(await start({ customer_id: "acme" })).toMatchObject({ has_errors: true, status: "partial" });
  });
});

describe("tasks", () => {
  it("link_task refuses a record that does not exist", async () => {
    tables.tasks = [task("a")];
    await expect(run(taskTools, "link_task", { task_id: "a", entity_type: "customer", entity_id: "nope" })).rejects.toThrow(/Customer not found/);
    expect(tables.task_links).toEqual([]);
  });
  it("unlink_task reports when there was no link", async () => {
    tables.tasks = [task("a")];
    await expect(run(taskTools, "unlink_task", { task_id: "a", entity_type: "customer", entity_id: "acme" })).rejects.toThrow(/not linked/);
  });
  it("a note counts as activity", async () => {
    tables.tasks = [task("a", { status: "in_progress" })];
    expect((await run(surfaceTools, "get_stuck_list")).total).toBe(1);
    await run(taskTools, "add_task_note", { task_id: "a", note: "progress" });
    expect((await run(surfaceTools, "get_stuck_list")).total).toBe(0);
  });
  it("the stuck list says when a blocker is done", async () => {
    tables.tasks = [task("a", { status: "done" }), task("b", { status: "blocked", blocked_by_task_id: "a" })];
    const out = await run(surfaceTools, "get_stuck_list");
    expect(out.stuck_list[0]).toMatchObject({ stuck_reason: "Blocked, but its blocker is done", suggested_action: "Move it to to-do" });
  });
});

describe("restoring", () => {
  const restore = (entity_type: string, entity_id: string) => run(restoreTools, "restore_item", { entity_type, entity_id });

  it("puts a customer back in the phase it had", async () => {
    await run(customerTools, "remove_customer", { customer_id: "acme", mode: "archive" });
    expect(tables.customers[0].customer_phase).toBe("inactive");
    await restore("customer", "acme");
    expect(tables.customers[0].customer_phase).toBe("customer");
  });
  it("says so when the earlier phase is not on record", async () => {
    tables.customers[0].customer_phase = "inactive";
    expect((await restore("customer", "acme")).message).toContain('set to "lead"');
  });
  it("refuses a name that is in use again", async () => {
    tables.financial_accounts = [{ ...base, id: "old", name: "Checking", deleted_at: OLD }, { ...base, id: "new", name: "Checking" }];
    expect(await restore("financial_account", "old")).toMatchObject({ success: false, message: expect.stringContaining("now using this name") });
  });
  it("brings back only the newest trashed tag of a project", async () => {
    tables.projects = [{ ...base, id: "p", name: "Site", slug: "site", status: "active", deleted_at: OLD }];
    tables.tag_registry = [
      { ...base, id: "t1", slug: "site", deleted_at: "2025-12-01T00:00:00Z" },
      { ...base, id: "t2", slug: "site", deleted_at: OLD },
    ];
    await restore("project", "p");
    expect(tables.tag_registry.map((t) => t.deleted_at === null)).toEqual([false, true]);
  });
});

describe("feeds", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("pin_feed reports an unknown feed", async () => {
    await expect(run(feedTools, "pin_feed", { feed_id: "nope" })).rejects.toThrow(/not found/);
  });
  it("the briefing names feeds that failed", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
    tables.feeds = [
      { id: "f", company_id: "ott", user_id: "vince", pinned: true, tags: ["x"], feed_catalog: { url: "https://a.example/f", title: "Broken" } },
      { id: "g", company_id: "ott", user_id: "vince", pinned: false },
    ];
    expect(await run(briefingTools, "get_feed_briefing")).toMatchObject({ total_subscriptions: 2, failed_feeds: ["Broken"] });
  });
  it("does not follow a redirect to a private address", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
    });
    await expect(fetchFeedContent("https://a.example/f")).rejects.toThrow(/private/);
    expect(fetched).toEqual(["https://a.example/f"]);
  });
});
