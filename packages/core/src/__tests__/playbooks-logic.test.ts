// ============================================================
// Tests for the playbook tools, run against an in-memory database
// ============================================================
import { describe, it, expect, beforeEach } from "vitest";
import type { Row } from "./helpers/fake-db.js";
import { base, failOn, makeCtx, seedTables } from "./helpers/setup.js";
import { playbookTools } from "../tools/playbooks/index.js";
import { restoreTools } from "../tools/restore.js";

const PB = "11111111-1111-4111-8111-111111111111";

let tables: Record<string, Row[]>;
let ctx: any;
const run = (name: string, params: Row = {}): Promise<any> => playbookTools[name].handler(ctx, params);

const step = (id: string, fields: Row = {}): Row => ({
  id, playbook_id: PB, order_index: 1, type: "native_task", title: id, description: null, assignee: null, due_offset: null,
  priority: "medium", connector: null, action: null, params: null, fallback_task: null, archived: false, deleted_at: null, ...fields,
});
const external = (id: string, connector: string | null, fields: Row = {}): Row =>
  step(id, { type: "external_action", connector, action: "send", ...fields });

beforeEach(() => {
  tables = seedTables();
  tables.customers[0].organization_name = "Bobo the Clown Ltd";
  tables.contacts = [{
    ...base, id: "c1", customer_id: "acme", first_name: "Bobo", last_name: "Jr", email: "bobo@example.com", is_primary: true, is_active: true,
  }];
  tables.playbooks = [
    { ...base, id: PB, name: "New deal", slug: "new-deal", archived: false },
    { ...base, id: "theirs", company_id: "other", name: "Theirs", slug: "theirs", archived: false },
  ];
  tables.playbook_steps = [step("their-step", { playbook_id: "theirs" })];
  ctx = makeCtx(tables);
});

describe("run_playbook placeholders", () => {
  /** Runs one step and returns the title of the task it made. */
  const title = async (template: string, start_date = "2026-05-01") => {
    tables.playbook_steps = [step("s", { title: template })];
    return (await run("run_playbook", { playbook_id: PB, customer_id: "acme", start_date })).tasks_created[0].title;
  };

  it.each([
    ["{{customer.name}} and {{customer.name}}", "Bobo the Clown Ltd and Bobo the Clown Ltd"],
    ["{{customer.slug}}-{{playbook.start_year}}", "bobo-the-clown-ltd-2026"],
    ["{{contact.primary.name}} <{{contact.primary.email}}>", "Bobo Jr <bobo@example.com>"],
    ["{{playbook.start_date}}", "2026-05-01"],
    ["{{playbook.start_date+0d}} to {{playbook.start_date+30d}}", "2026-05-01 to 2026-05-31"],
    ["Send proposal", "Send proposal"],
    ["{{unknown.field}} test", "{{unknown.field}} test"],
  ])("fills in %s", async (template, expected) => {
    expect(await title(template)).toBe(expected);
  });

  it.each([
    ["2026-01-29", 5, "2026-02-03"],
    ["2026-12-28", 7, "2027-01-04"],
    ["2028-02-28", 1, "2028-02-29"],
    ["2026-02-28", 1, "2026-03-01"],
  ])("%s plus %i days is %s", async (start, days, expected) => {
    expect(await title(`{{playbook.start_date+${days}d}}`, start)).toBe(expected);
  });

  it.each(["A$$B", "Cash $& Carry", "$1 Store", "It$'s", "Ca$`h"])("keeps the name %s as written", async (name) => {
    tables.customers[0].organization_name = name;
    Object.assign(tables.contacts[0], { first_name: name, last_name: "X", email: name });
    expect(await title("{{customer.name}}|{{contact.primary.name}}|{{contact.primary.email}}")).toBe(`${name}|${name} X|${name}`);
  });

  it.each([
    ["O'Brien & Sons, Inc.", "o-brien-sons-inc"],
    ["  --Acme--  ", "acme"],
    ["ACME 2000", "acme-2000"],
  ])("makes a slug from %s", async (name, slug) => {
    tables.customers[0].organization_name = name;
    expect(await title("{{customer.slug}}")).toBe(slug);
  });

  it("creates nothing when the contact details it needs are missing", async () => {
    const attempt = async (text: string) => {
      tables.playbook_steps = [step("s", { title: text })];
      return run("run_playbook", { playbook_id: PB, customer_id: "acme", start_date: "2026-05-01" });
    };
    tables.contacts[0].email = null;
    expect(await attempt("Email {{contact.primary.email}}")).toMatchObject({ success: false, message: expect.stringContaining("an email address") });
    expect(await attempt("Call {{contact.primary.name}}")).toMatchObject({ success: true });
    const before = tables.tasks.length;
    tables.contacts = [];
    expect(await attempt("Call {{contact.primary.name}}")).toMatchObject({ success: false, message: expect.stringContaining("a primary contact") });
    expect(tables.tasks).toHaveLength(before);
    expect(await attempt("Call {{customer.name}}")).toMatchObject({ success: true });
  });

  it("fills in nested action params and leaves other values alone", async () => {
    tables.playbook_steps = [external("s", "github", {
      params: { repo: { name: "{{customer.slug}}" }, people: ["{{contact.primary.name}}"], private: true, count: 42, none: null },
      fallback_task: "Create a repo for {{customer.name}}",
    })];
    const { external_actions } = await run("run_playbook", { playbook_id: PB, customer_id: "acme", start_date: "2026-05-01" });
    expect(external_actions[0]).toMatchObject({
      params: { repo: { name: "bobo-the-clown-ltd" }, people: ["Bobo Jr"], private: true, count: 42, none: null },
      fallback_task: "Create a repo for Bobo the Clown Ltd",
    });
  });
});

