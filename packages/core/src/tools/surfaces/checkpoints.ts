// ============================================================
// Founders OS - Checkpoint Tools
// ============================================================
// The part of the surface tools about a project's stored memories:
// checkpoint, get_project_history and get_last_checkpoint. They are
// registered with the rest through surfaceTools in index.ts.
// ============================================================

import { z } from "zod";
import type { ToolMap } from "../register.js";
import { endOfDateFilter, getLocalDateStr, getLocalTimezone } from "../dates.js";
import type { Render } from "../../types/render.js";
import type { ToolContext } from "../../types/context.js";
import { conflict } from "../conflict.js";
import { READ_ONLY } from "../annotations.js";

// Local date (YYYY-MM-DD) of a stored timestamp, in the caller's timezone.
// Used to count how many checkpoints already landed "today" so the handoff
// doc gets the right per-day sequence number.
export function localDateOf(ts: string, timezone?: string): string {
  const tz = getLocalTimezone(timezone);
  try {
    return new Date(ts).toLocaleDateString("en-CA", { timeZone: tz });
  } catch {
    return new Date(ts).toISOString().split("T")[0];
  }
}

// Fallback folder for handoff docs, used ONLY when a project has no previous
// handoff doc to learn from (its first-ever checkpoint). Every project observed
// so far keeps handoffs in `handoffs/`; the old `docs/` default matched no repo
// and pulled agents toward whatever folder happened to exist instead.
export const DEFAULT_HANDOFF_FOLDER = "handoffs";

// Suggested path for the long-form session handoff doc, written into the
// project repo (not founders-os). Falls back to a generic name when the
// project tag is unknown.
//
// The filename ends with a two-digit, per-day sequence (`-NN`): 01 = first
// session that day, 02 = second, and so on, resetting to 01 each day. Because
// the number is zero-padded and sits at the end, handoff docs sort in true
// chronological order within a day. `seq` is a best-effort default derived
// from how many checkpoints already landed today; the agent reconciles it
// against the actual files in the target folder when one exists.
export function handoffDocHint(
  project: string | undefined,
  today: string,
  seq = 1,
  folder: string = DEFAULT_HANDOFF_FOLDER,
): string {
  const slug = project ? project.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") : "session";
  const nn = String(Math.max(1, seq)).padStart(2, "0");
  const dir = folder.replace(/\/+$/, "") || DEFAULT_HANDOFF_FOLDER;
  return `${dir}/${slug}-session-handoff-${today}-${nn}.md`;
}

// Disambiguation thresholds for get_last_checkpoint (proposal 2026-07-20:
// checkpoint-retrieval-semantics.md). A cross-project runner-up within
// NEAR_TIE_DAYS of the recommended, or a recommended older than STALE_DAYS,
// makes "your last checkpoint" ambiguous enough to flag. NEAR_TIE_DAYS = 1
// (tightened from 3 on 2026-07-20): with frequent daily checkpoints a
// multi-day gap has a clear winner; only a same-window (<=1 day) cross-project
// pair is a genuine tie.
const LAST_CHECKPOINT_STALE_DAYS = 14;
const LAST_CHECKPOINT_NEAR_TIE_DAYS = 1;

