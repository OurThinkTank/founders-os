// ============================================================
// Tests for the financial tools, run against an in-memory database
// ============================================================
import { describe, it, expect, beforeEach } from "vitest";
import type { Row } from "./helpers/fake-db.js";
import { base, makeCtx, seedTables } from "./helpers/setup.js";
import { financialTools, rollupByCustomer } from "../tools/financial/index.js";

let tables: Record<string, Row[]>;
let ctx: any;
const run = (name: string, params: Row = {}): Promise<any> => financialTools[name].handler(ctx, params);
const setAccess = (level: "none" | "read" | "write") => {
  Object.assign(tables.company_members[0], { is_owner: false, financial_access: level });
};

beforeEach(() => {
  tables = seedTables();
  tables.customers.push({ ...base, id: "theirs", company_id: "other", organization_name: "Theirs" });
  tables.financial_accounts = [
    { ...base, id: "bank", name: "Bank", balance: 1000, archived: false, tags: ["main"] },
    { ...base, id: "card", name: "Card", balance: 200, archived: false, tags: [] },
    { ...base, id: "old", name: "Old", balance: 5000, archived: true, tags: [] },
    { ...base, id: "theirs", company_id: "other", name: "Theirs", balance: 9000, archived: false, tags: [] },
  ];
  tables.financial_categories = [
    { ...base, id: "sales", name: "Sales", type: "income", archived: false, tags: [] },
    { ...base, id: "rent", name: "Rent", type: "expense", archived: false, tags: ["fixed"] },
    { ...base, id: "ads", name: "Ads", type: "expense", archived: true, tags: [] },
  ];
  ctx = makeCtx(tables);
});

describe("add_transaction", () => {
  const add = (category_id: string, amount: number, fields: Row = {}) =>
    run("add_transaction", { date: "2026-03-01", description: "T", amount, category_id, account_id: "bank", ...fields });

  it("adds income to the balance and takes expenses off", async () => {
    expect((await add("sales", 100)).amount).toBe(100);
    expect((await add("rent", 99.5)).amount).toBe(-99.5);
    expect(tables.financial_accounts[0].balance).toBe(1000.5);
  });

  it("takes the sign from the category, whatever sign the amount has", async () => {
    expect((await add("sales", -250)).amount).toBe(250);
    expect((await add("rent", -250)).amount).toBe(-250);
  });

  it("accepts only positive amounts and full dates as input", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const valid = { date: "2026-03-01", description: "T", amount: 5, category_id: id, account_id: id };
    const ok = (fields: Row) => financialTools.add_transaction.parameters.safeParse({ ...valid, ...fields }).success;
    expect(ok({})).toBe(true);
    expect(ok({ amount: -5 })).toBe(false);
    expect(ok({ amount: 0 })).toBe(false);
    expect(ok({ date: "03/01/2026" })).toBe(false);
  });

  it("records the customer and tags, and passes on tag advice", async () => {
    tables.tag_registry = [{ ...base, id: "t", name: "marketing", slug: "marketing" }];
    const result = await add("sales", 100, { customer_id: "acme", tags: ["marketin", "bug"] });
    expect(tables.financial_transactions[0]).toMatchObject({ customer_id: "acme", tags: ["marketin", "bug"] });
    expect(result.tag_warnings).toMatchObject([{ code: "typo", tag: "marketin" }]);
    expect(result.tags_auto_registered).toEqual(["bug"]);
  });

  it("refuses another company's customer or account", async () => {
    await expect(add("sales", 100, { customer_id: "theirs" })).rejects.toThrow(/Customer not found/);
    await expect(add("sales", 100, { account_id: "theirs" })).rejects.toThrow(/Account not found/);
    expect(tables.financial_transactions).toEqual([]);
  });
});

