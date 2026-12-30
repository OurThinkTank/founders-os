// ============================================================
// Tests for the overview and checkpoint tools, run against an
// in-memory database
// ============================================================
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Row } from "./helpers/fake-db.js";
import { base, makeCtx, seedTables, task } from "./helpers/setup.js";
import {
  DEFAULT_HANDOFF_FOLDER,
  handoffDocHint,
  extractHandoffDoc,
  deriveHandoffFolder,
  nextHandoffSeq,
} from "../tools/surfaces/checkpoints.js";
import { surfaceTools } from "../tools/surfaces/index.js";

let tables: Record<string, Row[]>;
let ctx: any;
const run = (name: string, params: Row = {}): Promise<any> => surfaceTools[name].handler(ctx, { timezone: "UTC", ...params });
const setNow = (iso: string) => vi.setSystemTime(new Date(iso));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setNow("2026-07-10T21:00:00Z");
  tables = seedTables();
  ctx = makeCtx(tables);
});
afterEach(() => { vi.useRealTimers(); });

describe("get_weekly_retro", () => {
  const done = (id: string, completed_at: string, fields: Row = {}) => task(id, { status: "done", completed_at, ...fields });

  it.each([
    ["2025-03-12T10:00:00Z", 0, "2025-03-10 to 2025-03-16"], // Wednesday
    ["2025-03-10T09:00:00Z", 0, "2025-03-10 to 2025-03-16"], // Monday
    ["2025-03-16T15:00:00Z", 0, "2025-03-10 to 2025-03-16"], // Sunday
    ["2025-03-12T10:00:00Z", 1, "2025-03-03 to 2025-03-09"],
    ["2026-01-01T10:00:00Z", 0, "2025-12-29 to 2026-01-04"],
  ])("on %s, %i weeks back, covers %s", async (now, week_offset, week) => {
    setNow(now);
    expect((await run("get_weekly_retro", { week_offset })).week).toBe(week);
  });

  it("counts Monday 00:00 up to the next Monday", async () => {
    tables.tasks = [
      done("sunday-before", "2026-07-05T23:59:59Z"), done("monday", "2026-07-06T00:00:00Z"),
      done("sunday", "2026-07-12T23:59:59Z"), done("next-monday", "2026-07-13T00:00:00Z"), task("open"),
    ];
    const result = await run("get_weekly_retro");
    expect(result.groups.ungrouped.tasks.map((t: Row) => t.title)).toEqual(["monday", "sunday"]);
    expect(result.total_completed).toBe(2);
  });

  it("writes a LinkedIn draft grouped by first tag, without the private notes", async () => {
    tables.tasks = [done("Ship v1", "2026-07-07T10:00:00Z", { tags: ["#app", "x"] }), done("Fix thing", "2026-07-08T10:00:00Z")];
    tables.task_notes = [{ task_id: "Ship v1", note: "Took 3 tries", created_at: "2026-07-07" }];
    const result = await run("get_weekly_retro", { format: "linkedin" });
    expect(result.linkedin_draft).toBe(
      "This week in the build:\n\n#app\n- Ship v1\n\nGeneral\n- Fix thing\n\n#buildinpublic #founders"
    );
    expect(result.groups["#app"].tasks[0].notes).toEqual(["Took 3 tries"]);
  });
});

