// ============================================================
// Tests for restoring and deleting linked records, member and
// financial access, and the parents new records attach to.
// ============================================================
import { describe, it, expect, beforeEach } from "vitest";
import { restoreTools } from "../tools/restore.js";
import { customerTools } from "../tools/crm/customers.js";
import { contactTools } from "../tools/crm/contacts.js";
import { interactionTools } from "../tools/crm/interactions.js";
import { memberTools } from "../tools/members/index.js";
import { financialTools } from "../tools/financial/index.js";
import { financialManagementTools } from "../tools/financial/management.js";
import { surfaceTools } from "../tools/surfaces/index.js";
import { tagTools } from "../tools/tags/index.js";
import { getFinancialAccess, isOwner } from "../tools/financial/access.js";
import { fakeDb, type Row } from "./helpers/fake-db.js";

const EARLIER = new Date(Date.now() - 86_400_000).toISOString();
const base = { company_id: "ott", deleted_at: null };

let tables: Record<string, Row[]>;
let db: ReturnType<typeof fakeDb>;

const as = (userId: string): any => ({
  db, admin: db, companyId: "ott", userId, identityMode: "env", isSoloMode: false,
});
const find = (table: string, id: string) => tables[table].find((r) => r.id === id)!;
const balances = () => tables.financial_accounts.slice(0, 2).map((a) => a.balance);
const inTrash = () => tables.financial_transactions.filter((t) => t.deleted_at).map((t) => t.id);

beforeEach(() => {
  tables = {
    company_members: [
      { id: "m1", company_id: "ott", user_id: "vince", is_owner: true, financial_access: "write" },
      { id: "m2", company_id: "ott", user_id: "sam", is_owner: false, financial_access: "none" },
      { id: "m3", company_id: "ott", user_id: "rita", is_owner: false, financial_access: "read" },
    ],
    customers: [
      { ...base, id: "acme", organization_name: "Acme" },
      { ...base, id: "gone", organization_name: "Gone", deleted_at: EARLIER },
      { ...base, id: "other", organization_name: "Other", company_id: "else" },
    ],
    contacts: [
      { ...base, id: "ann", customer_id: "acme", first_name: "Ann", is_active: true },
      { ...base, id: "old", customer_id: "acme", first_name: "Old", is_active: true, deleted_at: EARLIER },
      { ...base, id: "orphan", customer_id: "gone", first_name: "Orphan", is_active: true, deleted_at: EARLIER },
    ],
    interactions: [{ ...base, id: "call", customer_id: "acme", subject: "Call" }],
    financial_accounts: [
      { ...base, id: "A", name: "Checking", balance: 0 },
      { ...base, id: "B", name: "Savings", balance: 0 },
      { ...base, id: "closed", name: "Closed", balance: 0, deleted_at: EARLIER },
      { ...base, id: "theirs", name: "Theirs", balance: 0, company_id: "else" },
    ],
    financial_categories: [
      { ...base, id: "sales", name: "Sales", type: "income" },
      { ...base, id: "dropped", name: "Dropped", type: "income", deleted_at: EARLIER },
    ],
    financial_transactions: [],
    tag_registry: [{ ...base, id: "their-tag", name: "vip", slug: "vip", company_id: "else" }],
    task_links: [],
    audit_log: [],
  };
  db = fakeDb(tables);
});

describe("restoring a customer", () => {
  const remove = () => customerTools.remove_customer.handler(as("vince"), { customer_id: "acme", resolution: "confirm" });

  it.each([
    ["restore_item", { entity_type: "customer", entity_id: "acme" }],
    ["restore_items", { items: [{ entity_type: "customer", entity_id: "acme" }] }],
  ])("%s brings back what was deleted with it, not earlier deletions", async (tool, params) => {
    await remove();
    const result: any = await restoreTools[tool].handler(as("vince"), params);
    expect(result.success).toBe(true);
    expect(find("customers", "acme").deleted_at).toBeNull();
    expect(find("contacts", "ann").deleted_at).toBeNull();
    expect(find("interactions", "call").deleted_at).toBeNull();
    expect(find("contacts", "old").deleted_at).toBe(EARLIER);
  });

  it("counts children restored with their customer in a batch", async () => {
    await remove();
    const result: any = await restoreTools.restore_items.handler(as("vince"), {
      items: [
        { entity_type: "contact", entity_id: "ann" },
        { entity_type: "customer", entity_id: "acme" },
      ],
    });
    expect(result).toMatchObject({ restored_count: 2, skipped_count: 0 });
  });

  it("does not restore a contact while its customer is in the trash", async () => {
    const result: any = await restoreTools.restore_item.handler(as("vince"), { entity_type: "contact", entity_id: "orphan" });
    expect(result).toMatchObject({ success: false, message: expect.stringMatching(/Restore the customer first/) });
    expect(find("contacts", "orphan").deleted_at).toBe(EARLIER);
  });
});