describe("transfer_between_accounts", () => {
  it("moves the amount out of one account and into the other", async () => {
    const { outflow, inflow } = await run("transfer_between_accounts", {
      date: "2026-03-01", description: "Pay card", amount: 500, from_account_id: "bank", to_account_id: "card", category_id: "rent",
    });
    expect([outflow.amount, inflow.amount]).toEqual([-500, 500]);
    expect(tables.financial_accounts.slice(0, 2).map((a) => a.balance)).toEqual([500, 700]);
  });
});

describe("list_transactions", () => {
  beforeEach(() => {
    const tx = (id: string, date: string, fields: Row = {}): Row =>
      ({ ...base, id, date, description: id, amount: 10, account_id: "bank", category_id: "sales", customer_id: null, archived: false, tags: [], ...fields });
    tables.financial_transactions = [
      tx("feb", "2026-02-28"), tx("mar-1", "2026-03-01", { customer_id: "acme" }), tx("mar-31", "2026-03-31", { account_id: "card", tags: ["a", "b"] }),
      tx("apr", "2026-04-01", { category_id: "rent", tags: ["a"] }),
      tx("archived", "2026-03-05", { archived: true }), tx("trashed", "2026-03-05", { deleted_at: "2026-03-06" }),
      tx("theirs", "2026-03-05", { company_id: "other" }),
    ];
  });
  const ids = async (params: Row) => (await run("list_transactions", params)).transactions.map((t: Row) => t.id);

  it("lists live transactions, newest first", async () => {
    expect(await ids({})).toEqual(["apr", "mar-31", "mar-1", "feb"]);
  });

  it.each([
    [{ from_date: "2026-03-01", to_date: "2026-03-31" }, ["mar-31", "mar-1"]],
    [{ account_id: "card" }, ["mar-31"]],
    [{ category_id: "rent" }, ["apr"]],
    [{ customer_id: "acme" }, ["mar-1"]],
    [{ tags: ["a", "b"] }, ["mar-31"]],
    [{ tags: ["a", "b"], tag_match: "any" }, ["apr", "mar-31"]],
  ])("filters by %j", async (params, expected) => {
    expect(await ids(params)).toEqual(expected);
  });

  it("says how many there are when the list is cut short", async () => {
    expect(await run("list_transactions", { limit: 1 })).toMatchObject({ count: 1, total_count: 4 });
  });
});

describe("set_transaction_customer", () => {
  beforeEach(() => {
    tables.financial_transactions = [
      { ...base, id: "shared", company_id: "other", customer_id: "theirs", amount: 1 },
      { ...base, id: "mine", customer_id: null, amount: 1 },
      { ...base, id: "shared", customer_id: null, amount: 1 },
    ];
  });

  it("sets and clears the customer", async () => {
    await run("set_transaction_customer", { transaction_id: "mine", customer_id: "acme" });
    expect(tables.financial_transactions[1].customer_id).toBe("acme");
    await run("set_transaction_customer", { transaction_id: "mine", customer_id: null });
    expect(tables.financial_transactions[1].customer_id).toBeNull();
  });

  it("changes only its own company's rows", async () => {
    await run("set_transaction_customer", { transaction_id: "shared", customer_id: "acme" });
    expect(tables.financial_transactions.map((t) => t.customer_id)).toEqual(["theirs", null, "acme"]);
  });

  it("refuses another company's customer", async () => {
    await expect(run("set_transaction_customer", { transaction_id: "mine", customer_id: "theirs" })).rejects.toThrow(/Customer not found/);
    expect(tables.financial_transactions[1].customer_id).toBeNull();
  });
});