describe("run_playbook", () => {
  const start = { playbook_id: "new-deal", start_date: "2026-05-01" };

  it("creates the tasks in step order, with due dates counted from the start", async () => {
    tables.playbook_steps = [
      step("last", { order_index: 100 }),
      step("first", { order_index: 1, due_offset: 0, assignee: "@claude", priority: "high" }),
      step("second", { order_index: 10, due_offset: 16 }),
      step("hidden", { archived: true }),
      step("trashed", { deleted_at: "2026-01-01" }),
    ];
    const result = await run("run_playbook", { ...start, customer_id: "acme" });
    expect(tables.tasks.map((t) => [t.title, t.due_date])).toEqual([["first", "2026-05-01"], ["second", "2026-05-17"], ["last", null]]);
    expect(tables.tasks[0]).toMatchObject({ company_id: "ott", assigned_to: "@claude", priority: "high", status: "todo", created_by: "vince" });
    expect(tables.task_links.map((l) => l.entity_id)).toEqual(["acme", "acme", "acme"]);
    expect(result).toMatchObject({ success: true, status: "complete", tasks_created_count: 3, has_errors: false });
    expect(tables.playbook_runs[0]).toMatchObject({ status: "complete", customer_id: "acme", started_by: "vince" });
  });

  it("is still complete when it hands over external actions", async () => {
    tables.playbook_steps = [external("post", "slack")];
    expect(await run("run_playbook", start)).toMatchObject({ status: "complete", external_actions_count: 1, tasks_created_count: 0 });
  });

  it("is partial when a step fails", async () => {
    tables.playbook_steps = [step("a"), external("post", "slack", { order_index: 2 })];
    failOn(ctx, "tasks", "insert");
    const result = await run("run_playbook", start);
    expect(result).toMatchObject({ status: "partial", has_errors: true, tasks_created_count: 0, external_actions_count: 1 });
    expect(result.execution_log[0]).toMatchObject({ outcome: "error", error: "timeout" });
    expect(tables.playbook_runs[0].status).toBe("partial");
  });

  it("only describes the run in preflight", async () => {
    tables.playbook_steps = [step("a"), external("post", "slack", { order_index: 2 })];
    const result = await run("run_playbook", { ...start, preflight_only: true });
    expect(result).toMatchObject({ preflight: true, total_steps: 2, native_task_count: 1, external_action_count: 1 });
    expect(tables.tasks).toEqual([]);
    expect(tables.playbook_runs).toEqual([]);
  });

  it("does not run another company's playbook, or one with no steps", async () => {
    await expect(run("run_playbook", { ...start, playbook_id: "theirs" })).rejects.toThrow(/Playbook not found/);
    expect(await run("run_playbook", start)).toMatchObject({ success: false });
  });
});

