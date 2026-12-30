// ============================================================
// Tests for which records memory and CRM writes may touch, and
// for the tool names get_session_start hands to the agent.
// ============================================================
import { describe, it, expect, beforeEach, vi } from "vitest";
import * as core from "../index.js";
import { memoryTools } from "../tools/memory/index.js";
import { customerTools } from "../tools/crm/customers.js";
import { contactTools } from "../tools/crm/contacts.js";
import { surfaceTools } from "../tools/surfaces/index.js";
import { fakeDb, type Row } from "./helpers/fake-db.js";

vi.mock("../tools/memory/embed.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/memory/embed.js")>();
  return { ...actual, embed: async () => [0.1, 0.2, 0.3] };
});

const TRASHED = "2026-01-01T00:00:00Z";

let tables: Record<string, Row[]>;
let ctx: any;

function memory(id: string, fields: Row): Row {
  return {
    id,
    user_id: "org",
    scope: "org",
    created_by: "vince",
    company_id: "ott",
    project: null,
    content: id,
    created_at: "2026-01-01T00:00:00Z",
    ...fields,
  };
}

beforeEach(() => {
  tables = {
    memories: [
      memory("mine", {}),
      memory("teammate", { created_by: "doug" }),
      memory("personal", { user_id: "vince", scope: "personal" }),
      memory("other-company", { company_id: "acme" }),
      memory("other-company-personal", { company_id: "acme", user_id: "vince", scope: "personal" }),
    ],
    customers: [
      { id: "live", company_id: "ott", organization_name: "Live", deleted_at: null },
      { id: "trashed", company_id: "ott", organization_name: "Trashed", deleted_at: TRASHED },
    ],
    contacts: [
      { id: "live", company_id: "ott", customer_id: "live", first_name: "Live", is_primary: true, deleted_at: null },
      { id: "trashed", company_id: "ott", customer_id: "live", first_name: "Trashed", is_primary: false, deleted_at: TRASHED },
    ],
    audit_log: [],
  };
  const db = fakeDb(tables);
  ctx = { db, admin: db, companyId: "ott", userId: "vince", identityMode: "env", isSoloMode: false };
});

const memoryIds = () => tables.memories.map((m) => m.id);

describe("memory_forget", () => {
  it("deletes and audits an org memory the caller created", async () => {
    const result = await memoryTools.memory_forget.handler(ctx, { memory_id: "mine", resolution: "confirm" });
    expect(result).toEqual({ deleted: true, memory_id: "mine" });
    expect(memoryIds()).not.toContain("mine");
    expect(tables.audit_log).toHaveLength(1);
  });

  it("deletes the caller's personal memory", async () => {
    await memoryTools.memory_forget.handler(ctx, { memory_id: "personal" });
    expect(memoryIds()).not.toContain("personal");
  });

  it.each([undefined, "confirm" as const])(
    "rejects a teammate's org memory without auditing (resolution: %s)",
    async (resolution) => {
      await expect(
        memoryTools.memory_forget.handler(ctx, { memory_id: "teammate", resolution })
      ).rejects.toThrow(/created by another user/);
      expect(memoryIds()).toContain("teammate");
      expect(tables.audit_log).toHaveLength(0);
    }
  );

  it.each(["other-company", "other-company-personal"])("does not find %s", async (memory_id) => {
    await expect(
      memoryTools.memory_forget.handler(ctx, { memory_id, resolution: "confirm" })
    ).rejects.toThrow(/Memory not found/);
    expect(memoryIds()).toContain(memory_id);
  });
});

describe("memory_update", () => {
  it("updates a memory in the caller's company", async () => {
    await memoryTools.memory_update.handler(ctx, { memory_id: "mine", content: "new", resolution: "confirm" });
    expect(tables.memories.find((m) => m.id === "mine")?.content).toBe("new");
  });

  it.each(["other-company", "other-company-personal"])("does not find %s", async (memory_id) => {
    await expect(
      memoryTools.memory_update.handler(ctx, { memory_id, content: "new", resolution: "confirm" })
    ).rejects.toThrow(/Memory not found/);
    expect(tables.memories.find((m) => m.id === memory_id)?.content).toBe(memory_id);
  });
});

describe("editing records in the trash", () => {
  it("update_customer edits a live customer and rejects a trashed one", async () => {
    await customerTools.update_customer.handler(ctx, { customer_id: "live", organization_name: "New" });
    await expect(
      customerTools.update_customer.handler(ctx, { customer_id: "trashed", organization_name: "New" })
    ).rejects.toThrow(/Failed to update customer/);
    expect(tables.customers.map((c) => c.organization_name)).toEqual(["New", "Trashed"]);
  });

  it("update_contact edits a live contact and rejects a trashed one", async () => {
    await contactTools.update_contact.handler(ctx, { contact_id: "live", first_name: "New" });
    await expect(
      contactTools.update_contact.handler(ctx, { contact_id: "trashed", first_name: "New", is_primary: true })
    ).rejects.toThrow(/Failed to update contact/);
    expect(tables.contacts.map((c) => c.first_name)).toEqual(["New", "Trashed"]);
    expect(tables.contacts[0].is_primary).toBe(true);
  });
});

describe("get_session_start", () => {
  it("only names tools that exist", async () => {
    const toolNames = new Set(
      Object.values(core)
        .filter((v): v is Record<string, any> => typeof v === "object" && v !== null)
        .flatMap((map) => Object.keys(map).filter((name) => typeof map[name]?.handler === "function"))
    );
    const result: any = await surfaceTools.get_session_start.handler(
      { ...ctx, db: undefined },
      { client_capabilities: "markdown" }
    );
    expect(result.call_these_tools.length).toBeGreaterThan(0);
    expect(result.call_these_tools.filter((name: string) => !toolNames.has(name))).toEqual([]);
  });
});