describe("accounts and categories", () => {
  it("add_account starts at the given balance, or 0", async () => {
    await run("add_account", { name: "Savings", initial_balance: 750 });
    await run("add_account", { name: "Cash" });
    expect(tables.financial_accounts.slice(-2)).toMatchObject([
      { company_id: "ott", name: "Savings", balance: 750, initial_balance: 750 }, { name: "Cash", balance: 0, initial_balance: 0 },
    ]);
  });

  it("add_category stores the type", async () => {
    await run("add_category", { name: "Travel", type: "expense", tags: ["bug"] });
    expect(tables.financial_categories.at(-1)).toMatchObject({ company_id: "ott", name: "Travel", type: "expense", tags: ["bug"] });
  });

  it("list_accounts hides archived accounts and other companies'", async () => {
    const names = async (params = {}) => (await run("list_accounts", params)).map((a: Row) => a.name);
    expect(await names()).toEqual(["Bank", "Card"]);
    expect(await names({ include_archived: true })).toEqual(["Bank", "Card", "Old"]);
    expect(await names({ tag: "main" })).toEqual(["Bank"]);
  });

  it("list_categories filters by type", async () => {
    const names = async (params = {}) => (await run("list_categories", params)).map((c: Row) => c.name);
    expect(await names()).toEqual(["Rent", "Sales"]);
    expect(await names({ type: "expense", include_archived: true })).toEqual(["Ads", "Rent"]);
  });
});

describe("reports", () => {
  const month = (m: string, category_type: string, total: number | string, fields: Row = {}): Row =>
    ({ company_id: "ott", month: m, category: category_type, category_type, total, ...fields });

  it("get_financial_summary adds up open accounts and this year", async () => {
    const year = new Date().getUTCFullYear();
    tables.financial_pl_summary = [
      month(`${year}-01-01`, "income", "10000"), month(`${year}-02-01`, "expense", "-3000"), month(`${year}-02-01`, "expense", -500),
      month(`${year - 1}-12-01`, "income", 77), month(`${year}-01-01`, "income", 88, { company_id: "other" }),
    ];
    expect(await run("get_financial_summary")).toMatchObject({ total_assets: 1200, ytd_income: 10000, ytd_expenses: 3500, ytd_net: 6500 });
  });

  it("get_pl_report shows expenses as positive amounts and takes them off the net", async () => {
    tables.financial_pl_summary = [
      month("2026-03-01", "income", "1500"), month("2026-03-01", "expense", "-300"), month("2026-04-01", "income", 9),
    ];
    const march = { from_date: "2026-03-01", to_date: "2026-03-31" };
    expect(await run("get_pl_report", march)).toMatchObject({ total_income: 1500, total_expenses: 300, net: 1200 });
    tables.financial_pl_summary = [];
    expect(await run("get_pl_report", march)).toMatchObject({ total_income: 0, total_expenses: 0, net: 0 });
    await expect(run("get_pl_report", { ...march, customer_id: "theirs" })).rejects.toThrow(/Customer not found/);
    tables.customers[0].deleted_at = "2026-01-01";
    await expect(run("get_pl_report", { ...march, customer_id: "acme" })).rejects.toThrow(/Customer not found/);
  });
});

describe("financial access", () => {
  const reads = ["list_transactions", "list_categories", "list_accounts", "get_pl_report", "get_financial_summary"];
  const writes = ["add_transaction", "set_transaction_customer", "add_category", "add_account", "transfer_between_accounts"];

  it.each([...reads, ...writes])("%s refuses a member without access", async (name) => {
    setAccess("none");
    expect(await run(name)).toMatchObject({ error: "permission_denied" });
  });

  it.each(writes)("%s refuses a member who can only read", async (name) => {
    setAccess("read");
    expect(await run(name)).toMatchObject({ error: "permission_denied" });
  });
});

