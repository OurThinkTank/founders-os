// ============================================================
// Tests for the customer, contact, project, tag and member
// tools, run against an in-memory database
// ============================================================
import { describe, it, expect, beforeEach } from "vitest";
import type { Row } from "./helpers/fake-db.js";
import { base, failOn, makeCtx, seedTables, task } from "./helpers/setup.js";
import { contactTools } from "../tools/crm/contacts.js";
import { customerTools } from "../tools/crm/customers.js";
import { interactionTools } from "../tools/crm/interactions.js";
import { memberTools } from "../tools/members/index.js";
import { projectTools } from "../tools/projects/index.js";
import { tagTools } from "../tools/tags/index.js";

let tables: Record<string, Row[]>;
let ctx: any;
const run = (tools: any, name: string, params: Row = {}): Promise<any> => tools[name].handler(ctx, params);

beforeEach(() => {
  tables = seedTables();
  tables.contacts = [
    { ...base, id: "ada", customer_id: "acme", first_name: "Ada", last_name: "Ng", is_primary: true, is_active: true },
    { ...base, id: "bo", customer_id: "acme", first_name: "Bo", last_name: "Li", is_primary: false, is_active: true },
  ];
  ctx = makeCtx(tables);
});

describe("add_customer", () => {
  it("creates a customer and says which defaults it used", async () => {
    const result = await run(customerTools, "add_customer", { organization_name: "Volta", customer_type: "vendor" });
    expect(tables.customers[1]).toMatchObject({ company_id: "ott", organization_name: "Volta", customer_type: "vendor", customer_phase: "prospect" });
    expect(result.defaults_applied).toEqual({ customer_phase: "prospect" });
  });

  it("asks first when a similar customer exists", async () => {
    const result = await run(customerTools, "add_customer", { organization_name: "acme" });
    expect(result.conflict.options.map((o: Row) => o.key)).toEqual(["existing_acme", "create_new"]);
    expect(tables.customers).toHaveLength(1);
    await run(customerTools, "add_customer", { organization_name: "acme", skip_duplicate_check: true });
    expect(tables.customers).toHaveLength(2);
  });

  it("does not add one when it could not check for duplicates", async () => {
    failOn(ctx, "customers");
    await expect(run(customerTools, "add_customer", { organization_name: "Acme" })).rejects.toThrow(/similar customers.*timeout/);
  });
});

describe("list_customers", () => {
  beforeEach(() => {
    const c = (organization_name: string, fields: Row = {}): Row => ({
      company_id: "ott", organization_name, customer_type: "client", customer_phase: "customer", open_tasks: 0, state: null, tags: [], ...fields,
    });
    tables.customer_summary = [
      c("Volta", { open_tasks: 1 }), c("Acme", { customer_type: "vendor", state: "NY", tags: ["vip"] }),
      c("Gone", { customer_phase: "inactive" }), c("Theirs", { company_id: "other", open_tasks: 9 }), c("Lead Co", { customer_phase: "lead" }),
    ];
  });

  it.each([
    [{}, ["Acme", "Lead Co", "Volta"]],
    [{ has_open_follow_ups: true }, ["Volta"]],
    [{ customer_phase: "inactive" }, ["Gone"]],
    [{ customer_type: "vendor" }, ["Acme"]],
    [{ state: "NY" }, ["Acme"]],
    [{ tag: "vip" }, ["Acme"]],
    [{ limit: 1, offset: 1 }, ["Lead Co"]],
  ])("with %j", async (params, expected) => {
    expect((await run(customerTools, "list_customers", params)).customers.map((c: Row) => c.organization_name)).toEqual(expected);
  });

  it("gives the full count when the list is cut short", async () => {
    expect(await run(customerTools, "list_customers", { limit: 1 })).toMatchObject({ total: 3, limit: 1 });
  });
});

describe("primary contact", () => {
  const primaries = () => tables.contacts.filter((c) => c.is_primary).map((c) => c.first_name);
  const cy = { customer_id: "acme", first_name: "Cy", last_name: "Oh", is_primary: true };

  it("moves to the new primary contact", async () => {
    await run(contactTools, "add_contact", cy);
    expect(primaries()).toEqual(["Cy"]);
    await run(contactTools, "update_contact", { contact_id: "bo", is_primary: true });
    expect(primaries()).toEqual(["Bo"]);
  });

  it("changes nothing when the old one could not be cleared", async () => {
    failOn(ctx, "contacts", "update");
    await expect(run(contactTools, "add_contact", cy)).rejects.toThrow(/primary contact.*timeout/);
    await expect(run(contactTools, "update_contact", { contact_id: "bo", is_primary: true })).rejects.toThrow(/primary contact.*timeout/);
    expect(primaries()).toEqual(["Ada"]);
    expect(tables.contacts).toHaveLength(2);
  });
});

