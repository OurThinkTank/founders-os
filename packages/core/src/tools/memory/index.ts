// ============================================================
// Founders OS — Memory Tools
// ============================================================
// 5 tools: memory_store, memory_recall, memory_forget,
//          memory_update, memory_summarize_and_store
//
// User identity: FOUNDERS_OS_USER_ID env var (defaults to the
// sample placeholder "foundersuser1" when unset; see utils/identity.ts).
// Memory scope:
//   org      — visible to all team members (user_id stored as 'org')
//   personal — visible only to the caller (user_id stored as FOUNDERS_OS_USER_ID)
// ============================================================

import { endOfDateFilter } from "../dates.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { embed } from "./embed.js";
import { registerToolMap, type ToolMap } from "../register.js";
import { conflict } from "../conflict.js";
import { writeAuditLog } from "../audit.js";
import type { ToolContext } from "../../types/context.js";
import { ADDITIVE, DESTRUCTIVE, EDIT, READ_ONLY } from "../annotations.js";

// Tenant scoping: every read, write, and the match_memories RPC scope
// by company_id (ctx.companyId) as the outer tenant boundary, on top
// of the user_id/scope (org sentinel vs caller) dimension. Added
// 2026-05-30 (migration 037, Phase 0d / N1). The RPC's company_id_filter
// arg is additive and defaults to NULL server-side, so a rolling deploy
// where old code still calls without it keeps working.

// ── Related-memory detection ─────────────────────────────────
// Before inserting, check if a semantically similar memory
// already exists in the same scope+project. Returns a conflict
// response if a match scores above the threshold, giving the
// user the option to update the existing memory instead of
// creating a near-duplicate.

const DEDUP_THRESHOLD = 0.75;

interface DedupMatch {
  id: string;
  content: string;
  score: number;
  created_at: string;
}

async function checkForDuplicate(
  supabase: SupabaseClient,
  embedding: number[],
  userId: string,
  companyId: string,
  scope: "org" | "personal",
  project: string | null,
  newContent: string,
  kind?: string
): Promise<ReturnType<typeof conflict> | null> {
  const scopeFilter = scope === "org" ? "org" : "personal";

  const { data, error } = await supabase.rpc("match_memories", {
    query_embedding: embedding,
    user_id_filter: userId,
    company_id_filter: companyId,
    scope_filter: scopeFilter,
    project_filter: project,
    match_count: 1,
  });

  if (error || !data || data.length === 0) return null;

  const top = data[0] as DedupMatch;
  if (top.score < DEDUP_THRESHOLD) return null;

  const preview = top.content.length > 300
    ? top.content.slice(0, 300) + "..."
    : top.content;

  const newPreview = newContent.length > 300
    ? newContent.slice(0, 300) + "..."
    : newContent;

  // Only the creator can update an org memory, so offer it only to them.
  // A checkpoint is a new timeline entry: an update would keep the old
  // date and handoff document.
  let canUpdate = scope === "personal" && kind !== "checkpoint";
  if (!canUpdate && kind !== "checkpoint") {
    const { data: existing } = await supabase
      .from("memories")
      .select("created_by")
      .eq("id", top.id)
      .eq("company_id", companyId)
      .maybeSingle();
    canUpdate = existing?.created_by === userId;
  }

  return conflict(
    "ambiguous_input",
    `I found a related memory (${Math.round(top.score * 100)}% similar). ` +
    (canUpdate ? `Want to update it, store both, or skip?` : `Want to store both, or skip?`),
    [
      ...(canUpdate
        ? [
            {
              key: "update_existing",
              label: "Update the existing memory with this new version (call memory_update)",
              value: { tool: "memory_update", memory_id: top.id, content: newContent, resolution: "confirm" },
            },
          ]
        : []),
      {
        key: "store_anyway",
        label: "Store as a separate memory (keep both)",
        value: { resolution: "confirm" },
      },
      {
        key: "skip",
        label: "Skip - the existing memory is sufficient",
        value: { resolution: "cancel" },
      },
    ],
    {
      existing_memory_id: top.id,
      existing_memory_preview: preview,
      new_memory_preview: newPreview,
      similarity_score: top.score,
    }
  );
}