describe("editing playbooks", () => {
  it("creates one", async () => {
    await run("create_playbook", { name: "Onboarding", slug: "onboarding" });
    expect(tables.playbooks.at(-1)).toMatchObject({ company_id: "ott", name: "Onboarding", slug: "onboarding", description: null });
  });

  it("updates only the fields given, and only its own company's", async () => {
    await run("update_playbook", { playbook_id: "new-deal", name: "Renamed" });
    expect(tables.playbooks[0]).toMatchObject({ name: "Renamed", slug: "new-deal" });
    await expect(run("update_playbook", { playbook_id: "theirs", name: "X" })).rejects.toThrow(/Playbook not found/);
    expect(tables.playbooks[1].name).toBe("Theirs");
  });

  it("adds a step", async () => {
    const id = { playbook_id: PB, order_index: 1, type: "native_task", title: "Call" };
    await run("add_playbook_step", { ...id, assigned_to: "@claude", due_offset: 0 });
    expect(tables.playbook_steps.at(-1)).toMatchObject({ playbook_id: PB, title: "Call", assignee: "@claude", due_offset: 0, priority: "medium" });
    await expect(run("add_playbook_step", { ...id, playbook_id: "theirs" })).rejects.toThrow(/not found/);
    expect(tables.playbook_steps).toHaveLength(2);
  });

  it("updates a step, and clears fields with the documented values", async () => {
    tables.playbook_steps.push(step("s", { assignee: "vince", due_offset: 3, connector: "slack" }));
    await run("update_playbook_step", { step_id: "s", title: "New", assigned_to: "", due_offset: -1 });
    expect(tables.playbook_steps[1]).toMatchObject({ title: "New", assignee: null, due_offset: null, connector: "slack" });
  });

  it("does not touch another company's step", async () => {
    await expect(run("update_playbook_step", { step_id: "their-step", title: "X" })).rejects.toThrow(/Access denied/);
    await expect(run("remove_playbook_step", { step_id: "their-step", mode: "delete" })).rejects.toThrow(/Access denied/);
    expect(tables.playbook_steps[0]).toMatchObject({ title: "their-step", deleted_at: null });
  });

  it("asks before it removes a step, then hides or deletes it", async () => {
    tables.playbook_steps.push(step("a"), step("b"));
    expect(await run("remove_playbook_step", { step_id: "a" })).toHaveProperty("conflict");
    expect(tables.playbook_steps[1]).toMatchObject({ archived: false, deleted_at: null });
    await run("remove_playbook_step", { step_id: "a", mode: "archive" });
    await run("remove_playbook_step", { step_id: "b", mode: "delete" });
    expect(tables.playbook_steps[1]).toMatchObject({ archived: true, deleted_at: null });
    expect(tables.playbook_steps[2].deleted_at).toBeTruthy();
  });
});