describe("get_stuck_list", () => {
  const reasons = async () =>
    Object.fromEntries((await run("get_stuck_list")).stuck_list.map((i: Row) => [i.task.id, [i.days_stale, i.stuck_reason, i.suggested_action]]));

  it("says what to do about each kind of stuck task", async () => {
    const recent = { updated_at: "2026-07-09T22:00:00Z" }; // 23 hours ago
    tables.tasks = [
      task("stale", { status: "in_progress", updated_at: "2026-07-01T21:00:00Z", assigned_to: "@claude" }),
      task("stale-unassigned", { status: "in_progress", updated_at: "2026-07-01T21:00:01Z" }),
      task("fresh", { status: "in_progress", ...recent }),
      task("dependency", { status: "blocked", blocked_by_task_id: "fresh", ...recent }),
      task("reason", { status: "blocked", blocked_reason: "Waiting for API access", ...recent }),
      task("no-reason", { status: "blocked", ...recent }),
      task("late", { due_date: "2026-07-09", ...recent }),
      task("due-today", { due_date: "2026-07-10", ...recent }),
    ];
    const list = await reasons();
    expect(Object.keys(list).sort()).toEqual(["dependency", "late", "no-reason", "reason", "stale", "stale-unassigned"]);
    expect(list.stale).toEqual([9, expect.stringContaining("9 day"), "Check in with @claude or add a progress note"]);
    expect(list["stale-unassigned"]).toEqual([8, expect.any(String), "Assign to someone or add a progress note"]);
    expect(list.dependency[2]).toMatch(/clear the dependency/);
    expect(list.reason).toEqual([0, "Blocked", "Address blocker: Waiting for API access"]);
    expect(list["no-reason"][2]).toMatch(/Add a blocked_reason/);
    expect(list.late[1]).toBe("Overdue by 1 day");
  });

  it("lists a task once when it is stuck for two reasons, and the stalest first", async () => {
    tables.tasks = [
      task("late", { due_date: "2026-07-01", updated_at: "2026-07-08T00:00:00Z" }),
      task("both", { status: "in_progress", due_date: "2026-07-01", updated_at: "2026-06-01T00:00:00Z" }),
    ];
    const result = await run("get_stuck_list");
    expect(result.stuck_list.map((i: Row) => i.task.id)).toEqual(["both", "late"]);
    expect(result.stuck_list[0].stuck_reason).toMatch(/In progress/);
  });

  it("is empty when nothing is stuck", async () => {
    expect((await run("get_stuck_list")).stuck_list).toEqual([]);
  });
});

describe("get_entity_card transactions", () => {
  const tx = (id: string, date: string | null, customer_id: string | null = "acme"): Row =>
    ({ ...base, id, date, customer_id, amount: 1, description: id, archived: false });
  const card = async () => (await run("get_entity_card", { entity_type: "customer", entity_id: "acme" })).linked_transactions.map((t: Row) => t.id);

  it("merges the customer's own and those linked through tasks, newest first, each once", async () => {
    tables.financial_transactions = [
      tx("old", "2026-01-01"), tx("both", "2026-06-01"), tx("via-task", "2026-03-01", null), tx("undated", null), tx("unrelated", "2026-07-01", null),
    ];
    tables.tasks = [task("t")];
    const link = (entity_type: string, entity_id: string): Row => ({ company_id: "ott", task_id: "t", entity_type, entity_id });
    tables.task_links = [link("customer", "acme"), link("transaction", "both"), link("transaction", "via-task")];
    expect(await card()).toEqual(["both", "via-task", "old", "undated"]);
  });

  it("shows the newest five", async () => {
    tables.financial_transactions = [1, 2, 3, 4, 5, 6, 7].map((d) => tx(`d${d}`, `2026-05-0${d}`));
    expect(await card()).toEqual(["d7", "d6", "d5", "d4", "d3"]);
  });

  it("is empty when there are none", async () => {
    expect(await card()).toEqual([]);
  });
});

/** A stored checkpoint. */
const memory = (id: string, created_at: string, fields: Row = {}): Row => ({
  id, company_id: "ott", user_id: "org", scope: "org", project: "app", content: id, created_at, created_by: "vince", metadata: { kind: "checkpoint" }, ...fields,
});

describe("get_project_history", () => {
  beforeEach(() => {
    tables.memories = [
      memory("org-1", "2026-06-15T12:00:00Z"),
      memory("personal", "2026-06-16T09:30:00Z", { user_id: "vince", scope: "personal" }),
      memory("ada", "2026-06-17T12:00:00Z", { created_by: "ada" }),
      memory("ada-personal", "2026-06-18T12:00:00Z", { created_by: "ada", user_id: "ada", scope: "personal" }),
      memory("decision", "2026-06-19T12:00:00Z", { metadata: { kind: "decision" } }),
      memory("other-project", "2026-06-20T12:00:00Z", { project: "x" }),
      memory("other-company", "2026-06-21T12:00:00Z", { company_id: "other" }),
    ];
  });

  it.each([
    [{}, ["personal", "org-1"]],
    [{ author: "anyone" }, ["ada", "personal", "org-1"]],
    [{ author: "anyone", scope: "org" }, ["ada", "org-1"]],
    [{ author: "anyone", scope: "personal" }, ["personal"]],
    [{ kind: "all" }, ["decision", "personal", "org-1"]],
    [{ kind: "decision" }, ["decision"]],
    [{ from_date: "2026-06-16", to_date: "2026-06-16" }, ["personal"]],
    [{ limit: 1 }, ["personal"]],
  ])("with %j", async (params, expected) => {
    expect((await run("get_project_history", { project: "app", ...params })).history.map((m: Row) => m.id)).toEqual(expected);
  });

  it("makes a table row from the first line of each entry", async () => {
    tables.memories = [
      memory("a", "2026-06-15T12:00:00Z", { content: "First | second\nbody" }),
      memory("b", "2026-06-16T12:00:00Z", { content: "x".repeat(200) }),
    ];
    const { markdown } = (await run("get_project_history", { project: "app" })).render.tier_3;
    expect(markdown.split("\n").slice(2)).toEqual([
      `| 2026-06-16 | org | ${"x".repeat(117)}... |`,
      "| 2026-06-15 | org | First \\| second |",
    ]);
  });

  it("says so when there is no history", async () => {
    const text = async (params: Row) => (await run("get_project_history", { project: "none", ...params })).render.tier_3.markdown;
    expect(await text({})).toBe('No checkpoint history found for project "none".');
    expect(await text({ kind: "all" })).toBe('No history found for project "none".');
  });
});