describe("member access", () => {
  it("gives a removed member no access", async () => {
    await memberTools.remove_member.handler(as("vince"), { target_user_id: "sam" });
    expect(await getFinancialAccess(as("sam"))).toBe("none");
    expect(await isOwner(as("sam"))).toBe(false);
    const report: any = await financialManagementTools.get_financial_access.handler(as("vince"), { target_user_id: "sam" });
    expect(report).toEqual({ user_id: "sam", financial_access: "none", is_owner: false });
  });

  it("treats a user with no row as owner until the company has one", async () => {
    tables.company_members = [];
    expect(await getFinancialAccess(as("vince"))).toBe("write");
    expect(await isOwner(as("vince"))).toBe(true);
  });

  it.each([
    ["add_member", () => memberTools.add_member.handler(as("vince"), { user_id: "new" })],
    ["remove_member", () => memberTools.remove_member.handler(as("vince"), { target_user_id: "sam" })],
    ["set_member_owner", () => memberTools.set_member_owner.handler(as("vince"), { target_user_id: "sam", is_owner: true })],
    ["set_financial_access", () => financialManagementTools.set_financial_access.handler(as("vince"), { target_user_id: "sam", level: "read" })],
  ])("%s records an owner who had no row", async (_name, call) => {
    tables.company_members = tables.company_members.filter((m) => m.user_id === "sam");
    await call();
    expect(tables.company_members.find((m) => m.user_id === "vince")).toMatchObject({ is_owner: true, financial_access: "write" });
    expect(await isOwner(as("vince"))).toBe(true);
  });

  it("does not grant access when the lookup fails", async () => {
    const failing = { from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "timeout" } }) }) }) }) }) };
    await expect(isOwner({ ...as("sam"), db: failing })).rejects.toThrow(/timeout/);
  });
});

describe("transfers", () => {
  const transfer = (amount: number, description: string) =>
    financialTools.transfer_between_accounts.handler(as("vince"), {
      date: "2026-12-01", description, amount, from_account_id: "A", to_account_id: "B", category_id: "sales",
    });
  const remove = (transaction_id: string) =>
    financialTools.remove_transaction.handler(as("vince"), { transaction_id, resolution: "confirm" });

  it.each([
    [[100, "rent"], [500, "payroll"]],
    [[500, "rent"], [500, "payroll"]],
  ] as [number, string][][])("deletes the matching side among same-day transfers (%s, %s)", async (first, second) => {
    await transfer(...first);
    await transfer(...second);
    await remove("tx-3");
    expect(inTrash()).toEqual(["tx-3", "tx-4"]);
    expect(balances()).toEqual([-first[0], first[0]]);
  });

  it.each(["tx-1", "tx-2"])("restores both sides from %s", async (id) => {
    await transfer(500, "payroll");
    await remove("tx-1");
    expect(balances()).toEqual([0, 0]);
    await restoreTools.restore_item.handler(as("vince"), { entity_type: "financial_transaction", entity_id: id });
    expect(inTrash()).toEqual([]);
    expect(balances()).toEqual([-500, 500]);
  });

  it("restores both sides once in a batch", async () => {
    await transfer(500, "payroll");
    await remove("tx-1");
    const result: any = await restoreTools.restore_items.handler(as("vince"), { entity_type: "financial_transaction" });
    expect(result).toMatchObject({ restored_count: 2, skipped_count: 0 });
    expect(balances()).toEqual([-500, 500]);
  });

  it.each([1, 2])("leaves everything in the trash when balance update %i fails", async (failOn) => {
    await transfer(500, "payroll");
    await remove("tx-1");
    const rpc = db.rpc;
    let calls = 0;
    db.rpc = async (name, params) =>
      name === "restore_financial_transaction_balance" && ++calls === failOn
        ? { data: null, error: { message: "timeout" } }
        : rpc(name, params);
    await expect(
      restoreTools.restore_item.handler(as("vince"), { entity_type: "financial_transaction", entity_id: "tx-1" })
    ).rejects.toThrow(/timeout/);
    expect(inTrash()).toEqual(["tx-1", "tx-2"]);
    expect(balances()).toEqual([0, 0]);
  });
});

