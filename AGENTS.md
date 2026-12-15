# Repository instructions

## Personal MCP servers

Run commands from the repository root. `node sync.mjs` does not sync MCP.

1. Edit [mcp/servers.json](mcp/servers.json) for user-level stdio servers.
   Set `enabled`, `clients` (one or more of `codex`, `claude`, `agy`),
   `command` and `args`. Keep credentials out of the manifest and arguments.
   Keep third-party checkouts in `~/Projects/github/mcp/`. For Blender, follow
   the [build and extension setup](README.md#personal-mcp-servers) before enabling it.
2. Run `bun mcp/sync.mjs` to preview changes. Check removals: disabling a
   server, dropping a client or deleting an entry removes the corresponding
   managed registrations on apply. Report conflicts with manual changes
   instead of overwriting them.
3. Run `bun mcp/sync.mjs --apply` only when the user requests changes to
   installed clients. Run the preview again and verify zero pending changes.
   If a CLI fails, preview again before retrying; earlier changes may have applied.

For sync changes, run `bun test mcp/sync.test.mjs` (real `codex`, `claude`
and `agy` CLIs in a temporary HOME) and `node --test tests/sync.test.mjs`.
Keep repository-specific guidance here. [rules/AGENTS.md](rules/AGENTS.md)
is shared globally across projects.