// A checkpoint is only useful to a later session if it carries a resolvable
// pointer to its handoff doc: get_last_checkpoint returns it as a structured
// field, and the checkpoint tool reads the folder off it to keep the next
// session in the right place. Nothing else in the system notices when that
// pointer is missing or malformed, so the drift stays invisible until someone
// trips over it (see the 2026-07-27 ritual-drift incident). Say it here, at
// the one moment it is cheap to fix.
type CheckpointWarning = { code: string; message: string; severity: "warning" };

export function checkpointWarnings(
  kind: string | undefined,
  handoff_doc: string | undefined,
  tool: "memory_store" | "memory_summarize_and_store",
): CheckpointWarning[] {
  if (kind !== "checkpoint") return [];
  const warnings: CheckpointWarning[] = [];

  if (tool === "memory_store") {
    warnings.push({
      code: "checkpoint_wrong_store_tool",
      message:
        "Checkpoints should be stored with memory_summarize_and_store, not memory_store - " +
        "the checkpoint tool's store_with block names it explicitly. memory_store still works, " +
        "but it is a signal the checkpoint procedure was reconstructed rather than followed.",
      severity: "warning",
    });
  }

  if (!handoff_doc) {
    warnings.push({
      code: "checkpoint_missing_handoff_doc",
      message:
        "Checkpoint stored without a handoff_doc pointer. get_last_checkpoint will fall back to " +
        "parsing the path out of the prose, and the next checkpoint cannot learn which folder this " +
        "project keeps handoff docs in. Pass handoff_doc set to the final handoff path.",
      severity: "warning",
    });
  } else if (!handoff_doc.includes("session-handoff")) {
    warnings.push({
      code: "checkpoint_handoff_doc_non_canonical",
      message:
        `handoff_doc '${handoff_doc}' does not match the <project>-session-handoff-YYYY-MM-DD-NN.md ` +
        "convention, so it will not be recognised by filename and will not teach the handoff folder " +
        "forward. Rename it or pass the canonical path.",
      severity: "warning",
    });
  }

  return warnings;
}