describe("financial access", () => {
  const trashed = { entity_type: "financial_transaction", entity_id: "t1" } as const;

  beforeEach(() => {
    tables.financial_transactions = [
      { ...base, id: "t1", account_id: "A", category_id: "sales", customer_id: "acme", description: "Payroll", amount: 9000, archived: false, transfer_to_account_id: null, deleted_at: EARLIER },
      { ...base, id: "t2", account_id: "A", category_id: "sales", customer_id: "acme", description: "Retainer", amount: 50, archived: false, transfer_to_account_id: null },
    ];
  });

  it("hides trashed financial items without read access", async () => {
    const all: any = await restoreTools.list_deleted.handler(as("sam"), {});
    expect(all.items.map((i: Row) => i.label)).not.toContain("Payroll");
    expect(all.financial_items_hidden).toBe(true);
    expect(await restoreTools.list_deleted.handler(as("sam"), { entity_type: "financial_transaction" })).toMatchObject({ error: "permission_denied" });
    const readable: any = await restoreTools.list_deleted.handler(as("rita"), {});
    expect(readable.items.map((i: Row) => i.label)).toContain("Payroll");
  });

  it.each([
    ["restore_item", trashed],
    ["purge_item", { ...trashed, resolution: "confirm" }],
    ["restore_items", { items: [trashed] }],
    ["purge_items", { items: [trashed], resolution: "confirm" }],
  ])("%s needs write access", async (tool, params) => {
    for (const user of ["sam", "rita"]) {
      expect(await restoreTools[tool].handler(as(user), params)).toMatchObject({ error: "permission_denied" });
    }
    expect(find("financial_transactions", "t1").deleted_at).toBe(EARLIER);
    expect(balances()).toEqual([0, 0]);
  });

  it.each(["restore_items", "purge_items"])("%s with all skips financial items without write access", async (tool) => {
    const result: any = await restoreTools[tool].handler(as("rita"), { all: true, resolution: "confirm" });
    expect(result.success).toBe(true);
    expect(find("financial_transactions", "t1").deleted_at).toBe(EARLIER);
  });

  it("leaves transactions off a customer card without read access", async () => {
    const card = (user: string): Promise<any> =>
      surfaceTools.get_entity_card.handler(as(user), { entity_type: "customer", entity_id: "acme" });
    expect(await card("sam")).toMatchObject({ linked_transactions: [], linked_transactions_hidden: "no financial access" });
    expect((await card("rita")).linked_transactions).toHaveLength(1);
  });
});

describe("parents of new records", () => {
  it.each(["gone", "other"])("rejects contacts and interactions on customer %s", async (customer_id) => {
    await expect(contactTools.add_contact.handler(as("vince"), { customer_id, first_name: "A", last_name: "B" })).rejects.toThrow(/Customer not found/);
    await expect(interactionTools.log_interaction.handler(as("vince"), { customer_id, interaction_type: "note" })).rejects.toThrow(/Customer not found/);
  });

  it("rejects an interaction with a trashed contact", async () => {
    await expect(
      interactionTools.log_interaction.handler(as("vince"), { customer_id: "acme", contact_id: "old", interaction_type: "note" })
    ).rejects.toThrow(/Contact not found/);
  });

  it.each(["closed", "theirs"])("rejects transactions and transfers on account %s", async (account) => {
    const date = "2026-12-01";
    await expect(
      financialTools.add_transaction.handler(as("vince"), { date, description: "x", amount: 5, category_id: "sales", account_id: account })
    ).rejects.toThrow(/Account not found/);
    for (const [from_account_id, to_account_id] of [["A", account], [account, "A"]]) {
      await expect(
        financialTools.transfer_between_accounts.handler(as("vince"), { date, description: "x", amount: 5, category_id: "sales", from_account_id, to_account_id })
      ).rejects.toThrow(/account not found/);
    }
    expect(tables.financial_transactions).toHaveLength(0);
  });

  it("rejects a transfer with a trashed category", async () => {
    await expect(
      financialTools.transfer_between_accounts.handler(as("vince"), { date: "2026-12-01", description: "x", amount: 5, category_id: "dropped", from_account_id: "A", to_account_id: "B" })
    ).rejects.toThrow(/Category not found/);
  });
});

describe("tags", () => {
  it("does not find another company's tag", async () => {
    await expect(tagTools.rename_tag.handler(as("vince"), { tag_id: "their-tag", new_name: "x" })).rejects.toThrow(/Tag not found/);
    await expect(tagTools.remove_tag.handler(as("vince"), { tag_id: "their-tag" })).rejects.toThrow(/Tag not found/);
  });
});
