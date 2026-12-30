// ============================================================
// Tests for the trash tools, run against an in-memory database
// ============================================================
import { describe, it, expect, beforeEach } from "vitest";
import type { Row } from "./helpers/fake-db.js";
import { base, makeCtx, seedTables, task } from "./helpers/setup.js";
import { restoreTools } from "../tools/restore.js";

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

let tables: Record<string, Row[]>;
let ctx: any;
const run = (name: string, params: Row = {}): Promise<any> => restoreTools[name].handler(ctx, params);

beforeEach(() => {
  tables = seedTables();
  tables.playbooks = [{ ...base, id: "pb", name: "Onboarding", slug: "onboarding" }];
  ctx = makeCtx(tables);
});

/** One row of each type, in the trash. Each type's parent is live. */
function fillTrash(deleted_at = daysAgo(1)) {
  const row = (id: string, fields: Row): Row => ({ ...base, id, ...fields, deleted_at });
  const acme = { customer_id: "acme", customers: { company_id: "ott", organization_name: "Acme" } };
  tables.customers.push(row("customer", { organization_name: "Volta", customer_phase: "lead" }));
  tables.contacts = [row("contact", { ...acme, first_name: "Ada", last_name: "Ng" })];
  tables.interactions = [row("interaction", { ...acme, subject: "Kickoff" })];
  tables.tasks = [{ ...task("task"), deleted_at }];
  tables.tag_registry = [row("tag", { name: "#x", slug: "x" })];
  tables.playbooks.push(row("playbook", { name: "Old", slug: "old" }));
  tables.playbook_steps = [row("playbook_step", { playbook_id: "pb", title: "Call" })];
  tables.projects = [row("project", { name: "Launch", slug: "launch", status: "active" })];
  tables.financial_accounts = [row("financial_account", { name: "Bank" })];
  tables.financial_categories = [row("financial_category", { name: "Rent" })];
  tables.financial_transactions = [row("financial_transaction", { description: "Invoice" })];
}

describe("list_deleted", () => {
  it("names every type of item", async () => {
    fillTrash();
    const { items, total } = await run("list_deleted");
    expect(Object.fromEntries(items.map((i: Row) => [i.entity_type, i.label]))).toEqual({
      customer: "Volta", contact: "Ada Ng", interaction: "Kickoff", task: "task", tag: "#x", playbook: "Old", playbook_step: "Call",
      project: "Launch", financial_account: "Bank", financial_category: "Rent", financial_transaction: "Invoice",
    });
    expect(total).toBe(11);
  });

  it("falls back to the id, and copes with half a name", async () => {
    const contact = (id: string, fields: Row): Row => ({ ...base, id, customer_id: "acme", deleted_at: daysAgo(1), ...fields });
    tables.contacts = [contact("nameless", {}), contact("half", { first_name: "Ada", last_name: null })];
    expect((await run("list_deleted")).items.map((i: Row) => i.label).sort()).toEqual(["Ada", "nameless"]);
  });

  it("covers the days asked for, newest first, with the date each is removed for good", async () => {
    tables.tasks = [3, 1, 10].map((n) => task(`${n}`, { deleted_at: daysAgo(n) }));
    const { items } = await run("list_deleted");
    expect(items.map((i: Row) => i.entity_id)).toEqual(["1", "3"]);
    expect(Date.parse(items[0].recoverable_until) - Date.parse(items[0].deleted_at)).toBe(30 * DAY);
    expect((await run("list_deleted", { days: 30, limit: 1 }))).toMatchObject({ total: 3, items: [{ entity_id: "1" }] });
  });

  it("hides demo items unless asked", async () => {
    const t = (title: string, tags: string[] = []) => task(title, { tags, deleted_at: daysAgo(1) });
    const customer = (organization_name: string): Row => ({ ...base, id: organization_name, organization_name, deleted_at: daysAgo(1) });
    const tag = (name: string): Row => ({ ...base, id: name, name, slug: name, deleted_at: daysAgo(1) });
    tables.customers.push(customer("Acme (demo)"), customer("Demo: Volta"), customer("Demolition Ltd"));
    tables.tasks = [t("Tagged", ["demorun-1"]), t("Tagged too", ["demo-x"]), t("Real", ["democracy"])];
    tables.tag_registry = [tag("demorun-1"), tag("demo-x"), tag("__smoke__"), tag("demos")];
    tables.contacts = [
      { ...base, id: "c", first_name: "Bo", last_name: "Li", customer_id: "x", customers: { company_id: "ott", organization_name: "Acme (demo)" }, deleted_at: daysAgo(1) },
    ];
    expect((await run("list_deleted")).items.map((i: Row) => i.label).sort()).toEqual(["Demolition Ltd", "Real", "demos"]);
    expect((await run("list_deleted", { include_demo: true })).total).toBe(11);
  });
});