export const memoryTools: ToolMap = {
  memory_store: {
    title: "Memory Store",
    annotations: ADDITIVE,
    description:
      "Store a specific memory entry. Use scope='org' for team-wide visibility, " +
      "'personal' for caller only. Call this whenever you learn something worth " +
      "remembering across sessions.",
    parameters: z.object({
      content: z.string().max(20000, "Memory content exceeds 20,000 characters. Split into multiple memories or summarize before storing.").describe("The information to remember (max 20,000 characters)."),
      scope: z
        .enum(["org", "personal"])
        .describe("'org' for team-wide visibility, 'personal' for caller only."),
      project: z
        .string()
        .optional()
        .describe("Optional project tag (e.g. 'founders-os', 'client-acme')."),
      source_tool: z
        .string()
        .optional()
        .describe("Optional label for the originating tool or surface."),
      kind: z
        .string()
        .optional()
        .describe(
          "Optional classifier stored in metadata.kind (e.g. 'checkpoint', 'decision', 'fact'). " +
          "Used by get_project_history to build a typed timeline."
        ),
      handoff_doc: z
        .string()
        .optional()
        .describe(
          "Optional path to a session handoff doc, stored in metadata.handoff_doc " +
          "(e.g. 'handoffs/<project>-session-handoff-YYYY-MM-DD-NN.md'). Pass it with a checkpoint " +
          "so get_last_checkpoint returns the pointer without parsing it out of the body."
        ),
      resolution: z
        .enum(["confirm", "cancel"])
        .optional()
        .describe("Conflict resolution after a near-duplicate is found: 'confirm' stores anyway, 'cancel' skips."),
      force: z
        .boolean()
        .optional()
        .describe("Deprecated: use `resolution: \"confirm\"`. Set true to skip near-duplicate detection."),
    }),
    handler: async (ctx: ToolContext, { content, scope, project, source_tool, kind, handoff_doc, force, resolution }: {
      content: string;
      scope: "org" | "personal";
      project?: string;
      source_tool?: string;
      kind?: string;
      handoff_doc?: string;
      force?: boolean;
      resolution?: "confirm" | "cancel";
    }) => {
      if (resolution === "cancel") {
        return { success: false, message: "Skipped. No memory was stored." };
      }
      const skipDedup = force === true || resolution === "confirm";
      const callerUserId = ctx.userId;
      const userId = scope === "org" ? "org" : callerUserId;
      const embedding = await embed(ctx, content);

      // Check for near-duplicate before inserting
      if (!skipDedup) {
        const dupConflict = await checkForDuplicate(
          ctx.db, embedding, callerUserId, ctx.companyId, scope, project ?? null, content, kind
        );
        if (dupConflict) return dupConflict;
      }

      // metadata carries optional classifiers: kind (typed timeline) and
      // handoff_doc (structured pointer to the session handoff file, so readers
      // like get_last_checkpoint never parse it out of the prose).
      const metadata: Record<string, unknown> = {};
      if (kind) metadata.kind = kind;
      if (handoff_doc) metadata.handoff_doc = handoff_doc;

      const { data, error } = await ctx.db
        .from("memories")
        .insert({
          user_id: userId,
          company_id: ctx.companyId,
          created_by: callerUserId,
          scope,
          project: project ?? null,
          content,
          embedding: JSON.stringify(embedding),
          source_tool: source_tool ?? null,
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        })
        .select("id, user_id, scope, project, content, created_at")
        .single();

      if (error) throw new Error(`Failed to store memory: ${error.message}`);

      // Only audit org-scoped memories — team-visible knowledge changes are worth tracking
      if (scope === "org") {
        const memData = data as { id?: string } | null;
        await writeAuditLog(ctx, {
          action: "memory_store",
          entity_type: "memory",
          entity_id: memData?.id ?? "unknown",
          after_state: {
            scope,
            project: project ?? null,
            content_excerpt: content.length > 200 ? content.slice(0, 200) + "..." : content,
          },
        });
      }

      const warnings = checkpointWarnings(kind, handoff_doc, "memory_store");
      return warnings.length > 0 ? { ...(data as object), warnings } : data;
    },
  },

  memory_recall: {
    title: "Memory Recall",
    annotations: READ_ONLY,
    description:
      "Semantically search stored memories and return the most relevant results. " +
      "Call at the start of any project session to load prior context.",
    parameters: z.object({
      query: z.string().describe("Natural language description of what to recall."),
      scope: z
        .enum(["org", "personal", "both"])
        .optional()
        .describe(
          "Scope to search: 'personal' for your own memories, 'org' for shared team memories, " +
          "'both' (or omit) for all accessible memories."
        ),
      project: z.string().optional().describe("Optional project filter."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max results to return (default 10)."),
      min_score: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe(
          "Minimum similarity score (0-1) to include in results (default 0.35). " +
          "Increase to filter noise, decrease to cast a wider net."
        ),
      source_tool: z
        .string()
        .optional()
        .describe(
          "Filter by originating tool (e.g. 'complete_task', 'memory_summarize_and_store', 'cowork'). " +
          "Only memories created by this tool are returned."
        ),
      from_date: z
        .string()
        .optional()
        .describe("ISO 8601 timestamp. Only return memories created on or after this date (e.g. '2026-04-01T00:00:00Z')."),
      to_date: z
        .string()
        .optional()
        .describe("ISO 8601 timestamp. Only return memories created on or before this date (e.g. '2026-05-01T00:00:00Z')."),
      created_after: z
        .string()
        .optional()
        .describe("Deprecated: use `from_date`."),
      created_before: z
        .string()
        .optional()
        .describe("Deprecated: use `to_date`."),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Number of results to skip for pagination (default 0). " +
          "Use with limit to page through results: page 1 = offset 0, page 2 = offset 10, etc."
        ),
    }),
    handler: async (ctx: ToolContext, { query, scope, project, limit = 10, min_score = 0.35, source_tool, from_date, to_date, created_after, created_before, offset = 0 }: {
      query: string;
      scope?: "org" | "personal" | "both";
      project?: string;
      limit?: number;
      min_score?: number;
      source_tool?: string;
      from_date?: string;
      to_date?: string;
      created_after?: string;
      created_before?: string;
      offset?: number;
    }) => {
      const queryEmbedding = await embed(ctx, query);
      const before = to_date ?? created_before;

      const { data, error } = await ctx.db.rpc("match_memories", {
        query_embedding: queryEmbedding,
        user_id_filter: ctx.userId,
        company_id_filter: ctx.companyId,
        scope_filter: scope === "both" ? null : (scope ?? null),
        project_filter: project ?? null,
        match_count: limit,
        min_score,
        source_tool_filter: source_tool ?? null,
        created_after_filter: from_date ?? created_after ?? null,
        created_before_filter: before ? endOfDateFilter(before) : null,
        offset_param: offset,
      });

      if (error) throw new Error(`Failed to recall memories: ${error.message}`);
      return {
        memories: data ?? [],
        count: Array.isArray(data) ? data.length : 0,
        guidance:
          "If any of these memories conflicts with what you now observe, do not " +
          "blindly trust it or silently overwrite it. Investigate the cause; if " +
          "you can determine it, correct the memory (via memory_update) and tell " +
          "the user, and ask only when you cannot track down why it changed. When " +
          "updating, pass change_reason so the reason is preserved, not just the " +
          "new value.",
      };
    },
  },

  memory_forget: {
    title: "Memory Forget",
    annotations: DESTRUCTIVE,
    description:
      "Permanently delete a specific memory entry by its ID. It cannot be restored. " +
      "Personal memories are deleted at once. For org-scoped memories, which only their " +
      "creator can delete, a `conflict` response is returned with a preview so the user can " +
      "confirm; retry with resolution='confirm'.",
    parameters: z.object({
      memory_id: z.guid().describe("The UUID of the memory to delete."),
      resolution: z
        .enum(["confirm", "cancel"])
        .optional()
        .describe("Conflict resolution: 'confirm' deletes, 'cancel' aborts."),
      confirm: z
        .boolean()
        .optional()
        .describe("Deprecated: use `resolution: \"confirm\"`. Set true to delete immediately."),
    }),
    handler: async (ctx: ToolContext, { memory_id, confirm, resolution }: { memory_id: string; confirm?: boolean; resolution?: "confirm" | "cancel" }) => {
      if (resolution === "cancel") {
        return { deleted: false, message: "Cancelled. The memory was not deleted." };
      }
      const confirmed = confirm === true || resolution === "confirm";
      const userId = ctx.userId;

      // Fetch the memory first — needed for audit log and conflict preview
      const { data: mem, error: fetchErr } = await ctx.db
        .from("memories")
        .select("id, user_id, scope, project, content, created_by, created_at")
        .eq("id", memory_id)
        .eq("company_id", ctx.companyId)
        .or(`user_id.eq.${userId},user_id.eq.org`)
        .single();

      if (fetchErr) throw new Error(`Memory not found: ${fetchErr.message}`);

      // Org memories can only be deleted by their creator
      if (mem.scope === "org" && mem.created_by !== userId) {
        throw new Error(
          `Cannot delete org memory created by another user. ` +
          `Memory was created by '${mem.created_by ?? "unknown"}', you are '${userId}'.`
        );
      }

      if (confirmed) {
        const { error } = await ctx.db
          .from("memories")
          .delete()
          .eq("id", memory_id)
          .eq("company_id", ctx.companyId)
          .or(`user_id.eq.${userId},and(user_id.eq.org,created_by.eq.${userId})`);
        if (error) throw new Error(`Failed to delete memory: ${error.message}`);

        // Audit org-scoped deletions
        if (mem.scope === "org") {
          await writeAuditLog(ctx, {
            action: "memory_forget",
            entity_type: "memory",
            entity_id: memory_id,
            before_state: {
              scope: mem.scope,
              project: (mem as { project?: string | null }).project ?? null,
              content_excerpt: mem.content.length > 200 ? mem.content.slice(0, 200) + "..." : mem.content,
            },
          });
        }
        return { deleted: true, memory_id };
      }

      // Personal-scoped memories can be deleted immediately without confirmation
      if (mem.scope !== "org") {
        const { error } = await ctx.db
          .from("memories")
          .delete()
          .eq("id", memory_id)
          .eq("company_id", ctx.companyId)
          .eq("user_id", userId);
        if (error) throw new Error(`Failed to delete memory: ${error.message}`);
        return { deleted: true, memory_id };
      }

      // Org-scoped memories require confirmation — return a conflict preview
      const preview = mem.content.length > 200 ? mem.content.slice(0, 200) + "..." : mem.content;
      return conflict(
        "destructive_action",
        `This is an org-scoped memory visible to all team members. Are you sure you want to delete it?`,
        [
          { key: "confirm_delete", label: "Yes, delete this memory", value: { memory_id, resolution: "confirm" } },
          { key: "cancel", label: "Cancel", value: { resolution: "cancel" } },
        ],
        { memory_preview: preview, project: mem.project, created_at: mem.created_at }
      );
    },
  },

  memory_update: {
    title: "Memory Update",
    annotations: EDIT,
    description:
      "Update an existing memory's content in place. Re-embeds the new content " +
      "for accurate future recall. For org-scoped memories, returns a conflict " +
      "preview showing the before/after change for user confirmation. " +
      "Retry with resolution='confirm' to apply after reviewing. Only the creator can update an org memory.",
    parameters: z.object({
      memory_id: z.guid().describe("The UUID of the memory to update."),
      content: z
        .string()
        .max(20000, "Memory content exceeds 20,000 characters. Split into multiple memories or summarize before storing.")
        .describe("The new content to replace the existing memory with (max 20,000 characters)."),
      project: z
        .string()
        .optional()
        .describe("Optional: update the project tag. Omit to keep the existing tag."),
      change_reason: z
        .string()
        .optional()
        .describe(
          "Why this memory is changing - the cause you investigated (e.g. 'the project was renamed', " +
          "'the old value was superseded'). For org-scoped memories this is recorded in the audit log, " +
          "preserving why it changed, not just the new value."
        ),
      resolution: z
        .enum(["confirm", "cancel"])
        .optional()
        .describe("Conflict resolution: 'confirm' applies the update, 'cancel' aborts."),
      confirm: z
        .boolean()
        .optional()
        .describe("Deprecated: use `resolution: \"confirm\"`. Set true to apply the update."),
    }),
    handler: async (ctx: ToolContext, { memory_id, content, project, change_reason, confirm, resolution }: {
      memory_id: string;
      content: string;
      project?: string;
      change_reason?: string;
      confirm?: boolean;
      resolution?: "confirm" | "cancel";
    }) => {
      if (resolution === "cancel") {
        return { updated: false, message: "Cancelled. The memory was not updated." };
      }
      const confirmed = confirm === true || resolution === "confirm";
      const userId = ctx.userId;

      // Fetch the existing memory with ownership guard
      const { data: mem, error: fetchErr } = await ctx.db
        .from("memories")
        .select("id, user_id, scope, project, content, created_by, created_at")
        .eq("id", memory_id)
        .eq("company_id", ctx.companyId)
        .or(`user_id.eq.${userId},user_id.eq.org`)
        .single();

      if (fetchErr) throw new Error(`Memory not found: ${fetchErr.message}`);

      // Org memories can only be updated by their creator
      if (mem.scope === "org" && mem.created_by !== userId) {
        throw new Error(
          `Cannot update org memory created by another user. ` +
          `Memory was created by '${mem.created_by}', you are '${userId}'.`
        );
      }

      // Org-scoped memories require confirmation unless already confirmed
      if (mem.scope === "org" && !confirmed) {
        const beforePreview = mem.content.length > 300
          ? mem.content.slice(0, 300) + "..."
          : mem.content;
        const afterPreview = content.length > 300
          ? content.slice(0, 300) + "..."
          : content;

        return conflict(
          "destructive_action",
          "This is an org-scoped memory visible to all team members. Review the change before applying.",
          [
            {
              key: "confirm_update",
              label: "Apply this update",
              value: { memory_id, content, project, change_reason, resolution: "confirm" },
            },
            { key: "cancel", label: "Cancel", value: { resolution: "cancel" } },
          ],
          {
            before: beforePreview,
            after: afterPreview,
            project_before: mem.project,
            project_after: project ?? mem.project,
          }
        );
      }

      // Re-embed the new content
      const embedding = await embed(ctx, content);

      // Build the update payload
      const updatePayload: Record<string, unknown> = {
        content,
        embedding: JSON.stringify(embedding),
      };
      if (project !== undefined) {
        updatePayload.project = project;
      }

      // Apply the update with ownership guard
      const ownershipFilter = mem.scope === "org"
        ? `user_id.eq.org,created_by.eq.${userId}`
        : `user_id.eq.${userId}`;

      const { data, error } = await ctx.db
        .from("memories")
        .update(updatePayload)
        .eq("id", memory_id)
        .eq("company_id", ctx.companyId)
        .or(ownershipFilter)
        .select("id, user_id, scope, project, content, created_at, updated_at")
        .single();

      if (error) throw new Error(`Failed to update memory: ${error.message}`);

      // Audit org-scoped updates
      if (mem.scope === "org") {
        await writeAuditLog(ctx, {
          action: "memory_update",
          entity_type: "memory",
          entity_id: memory_id,
          before_state: {
            content_excerpt: mem.content.length > 200 ? mem.content.slice(0, 200) + "..." : mem.content,
            project: mem.project,
          },
          after_state: {
            content_excerpt: content.length > 200 ? content.slice(0, 200) + "..." : content,
            project: project ?? mem.project,
          },
          metadata: change_reason ? { change_reason } : null,
        });
      }

      return data;
    },
  },

  memory_summarize_and_store: {
    title: "Memory Summarize & Store",
    annotations: ADDITIVE,
    description:
      "Store a session summary you have written as a memory entry. The text is saved as given, " +
      "so include the decisions and context worth keeping. " +
      "Call at the end of meaningful sessions.",
    parameters: z.object({
      session_summary: z
        .string()
        .max(20000, "Session summary exceeds 20,000 characters. Condense before storing.")
        .describe(
          "A narrative description of the session to memorize. Include decisions made, " +
          "context established, and anything useful for future sessions (max 20,000 characters)."
        ),
      scope: z
        .enum(["org", "personal"])
        .describe("'org' to share with the whole team, 'personal' for private notes."),
      project: z.string().optional().describe("Optional project tag."),
      kind: z
        .string()
        .optional()
        .describe(
          "Optional classifier stored in metadata.kind. Pass 'checkpoint' for end-of-session " +
          "checkpoints so get_project_history can build the project timeline."
        ),
      handoff_doc: z
        .string()
        .optional()
        .describe(
          "Path to the session handoff doc, stored in metadata.handoff_doc. When storing a " +
          "checkpoint, pass the final reconciled handoff path (e.g. " +
          "'handoffs/<project>-session-handoff-YYYY-MM-DD-NN.md') so get_last_checkpoint returns it " +
          "without parsing the body."
        ),
      resolution: z
        .enum(["confirm", "cancel"])
        .optional()
        .describe("Conflict resolution after a near-duplicate is found: 'confirm' stores anyway, 'cancel' skips."),
      force: z
        .boolean()
        .optional()
        .describe("Deprecated: use `resolution: \"confirm\"`. Set true to skip near-duplicate detection."),
    }),
    handler: async (ctx: ToolContext, { session_summary, scope, project, kind, handoff_doc, force, resolution }: {
      session_summary: string;
      scope: "org" | "personal";
      project?: string;
      kind?: string;
      handoff_doc?: string;
      force?: boolean;
      resolution?: "confirm" | "cancel";
    }) => {
      if (resolution === "cancel") {
        return { success: false, message: "Skipped. No memory was stored." };
      }
      const skipDedup = force === true || resolution === "confirm";
      const callerUserId = ctx.userId;
      const userId = scope === "org" ? "org" : callerUserId;
      const embedding = await embed(ctx, session_summary);

      // Check for near-duplicate before inserting
      if (!skipDedup) {
        const dupConflict = await checkForDuplicate(
          ctx.db, embedding, callerUserId, ctx.companyId, scope, project ?? null, session_summary, kind
        );
        if (dupConflict) return dupConflict;
      }

      // metadata carries optional classifiers: kind (typed timeline) and
      // handoff_doc (structured pointer to the session handoff file, so readers
      // like get_last_checkpoint never parse it out of the prose).
      const metadata: Record<string, unknown> = {};
      if (kind) metadata.kind = kind;
      if (handoff_doc) metadata.handoff_doc = handoff_doc;

      const { data, error } = await ctx.db
        .from("memories")
        .insert({
          user_id: userId,
          company_id: ctx.companyId,
          created_by: callerUserId,
          scope,
          project: project ?? null,
          content: session_summary,
          embedding: JSON.stringify(embedding),
          source_tool: "memory_summarize_and_store",
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        })
        .select("id, user_id, scope, project, content, created_at")
        .single();

      if (error) throw new Error(`Failed to store summary: ${error.message}`);

      // Audit org-scoped summaries — same pattern as memory_store
      if (scope === "org") {
        const memData = data as { id?: string } | null;
        await writeAuditLog(ctx, {
          action: "memory_store",
          entity_type: "memory",
          entity_id: memData?.id ?? "unknown",
          after_state: {
            scope,
            project: project ?? null,
            source_tool: "memory_summarize_and_store",
            content_excerpt: session_summary.length > 200 ? session_summary.slice(0, 200) + "..." : session_summary,
          },
        });
      }

      const warnings = checkpointWarnings(kind, handoff_doc, "memory_summarize_and_store");
      return warnings.length > 0 ? { ...(data as object), warnings } : data;
    },
  },
};

export function registerMemoryTools(server: McpServer, ctx: ToolContext): void {
  registerToolMap(server, memoryTools, ctx);
}