// Verifies bucketing, sign handling, and that the rollup totals reconcile to
// the top-level totals.
describe("rollupByCustomer — by-customer P&L reducer", () => {
  it("TC-F13: rows with the same customer_id sum into one entry", () => {
    const out = rollupByCustomer([
      { customer_id: "cust-1", customer_name: "Acme", category_type: "income", total: 1000 },
      { customer_id: "cust-1", customer_name: "Acme", category_type: "income", total: 500 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].customer_name).toBe("Acme");
    expect(out[0].total_income).toBe(1500);
    expect(out[0].total_expenses).toBe(0);
    expect(out[0].net).toBe(1500);
  });

  it("TC-F14: expense totals are summed as absolute values", () => {
    // View stores expenses as negative numbers; the reducer must flip the sign
    // when aggregating so the by_customer total_expenses field is a positive
    // amount, matching the top-level total_expenses convention.
    const out = rollupByCustomer([
      { customer_id: "cust-1", customer_name: "Acme", category_type: "expense", total: -200 },
      { customer_id: "cust-1", customer_name: "Acme", category_type: "expense", total: -50 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].total_expenses).toBe(250);
    expect(out[0].net).toBe(-250);
  });

  it("TC-F15: null customer_id rows bucket into a single 'Unattributed' entry", () => {
    const out = rollupByCustomer([
      { customer_id: null, customer_name: null, category_type: "income", total: 100 },
      { customer_id: null, customer_name: null, category_type: "expense", total: -40 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].customer_id).toBe(null);
    expect(out[0].customer_name).toBe("Unattributed");
    expect(out[0].total_income).toBe(100);
    expect(out[0].total_expenses).toBe(40);
    expect(out[0].net).toBe(60);
  });

  it("TC-F16: Unattributed always sorts last regardless of size", () => {
    const out = rollupByCustomer([
      { customer_id: null, customer_name: null, category_type: "income", total: 9999 },
      { customer_id: "cust-1", customer_name: "Acme", category_type: "income", total: 100 },
      { customer_id: "cust-2", customer_name: "Volta", category_type: "income", total: 50 },
    ]);
    expect(out.map((r) => r.customer_name)).toEqual(["Acme", "Volta", "Unattributed"]);
  });

  it("TC-F17: non-unattributed entries sort by total_income descending", () => {
    const out = rollupByCustomer([
      { customer_id: "cust-3", customer_name: "Northstar", category_type: "income", total: 200 },
      { customer_id: "cust-1", customer_name: "Acme", category_type: "income", total: 800 },
      { customer_id: "cust-2", customer_name: "Volta", category_type: "income", total: 400 },
    ]);
    expect(out.map((r) => r.customer_name)).toEqual(["Acme", "Volta", "Northstar"]);
  });

  it("TC-F18: rollup totals reconcile to top-level totals (invariant)", () => {
    const rows: Parameters<typeof rollupByCustomer>[0] = [
      { customer_id: "cust-1", customer_name: "Acme", category_type: "income", total: 1000 },
      { customer_id: "cust-2", customer_name: "Volta", category_type: "income", total: 500 },
      { customer_id: null, customer_name: null, category_type: "income", total: 300 },
      { customer_id: "cust-1", customer_name: "Acme", category_type: "expense", total: -100 },
      { customer_id: null, customer_name: null, category_type: "expense", total: -50 },
    ];
    const out = rollupByCustomer(rows);
    const rollupIncome = out.reduce((s, r) => s + r.total_income, 0);
    const rollupExpenses = out.reduce((s, r) => s + r.total_expenses, 0);
    const topIncome = rows.filter((r) => r.category_type === "income")
      .reduce((s, r) => s + Number(r.total), 0);
    const topExpenses = rows.filter((r) => r.category_type === "expense")
      .reduce((s, r) => s + Math.abs(Number(r.total)), 0);
    expect(rollupIncome).toBe(topIncome);
    expect(rollupExpenses).toBe(topExpenses);
  });

  it("TC-F19: deleted customer (null customer_name on a non-null id) keeps the id and labels gracefully", () => {
    // Soft-deleted customer where the LEFT JOIN turned organization_name into
    // null. customer_id is still present, so the row should NOT bucket as
    // Unattributed - it should keep its id and surface a graceful label.
    const out = rollupByCustomer([
      { customer_id: "cust-1", customer_name: null, category_type: "income", total: 250 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].customer_id).toBe("cust-1");
    expect(out[0].customer_name).toBe("(deleted customer)");
    expect(out[0].total_income).toBe(250);
  });

  it("TC-F20: empty input returns empty array", () => {
    expect(rollupByCustomer([])).toEqual([]);
  });
});
