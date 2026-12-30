// ============================================================
// Tests that tools do what their descriptions and options say
// ============================================================
import { describe, it, expect, beforeEach, vi } from "vitest";
import { AUDIT_DOMAINS } from "../tools/audit.js";
import { bookmarkTools } from "../tools/rss/bookmarks.js";
import { contactTools } from "../tools/crm/contacts.js";
import { customerTools } from "../tools/crm/customers.js";
import { financialTools } from "../tools/financial/index.js";
import { financialManagementTools } from "../tools/financial/management.js";
import { memberTools } from "../tools/members/index.js";
import { memoryTools } from "../tools/memory/index.js";
import { playbookTools } from "../tools/playbooks/index.js";
import { surfaceTools } from "../tools/surfaces/index.js";
import { taskTools } from "../tools/tasks/index.js";
import { fakeDb, type Row } from "./helpers/fake-db.js";

vi.mock("../tools/memory/embed.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/memory/embed.js")>();
  return { ...actual, embed: async () => [0.1, 0.2, 0.3] };
});

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const NEWER = "11111111-1111-4111-8111-111111111111";
const OLDER = "22222222-2222-4222-8222-222222222222";
const PRIVATE = "33333333-3333-4333-8333-333333333333";

let tables: Record<string, Row[]>;
let db: any;

const as = (userId: string): any => ({
  db, admin: db, companyId: "ott", userId, identityMode: "env", isSoloMode: false,
});

const checkpointRow = (id: string, project: string, owner: string, age: number): Row => ({
  id, project, company_id: "ott", user_id: owner, created_by: owner, scope: "personal",
  content: `Checkpoint for ${project}`, created_at: daysAgo(age),
  metadata: { kind: "checkpoint" }, "metadata->>kind": "checkpoint",
});

beforeEach(() => {
  tables = {
    company_members: [
      { id: "m1", company_id: "ott", user_id: "vince", is_owner: true, financial_access: "write" },
      { id: "m2", company_id: "ott", user_id: "sam", is_owner: false, financial_access: "none" },
    ],
    financial_accounts: [
      { id: "A", company_id: "ott", name: "Checking", balance: 0, deleted_at: null },
    ],
    financial_transactions: [],
    memories: [
      checkpointRow(NEWER, "alpha", "vince", 20),
      checkpointRow(OLDER, "beta", "vince", 40),
      checkpointRow(PRIVATE, "gamma", "sam", 1),
    ],
    feed_bookmarks: [{ id: "b1", company_id: "ott", user_id: "vince" }],
    audit_log: [],
  };
  db = fakeDb(tables);
});

describe("audit log domains", () => {
  it("the financial filter finds a deleted account", async () => {
    await financialTools.remove_account.handler(as("vince"), { account_id: "A", resolution: "confirm" });
    const logged = tables.audit_log.map((r) => r.action);
    expect(logged).toEqual(["delete_financial_account"]);
    expect(AUDIT_DOMAINS.financial).toContain(logged[0]);
  });

  it("every domain can be passed to get_audit_log", () => {
    const schema = financialManagementTools.get_audit_log.parameters;
    for (const domain of Object.keys(AUDIT_DOMAINS)) {
      expect(schema.safeParse({ domain }).success, domain).toBe(true);
    }
  });

  it("every removable type lists all of its trash actions", () => {
    const all = Object.values(AUDIT_DOMAINS).flat();
    for (const type of [
      "financial_transaction", "financial_account", "financial_category",
      "customer", "contact", "interaction", "tag",
      "playbook", "playbook_step", "task", "project",
    ]) {
      for (const verb of ["delete", "restore", "purge"]) expect(all).toContain(`${verb}_${type}`);
    }
  });
});

describe("get_last_checkpoint", () => {
  const tool = surfaceTools.get_last_checkpoint;
  const run = (params: any): Promise<any> => tool.handler(as("vince"), tool.parameters.parse(params));

  it("resuming with a picked option returns that checkpoint", async () => {
    const asked = await run({ intent: "resume" });
    const option = asked.conflict.options.find((o: any) => o.value.checkpoint_id === OLDER);
    expect(option).toBeDefined();

    const picked = await run(option.value);
    expect(picked.conflict).toBeUndefined();
    expect(JSON.stringify(picked)).toContain("Checkpoint for beta");
  });

  it("does not return another person's personal checkpoint", async () => {
    await expect(run({ checkpoint_id: PRIVATE })).rejects.toThrow("Checkpoint not found");
  });
});

describe("set_member_owner", () => {
  const set = (target_user_id: string, is_owner: boolean): Promise<any> =>
    memberTools.set_member_owner.handler(as("vince"), { target_user_id, is_owner });

  it.each([true, false])("refuses an unknown user id (is_owner: %s)", async (isOwner) => {
    expect((await set("typo", isOwner)).error).toBe("member_not_found");
    expect(tables.company_members).toHaveLength(2);
    expect(tables.audit_log).toHaveLength(0);
  });

  it("promotes and demotes an existing member", async () => {
    expect((await set("sam", true)).success).toBe(true);
    expect(tables.company_members[1]).toMatchObject({ is_owner: true, financial_access: "write" });
    expect((await set("sam", false)).success).toBe(true);
    expect(tables.company_members[1].is_owner).toBe(false);
    expect(tables.company_members).toHaveLength(2);
  });
});

describe("related memory options", () => {
  const store = async (scope: "org" | "personal", creator: string): Promise<any> => {
    tables.memories.push({
      id: OLDER.replace(/2/g, "4"), company_id: "ott", created_by: creator, scope,
      user_id: scope === "org" ? "org" : creator, content: "Old text", project: null,
    });
    db.rpc = async () => ({ data: [{ ...tables.memories.at(-1), score: 0.9 }], error: null });
    return memoryTools.memory_store.handler(as("vince"), { content: "New text", scope });
  };
  const updateOption = (result: any) =>
    result.conflict.options.find((o: any) => o.key === "update_existing");

  it.each(["org", "personal"] as const)("updating the existing %s memory works", async (scope) => {
    const { tool, ...params } = updateOption(await store(scope, "vince")).value;
    expect(tool).toBe("memory_update");
    await memoryTools[tool].handler(as("vince"), memoryTools[tool].parameters.parse(params));
    expect(tables.memories.at(-1)!.content).toBe("New text");
  });

  it("does not offer to update a team memory someone else created", async () => {
    expect(updateOption(await store("org", "sam"))).toBeUndefined();
  });

  it("memory_update refuses a non-creator before asking to confirm", async () => {
    await store("org", "sam");
    await expect(
      memoryTools.memory_update.handler(as("vince"), {
        memory_id: tables.memories.at(-1)!.id, content: "New text",
      })
    ).rejects.toThrow("created by another user");
  });
});

describe("remove_bookmark", () => {
  const remove = (bookmark_id: string) =>
    bookmarkTools.remove_bookmark.handler(as("vince"), { bookmark_id });

  it("fails when nothing matched, and removes a real bookmark", async () => {
    await expect(remove("missing")).rejects.toThrow("Bookmark not found");
    await remove("b1");
    expect(tables.feed_bookmarks).toHaveLength(0);
  });
});

describe("parameter descriptions", () => {
  it.each([
    ["update_customer", customerTools],
    ["update_contact", contactTools],
    ["update_task", taskTools],
    ["update_playbook_step", playbookTools],
  ])("%s describes every parameter", (name, tools) => {
    const shape = (tools[name].parameters as any).shape;
    const missing = Object.keys(shape).filter((key) => !shape[key].description);
    expect(missing).toEqual([]);
  });
});
