// In-memory stand-in for the Supabase client, shared by handler tests.

export type Row = Record<string, any>;
type Filter = (row: Row) => boolean;

/** Supabase returns at most this many rows per request, without an error. */
const MAX_ROWS = 1000;
const NO_ROW = "JSON object requested, multiple (or no) rows returned";

/** Splits a PostgREST filter list on commas outside parentheses. */
function splitTop(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === "(") depth++;
    else if (expr[i] === ")") depth--;
    else if (expr[i] === "," && depth === 0) {
      parts.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

/** Reads a column, or a JSON field written as "metadata->>kind". */
function valueOf(row: Row, column: string): any {
  const [name, field] = column.split("->>");
  return field ? row[name]?.[field] : row[name];
}

/** Evaluates one term of an .or() filter, e.g. "scope.eq.org" or "and(...)". */
function termMatches(row: Row, term: string): boolean {
  if (term.startsWith("and(")) return splitTop(term.slice(4, -1)).every((t) => termMatches(row, t));
  if (term.startsWith("or(")) return splitTop(term.slice(3, -1)).some((t) => termMatches(row, t));
  const [column, op, ...rest] = term.split(".");
  const value = rest.join(".");
  if (op === "eq") return String(row[column]) === value;
  if (op === "neq") return String(row[column]) !== value;
  if (op === "ilike") {
    const pattern = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
    return new RegExp(`^${pattern}$`, "is").test(String(row[column] ?? ""));
  }
  if (op === "is" && value === "null") return row[column] == null;
  throw new Error(`fake db: unsupported filter ${term}`);
}

/** In-memory stand-in for the Supabase query builder. */
class FakeQuery {
  private filters: Filter[] = [];
  private embedFilters: Filter[] = [];
  private embedTasks = false;
  private op: "select" | "insert" | "update" | "delete" | "upsert" | null = null;
  private payload: any = null;
  private head = false;
  private sorts: { column: string; ascending: boolean; nullsFirst: boolean }[] = [];
  private skip = 0;
  private max = Infinity;
  private mode: "many" | "single" | "maybe" = "many";

  constructor(private tables: Record<string, Row[]>, private table: string) {}

  private where(column: string, test: (v: any) => boolean) {
    // Filters on an embedded tasks row apply to that row. Filters on other
    // embedded tables (e.g. "customers.deleted_at") are ignored.
    if (column.startsWith("tasks.")) {
      const field = column.slice("tasks.".length);
      this.embedFilters.push((r) => test(r[field]));
    } else if (column.startsWith("task_links.")) {
      const field = column.slice("task_links.".length);
      this.filters.push((r) => (this.tables.task_links ?? []).some((l) => l.task_id === r.id && test(l[field])));
    } else if (!column.includes(".")) {
      this.filters.push((r) => test(valueOf(r, column)));
    }
    return this;
  }

  select(columns?: string, options?: { head?: boolean }) {
    if (!this.op) this.op = "select";
    if (columns?.includes("tasks(")) this.embedTasks = true;
    if (options?.head) this.head = true;
    return this;
  }
  insert(v: any) { this.op = "insert"; this.payload = v; return this; }
  upsert(v: any) { this.op = "upsert"; this.payload = v; return this; }
  update(v: any) { this.op = "update"; this.payload = v; return this; }
  delete() { this.op = "delete"; return this; }

  eq(c: string, v: any) { return this.where(c, (x) => x === v); }
  neq(c: string, v: any) { return this.where(c, (x) => x !== v); }
  is(c: string, v: any) { return this.where(c, (x) => (v === null ? x == null : x === v)); }
  in(c: string, vs: any[]) { return this.where(c, (x) => vs.includes(x)); }
  lt(c: string, v: any) { return this.where(c, (x) => x != null && x < v); }
  lte(c: string, v: any) { return this.where(c, (x) => x != null && x <= v); }
  gt(c: string, v: any) { return this.where(c, (x) => x != null && x > v); }
  gte(c: string, v: any) { return this.where(c, (x) => x != null && x >= v); }
  not(c: string, op: string, v: any) {
    if (op !== "is" || v !== null) throw new Error("fake db: unsupported not()");
    return this.where(c, (x) => x != null);
  }
  like(c: string, pattern: string) {
    const prefix = pattern.replace(/%$/, "");
    return this.where(c, (x) => typeof x === "string" && x.startsWith(prefix));
  }
  /** Handles only patterns of the form "%text%". */
  ilike(c: string, pattern: string) {
    const text = pattern.replace(/^%|%$/g, "").toLowerCase();
    return this.where(c, (x) => String(x ?? "").toLowerCase().includes(text));
  }
  /** Matches when every word of an "a & b" query is in the column. */
  textSearch(c: string, query: string) {
    return this.where(c, (x) => query.split(" & ").every((w) => String(x ?? "").toLowerCase().includes(w.toLowerCase())));
  }
  contains(c: string, vs: any[]) { return this.where(c, (x) => vs.every((v) => (x ?? []).includes(v))); }
  overlaps(c: string, vs: any[]) { return this.where(c, (x) => vs.some((v) => (x ?? []).includes(v))); }
  or(expr: string, options?: { referencedTable?: string }) {
    const filter: Filter = (r) => splitTop(expr).some((t) => termMatches(r, t));
    if (!options?.referencedTable) this.filters.push(filter);
    else if (options.referencedTable === "tasks") this.embedFilters.push(filter);
    return this;
  }
  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }) {
    // Ordering by an embedded table's column, e.g. "tasks(due_date)", is ignored.
    if (!column.includes("(")) {
      const ascending = options?.ascending ?? true;
      this.sorts.push({ column, ascending, nullsFirst: options?.nullsFirst ?? !ascending });
    }
    return this;
  }
  limit(n: number) { this.max = n; return this; }
  range(from: number, to: number) { this.skip = from; this.max = to - from + 1; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybe"; return this; }

  then(resolve: (v: any) => any, reject?: (e: any) => any) {
    return Promise.resolve(this.run()).then(resolve, reject);
  }

  private compare(a: Row, b: Row): number {
    for (const { column, ascending, nullsFirst } of this.sorts) {
      const x = valueOf(a, column);
      const y = valueOf(b, column);
      if (x === y || (x == null && y == null)) continue;
      if (x == null) return nullsFirst ? -1 : 1;
      if (y == null) return nullsFirst ? 1 : -1;
      return x < y === ascending ? -1 : 1;
    }
    return 0;
  }

  private run() {
    const rows = (this.tables[this.table] ??= []);
    const matches = () => rows.filter((r) => this.filters.every((f) => f(r)));
    let data: Row[];

    if (this.op === "insert" || this.op === "upsert") {
      const items = (Array.isArray(this.payload) ? this.payload : [this.payload]).map(
        (item: Row) => ({ id: `${this.table}-${rows.length + 1}`, ...item })
      );
      rows.push(...items);
      data = items;
    } else if (this.op === "update") {
      data = matches();
      for (const r of data) Object.assign(r, this.payload);
    } else if (this.op === "delete") {
      data = matches();
      this.tables[this.table] = rows.filter((r) => !data.includes(r));
    } else {
      data = matches().sort((a, b) => this.compare(a, b));
    }

    // Attach the linked task as `tasks`, or null when its filters drop it.
    if (this.embedTasks) {
      const taskRows = this.tables.tasks ?? [];
      data = data.map((r) => ({
        ...r,
        tasks: taskRows.find((t) => t.id === r.task_id && this.embedFilters.every((f) => f(t))) ?? null,
      }));
    }

    const count = data.length;
    const max = this.op === "select" ? Math.min(this.max, MAX_ROWS) : this.max;
    data = data.slice(this.skip, this.skip + max).map((r) => ({ ...r }));

    if (this.mode !== "many") {
      if (data.length === 1) return { data: data[0], error: null };
      if (data.length === 0 && this.mode === "maybe") return { data: null, error: null };
      return { data: null, error: { message: NO_ROW } };
    }
    return { data: this.head ? null : data, count, error: null };
  }
}