describe("checkpoint", () => {
  beforeEach(() => {
    tables.memories = [
      memory("ada-2", "2026-07-10T20:00:00Z", { created_by: "ada" }),
      memory("ada-1", "2026-07-10T18:00:00Z", { created_by: "ada" }),
      memory("mine", "2026-07-10T14:00:00Z"),
      memory("yesterday", "2026-07-09T14:00:00Z", { metadata: { kind: "checkpoint", handoff_doc: "docs/handoffs/app-session-handoff-2026-07-09-01.md" } }),
    ];
  });

  it("shows the caller's own last checkpoint, or the team's when asked", async () => {
    expect((await run("checkpoint", { project: "app" })).previous_checkpoint.id).toBe("mine");
    expect((await run("checkpoint", { project: "app", author: "anyone" })).previous_checkpoint.id).toBe("ada-2");
    tables.memories = tables.memories.filter((m) => m.created_by === "ada");
    expect((await run("checkpoint", { project: "app" })).previous_checkpoint).toBeNull();
  });

  it("names the next handoff file from the whole team's checkpoints today, in the project's folder", async () => {
    expect((await run("checkpoint", { project: "app" })).handoff_doc_hint).toBe("docs/handoffs/app-session-handoff-2026-07-10-04.md");
    expect((await run("checkpoint", { project: "new" })).handoff_doc_hint).toBe("handoffs/new-session-handoff-2026-07-10-01.md");
  });

  it("uses the caller's day, not UTC's", async () => {
    setNow("2026-07-11T02:00:00Z");
    expect(await run("checkpoint", { project: "app", timezone: "America/New_York" })).toMatchObject({
      today: "2026-07-10", handoff_doc_hint: "docs/handoffs/app-session-handoff-2026-07-10-04.md",
    });
  });

  it("asks for the record to be stored as a new checkpoint", async () => {
    expect((await run("checkpoint", { project: "app", scope: "personal" })).store_with.params)
      .toMatchObject({ project: "app", scope: "personal", kind: "checkpoint", resolution: "confirm" });
    expect((await run("checkpoint")).store_with.params).toMatchObject({ project: "<ask the user>", scope: "org" });
  });
});