describe("restore_item", () => {
  it.each([
    ["customer", "customers", { organization_name: "V", customer_phase: "inactive" }, { customer_phase: "lead" }],
    ["contact", "contacts", { customer_id: "acme", is_active: false }, { is_active: true }],
    ["task", "tasks", { ...task("x"), archived_at: daysAgo(1) }, { archived_at: null }],
    ["tag", "tag_registry", { name: "x", slug: "x", archived: true }, { archived: false }],
    ["playbook", "playbooks", { name: "x", slug: "x", archived: true }, { archived: false }],
    ["playbook_step", "playbook_steps", { playbook_id: "pb", title: "x", archived: true }, { archived: false }],
    ["project", "projects", { name: "x", slug: "x", status: "archived" }, { status: "active" }],
    ["financial_account", "financial_accounts", { name: "x", archived: true }, { archived: false }],
    ["financial_category", "financial_categories", { name: "x", archived: true }, { archived: false }],
    ["financial_transaction", "financial_transactions", { description: "x", archived: true }, { archived: false }],
  ])("makes an archived %s active again", async (entity_type, table, fields, expected) => {
    (tables[table] ??= []).push({ ...base, ...fields, id: "it" });
    expect(await run("restore_item", { entity_type, entity_id: "it" })).toMatchObject({ success: true, restored_from: "archived" });
    expect(tables[table].at(-1)).toMatchObject(expected);
    expect(await run("restore_item", { entity_type, entity_id: "it" })).toMatchObject({ success: false });
  });

  it("restores a deleted interaction, which cannot be archived", async () => {
    tables.interactions = [{ ...base, id: "i", customer_id: "acme", subject: "Call", deleted_at: daysAgo(1) }];
    expect(await run("restore_item", { entity_type: "interaction", entity_id: "i" })).toMatchObject({ restored_from: "deleted" });
    expect(tables.interactions[0].deleted_at).toBeNull();
  });

  it("does not find someone else's personal task", async () => {
    tables.tasks = [task("hers", { scope: "personal", created_by: "ada", deleted_at: daysAgo(1) })];
    await expect(run("restore_item", { entity_type: "task", entity_id: "hers" })).rejects.toThrow(/not found/);
    expect(tables.tasks[0].deleted_at).toBeTruthy();
  });
});

describe("choosing many items", () => {
  beforeEach(() => {
    fillTrash();
    tables.tasks.push(task("older", { deleted_at: daysAgo(10) }), task("Demo: x", { deleted_at: daysAgo(1) }), task("live"));
  });

  it.each(["purge_items", "restore_items"])("%s needs items or a filter", async (name) => {
    expect(await run(name)).toMatchObject({ error: "no_selection" });
    expect(await run(name, { items: [], all: false, days: 5 })).toMatchObject({ error: "no_selection" });
  });

  it.each([
    [{ entity_type: "task" }, { task: 2 }],
    [{ older_than_days: 5 }, { task: 1 }],
    [{ only_demo: true }, { task: 1 }],
    [{ items: [{ entity_type: "task", entity_id: "task" }, { entity_type: "financial_account", entity_id: "financial_account" }] }, { task: 1, "financial account": 1 }],
  ])("purge_items with %j asks first and counts by type", async (params, by_type) => {
    const before = structuredClone(tables);
    const { conflict } = await run("purge_items", params);
    expect(conflict.context.by_type).toEqual(by_type);
    expect(conflict.options[0].value).toEqual({ ...params, resolution: "confirm" });
    await run("purge_items", { ...params, resolution: "cancel" });
    expect(tables).toEqual(before);
  });

  it("purge_items removes children before their parents, and nothing live", async () => {
    expect(await run("purge_items", { all: true, resolution: "confirm" })).toMatchObject({ purged_count: 13, blocked_count: 0, skipped_count: 0 });
    const order = tables.audit_log.map((a) => a.entity_type);
    const before = (child: string, parent: string) => expect(order.lastIndexOf(child)).toBeLessThan(order.indexOf(parent));
    before("interaction", "contact");
    before("contact", "customer");
    before("playbook_step", "playbook");
    before("financial_transaction", "financial_account");
    before("financial_transaction", "financial_category");
    expect(tables.tasks.map((t) => t.id)).toEqual(["live"]);
    expect(tables.customers.map((c) => c.id)).toEqual(["acme"]);
  });

  it("restore_items brings back what matches", async () => {
    expect(await run("restore_items", { entity_type: "task" })).toMatchObject({ restored_count: 2 });
    expect(tables.tasks.filter((t) => t.deleted_at).map((t) => t.id)).toEqual(["Demo: x"]);
    expect(tables.projects[0].deleted_at).toBeTruthy();
  });
});