describe("removing and restoring a playbook", () => {
  beforeEach(() => { tables.playbook_steps = [step("kept"), step("removed-earlier", { deleted_at: "2026-01-01T00:00:00Z" })]; });

  it("brings back only the steps deleted with it", async () => {
    expect(await run("remove_playbook", { playbook_id: PB })).toHaveProperty("conflict");
    await run("remove_playbook", { playbook_id: PB, mode: "delete" });
    expect(tables.playbooks[0].deleted_at).toBeTruthy();
    expect(tables.playbook_steps[0].deleted_at).toBe(tables.playbooks[0].deleted_at);
    expect(tables.playbook_steps[1].deleted_at).toBe("2026-01-01T00:00:00Z");

    await restoreTools.restore_item.handler(ctx, { entity_type: "playbook", entity_id: PB });
    expect(tables.playbooks[0].deleted_at).toBeNull();
    expect(tables.playbook_steps.map((s) => s.deleted_at)).toEqual([null, "2026-01-01T00:00:00Z"]);
  });

  it("reports steps it could not delete", async () => {
    failOn(ctx, "playbook_steps", "update");
    await expect(run("remove_playbook", { playbook_id: PB, mode: "delete" })).rejects.toThrow(/steps were not: timeout/);
  });
});

describe("reading playbooks", () => {
  it("lists its own live playbooks with the number of steps a run would use", async () => {
    tables.playbooks.push(
      { ...base, id: "b", name: "Archived", slug: "archived", archived: true },
      { ...base, id: "a", name: "A first", slug: "a", archived: false },
    );
    tables.playbook_steps = [step("1"), step("2"), step("3", { archived: true }), step("4", { deleted_at: "2026-01-01" })];
    const list = async (params = {}) => (await run("list_playbooks", params)).playbooks.map((p: Row) => [p.name, p.step_count]);
    expect(await list()).toEqual([["A first", 0], ["New deal", 2]]);
    expect(await list({ include_archived: true })).toEqual([["A first", 0], ["Archived", 0], ["New deal", 2]]);
  });

  it("does not report 0 steps when they could not be read", async () => {
    failOn(ctx, "playbook_steps");
    await expect(run("list_playbooks")).rejects.toThrow(/timeout/);
  });

  it("shows the steps in order and the connectors they need", async () => {
    tables.playbook_steps = [
      external("post", "slack", { order_index: 3 }), external("repo", "github", { order_index: 2 }),
      external("channel", "slack", { order_index: 4, action: null }), external("orphan", null, { order_index: 5 }), step("call"),
    ];
    const result = await run("get_playbook", { playbook_id: "new-deal" });
    expect(result.steps.map((s: Row) => s.id)).toEqual(["call", "repo", "post", "channel", "orphan"]);
    expect(result).toMatchObject({ step_count: 5, native_task_count: 1, external_action_count: 4 });
    expect(result.connector_requirements.connectors).toEqual(["github", "slack"]);
    expect(result.connector_requirements.breakdown).toEqual([
      { connector: "github", action: "send", step_title: "repo" },
      { connector: "slack", action: "send", step_title: "post" },
      { connector: "slack", action: "unknown", step_title: "channel" },
    ]);
  });

  it("needs no connectors when there are only tasks", async () => {
    tables.playbook_steps = [step("call")];
    expect((await run("get_playbook", { playbook_id: PB })).connector_requirements.connectors).toEqual([]);
  });

  it("shows its own runs, newest first", async () => {
    const r = (id: string, created_at: string, fields: Row = {}): Row =>
      ({ id, company_id: "ott", playbook_id: PB, customer_id: "acme", created_at, ...fields });
    tables.playbook_runs = [
      r("old", "2026-01-01"), r("new", "2026-02-01"), r("other-playbook", "2026-01-15", { playbook_id: "x" }),
      r("no-customer", "2026-01-10", { customer_id: null }), r("theirs", "2026-03-01", { company_id: "other" }),
    ];
    const ids = async (params: Row) => (await run("list_playbook_runs", params)).runs.map((x: Row) => x.id);
    expect(await ids({})).toEqual(["new", "other-playbook", "no-customer", "old"]);
    expect(await ids({ playbook_id: PB, customer_id: "acme" })).toEqual(["new", "old"]);
    expect(await ids({ limit: 1 })).toEqual(["new"]);
    expect((await run("get_playbook_run", { run_id: "old" })).run.id).toBe("old");
    await expect(run("get_playbook_run", { run_id: "theirs" })).rejects.toThrow(/Run not found/);
  });
});
