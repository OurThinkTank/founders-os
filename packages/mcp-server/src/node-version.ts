// Imported first in index.ts, so it runs before any dependency loads.
// @supabase/supabase-js needs Node 22 (from 2.110.0) and otherwise fails at
// startup with an error that does not say what to do. Keep MIN_NODE_MAJOR in
// step with "engines" in package.json. stderr only: stdout is the MCP channel.

const MIN_NODE_MAJOR = 22;

if (Number(process.versions.node.split(".")[0]) < MIN_NODE_MAJOR) {
  console.error(
    `Founders OS needs Node.js ${MIN_NODE_MAJOR} or later, but it was started with ${process.version}. ` +
      "Install the current LTS version from https://nodejs.org, then restart your AI client."
  );
  process.exit(1);
}
