// Starting data and helpers shared by the tests that run real tools.
import { fakeDb, type Row } from "./fake-db.js";

export const base = { company_id: "ott", deleted_at: null };
export const OLD = "2026-01-01T00:00:00Z";

/** One company ("ott"), its owner ("vince") and one customer ("acme"). */
export function seedTables(): Record<string, Row[]> {
  return {
    company_members: [{ id: "m1", company_id: "ott", user_id: "vince", is_owner: true, financial_access: "write" }],
    customers: [{ ...base, id: "acme", organization_name: "Acme", customer_type: "client", customer_phase: "customer", tags: [] }],
    tasks: [], task_links: [], task_notes: [], contacts: [], interactions: [], projects: [], tag_registry: [],
    financial_transactions: [], financial_accounts: [], financial_categories: [], audit_log: [], memories: [],
    playbooks: [], playbook_steps: [], playbook_runs: [], feeds: [],
  };
}

export function makeCtx(tables: Record<string, Row[]>, userId = "vince"): any {
  const db = fakeDb(tables);
  return { db, admin: db, companyId: "ott", userId, identityMode: "env", isSoloMode: false };
}

export const task = (id: string, fields: Row = {}): Row => ({
  ...base, id, title: id, status: "todo", priority: "medium", scope: "org", created_by: "vince",
  assigned_to: null, due_date: null, tags: [], archived_at: null, updated_at: OLD, blocked_by_task_id: null, ...fields,
});

/** Makes every query on one table fail, or only the given operation. */
export function failOn(ctx: any, table: string, op?: "update" | "insert", error: Row = { message: "timeout" }) {
  const from = ctx.db.from;
  ctx.db.from = (name: string) => {
    const query: any = from(name);
    if (name !== table) return query;
    const fail = () => { query.then = (ok: any) => Promise.resolve({ data: null, count: null, error }).then(ok); };
    if (!op) fail();
    else query[op] = () => { fail(); return query; };
    return query;
  };
}