// Resolve the handoff-doc pointer for a checkpoint. Reliability across every
// project and user comes from anchoring on the two things we control, not the
// prose label a model happened to write (which varies: "Handoff doc:",
// "## Handoff doc path", "Full handoff:", "Latest handoff doc:", ...):
//   1. metadata.handoff_doc - the structured field stamped at checkpoint-write
//      time (once memory_summarize_and_store records it). Phrasing-independent.
//   2. Filename convention - the checkpoint procedure names every handoff doc
//      <slug>-session-handoff-YYYY-MM-DD-NN.md, so a token matching
//      *session-handoff*.md IS the handoff doc regardless of surrounding text,
//      and is unique among the many .md files a checkpoint body cites. A body
//      can cite MORE than one of them though (a superseded session, a "see
//      also"), so taking the last match blindly can return a neighbouring
//      session's doc. Prefer a match that is actually labelled as the handoff,
//      and fall back to the last match only when nothing is labelled.
//   3. Last resort - a label-anchored prose parse for non-standard handoff names.
// The source is returned so callers can tell how confident the resolution is.
export function extractHandoffDoc(
  content: string,
  metadata: Record<string, unknown> | null,
): { path?: string; source: "metadata" | "convention" | "parsed" | "none" } {
  const metaVal =
    metadata && typeof metadata.handoff_doc === "string" ? metadata.handoff_doc.trim() : "";
  if (metaVal) return { path: metaVal, source: "metadata" };

  // A line "labels" a path when, after removing the path tokens themselves,
  // the remaining words still mention a handoff - so "Handoff doc: <path>" and
  // the markdown "## Handoff doc path" header (value on the next line) both
  // count, while "supersedes <other>-session-handoff-...md" does not.
  const labelled: string[] = [];
  const all: string[] = [];
  let prevWasLabelOnly = false;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line) continue; // blank lines must not break a header/value pair
    const hits = line.match(/[^\s()]*session-handoff[^\s()]*\.md/g);
    const residue = line.replace(/[^\s()]*session-handoff[^\s()]*\.md/g, "");
    const hasLabel = /handoff/i.test(residue);
    if (hits) {
      all.push(...hits);
      if (hasLabel || prevWasLabelOnly) labelled.push(...hits);
    }
    prevWasLabelOnly = hasLabel && !hits;
  }
  const conv = labelled.length > 0 ? labelled : all;
  if (conv.length > 0) return { path: conv[conv.length - 1], source: "convention" };

  const label = content.match(
    /(?:full\s+|latest\s+)?handoff(?:\s+doc)?(?:\s+path)?\s*:?\s*(\S+\.md)/i,
  );
  if (label) return { path: label[1], source: "parsed" };

  return { source: "none" };
}

// Where a project actually keeps its handoff docs, learned from the previous
// checkpoint's own handoff pointer. The tool has no filesystem access, so a
// path this project already wrote is the only available evidence - and it is
// better evidence than any hardcoded default, because it reflects what the
// team really does, prefix and all (e.g. "circle-docs/handoffs").
//
// Only canonically-named paths are trusted. A drifted previous path (say
// "checkpoints/<project>-checkpoint-<date>.md") must NOT teach the next
// session to drift the same way, so anything that fails the filename
// convention is ignored and the caller falls back to the default.
export function deriveHandoffFolder(
  content: string,
  metadata: Record<string, unknown> | null,
): string | null {
  const { path, source } = extractHandoffDoc(content, metadata);
  // Tier 3 ("parsed") is a loose prose match and too weak to set a convention.
  if (!path || (source !== "metadata" && source !== "convention")) return null;
  // The metadata tier can still hold a drifted path, so re-check the token.
  if (!path.includes("session-handoff")) return null;
  const idx = path.lastIndexOf("/");
  if (idx <= 0) return null;
  const dir = path.slice(0, idx);
  if (dir.includes("..")) return null;
  return dir;
}

// Next per-day sequence number for a handoff filename, read from the -NN that
// today's handoff docs already use rather than from how many checkpoint records
// landed. Those two numbers drift apart in both directions: a checkpoint stored
// without a handoff inflates the count and leaves gaps, while a handoff written
// without a checkpoint record deflates it and lands two files on the same
// number - the damaging case, because it silently overwrites in a shared repo.
//
// Falls back to the record count only when today produced no readable pointer
// at all (a project's first day on the tool, or a day of drifted writes).
export function nextHandoffSeq(
  todayRows: { content: string; metadata: Record<string, unknown> | null }[],
): number {
  let highest = 0;
  for (const row of todayRows) {
    const { path, source } = extractHandoffDoc(row.content, row.metadata);
    if (!path || (source !== "metadata" && source !== "convention")) continue;
    const seq = path.match(/-(\d{2})\.md$/);
    if (seq) highest = Math.max(highest, Number(seq[1]));
  }
  return highest > 0 ? highest + 1 : todayRows.length + 1;
}

