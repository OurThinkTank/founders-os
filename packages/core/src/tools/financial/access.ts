// ============================================================
// Founders OS — Financial Access Control Helpers
// ============================================================
// Shared utilities used by all financial tools and the
// financial management tools (set/get access, audit log).
//
// Access levels (financial_access_level enum):
//   none  — no financial tool access
//   read  — read-only tools (list, get, report)
//   write — full access; implicitly includes read
//
// Solo / env-var fallback:
//   When ctx.isSoloMode is true (single-user self-hosted install
//   where no real identity has been configured), or when the
//   caller has no company_members row and the company has no owner
//   yet, access falls back to 'write' so single-user installs are
//   unaffected. Once an owner exists, no row means no access.
//
// ToolContext migration status (2026-05-28):
//   These helpers are fully contextual. Every public function
//   takes ToolContext as its first argument. The lint test
//   tool-context-lint.test.ts enforces no env-reading in this
//   file (see HELPER_FILES list).
// ============================================================

import type { ToolContext } from "../../types/context.js";
import { DEFAULT_USER_ID } from "../../utils/identity.js";

// Re-export from the shared audit module for backward compatibility.
// Tools that were already importing writeAuditLog from this file continue to work.
export { writeAuditLog, type AuditEntry } from "../audit.js";

export type FinancialAccessLevel = "none" | "read" | "write";

// ── Member lookup ────────────────────────────────────────────

interface MemberRecord {
  id: string;
  user_id: string;
  is_owner: boolean;
  financial_access: FinancialAccessLevel;
}

async function getMemberRecord(
  ctx: ToolContext,
  userId: string
): Promise<MemberRecord | null> {
  const { data, error } = await ctx.db
    .from("company_members")
    .select("id, user_id, is_owner, financial_access")
    .eq("user_id", userId)
    .eq("company_id", ctx.companyId)
    .maybeSingle();

  if (error) throw new Error(`Failed to check member access: ${error.message}`);
  return data as MemberRecord | null;
}

async function hasOwner(ctx: ToolContext): Promise<boolean> {
  const { count, error } = await ctx.db
    .from("company_members")
    .select("id", { count: "exact", head: true })
    .eq("company_id", ctx.companyId)
    .eq("is_owner", true);
  if (error) throw new Error(`Failed to check company owners: ${error.message}`);
  return (count ?? 0) > 0;
}

// ── Public helpers ────────────────────────────────────────────

/**
 * Returns a user's owner status and financial access. A user with no member
 * row has full access only while the company has no owner on record.
 */
export async function getMemberAccess(
  ctx: ToolContext,
  userId: string
): Promise<Pick<MemberRecord, "is_owner" | "financial_access">> {
  const member = await getMemberRecord(ctx, userId);
  if (member) return member;
  return (await hasOwner(ctx))
    ? { is_owner: false, financial_access: "none" }
    : { is_owner: true, financial_access: "write" };
}

/**
 * Explains why a user with no member record has no access, and how to get it.
 * Returns null when the user has a record or the company has no owner yet.
 */
export async function missingMemberNote(ctx: ToolContext): Promise<string | null> {
  if (ctx.isSoloMode || (await getMemberRecord(ctx, ctx.userId))) return null;
  const { data, error } = await ctx.db
    .from("company_members")
    .select("user_id")
    .eq("company_id", ctx.companyId)
    .eq("is_owner", true);
  if (error) throw new Error(`Failed to look up company owners: ${error.message}`);
  if (!data?.length) return null;
  const owners = data.map((m: { user_id: string }) => m.user_id).join(", ");
  return (
    `'${ctx.userId}' has no member record in this company, so it has no access. Owners on record: ${owners}. ` +
    "An owner can add you with add_member, then use set_financial_access or set_member_owner. " +
    "If you set up this company and no owner can help, see 'Members' in the Founders OS README for how to add yourself in Supabase."
  );
}

/** Returns the calling user's financial access level. */
export async function getFinancialAccess(
  ctx: ToolContext
): Promise<FinancialAccessLevel> {
  if (ctx.isSoloMode) return "write";
  return (await getMemberAccess(ctx, ctx.userId)).financial_access;
}

/** Returns true if the calling user is an owner of their company. */
export async function isOwner(ctx: ToolContext): Promise<boolean> {
  if (ctx.isSoloMode) return true;
  return (await getMemberAccess(ctx, ctx.userId)).is_owner;
}

/**
 * Records the calling owner in company_members if they have no row yet. Call
 * it after an isOwner() check and before changing members, so the company
 * always has an owner on record. Skipped in solo mode. With a company id but
 * no user id set, it throws: the sample user name must not become the owner.
 */
export async function ensureOwnerRecorded(ctx: ToolContext): Promise<void> {
  if (ctx.isSoloMode || (await getMemberRecord(ctx, ctx.userId))) return;
  if (ctx.userId === DEFAULT_USER_ID) {
    throw new Error(
      `Set FOUNDERS_OS_USER_ID to your own user id and restart the server before managing members. ` +
      `"${DEFAULT_USER_ID}" is the sample user name, and it would be recorded as the company's owner. Nothing was changed.`
    );
  }
  const { error } = await ctx.db.from("company_members").insert({
    company_id: ctx.companyId,
    user_id: ctx.userId,
    is_owner: true,
    financial_access: "write",
  });
  if (error) throw new Error(`Failed to record the company owner: ${error.message}`);
}

/**
 * Returns true if the target user is the last remaining owner.
 * Used to prevent owners from revoking their own write access when
 * they are the sole owner (would lock the company out of financial tools).
 */
export async function isLastOwner(
  ctx: ToolContext,
  targetUserId: string
): Promise<boolean> {
  const { count } = await ctx.db
    .from("company_members")
    .select("id", { count: "exact", head: true })
    .eq("company_id", ctx.companyId)
    .eq("is_owner", true);
  return (count ?? 0) <= 1 && targetUserId === ctx.userId;
}

/**
 * Standardised permission error returned when access is denied.
 * Not a conflict — no retry path. The AI should relay this message.
 */
export function financialPermissionError(required: "read" | "write") {
  return {
    error: "permission_denied",
    message:
      required === "write"
        ? "You don't have permission to modify financial data. Ask an owner to grant you 'write' financial access. get_financial_access explains why."
        : "You don't have permission to view financial data. Ask an owner to grant you 'read' or 'write' financial access. get_financial_access explains why.",
    required_access: required,
  };
}

/**
 * Standardised error returned when a non-owner calls a management tool.
 */
export function ownerPermissionError() {
  return {
    error: "permission_denied",
    message: "Only company owners can manage members and financial access. get_financial_access shows your own access.",
    required_role: "owner",
  };
}