describe("get_last_checkpoint", () => {
  const last = (params: Row = {}) => run("get_last_checkpoint", params);

  it("returns the newest one, for one project or all", async () => {
    tables.memories = [memory("app-old", "2026-07-01T00:00:00Z"), memory("x-new", "2026-07-09T00:00:00Z", { project: "x" })];
    expect(await last()).toMatchObject({ found: true, scope: "global", recommended: { id: "x-new", age_days: 1 }, needs_disambiguation: false });
    expect(await last({ project: "app" })).toMatchObject({ scope: "app", recommended: { id: "app-old" } });
    expect(await last({ checkpoint_id: "app-old" })).toMatchObject({ recommended: { id: "app-old" }, needs_disambiguation: false });
    await expect(last({ checkpoint_id: "missing" })).rejects.toThrow(/not found/);
  });

  const nearTie = [memory("a", "2026-07-10T12:00:00Z"), memory("b", "2026-07-09T18:00:00Z", { project: "x" })];
  it.each([
    ["two projects within a day", nearTie, {}, true],
    ["two projects further apart", [nearTie[0], memory("b", "2026-07-08T12:00:00Z", { project: "x" })], {}, false],
    ["one project within a day", [nearTie[0], memory("b", "2026-07-09T18:00:00Z")], {}, false],
    ["a near tie outside the project asked for", nearTie, { project: "app" }, false],
    ["15 days old", [memory("a", "2026-06-25T12:00:00Z")], {}, true],
    ["14 days old", [memory("a", "2026-06-26T12:00:00Z")], {}, false],
  ])("%s: unclear is %#", async (_name, memories, params, unclear) => {
    tables.memories = memories;
    expect((await last(params)).needs_disambiguation).toBe(unclear);
  });

  it("asks which one only when resuming with an unclear choice", async () => {
    tables.memories = nearTie;
    expect((await last({ intent: "resume" })).conflict.options.map((o: Row) => o.key)).toEqual(["a", "b"]);
    expect(await last({ intent: "show" })).toMatchObject({ found: true });
    expect(await last({ intent: "resume", project: "app" })).toMatchObject({ found: true, resume_ready: true });
    tables.memories = [memory("stale", "2026-05-01T00:00:00Z")];
    expect(await last({ intent: "resume" })).toMatchObject({ found: true, needs_disambiguation: true });
  });

  it("offers a teammate's checkpoint without loading it", async () => {
    tables.memories = [memory("hers", "2026-07-09T00:00:00Z", { created_by: "ada" })];
    expect(await last()).toMatchObject({ found: false, recommended: null, team_latest_offer: { id: "hers", created_by: "ada" } });
    expect(await last({ author: "anyone" })).toMatchObject({ found: true, recommended: { id: "hers" } });
    tables.memories = [];
    expect(await last({ author: "anyone" })).toMatchObject({ found: false, team_latest_offer: null });
  });
});

describe("checkpoint — handoff doc hint", () => {
  it("TC-SUR46: builds a slugified path from the project tag", () => {
    expect(handoffDocHint("marching-maestro", "2026-06-17")).toBe(
      "handoffs/marching-maestro-session-handoff-2026-06-17-01.md"
    );
  });

  it("TC-SUR47: normalizes casing and spaces to a clean slug", () => {
    expect(handoffDocHint("Marching Maestro", "2026-06-17")).toBe(
      "handoffs/marching-maestro-session-handoff-2026-06-17-01.md"
    );
  });

  it("TC-SUR48: falls back to 'session' when no project is given", () => {
    expect(handoffDocHint(undefined, "2026-06-17")).toBe(
      "handoffs/session-session-handoff-2026-06-17-01.md"
    );
  });

  it("TC-SUR49: strips leading/trailing separators from messy tags", () => {
    expect(handoffDocHint("__TalkDoc__", "2026-06-17")).toBe(
      "handoffs/talkdoc-session-handoff-2026-06-17-01.md"
    );
  });

  it("TC-SUR49b: zero-pads a later per-day sequence number", () => {
    expect(handoffDocHint("marching-maestro", "2026-06-17", 3)).toBe(
      "handoffs/marching-maestro-session-handoff-2026-06-17-03.md"
    );
  });

  it("TC-SUR49c: clamps a non-positive sequence to 01", () => {
    expect(handoffDocHint("marching-maestro", "2026-06-17", 0)).toBe(
      "handoffs/marching-maestro-session-handoff-2026-06-17-01.md"
    );
  });
  it("TC-SUR49d: an explicit folder overrides the default", () => {
    expect(
      handoffDocHint("social-circle", "2026-07-27", 4, "circle-docs/handoffs")
    ).toBe("circle-docs/handoffs/social-circle-session-handoff-2026-07-27-04.md");
  });

  it("TC-SUR49e: a trailing slash on the folder does not double up", () => {
    expect(handoffDocHint("social-circle", "2026-07-27", 1, "circle-docs/handoffs/")).toBe(
      "circle-docs/handoffs/social-circle-session-handoff-2026-07-27-01.md"
    );
  });

  it("TC-SUR49f: an empty folder falls back to the default rather than a bare path", () => {
    expect(handoffDocHint("social-circle", "2026-07-27", 1, "")).toBe(
      "handoffs/social-circle-session-handoff-2026-07-27-01.md"
    );
  });
});

