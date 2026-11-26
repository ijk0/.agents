# Assets, commands, and troubleshooting

## What lives where

Everything delivered to the user lives in one seeded `.html` file:

- **Viewer and runtime** (`payload.template.html` in the skill directory): never
  paste or hand-edit a copy; always seed a fresh copy with `seed-canvas.mjs`.
- **Design content** (`files` in `<script type="application/json"
  id="appifact-doc">`): basename -> `.dc.html` source. Every `.dc.html` entry
  renders as an artboard, including `<dc-import>` child components.
- **Canvas layout** (`canvas.json` entry; see [format.md](format.md)): artboard
  coordinates, pages, sticky notes, and `launch` view. Seed it whenever a canvas
  has more than one artboard.
- **Images** (`--image`): stored as bare base64 strings under their exact
  basename (the runtime adds `data:<mime>;base64,`). Supported: `.png .jpg .jpeg
  .gif .webp .avif .bmp .svg`. Warns above 512 KB and refuses above 8 MiB;
  downsample oversized bitmaps (`sips -Z 1600 in.jpg --out out.jpg` on macOS,
  `magick in.png -resize 1600x out.png`, or Pillow).
- **Fonts** (`--font`): `.woff2 .woff .ttf .otf` stored as base64 and referenced
  from `@font-face { font-family: "Brand"; src: url("./Brand.woff2"); }` in
  `<helmet><style>`. System fonts (`driver.mjs fonts`) and online font CDNs
  (`<link rel="stylesheet">` in `<helmet>`) also work; embed files that must
  render offline or across machines.
- **Asset reference rules**: reference seeded files by **exact basename** (no
  subdirectory prefixes like `images/hero.png`), with double-quoted `src="logo.png"`
  / `src="./logo.png"` in HTML or `url("./logo.png")` in CSS.

## Known limits

- View, tweak-preview, and driver export only: there is no WYSIWYG properties
  panel, inline text editing, undo/redo, or in-browser Save. Tweak-chip edits
  and dragged artboards live in that tab until reload; `Copy settings` in Help
  exports those values as JSON so the agent can persist them into working files.
- Artboards are isolated sandboxes: runtime state, tweak values, and storage do
  not cross artboards (`localStorage`/`sessionStorage` throw `SecurityError`).
- PNG/PDF export runs via `driver.mjs export`, not an in-canvas button. Vector
  PDF text is selectable except when set in `system-ui` / `-apple-system` on
  macOS (CoreText outlines system UI glyphs without a searchable text layer —
  choose a named or embedded font family when searchable PDF text matters).
  Sticky-note annotations are not included in PNG/PDF exports.
- Linked HTTP(S) resources require connectivity when viewing or exporting.

## Driver and helper reference

Both scripts run on `node` (>=22, built-in `WebSocket`) or `bun` with zero npm
dependencies, including when invoked through a symlinked `.agents/skills/`
install.

- `seed-canvas.mjs` performs pure file I/O and runs inside standard terminal
  sandboxes.
- `driver.mjs` spawns a headless Chromium-family browser with a throwaway
  profile (macOS: `ego lite`, `Google Chrome`, `Chromium`; Linux:
  `google-chrome`, `chromium`; Windows: Chrome or Edge; override with
  `LOCAL_DESIGN_BROWSER=<binary>`) and uses loopback sockets (`127.0.0.1`) for
  CDP and native PDF pagination. Under terminal sandboxes (such as Codex
  Seatbelt or Antigravity sandbox), run `driver.mjs` with unsandboxed/escalated
  permissions. `open` uses `ego lite` on macOS when present (override with
  `LOCAL_DESIGN_APP=<app>`), falling back to the system default browser on
  macOS, Linux (`xdg-open`), and Windows (`start`).