export const checkpointTools: ToolMap = {
  checkpoint: {
    title: "Checkpoint",
    annotations: READ_ONLY,
    description:
      "End-of-session bookend to get_session_start. Call when the user says 'checkpoint', " +
      "'let's checkpoint', or 'wrap up this session'. Returns the ordered checkpoint procedure " +
      "for the agent to execute (summarize, capture repo changes as commit links, store the " +
      "record, propose task candidates, write the handoff doc) plus the exact memory call to " +
      "make and the previous checkpoint for continuity. This tool does not write anything " +
      "itself - the agent performs the steps. Pass the project tag so the previous checkpoint " +
      "can be loaded; if omitted, ask the user which project before storing.",
    parameters: z.object({
      project: z
        .string()
        .optional()
        .describe("Project tag for this session (e.g. 'founders-os'). Omit only if unknown - then ask the user."),
      scope: z
        .enum(["org", "personal"])
        .optional()
        .describe("Scope to store the checkpoint under. Defaults to 'org' (team-visible)."),
      author: z
        .enum(["me", "anyone"])
        .optional()
        .describe(
          "Whose previous checkpoint to carry forward. 'me' (default) returns your own last " +
          "checkpoint for this project - the right choice for resuming your own thread on a " +
          "shared team project, so a teammate's session is not picked up by accident. 'anyone' " +
          "returns the team's most recent checkpoint. The handoff -NN sequence is always counted " +
          "team-wide regardless of this setting, so shared-repo filenames never collide."
        ),
      timezone: z
        .string()
        .optional()
        .describe("IANA timezone (e.g. 'America/New_York') for the handoff-doc date."),
    }),
    handler: async (ctx: ToolContext, {
      project,
      scope = "org",
      author = "me",
      timezone,
    }: {
      project?: string;
      scope?: "org" | "personal";
      author?: "me" | "anyone";
      timezone?: string;
    }) => {
      const today = getLocalDateStr(timezone);

      // Pull the most recent checkpoint for this project so the agent can carry
      // forward unfinished OPEN/NEXT items. Defaults to the caller's OWN last
      // checkpoint (author='me') so a teammate's session on a shared org project
      // is not resumed by accident; author='anyone' returns the team's latest.
      let previous_checkpoint: {
        id: string;
        content: string;
        created_at: string;
        created_by: string | null;
      } | null = null;

      // Folder this project keeps handoff docs in, learned from its own history.
      // Team-wide like NN: taken from the most recent checkpoint carrying a
      // canonical pointer, whoever wrote it, so teammates converge on one folder.
      let handoff_folder: string | null = null;

      // Per-day sequence number (NN) for the handoff-doc filename. Best-effort
      // default: how many checkpoints for this project already landed today,
      // plus one. This session's checkpoint is not stored yet at call time, so
      // an empty day yields 1 (→ "-01"). The agent reconciles NN against the
      // actual files in the target folder when the project has one.
      let handoff_seq = 1;

      if (project) {
        const { data } = await ctx.db
          .from("memories")
          .select("id, content, created_at, created_by, metadata")
          .eq("company_id", ctx.companyId)
          .eq("project", project)
          .eq("metadata->>kind", "checkpoint")
          .or(`user_id.eq.${ctx.userId},user_id.eq.org`)
          .order("created_at", { ascending: false })
          .limit(50);
        if (Array.isArray(data) && data.length > 0) {
          const rows = data as {
            id: string;
            content: string;
            created_at: string;
            created_by: string | null;
            metadata: Record<string, unknown> | null;
          }[];
          // previous_checkpoint: the caller's own last checkpoint by default,
          // else the team's most recent when author='anyone'.
          const pick =
            author === "anyone"
              ? rows[0]
              : rows.find((m) => m.created_by === ctx.userId) ?? null;
          // metadata is read for folder derivation only; the returned shape of
          // previous_checkpoint is deliberately unchanged.
          if (pick) {
            const { metadata: _ignored, ...withoutMetadata } = pick;
            previous_checkpoint = withoutMetadata;
          }
          // Walk newest-first and take the first checkpoint that points at a
          // canonically-named handoff doc. Scanning past the caller's own most
          // recent entry means one teammate's correct checkpoint is enough to
          // keep the whole project on the right folder.
          for (const row of rows) {
            const dir = deriveHandoffFolder(row.content, row.metadata);
            if (dir) {
              handoff_folder = dir;
              break;
            }
          }
          // NN is ALWAYS team-wide: consider every checkpoint that landed today
          // regardless of author, so handoff filenames in the shared repo do
          // not collide across teammates.
          const todayRows = rows.filter(
            (m) => localDateOf(m.created_at, timezone) === today,
          );
          handoff_seq = nextHandoffSeq(todayRows);
        }
      }

      // One resolved folder for the whole response, so the hint, the step-6
      // text and handoff_naming can never disagree with each other.
      const resolvedFolder = handoff_folder ?? DEFAULT_HANDOFF_FOLDER;

      return {
        today,
        // Surfaced so a wrong filename date is diagnosable. When the caller
        // omits `timezone` this is the host's own zone, which is correct on a
        // desktop but is the server's zone for a hosted or scheduled run.
        timezone: getLocalTimezone(timezone),
        project: project ?? null,
        scope,
        previous_checkpoint_author: author,
        procedure: [
          {
            step: 1,
            action: "Summarize the session in chat",
            detail: "A concise review of what was done this session, for quick human review. Conversational, not a report.",
          },
          {
            step: 2,
            action: "Confirm the project tag",
            detail: project
              ? `Using project '${project}'.`
              : "No project was provided. Ask the user which project this checkpoint belongs to before storing.",
          },
          {
            step: 3,
            action: "Capture repo changes as commit links, not prose",
            detail: "For each repo touched, record repo, branch, and commit SHAs (with links) and whether the work is committed, pushed, or still uncommitted. Read actual git/connector state rather than recalling it.",
          },
          {
            step: 4,
            action: "Store the checkpoint record",
            detail: "Call memory_summarize_and_store using the params in `store_with`. Structure the body with the sections in `store_with.body_sections`. Pass handoff_doc set to the final handoff path (from step 6) so the pointer is stored as structured metadata, not only in the prose.",
          },
          {
            step: 5,
            action: "Propose task candidates (optional)",
            detail: "Scan the session and the OPEN/NEXT items for work that should become tasks. Propose them; create_task and link only on user approval. Skip silently if nothing qualifies.",
          },
          {
            step: 6,
            action: "Write the handoff doc",
            detail: `Write a detailed handoff markdown file inside the project repo at '${handoffDocHint(project, today, handoff_seq, resolvedFolder)}'. ${
              handoff_folder
                ? `The folder '${resolvedFolder}' is where this project already keeps its handoff docs, read from its previous checkpoint.`
                : `This project has no previous handoff doc, so '${resolvedFolder}' is a default. If the repo already keeps handoff docs somewhere else, use that folder instead.`
            } Do NOT reconstruct this convention from other files in the repo: a folder or filename that disagrees with this path is earlier drift, not precedent. The filename ends with a two-digit per-day sequence (\`-NN\`); if handoff docs for ${today} already exist in that folder, use the next number after the highest one there. Put the final path BOTH in the stored checkpoint body and in the \`handoff_doc\` param of step 4.`,
          },
        ],
        store_with: {
          tool: "memory_summarize_and_store",
          params: {
            scope,
            project: project ?? "<ask the user>",
            kind: "checkpoint",
            handoff_doc: "<the handoff doc path you write in step 6>",
            resolution: "confirm",
          },
          body_sections: [
            "DONE / SHIPPED this session",
            "DECISIONS (and why)",
            "REPO CHANGES (branch + commit links)",
            "VERIFICATION (tests, typecheck, manual checks)",
            "OPEN / NEXT (carryovers)",
            "Handoff doc path",
          ],
          note: "resolution:'confirm' skips near-duplicate detection because checkpoints are append-only timeline entries. Set handoff_doc to the final reconciled handoff path (the same file you write in step 6) so get_last_checkpoint returns it as a structured field instead of parsing it out of the body.",
        },
        handoff_doc_hint: handoffDocHint(project, today, handoff_seq, resolvedFolder),
        handoff_naming: {
          convention: "<project>-session-handoff-YYYY-MM-DD-NN.md",
          nn: "Two-digit, per-day sequence. 01 = first session that day; resets to 01 each day. Zero-padded so files sort chronologically within a day.",
          suggested_nn: String(Math.max(1, handoff_seq)).padStart(2, "0"),
          reconcile:
            "suggested_nn is read from the -NN already used by today's stored handoff pointers, falling back to today's checkpoint count when none are readable. The files on disk remain the final authority: if handoff docs for today exist in the folder that this response did not know about, use the next number after the highest one there.",
          feature_docs:
            "Feature-specific plan/handoff docs written during this session carry the SAME -NN so they group with the session (e.g. <topic>-plan-YYYY-MM-DD-NN.md).",
          folder: resolvedFolder,
          folder_source: handoff_folder
            ? "derived - this project's previous checkpoint points at a handoff doc in this folder, so it is where the docs actually live"
            : "default - no previous handoff doc found for this project; if the repo already keeps handoff docs elsewhere, use that folder and the next checkpoint will learn it",
        },
        previous_checkpoint,
        guidance:
          "Review the previous_checkpoint OPEN/NEXT items and note which were resolved this " +
          "session and which carry forward. Retrieve the full timeline later with get_project_history.",
      };
    },
  },

  // ──────────────────────────────────────────────────────────
  // get_project_history
  // ──────────────────────────────────────────────────────────
  get_project_history: {
    title: "Get Project History",
    annotations: READ_ONLY,
    description:
      "Chronological timeline of stored memories for a single project. Use to review " +
      "how a project has progressed over time, to answer 'where did we leave off', or " +
      "to assemble a project narrative. Defaults to checkpoint entries (kind='checkpoint'); " +
      "pass kind='all' to include every memory for the project. Shows only your own entries " +
      "unless author='anyone'. Ordered newest-first. " +
      "This is the chronological companion to memory_recall, which is semantic and ranked. " +
      "Response includes a render field with tiered rendering guidance - check it before composing your reply.",
    parameters: z.object({
      project: z
        .string()
        .describe("Project tag to load history for (e.g. 'founders-os', 'marching-maestro')."),
      kind: z
        .string()
        .optional()
        .describe(
          "Filter by memory kind stored in metadata.kind. Defaults to 'checkpoint'. " +
          "Pass 'all' to return every memory for the project regardless of kind."
        ),
      scope: z
        .enum(["org", "personal", "both"])
        .optional()
        .describe("Which memories to include: 'org', 'personal', or 'both' (default)."),
      author: z
        .enum(["me", "anyone"])
        .optional()
        .describe(
          "Whose entries to include. 'me' (default) returns only entries you authored " +
          "(created_by = you), so on a shared team project you resume your own thread rather " +
          "than a teammate's. 'anyone' returns the whole team's entries for the project."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max entries to return (1-50). Defaults to 20."),
      from_date: z
        .string()
        .optional()
        .describe("ISO 8601 timestamp. Only entries created on or after this date."),
      to_date: z
        .string()
        .optional()
        .describe("ISO 8601 timestamp. Only entries created on or before this date."),
    }),
    handler: async (ctx: ToolContext, {
      project,
      kind = "checkpoint",
      scope = "both",
      author = "me",
      limit = 20,
      from_date,
      to_date,
    }: {
      project: string;
      kind?: string;
      scope?: "org" | "personal" | "both";
      author?: "me" | "anyone";
      limit?: number;
      from_date?: string;
      to_date?: string;
    }) => {
      let q = ctx.db
        .from("memories")
        .select("id, user_id, created_by, scope, project, content, source_tool, metadata, created_at")
        .eq("company_id", ctx.companyId)
        .eq("project", project);

      // Visibility: org memories carry user_id='org'; personal carry the
      // caller's user_id. Mirrors the memory_forget .or() pattern.
      if (scope === "org") {
        q = q.eq("user_id", "org");
      } else if (scope === "personal") {
        q = q.eq("user_id", ctx.userId);
      } else {
        q = q.or(`user_id.eq.${ctx.userId},user_id.eq.org`);
      }

      // author='me' (default) narrows to entries the caller authored, so a shared
      // org project resumes the caller's own thread rather than a teammate's.
      // created_by is stored as the real author even on org-scoped rows.
      if (author === "me") {
        q = q.eq("created_by", ctx.userId);
      }

      // kind='all' means no kind filter; otherwise match metadata.kind exactly.
      if (kind !== "all") {
        q = q.eq("metadata->>kind", kind);
      }

      if (from_date) q = q.gte("created_at", from_date);
      if (to_date) q = q.lte("created_at", endOfDateFilter(to_date));

      const { data, error } = await q
        .order("created_at", { ascending: false })
        .limit(limit);

      if (error) throw new Error(`Failed to load project history: ${error.message}`);

      const entries = (data ?? []) as Array<{
        id: string;
        scope: string;
        project: string | null;
        content: string;
        source_tool: string | null;
        metadata: Record<string, unknown> | null;
        created_at: string;
      }>;

      // tier_3 markdown: a compact dated timeline. Excerpt the first line so
      // the table stays readable; the full content is in the structured array.
      const excerpt = (text: string): string => {
        const firstLine = text.split("\n")[0].trim();
        const clipped = firstLine.length > 120 ? firstLine.slice(0, 117) + "..." : firstLine;
        return clipped.replace(/\|/g, "\\|");
      };

      const markdownTable = entries.length
        ? `| Date | Scope | Entry |\n|------|-------|-------|\n` +
          entries
            .map((e) => `| ${e.created_at.slice(0, 10)} | ${e.scope} | ${excerpt(e.content)} |`)
            .join("\n")
        : `No ${kind === "all" ? "" : kind + " "}history found for project "${project}".`;

      const render: Render = {
        tier_1: {
          format_hint: "timeline",
          instructions: {
            scope:
              "render the `history` array as a vertical timeline ordered newest-first. " +
              "Show created_at (date), scope, and the entry content for each item.",
            format:
              "vertical timeline with a dated marker per entry; show the first line as the " +
              "entry headline and the rest as collapsible/secondary detail. Keep scope as a small chip.",
            forbidden:
              "do not reorder by another field; do not collapse multiple entries into one; " +
              "do not summarize the list as prose when an artifact tool is available.",
          },
        },
        tier_3: {
          markdown: markdownTable,
        },
        do_not: [
          "Do not invent new color meanings; use the standard color conventions.",
          "For 2 or fewer entries, inline rendering is fine.",
        ],
      };

      return {
        project,
        kind,
        scope,
        count: entries.length,
        history: entries,
        render,
        guidance:
          "These are point-in-time snapshots; repos, tasks, and current state may have " +
          "moved on since each entry was written. If an entry conflicts with what you now " +
          "observe, investigate before trusting it, and correct the memory if you can " +
          "determine the cause.",
      };
    },
  },

  // ──────────────────────────────────────────────────────────
  // get_last_checkpoint
  // ──────────────────────────────────────────────────────────
  get_last_checkpoint: {
    title: "Get Last Checkpoint",
    annotations: READ_ONLY,
    description:
      "Retrieve the caller's most recent checkpoint to show it or resume from it. " +
      "Call when the user asks to see or pick up their last checkpoint (e.g. 'what " +
      "was my last checkpoint', 'show me where I left off', 'pick up from my last " +
      "checkpoint'). Pass project ONLY when there is resolvable context (an active " +
      "project, a #tag, or a project unambiguously named in the conversation); omit " +
      "it to search across ALL projects - do not infer a project to fill the gap. " +
      "author defaults to 'me' (created_by = you); pass 'anyone' only on explicit " +
      "team wording. intent defaults to 'show' (return the checkpoint to display); " +
      "pass intent='resume' to pick up the work - on resume into a genuinely " +
      "ambiguous target the tool returns a conflict to disambiguate rather than " +
      "guessing; retry with the picked checkpoint_id. Response includes a render field with tiered rendering guidance - " +
      "check it before composing your reply.",
    parameters: z.object({
      project: z
        .string()
        .optional()
        .describe(
          "Project tag (e.g. 'founders-os'). Pass ONLY with resolvable context; omit " +
          "for a global, cross-project search. Never infer a project to fill a gap."
        ),
      author: z
        .enum(["me", "anyone"])
        .optional()
        .describe(
          "Whose checkpoints to consider. 'me' (default) = your own (created_by = you). " +
          "'anyone' = the whole team's; use only on explicit team wording ('the team', " +
          "'org', 'me and Doug', a named teammate). 'we'/'us' said to you stay 'me'."
        ),
      intent: z
        .enum(["show", "resume"])
        .optional()
        .describe(
          "'show' (default) returns the checkpoint to display. 'resume' returns it to " +
          "pick up work, but returns a disambiguation conflict when the target is " +
          "ambiguous. Read the user's verb: 'show me'/'what is/was' = show; " +
          "'pick up'/'continue'/'resume'/'where do I start' = resume."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe("Max ranked candidates to return (1-10). Defaults to 5."),
      checkpoint_id: z
        .string()
        .uuid()
        .optional()
        .describe(
          "Return this exact checkpoint. Pass the one the user picked from a disambiguation " +
          "conflict; project and author are then ignored."
        ),
    }),
    handler: async (ctx: ToolContext, {
      project,
      author = "me",
      intent = "show",
      limit = 5,
      checkpoint_id,
    }: {
      project?: string;
      author?: "me" | "anyone";
      intent?: "show" | "resume";
      limit?: number;
      checkpoint_id?: string;
    }) => {
      const isGlobal = !project;
      const nowMs = Date.now();
      const ageDays = (ts: string): number =>
        Math.floor((nowMs - new Date(ts).getTime()) / 86_400_000);
      const daysBetween = (a: string, b: string): number =>
        Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 86_400_000;
      const excerpt = (text: string): string => {
        const firstLine = text.split("\n")[0].trim();
        return firstLine.length > 120 ? firstLine.slice(0, 117) + "..." : firstLine;
      };

      // Query the caller's checkpoints. project omitted => global (cross-project).
      // Mirrors get_project_history / previous_checkpoint scoping: org rows carry
      // user_id='org', personal carry the caller's id, and created_by is the real
      // author on both, so author='me' isolates the caller's own thread.
      let q = ctx.db
        .from("memories")
        .select("id, project, content, created_at, created_by, metadata")
        .eq("company_id", ctx.companyId)
        .eq("metadata->>kind", "checkpoint")
        .or(`user_id.eq.${ctx.userId},user_id.eq.org`);
      if (checkpoint_id) {
        q = q.eq("id", checkpoint_id);
      } else {
        if (project) q = q.eq("project", project);
        if (author === "me") q = q.eq("created_by", ctx.userId);
      }

      const { data, error } = await q
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw new Error(`Failed to load checkpoints: ${error.message}`);

      const rows = (data ?? []) as Array<{
        id: string;
        project: string | null;
        content: string;
        created_at: string;
        created_by: string | null;
        metadata: Record<string, unknown> | null;
      }>;

      if (checkpoint_id && rows.length === 0) throw new Error("Checkpoint not found.");

      const scopeLabel = isGlobal ? "global" : project!;

      // No checkpoints of the caller's own. Offer the team-latest (a cheap
      // author='anyone' lookup) as an explicit next step rather than
      // auto-substituting a teammate's thread.
      if (rows.length === 0) {
        let team_latest_offer:
          | { id: string; project: string | null; created_by: string | null; created_at: string; age_days: number }
          | null = null;
        if (author === "me") {
          let tq = ctx.db
            .from("memories")
            .select("id, project, created_at, created_by")
            .eq("company_id", ctx.companyId)
            .eq("metadata->>kind", "checkpoint")
            .or(`user_id.eq.${ctx.userId},user_id.eq.org`);
          if (project) tq = tq.eq("project", project);
          const { data: teamData } = await tq
            .order("created_at", { ascending: false })
            .limit(1);
          const t = (teamData ?? [])[0] as
            | { id: string; project: string | null; created_at: string; created_by: string | null }
            | undefined;
          if (t) {
            team_latest_offer = {
              id: t.id,
              project: t.project,
              created_by: t.created_by,
              created_at: t.created_at,
              age_days: ageDays(t.created_at),
            };
          }
        }
        const message = team_latest_offer
          ? `No checkpoints of your own${project ? ` for "${project}"` : ""}. The team's most ` +
            `recent is by ${team_latest_offer.created_by ?? "a teammate"} on ` +
            `${team_latest_offer.created_at.slice(0, 10)}` +
            `${team_latest_offer.project ? ` (${team_latest_offer.project})` : ""}. ` +
            `Pass author='anyone' to load it.`
          : `No checkpoints found${project ? ` for "${project}"` : ""}.`;
        const noneRender: Render = {
          tier_1: {
            format_hint: "status_groups",
            instructions: {
              scope:
                "state the `message` plainly; if team_latest_offer is present, mention it " +
                "as the single next step.",
              format: "a short line; no table or widget for an empty result.",
              forbidden: "do not auto-load team_latest_offer; do not invent checkpoints.",
            },
          },
          tier_3: { markdown: message },
          do_not: [
            "Do not invent new color meanings; use the standard color conventions.",
          ],
        };
        return {
          found: false,
          scope: scopeLabel,
          recommended: null,
          candidates: [],
          needs_disambiguation: false,
          team_latest_offer,
          message,
          render: noneRender,
        };
      }

      const top = rows[0];
      const runnerUp = rows[1];

      const candidates = rows.slice(0, limit).map((r) => ({
        id: r.id,
        project: r.project,
        created_by: r.created_by,
        created_at: r.created_at,
        age_days: ageDays(r.created_at),
        excerpt: excerpt(r.content),
      }));

      // needs_disambiguation: the recommended (newest) is not clearly the one the
      // user meant. (a) global scope and the runner-up is a DIFFERENT project within
      // NEAR_TIE_DAYS of the recommended (a genuine cross-project near-tie), or
      // (b) the recommended is older than STALE_DAYS, so "last" is stale enough that
      // the intent is questionable.
      const crossProjectNearTie =
        isGlobal &&
        !!runnerUp &&
        runnerUp.project !== top.project &&
        daysBetween(top.created_at, runnerUp.created_at) <= LAST_CHECKPOINT_NEAR_TIE_DAYS;
      const staleTop = ageDays(top.created_at) > LAST_CHECKPOINT_STALE_DAYS;
      const needs_disambiguation = !checkpoint_id && (crossProjectNearTie || staleTop);

      // Ask vs answer, keyed on intent. resume into real ambiguity with 2+ real
      // candidates => stop and let the user pick (a wrong resume is costly). show,
      // or resume with a clear winner => return the data (a wrong display is cheap).
      if (intent === "resume" && needs_disambiguation && candidates.length >= 2) {
        return conflict(
          "partial_match",
          "More than one checkpoint could be the one to resume. Pick which to pick up from.",
          candidates.map((c) => ({
            key: c.id,
            label:
              `${c.project ?? "(no project)"} - ${c.created_at.slice(0, 10)} ` +
              `(${c.age_days}d ago): ${c.excerpt}`,
            value: { checkpoint_id: c.id, intent: "resume" },
          })),
          {
            scope: scopeLabel,
            reason: crossProjectNearTie ? "cross_project_near_tie" : "stale_recommended",
          }
        );
      }

      // Handoff-doc pointer, resolved by precedence: structured metadata, then the
      // standardized session-handoff filename shape, then a label-anchored parse.
      const handoff = extractHandoffDoc(top.content, top.metadata);

      const recommended = {
        id: top.id,
        project: top.project,
        created_by: top.created_by,
        created_at: top.created_at,
        age_days: ageDays(top.created_at),
        content: top.content,
        ...(handoff.path ? { handoff_doc: handoff.path } : {}),
        handoff_doc_source: handoff.source,
      };

      // tier_3 markdown: recommended headline + content, then a compact alternatives table.
      const others = candidates.filter((c) => c.id !== top.id);
      const othersTable = others.length
        ? `\n\nOther recent checkpoints:\n\n| Date | Project | Entry |\n|------|---------|-------|\n` +
          others
            .map(
              (c) =>
                `| ${c.created_at.slice(0, 10)} | ${c.project ?? "-"} | ${c.excerpt.replace(/\|/g, "\\|")} |`
            )
            .join("\n")
        : "";
      const markdown =
        `**Last checkpoint** - ${top.project ?? "(no project)"} - ` +
        `${top.created_at.slice(0, 10)} (${ageDays(top.created_at)}d ago)\n\n` +
        top.content +
        othersTable;

      const render: Render = {
        tier_1: {
          format_hint: "timeline",
          instructions: {
            scope:
              "render `recommended` as the primary checkpoint (show its full content), then " +
              "list the other `candidates` beneath as recent alternatives. Surface " +
              "recommended.project, recommended.created_at, and recommended.age_days in the header.",
            format:
              "lead with the recommended checkpoint's project, date, and age, then its content " +
              "as the body. Show other candidates as a compact dated list, each a one-line " +
              "excerpt with a project chip. When needs_disambiguation is true, lead with the " +
              "candidate list so the user can pick rather than burying it.",
            forbidden:
              "do not resume or act on the checkpoint when intent is 'show'; do not reorder " +
              "candidates by another field; do not omit age_days.",
          },
        },
        tier_3: { markdown },
        do_not: [
          "Do not invent new color meanings; use the standard color conventions.",
          "For a single checkpoint with no alternatives, inline rendering is fine.",
        ],
      };

      return {
        found: true,
        scope: scopeLabel,
        intent,
        recommended,
        candidates,
        needs_disambiguation,
        resume_ready: intent === "resume",
        render,
        guidance:
          "Point-in-time snapshot; repos, tasks, and current state may have moved on since it " +
          "was written. If intent is 'show', display it and mention the alternatives; do not " +
          "resume. If intent is 'resume', adopt the recommended as working context and pull its " +
          "handoff_doc. If an entry conflicts with what you now observe, investigate first.",
      };
    },
  },
};
