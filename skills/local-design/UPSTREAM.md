# Provenance: local-design vs. Claude Code's `design` skill

Ported from `Skill: Design` (Claude Code v2.1.248, the last version before the
skill left the bundle), as extracted in
github.com/Piebald-AI/claude-code-system-prompts
(`system-prompts/skill-design.md` at commit 17ca6170f9). The local port retains
the `.dc.html` format, `canvas.json` schema, and helper CLI. Its instructions
have been reorganized into a concise cross-harness workflow (Codex, Antigravity,
and general `.agents/skills/` hosts) plus format, craft, and tooling references,
with a minimal runnable authoring example, symlink-safe CLI entry points,
`<dc-import>` asset resolution, and explicit export verification.

The original cloud-dependent replacements and subsequent local behavior:

| upstream (cloud / proprietary) | here (local) |
|---|---|
| precompiled ~2 MiB Claude Design editor payload | `payload.template.html`: this skill's own canvas viewer + `.dc.html` runtime, written from the format as the skill documents it |
| `seed-canvas.mjs` shipped with the closed payload | `seed-canvas.mjs` reimplemented, same flags, plus `--font` and format linting |
| publish with the `Artifact` tool, `contract: "0.1.31"` pin, `artifact-capabilities` roster, `self`/`downloads` capabilities, `favicon`, `force`, approval flow | `driver.mjs open` in ego lite or the system browser; the seeded file is the deliverable |
| WYSIWYG editor, properties panel, inline text editing, undo/redo, Save = republish, CAS conflicts, `not_writer`, sharing/org rules | view-and-export canvas; changes go through the working files and a re-seed; `<helmet><style>` CSS variables replace inline-style-only authoring |
| toolbar PNG/PDF export (rasterized JPEG pages) | `driver.mjs export` via headless Chromium: PNG per artboard + one vector PDF (with explicit file manifest and stale-PDF cleanup) |
| "you will not normally see the canvas" | `driver.mjs check`/`shot` (including `--full` for responsive reflow) render every artboard and report what screenshots miss |
| `upload_asset`, `_blob/<id>` references | removed; images and fonts are seeded as base64 files entries |
| Google Fonts as the one allowed network host | network opened up (user's choice): the CSP allows http/https fonts, stylesheets, scripts, images, media, `fetch`/WebSockets; `check` lists requests as info and failed ones as warnings |
| reading a live canvas via `Artifact action:"read"` / WebFetch | `--extract` on the local file |
| `consent`/`revoke`/`login`/`sync`/`import`/`status` -> claude.ai/design, `/design-sync`, DesignSync, ClaudeDesign tools | removed; local-only viewer |
| "Do not recreate copyrighted designs" rule (keyed on the account's email domain) | removed at the user's request |
| ask-first intake (`data-artifact-ask-first-intake-form-instructions.md`) in the claude.ai Visualizer question form | repo-grounded fast path when tokens/brief exist; otherwise 1–3 high-impact questions via host question tool or numbered chat fallback |

Upstream companion prompts consulted and not carried over (all cloud-bound):
`tool-description-claudedesign.md`, `tool-description-designsync.md`,
`system-reminder-*design-canvas*-appifactrepl-workflow.md`,
`tool-description-artifact-design-*`.