| command | what it does |
|---|---|
| `seed-canvas.mjs --template T --out O --title "Name" --artboard F... [--image F]... [--font F]... [--canvas canvas.json]` | seed a fresh portable `.html` canvas |
| `seed-canvas.mjs --check O` | structural & static lint check (`ok: "Title" - files`) |
| `seed-canvas.mjs --extract O --to <fresh dir>` | extract `.dc.html`, `canvas.json`, images, and fonts without overwriting |
| `driver.mjs check O [--board F]... [--theme light\|dark] [--tweak K=V]... [--scale N] [--shots DIR]` | render artboards headless, diagnose clipping/errors/missing assets/font fallbacks, write PNGs + `_canvas.png`; exit 1 on errors |
| `driver.mjs shot O --board F [--click CSS \| --fill CSS=TEXT \| --press KEY]... [--tweak K=V]... [--width W --height H] [--full] [--theme dark] [--shots DIR]` | screenshot one artboard initially (`step0`) and after each interaction step; `--full` captures full scroll height |
| `driver.mjs shot O --canvas [--view '#focus=F' \| '#page=ID&fit'] [--shots DIR]` | screenshot the outer canvas viewer |
| `driver.mjs export O [--to DIR] [--scale 2] [--board F]... [--no-png] [--no-pdf]` | write `@2x` PNG per artboard + combined `<slug>.pdf`, printing `exported:` paths; exits 1 if errors or multi-board PDF merge fails |
| `driver.mjs open O [--view '#focus=F']` | open unmodified current-template canvas in browser |
| `driver.mjs fonts [filter]` | list installed font families on this machine |

### Inspecting screenshots and PDFs across harnesses

- **Screenshots** default to `$TMPDIR/local-design-shots/<slug>/`. Pass
  `--shots <dir>` inside the workspace or scratch directory when non-workspace
  file reads prompt for approval. Inspect PNGs with your host's multimodal tool
  (`view_image` in Codex, `read_file` in Antigravity).
- **Exported PDFs** land in `<slug>-export/<slug>.pdf` (if no PDF joiner
  — macOS `PDFKit`, `qpdf`, or `pdfunite` — is available on a multi-artboard
  export, any stale `<slug>.pdf` is deleted, individual PDFs are written to
  `<slug>-export/pdf/`, and the command exits `1`). Antigravity's `read_file`
  reads `.pdf` directly; in hosts whose image viewer only accepts bitmap images
  (such as Codex `view_image`), rasterize pages before inspecting pagination:
  `pdftoppm -png -r 144 <slug>-export/<slug>.pdf <shots-dir>/page`.

### Driving the live viewer in a browser tool

The viewer sets `window.__ldReady = true` once visible artboards settle and
accepts `#focus=<file>`, `#page=<id>`, and `#fit` URL fragments. Tweak controls
live at `.ld-swatch[title="#hex"]` and `.ld-chip input|select|textarea`, the
page switcher is `#ld-pages`, and an artboard's expand button is
`.ld-board[data-file="Main.dc.html"] .ld-strip .ld-btn`. Expand an artboard
(`#focus=Main.dc.html`) before clicking controls inside it so selectors do not
hit a hidden stage iframe copy.

These selectors work with any browser automation tool (Antigravity `/browser`,
Playwright/CDP, or `ego-browser`). Example with `ego-browser` when installed:

```bash
ego-browser nodejs <<'EOF'
const task = await taskSpace("design: Pricing Card");
const page = task.page("p1");
await page.goto("file:///abs/path/pricing-card-exploration.html#focus=Main.dc.html");
await page.waitForFunction(() => window.__ldReady === true, undefined, { timeout: 20000 });
console.log(await page.snapshot());
await task.finish({ keep: ["p1"] });
EOF
```

## Troubleshooting

- **`error: --title "Design" is generic` / `--out "index.html" is generic`**:
  name the deliverable specifically after the user's subject.
- **`canvas.json refused: ... lists an artboard that was not passed`**: pass
  every listed `.dc.html` with `--artboard` or remove stale entries from
  `canvas.json`.
- **`missing file: hero.png`**: pass `--image hero.png` when seeding and
  reference `src="hero.png"` (exact basename, double-quoted, no subdirectory).
- **`font "X" is not installed here`**: choose an installed family
  (`driver.mjs fonts`) or embed a font file with `--font` + `@font-face`.
- **`the artboard never signalled ready`**: restore `<script
  src="./support.js"></script>` in `<head>` and check for syntax errors in
  `<script data-dc-script>`.
- **`browser did not start` / `Operation not permitted`**: re-run `driver.mjs`
  outside the terminal sandbox, or set `LOCAL_DESIGN_BROWSER` to a valid
  Chromium/Chrome binary.
- **`combined PDF ... was not created: no PDF joiner found`**: install `qpdf`
  or `poppler` (`pdfunite`) on Linux/Windows (macOS uses built-in Quartz
  `PDFKit` via `osascript` when `/usr/bin/osascript` is on `PATH`).

## Maintaining this skill

Run from the repository root:

```bash
node --test skills/local-design/tests/seed.test.mjs skills/local-design/tests/browser.test.mjs
```