describe("removing contacts and interactions", () => {
  it("asks first, then archives or deletes the contact", async () => {
    expect(await run(contactTools, "remove_contact", { contact_id: "ada" })).toHaveProperty("conflict");
    expect(tables.contacts[0]).toMatchObject({ is_active: true, deleted_at: null });
    await run(contactTools, "remove_contact", { contact_id: "ada", mode: "archive" });
    await run(contactTools, "remove_contact", { contact_id: "bo", mode: "delete" });
    expect(tables.contacts[0]).toMatchObject({ is_active: false, deleted_at: null });
    expect(tables.contacts[1].deleted_at).toBeTruthy();
  });

  it("asks first, then deletes the interaction", async () => {
    tables.interactions = [{ ...base, id: "call", customer_id: "acme", subject: "Call", interaction_type: "call" }];
    expect(await run(interactionTools, "remove_interaction", { interaction_id: "call" })).toHaveProperty("conflict");
    expect(tables.interactions[0].deleted_at).toBeNull();
    await run(interactionTools, "remove_interaction", { interaction_id: "call", resolution: "confirm" });
    expect(tables.interactions[0].deleted_at).toBeTruthy();
  });
});

describe("projects", () => {
  it("create_project also registers its tag", async () => {
    const result = await run(projectTools, "create_project", { name: "Big Launch" });
    expect(tables.projects[0]).toMatchObject({ company_id: "ott", slug: "big-launch", tag_name: "#big-launch", status: "active" });
    expect(tables.tag_registry[0]).toMatchObject({ company_id: "ott", name: "#big-launch", slug: "big-launch" });
    expect(result).not.toHaveProperty("tag_warning");
    await expect(run(projectTools, "create_project", { name: "big launch" })).rejects.toThrow(/already exists/);
  });

  it("create_project accepts a tag that is already registered, and reports other failures", async () => {
    failOn(ctx, "tag_registry", "insert", { code: "23505", message: "duplicate key" });
    expect(await run(projectTools, "create_project", { name: "One" })).not.toHaveProperty("tag_warning");
    ctx = makeCtx(tables);
    failOn(ctx, "tag_registry", "insert");
    expect((await run(projectTools, "create_project", { name: "Two" })).tag_warning).toMatch(/timeout/);
  });

  it("remove_project says what still uses the tag, then archives it", async () => {
    tables.projects = [{ ...base, id: "p", name: "Launch", slug: "launch", tag_name: "#launch", status: "active" }];
    tables.tasks = [task("open", { tags: ["#launch"] }), task("done", { tags: ["#launch"], status: "done" })];
    const asked = await run(projectTools, "remove_project", { project_id: "p" });
    expect(asked.conflict.context.linked_data).toEqual({ open_tasks: 1, tagged_customers: 0 });
    expect(tables.projects[0].status).toBe("active");
    await run(projectTools, "remove_project", { project_id: "p", mode: "archive" });
    expect(tables.projects[0]).toMatchObject({ status: "archived", deleted_at: null });
  });
});

describe("tags", () => {
  it("create_tag stores the name and its slug", async () => {
    await run(tagTools, "create_tag", { name: " #Q2 Push " });
    expect(tables.tag_registry[0]).toMatchObject({ company_id: "ott", name: "#Q2 Push", slug: "q2-push", scope: "org", created_by: "vince" });
    failOn(ctx, "tag_registry", "insert", { code: "23505", message: "duplicate key" });
    await expect(run(tagTools, "create_tag", { name: "q2 push" })).rejects.toThrow(/already exists/);
  });

  it("list_tags hides archived and deleted tags", async () => {
    const tag = (name: string, fields: Row = {}): Row => ({ ...base, id: name, name, slug: name, scope: "org", archived: false, ...fields });
    tables.tag_registry = [tag("b"), tag("a", { scope: "personal" }), tag("c", { archived: true }), tag("d", { deleted_at: "2026-01-01" })];
    const names = async (params = {}) => (await run(tagTools, "list_tags", params)).tags.map((t: Row) => t.name);
    expect(await names()).toEqual(["a", "b"]);
    expect(await names({ include_archived: true })).toEqual(["a", "b", "c"]);
    expect(await names({ scope: "personal" })).toEqual(["a"]);
  });

  it("preview_tags gives advice without registering anything", async () => {
    const result = await run(tagTools, "preview_tags", { tags: ["Ada", "new-thing"] });
    expect(result.warnings[0]).toMatchObject({ code: "bare_name", suggestion: "@Ada" });
    expect(result.auto_registered).toEqual([]);
    expect(tables.tag_registry).toEqual([]);
  });
});

describe("list_members", () => {
  it("lists the company's members", async () => {
    tables.company_members.push(
      { company_id: "ott", user_id: "ada", is_owner: false, financial_access: "none" },
      { company_id: "other", user_id: "zed", is_owner: true, financial_access: "write" },
    );
    const result = await run(memberTools, "list_members");
    expect(result.members.map((m: Row) => m.user_id)).toEqual(["vince", "ada"]);
    expect(result).toMatchObject({ count: 2, owner_count: 1 });
  });

  it("shows one owner in solo mode", async () => {
    ctx.isSoloMode = true;
    expect(await run(memberTools, "list_members")).toMatchObject({ count: 1, owner_count: 1, members: [{ user_id: "vince", is_owner: true }] });
  });
});
