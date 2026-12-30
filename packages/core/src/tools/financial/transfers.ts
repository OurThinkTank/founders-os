// ============================================================
// Founders OS - Transfer Pair Lookup
// ============================================================
// transfer_between_accounts writes two transactions that point at
// each other's accounts, with opposite amounts and matching
// descriptions. There is no shared id, so the pair is matched on
// those fields.
// ============================================================

import type { ToolContext } from "../../types/context.js";

export const TRANSFER_OUT = "Transfer out: ";
export const TRANSFER_IN = "Transfer in: ";

export interface TransferLeg {
  id: string;
  date: string;
  description: string;
  amount: number | string;
  account_id: string;
  transfer_to_account_id: string | null;
}

function pairedDescription(description: string): string {
  if (description.startsWith(TRANSFER_OUT)) return TRANSFER_IN + description.slice(TRANSFER_OUT.length);
  if (description.startsWith(TRANSFER_IN)) return TRANSFER_OUT + description.slice(TRANSFER_IN.length);
  return description;
}

/**
 * Finds the other leg of a transfer among live or trashed transactions.
 * Returns null for a transaction that is not a transfer or has no match.
 * Identical transfers on the same day are interchangeable.
 */
export async function findTransferPair(
  ctx: Pick<ToolContext, "db" | "companyId">,
  leg: TransferLeg,
  state: "live" | "trashed"
): Promise<(TransferLeg & Record<string, unknown>) | null> {
  if (!leg.transfer_to_account_id) return null;
  const query = ctx.db
    .from("financial_transactions")
    .select("*")
    .eq("company_id", ctx.companyId)
    .eq("account_id", leg.transfer_to_account_id)
    .eq("transfer_to_account_id", leg.account_id)
    .eq("date", leg.date)
    .eq("amount", -Number(leg.amount))
    .eq("description", pairedDescription(leg.description))
    .neq("id", leg.id);
  const { data, error } = await (state === "live"
    ? query.is("deleted_at", null)
    : query.not("deleted_at", "is", null)
  ).limit(1);
  if (error) throw new Error(`Failed to find the other side of the transfer: ${error.message}`);
  return data?.[0] ?? null;
}