/** The balance functions from supabase/setup.sql. */
function runRpc(tables: Record<string, Row[]>, name: string, p: Row): { data: any; error: any } {
  const adjust = (accountId: string, by: number) => {
    const account = tables.financial_accounts.find((a) => a.id === accountId);
    if (account) account.balance += by;
  };
  const transactions = (tables.financial_transactions ??= []);
  if (name === "create_financial_transaction") {
    const tx: Row = {
      id: `tx-${transactions.length + 1}`,
      company_id: p.p_company_id,
      date: p.p_date,
      description: p.p_description,
      amount: p.p_amount,
      category_id: p.p_category_id,
      account_id: p.p_account_id,
      transfer_to_account_id: p.p_transfer_to_account_id,
      exclude_from_reports: p.p_exclude_from_reports ?? false,
      customer_id: p.p_customer_id ?? null,
      archived: false,
      deleted_at: null,
    };
    transactions.push(tx);
    adjust(tx.account_id, tx.amount);
    return { data: { ...tx }, error: null };
  }
  if (name === "soft_delete_financial_transaction") {
    const tx = transactions.find((t) => t.id === p.p_transaction_id && !t.deleted_at);
    if (!tx) return { data: null, error: { message: "Transaction not found" } };
    adjust(tx.account_id, -tx.amount);
    tx.deleted_at = new Date().toISOString();
    return { data: { ...tx }, error: null };
  }
  if (name === "create_financial_transfer") {
    const leg = (description: string, amount: number, from: string, to: string) =>
      runRpc(tables, "create_financial_transaction", {
        ...p,
        p_description: description,
        p_amount: amount,
        p_account_id: from,
        p_transfer_to_account_id: to,
      })!.data;
    return {
      data: {
        outflow: leg(p.p_out_description, -p.p_amount, p.p_from_account_id, p.p_to_account_id),
        inflow: leg(p.p_in_description, p.p_amount, p.p_to_account_id, p.p_from_account_id),
      },
      error: null,
    };
  }
  if (name === "restore_financial_transactions") {
    const found = p.p_transaction_ids.map((id: string) =>
      transactions.find((t) => t.id === id && t.company_id === p.p_company_id && t.deleted_at)
    );
    if (found.includes(undefined)) return { data: null, error: { message: "Transaction is not in the trash" } };
    for (const tx of found) {
      Object.assign(tx, { deleted_at: null, archived: false });
      adjust(tx.account_id, tx.amount);
    }
    return { data: found.map((t: Row) => ({ ...t })), error: null };
  }
  throw new Error(`fake db: unsupported rpc ${name}`);
}

export function fakeDb(tables: Record<string, Row[]>) {
  return {
    from: (table: string) => new FakeQuery(tables, table),
    rpc: async (name: string, params: Row): Promise<{ data: any; error: any }> => runRpc(tables, name, params),
  };
}