describe("get_last_checkpoint — handoff doc extraction", () => {
  it("TC-SUR71: structured metadata.handoff_doc takes precedence over the body", () => {
    const r = extractHandoffDoc(
      "## Handoff doc path\nother-session-handoff-2026-07-01-01.md",
      { handoff_doc: "canonical/x-session-handoff-2026-07-20-01.md" }
    );
    expect(r.source).toBe("metadata");
    expect(r.path).toBe("canonical/x-session-handoff-2026-07-20-01.md");
  });

  it("TC-SUR72: markdown-header footer (path on next line) resolves via the filename convention", () => {
    const r = extractHandoffDoc(
      "...body...\n\n## Handoff doc path\nvouch-docs/handoffs/vouch-session-handoff-2026-07-19-01.md",
      null
    );
    expect(r.source).toBe("convention");
    expect(r.path).toBe("vouch-docs/handoffs/vouch-session-handoff-2026-07-19-01.md");
  });

  it("TC-SUR73: inline 'Handoff doc: <path>' footer also resolves via the convention", () => {
    const r = extractHandoffDoc(
      "Handoff doc: founders-os-docs/handoffs/founders-os-session-handoff-2026-07-10-02.md",
      null
    );
    expect(r.source).toBe("convention");
    expect(r.path).toBe("founders-os-docs/handoffs/founders-os-session-handoff-2026-07-10-02.md");
  });

  it("TC-SUR75b: a labelled path wins over a later unlabelled mention", () => {
    // The failure this guards: a checkpoint names its own handoff, then later
    // cites a PREVIOUS session's doc in prose. Last-match-wins returned the
    // previous session's file and silently pointed the next session backwards.
    const body =
      "## Handoff doc path\ncircle-docs/handoffs/social-circle-session-handoff-2026-07-27-03.md\n" +
      "NOTES: supersedes circle-docs/handoffs/social-circle-session-handoff-2026-07-16-03.md";
    const r = extractHandoffDoc(body, null);
    expect(r.source).toBe("convention");
    expect(r.path).toBe("circle-docs/handoffs/social-circle-session-handoff-2026-07-27-03.md");
  });

  it("TC-SUR75c: with several labelled mentions the last labelled one wins", () => {
    const body =
      "Handoff doc: handoffs/x-session-handoff-2026-07-27-01.md\n" +
      "...body...\n" +
      "Handoff doc path: handoffs/x-session-handoff-2026-07-27-02.md";
    expect(extractHandoffDoc(body, null).path).toBe(
      "handoffs/x-session-handoff-2026-07-27-02.md"
    );
  });

  it("TC-SUR75d: with nothing labelled it still falls back to the last match", () => {
    const body =
      "see handoffs/x-session-handoff-2026-07-01-01.md and " +
      "handoffs/x-session-handoff-2026-07-02-01.md";
    const r = extractHandoffDoc(body, null);
    expect(r.source).toBe("convention");
    expect(r.path).toBe("handoffs/x-session-handoff-2026-07-02-01.md");
  });

  it("TC-SUR74: the session-handoff file is picked from among other .md references", () => {
    const body =
      "REPO CHANGES: release/release-notes-v1.4.0.md, proposals/checkpoint-procedure.md\n" +
      "## Handoff doc path\ndocs/marching-maestro-session-handoff-2026-07-14-02.md";
    const r = extractHandoffDoc(body, null);
    expect(r.path).toBe("docs/marching-maestro-session-handoff-2026-07-14-02.md");
    expect(r.path).not.toContain("release-notes");
  });

  it("TC-SUR75: non-standard handoff name falls back to label parse; nothing yields 'none'", () => {
    const parsed = extractHandoffDoc("Full handoff: docs/legacy-wrapup-2026-06-15.md", null);
    expect(parsed.source).toBe("parsed");
    expect(parsed.path).toBe("docs/legacy-wrapup-2026-06-15.md");
    const none = extractHandoffDoc("No handoff written this session.", null);
    expect(none.source).toBe("none");
    expect(none.path).toBeUndefined();
  });
});

