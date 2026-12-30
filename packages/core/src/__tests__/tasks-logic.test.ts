// ============================================================
// Tests for the task tools, run against an in-memory database
// ============================================================
import { describe, it, expect, beforeEach } from "vitest";
import type { Row } from "./helpers/fake-db.js";
import { base, makeCtx, seedTables, task } from "./helpers/setup.js";
import { taskTools } from "../tools/tasks/index.js";

const ID = "11111111-1111-4111-8111-111111111111";

let tables: Record<string, Row[]>;
let ctx: any;
const run = (name: string, params: Row = {}): Promise<any> => taskTools[name].handler(ctx, params);

beforeEach(() => {
  tables = seedTables();
  ctx = makeCtx(tables);
});

describe("create_task", () => {
  it("fills in the defaults", async () => {
    const { task: created } = await run("create_task", { title: "Call Acme" });
    expect(created).toMatchObject({
      title: "Call Acme", status: "todo", priority: "medium", scope: "org", created_by: "vince", company_id: "ott",
      due_date: null, tags: [], completed_at: null,
    });
  });

  it("keeps the values it is given", async () => {
    const { task: created } = await run("create_task", { title: "T", status: "in_progress", priority: "urgent", due_date: "2026-03-01" });
    expect(created).toMatchObject({ status: "in_progress", priority: "urgent", due_date: "2026-03-01" });
  });

  it("dates a task that starts out done", async () => {
    expect((await run("create_task", { title: "T", status: "done" })).task.completed_at).toBeTruthy();
  });

  it("asks for a status when there is a blocker, unless one is given", async () => {
    tables.tasks = [task("blocker")];
    const asked = await run("create_task", { title: "T", blocked_by_task_id: "blocker" });
    expect(asked.conflict.options.map((o: Row) => o.value.status)).toEqual(["blocked", "todo"]);
    expect(tables.tasks).toHaveLength(1);
    expect((await run("create_task", { title: "T", blocked_by_task_id: "blocker", status: "todo" })).task)
      .toMatchObject({ status: "todo", blocked_by_task_id: "blocker" });
  });

  it("links the task to a customer", async () => {
    const { task: created } = await run("create_task", { title: "T", links: [{ entity_type: "customer", entity_id: "acme" }] });
    expect(tables.task_links).toMatchObject([{ task_id: created.id, entity_type: "customer", entity_id: "acme", company_id: "ott" }]);
  });
});

describe("due dates as input", () => {
  const accepts = (tool: string, due_date: string) =>
    taskTools[tool].parameters.safeParse({ title: "T", task_id: ID, due_date }).success;

  it.each([
    ["2026-12-31", true, true],
    ["2026-12-31T00:00:00Z", false, false],
    ["12/31/2026", false, false],
    ["2026-12", false, false],
    ["2026-5-21", false, false],
    ["", false, true], // update_task uses "" to clear the date
  ])("%j: create %s, update %s", (value, create, update) => {
    expect(accepts("create_task", value)).toBe(create);
    expect(accepts("update_task", value)).toBe(update);
  });
});

describe("update_task", () => {
  beforeEach(() => { tables.tasks = [task("t", { due_date: "2026-03-01" })]; });

  it.each([
    [{ due_date: "2026-05-21" }, "2026-05-21"],
    [{ due_date: "" }, null],
    [{ title: "New" }, "2026-03-01"],
  ])("%j leaves the due date at %s", async (fields, expected) => {
    await run("update_task", { task_id: "t", ...fields });
    expect(tables.tasks[0].due_date).toBe(expected);
  });
});

describe("who sees a task", () => {
  it("shows team tasks and your own personal ones", async () => {
    tables.tasks = [
      task("org", { created_by: "ada" }), task("mine", { scope: "personal" }), task("hers", { scope: "personal", created_by: "ada" }),
      { ...task("other-company"), company_id: "other" },
    ];
    expect((await run("list_tasks")).tasks.map((t: Row) => t.id).sort()).toEqual(["mine", "org"]);
  });
});
