// ============================================================
// Docs lint: the guide and README match the real tools
// ============================================================
// Fails when the usage guide, capability prompts, or server
// instructions name something that is not a real tool or
// parameter, and when the README's tool lists or counts drift.
// ============================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import * as core from "@ourthinktank/founders-os-core";
import { registerDiagnosticTools } from "../tools/diagnostic.js";
import { registerMetaTools } from "../tools/meta.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const tools = new Set<string>();
const params = new Set<string>();
const direct = new Map<string, () => Promise<{ content: { text: string }[] }>>();

for (const [name, value] of Object.entries(core)) {
  if (!name.endsWith("Tools") || typeof value !== "object") continue;
  for (const [tool, def] of Object.entries(value as Record<string, any>)) {
    tools.add(tool);
    const shape = def.parameters.shape ?? def.parameters._def?.schema?.shape ?? {};
    for (const param of Object.keys(shape)) params.add(param);
  }
}
const server = {
  registerTool(name: string, _config: unknown, handler: any) {
    tools.add(name);
    direct.set(name, handler);
  },
};
registerDiagnosticTools(server as never, { versionNotice: "", db: {} as never });
registerMetaTools(server as never);

// Response fields, values, and table names the text may mention.
const OTHER_WORDS = new Set([
  "bare_name", "company_members", "connector_requirements", "days_stale",
  "external_action", "external_actions", "first_run", "follow_ups",
  "handoff_doc_hint", "missing_prefix", "native_task", "orphan_prefix",
  "permission_denied", "previous_checkpoint", "start_year", "tag_warnings",
  "tags_auto_registered", "unblocked_tasks",
]);

/** snake_case words that are not a tool, a parameter, or a known other word. */
const unknownNames = (text: string) =>
  [...new Set(text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])].filter(
    (word) => !tools.has(word) && !params.has(word) && !OTHER_WORDS.has(word)
  );

describe("docs match the tools", () => {
  it("finds every tool", () => {
    expect(tools.size).toBe(102);
  });

  it("the usage guide names only real tools and parameters", async () => {
    const guide = await direct.get("get_usage_guide")!();
    expect(unknownNames(guide.content[0].text)).toEqual([]);
  });

  it("the server instructions name only real tools and parameters", () => {
    const source = read("../index.ts");
    const start = source.indexOf("instructions: `");
    expect(start).toBeGreaterThan(-1);
    expect(unknownNames(source.slice(start, source.indexOf("`.trim()", start)))).toEqual([]);
  });

  it("the README lists every tool, in sections with the right counts", () => {
    const readme = read("../../../../README.md");
    const listed: string[] = [];
    for (const section of readme.split(/^## /m)) {
      const count = section.match(/^.*\((\d+) tools\)/)?.[1];
      if (!count) continue;
      // Tool lists are lines or table rows that start with a tool name.
      const names = section
        .split("\n")
        .filter((line) => /^(\*\*[\w ]+:\*\* |\| )?`\w+`/.test(line))
        .flatMap((line) => (line.startsWith("|") ? line.split("|")[1] : line).match(/`(\w+)`/g) ?? [])
        .map((name) => name.slice(1, -1))
        .filter((name) => tools.has(name));
      expect(new Set(names).size, section.split("\n")[0]).toBe(Number(count));
      listed.push(...names);
    }
    expect([...tools].filter((tool) => !listed.includes(tool))).toEqual([]);

    const summary = [...readme.matchAll(/^\| \*\*[^|]+\| (\d+) \|/gm)].map((m) => Number(m[1]));
    expect(summary.reduce((a, b) => a + b, 0)).toBe(tools.size);
  });

  it("every total in the READMEs is right", () => {
    for (const path of ["../../../../README.md", "../../README.md"]) {
      const totals = [...read(path).matchAll(/(?:^|all )(\d+) tools/gm)].map((m) => Number(m[1]));
      expect(totals.length, path).toBeGreaterThan(0);
      for (const total of totals) expect(total, path).toBe(tools.size);
    }
  });
});