describe("checkpoint — handoff folder derivation", () => {
  it("TC-SUR90: learns the folder from structured metadata, prefix included", () => {
    expect(
      deriveHandoffFolder("", {
        handoff_doc: "circle-docs/handoffs/social-circle-session-handoff-2026-07-27-03.md",
      })
    ).toBe("circle-docs/handoffs");
  });

  it("TC-SUR91: learns the folder from a canonical filename in the body", () => {
    expect(
      deriveHandoffFolder(
        "## Handoff doc path\nfounders-os-docs/handoffs/founders-os-session-handoff-2026-07-20-01.md",
        null
      )
    ).toBe("founders-os-docs/handoffs");
  });

  it("TC-SUR92: a drifted checkpoint-style path is NOT taught forward", () => {
    // The 2026-07-27 incident: a hand-rolled checkpoints/<project>-checkpoint-<date>.md.
    // It resolves via the prose parse, which is too weak to set a convention.
    expect(
      deriveHandoffFolder(
        "Handoff doc: checkpoints/social-circle-checkpoint-2026-07-27.md",
        null
      )
    ).toBeNull();
  });

  it("TC-SUR93: a drifted path stored in metadata is rejected too", () => {
    expect(
      deriveHandoffFolder("", {
        handoff_doc: "checkpoints/social-circle-checkpoint-2026-07-27.md",
      })
    ).toBeNull();
  });

  it("TC-SUR94: a checkpoint with no handoff pointer yields no folder", () => {
    expect(deriveHandoffFolder("DONE / SHIPPED: things happened.", null)).toBeNull();
  });

  it("TC-SUR95: a bare filename with no folder yields no folder", () => {
    expect(
      deriveHandoffFolder("", { handoff_doc: "x-session-handoff-2026-07-27-01.md" })
    ).toBeNull();
  });

  it("TC-SUR96: path traversal in the stored pointer is rejected", () => {
    expect(
      deriveHandoffFolder("", {
        handoff_doc: "../../etc/x-session-handoff-2026-07-27-01.md",
      })
    ).toBeNull();
  });
});

describe("checkpoint — next handoff sequence", () => {
  const withPointer = (path: string) => ({ content: "", metadata: { handoff_doc: path } });
  const noPointer = { content: "DONE / SHIPPED: work happened.", metadata: null };

  it("TC-SUR97: takes the next number after the highest -NN written today", () => {
    expect(
      nextHandoffSeq([
        withPointer("circle-docs/handoffs/social-circle-session-handoff-2026-07-27-01.md"),
        withPointer("circle-docs/handoffs/social-circle-session-handoff-2026-07-27-03.md"),
        withPointer("circle-docs/handoffs/social-circle-session-handoff-2026-07-27-02.md"),
      ])
    ).toBe(4);
  });

  it("TC-SUR98: a record with no handoff does not inflate the number", () => {
    // Three checkpoints today but only one handoff file: counting records would
    // say 4 and leave a gap at 02 and 03. The files say the next one is 02.
    expect(
      nextHandoffSeq([
        withPointer("handoffs/x-session-handoff-2026-07-27-01.md"),
        noPointer,
        noPointer,
      ])
    ).toBe(2);
  });

  it("TC-SUR99: a handoff numbered past the record count does not collide", () => {
    // One record, but the file on disk is already -03 (earlier handoffs were
    // written without records). Counting records would return 2 and overwrite.
    expect(nextHandoffSeq([withPointer("handoffs/x-session-handoff-2026-07-27-03.md")])).toBe(4);
  });

  it("TC-SUR100: falls back to the record count when no pointer is readable", () => {
    expect(nextHandoffSeq([noPointer, noPointer])).toBe(3);
  });

  it("TC-SUR101: an empty day starts at 01", () => {
    expect(nextHandoffSeq([])).toBe(1);
  });

  it("TC-SUR102: a drifted filename is ignored rather than parsed for a number", () => {
    // checkpoints/<project>-checkpoint-<date>.md has no -NN and is not canonical.
    expect(
      nextHandoffSeq([{ content: "Handoff doc: checkpoints/x-checkpoint-2026-07-27.md", metadata: null }])
    ).toBe(2);
  });

  it("TC-SUR103: the resulting number feeds a well-formed filename", () => {
    const seq = nextHandoffSeq([
      withPointer("circle-docs/handoffs/social-circle-session-handoff-2026-07-27-03.md"),
    ]);
    const folder = deriveHandoffFolder("", {
      handoff_doc: "circle-docs/handoffs/social-circle-session-handoff-2026-07-27-03.md",
    });
    expect(handoffDocHint("social-circle", "2026-07-27", seq, folder ?? DEFAULT_HANDOFF_FOLDER)).toBe(
      "circle-docs/handoffs/social-circle-session-handoff-2026-07-27-04.md"
    );
  });
});
