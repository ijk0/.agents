# Design Components and canvas layout

Read this before authoring `.dc.html` or changing artboard layout.

## Artboards and canvas.json

Every `.dc.html` file is an artboard on the canvas: click its title to
select it, drag the title to move it (a move lasts until the tab
reloads - layout lives in `canvas.json`), double-click the title or
use its expand button to see it alone; click into an artboard to
select it and make it live (its controls work). Space-drag or drag the
background pans; Ctrl/Cmd-wheel or pinch zooms; `0` fits, `1` is 100%.

`canvas.json` is the layout manifest, a `files` entry:

```json
{
  "artboards": [
    { "file": "Hero.dc.html", "x": 0, "y": 0, "w": 880, "h": 560 },
    { "file": "Main.dc.html", "x": 960, "y": 0, "w": 560, "h": 640, "is_interactive": true }
  ],
  "annotations": [
    { "id": "brief-summary", "x": 40, "y": -120, "w": 240, "text": "Sticky-note text" }
  ],
  "launch": { "view": "canvas" }
}
```

- `x`/`y`/`w`/`h` are CSS px on the infinite canvas (zoom 1). Leave
  >=80 px between frames in a row and >=120 px between rows - the name
  strip and tweak chips sit above each frame; the helper warns when
  two overlap. `w`/`h` set the FRAME size - they neither scale nor
  crop, so match them to your root element's intended size (common
  frames: phone 390×844, desktop 1440×900, print sizes in
  [craft.md](craft.md)). `$preview` in `data-props` is a component-level
  size fallback when `canvas.json` omits that artboard; setting both to
  the root's size is good practice. Optional per-artboard fields:
  `title` (cosmetic header rename; the file stem stays the identity),
  `expand` (`"fit"` default - shrinks to fit the window | `"fill"` -
  resizes the frame to the window and scrolls, so give it a fluid-width
  root), `print` (`"fixed"` default | `"flow"`), `page` (see `pages`;
  omit on a single-page canvas), and `is_interactive` (`true` on an
  artboard with working controls).
- **Print design** is first-class: fixed-pagination pieces (brochures,
  posters, one-page docs) are a SERIES of single-page artboards, one
  per page, `"print": "fixed"` (or omitted); document-like pieces
  (memos, reports) are a SINGLE flowing artboard with `"print":
  "flow"` - PDF export prints a fixed artboard as one page and
  paginates a flow one (at the paper size its width implies: 794 ->
  A4, 816 -> Letter, 559 -> A5, 1056 -> Tabloid, else √2 tall). Give a
  flow artboard `@page { margin: 16mm 0; }` and `break-inside: avoid`
  on blocks that must not split.
- Omitted `.dc.html` files get slots appended; an omitted `canvas.json`
  lays everything out in one row. Artboard STEMS are unique
  (case-insensitively; the helper refuses duplicates). **No `.dc.html`
  entry can be hidden from the canvas** - imported component files are
  artboards too; place them deliberately (e.g. a component row below the
  main screens).
- `launch` picks the view a fresh open lands on - exactly two shapes:
  `{"view": "canvas"}` (optional `"page": "<a listed page id>"`; absent
  = the entry artboard's page) and `{"view": "focused", "file": "<a
  listed artboard>"}` (that artboard alone; no `page`). When
  `canvas.json` has `pages`, set `launch` to `{"view": "canvas",
  "page": "<id of the page you just added or changed>"}` on every seed
  and re-seed.
- `annotations` are sticky notes - top-level, manifest-only, no
  backing file. Each is `{id, x, y, w, text}` plus optional `page` (set
  `page` on every note on a multi-page canvas) and style keys (`kind`,
  `size` `"small"|"large"`, `bold`, `italic`, `color`). `id` is 1-40
  letters, digits, `-`/`_` (unique, at most 200); `w` is 120-2000
  (height auto-fits, no `h`); `text` is ONE plain string (`\n` for
  newlines, ~5000 chars). Notes are not exported to PNG/PDF. Omit when
  unused.
- `pages` (optional) splits the canvas into named pages (`[{"id":
  "flows", "name": "Flows"}, {"id": "components", "name":
  "Components"}]`, at most 40, each `{id, name}`). Omit `pages` for a
  single-page canvas. Use pages for separable sets (flows vs. component
  sheet, v1 vs. v2), not to paginate print pieces.

## Authoring .dc.html sources

A Design Component is a self-contained HTML file compiled by the bundled
runtime:

```html
<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <script src="./support.js"></script>
</head>
<body>
<x-dc>
<helmet>
  <style>
    :root { --bg: #fffdf8; --ink: #1c1917; --line: #e7e5e4; }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--ink); font-family: system-ui, sans-serif; }
    a { color: var(--accent, #b45309); } a:hover { color: #92400e; }
    .stack { padding: 32px; display: flex; flex-direction: column; gap: 12px; }
    .title { margin: 0; color: var(--accent, #b45309); }
  </style>
</helmet>
<div class="stack" style="--accent: {{accent}}">
  <h1 class="title">Seasonal Tasting</h1>
  <sc-for list="{{items}}" as="item" hint-placeholder-count="2">
    <div>{{item.label}}</div>
  </sc-for>
</div>
</x-dc>
<script data-dc-script data-props='{"accent":{"editor":"color","default":"#b45309"}}'>
class Component extends DCLogic {
  renderVals() {
    return { accent: this.props.accent ?? '#b45309', items: [{ label: 'First course' }, { label: 'Main course' }] };
  }
}
</script>
</body>
</html>
```

Core authoring rules:

- Keep `<script src="./support.js"></script>` in `<head>` EXACTLY - the
  viewer replaces it with the inline runtime at render time. `<body>`
  holds only `<x-dc>` and the optional `<script data-dc-script>`.
- Omit `<script data-dc-script>` completely on static artboards (an
  empty `<script data-dc-script>` reports an error); `class Component
  extends DCLogic {}` suffices when you only want `$preview` or tweak
  props.
- **Stylesheets and CSS variables first**: put design tokens (`:root` or
  root-scoped custom properties), flex/grid layouts, `:hover` /
  `:focus-visible` / `:active`, `@media` responsive breakpoints, and
  `prefers-reduced-motion` rules in `<helmet><style>`. Bind tweak tokens
  once on a root container via CSS custom properties (`style="--accent:
  {{accent}}"`), and reserve element inline `style` for genuinely
  per-item dynamic values. Do NOT load runtime JIT CSS script CDNs (such
  as Tailwind Play CDN) - dynamically hoisted external scripts can
  finish after `window.__dcReady`, producing unstyled screenshots.
- Quote every HTML attribute and close every non-void HTML element
  explicitly (inside `<svg>`, standard XML self-closing `<path ... />`
  is fine).
- **Tweaks are levers, not copy.** Every `data-props` entry with an
  `editor` becomes a tweak chip above the artboard. Declare only a few
  high-leverage switches (theme/density mode, variant enum, count) or
  shared tokens (primary accent, spacing scale). Keep ordinary headings
  and body copy as literal HTML text unless the user asks for editable
  text controls.
- Always style `a` and `a:hover` in `<helmet><style>` so links do not
  fall back to default browser blue.
- Follow the project's icon system; use clean inline `<svg>` for new
  icons so they scale and inherit `currentColor`.
- **Opaque-origin sandbox**: artboards execute without
  `allow-same-origin`. Keep interactive state in `this.state` -
  `localStorage`, `sessionStorage`, `indexedDB`, and `document.cookie`
  throw `SecurityError`.

## Quick syntax card

- **Holes**: `{{ path }}` is a dotted identifier lookup only
  (`{{ user.name }}`, `{{ items.length }}`, `{{ $index }}`, or literals
  like `{{ true }}`). Never write expressions (`{{ a + b }}`,
  `{{ !x }}`, `{{ fn() }}`, `{{ x ? 'a' : 'b' }}`) or bracket indexing
  (`{{ items[0].name }}`) - they fail validation and render empty.
  Operators outside braces are plain text (`style="color: {{x}} ? 'a' :
  'b'"` produces invalid CSS). Precompute values in `renderVals()`.
- **Attributes**: `x="literal"` -> string; `x="{{ path }}"` -> raw JS
  value (number, function, ref, style object; `true` -> empty attribute,
  `false`/`null`/`undefined` -> omitted except `aria-*`/`data-*`);
  `x="a {{p}} b"` -> interpolated string (including CSS custom
  properties like `style="--accent: {{accent}}"`). `className`/`htmlFor`
  alias `class`/`for`.
- **Events**: whole-value attributes in `onEvent="{{ handler }}"` form
  map directly to native DOM `addEventListener(event.toLowerCase())`
  (`onDoubleClick` maps to `dblclick`). Use `onClick` for buttons/pills,
  **`onInput`** for live `<input>`/`<textarea>` typing (`onChange` fires
  on native DOM `change`, i.e. blur or `<select>`/checkbox changes, NOT
  React's per-keystroke alias), `onKeyDown`, and `onSubmit` (call
  `e.preventDefault()` in submit handlers). For loop items, attach
  per-item closures in `renderVals()`:
  `items: xs.map((x) => ({ ...x, pick: () => this.setState({ picked: x.id }) }))`,
  then bind `onClick="{{ item.pick }}"`.
- **Control flow**: `<sc-if value="{{ cond }}"
  hint-placeholder-val="{{ true }}">...</sc-if>` branches;
  `<sc-for list="{{ items }}" as="item" hint-placeholder-count="3">`
  repeats with `{{ item.x }}` and `{{ $index }}` in scope. Keep the
  `hint-*` attributes. **Never** place `<sc-for>` or `<sc-if>` directly
  inside `<table>`, `<thead>`, `<tbody>`, `<tr>`, or `<select>` - the
  HTML parser strips custom elements there; build data tables from CSS
  grid/flex rows when repeating or branching rows.
- **Logic class**: plain classic JS (no TypeScript annotations, no ES
  `import`/`export`); must define `class Component extends DCLogic`.
  Provides `this.props`, `this.state`, `this.setState(patch, cb)`,
  `this.forceUpdate(cb)`, `componentDidMount`, `componentDidUpdate`,
  `componentWillUnmount`, and `renderVals()`. Supports `ref="{{ myRef }}"`
  with `{ current: null }` or a callback.
- **`data-props` editors** (single-quoted on `<script data-dc-script
  data-props='...'>`): per-prop `{"editor": "text"|"color"|"int"|
  "float"|"range"|"boolean"|"enum"|null, "default": ..., "label": "..."}`
  plus `options` for `enum` (or 3–4 hex swatch strings on `color`),
  `min`/`max`/`step`/`unit` for numeric/range editors. Always fall back
  with `this.props.x ?? defaultVal` in `renderVals()`. `$preview:
  {"width": W, "height": H}` sets fallback frame dimensions.
- **`data-props` escaping**: single-quote `data-props='...'`. Inside it,
  write `&amp;` for `&`, `&#39;` for `'`, and standard JSON `"` for
  double quotes. Raw UTF-8 characters (`·`, `—`, CJK, accented letters)
  need no escaping.
- **Multi-line text props**: `{{ hole }}` renders a DOM text node (HTML
  tags are escaped). Pair `\n` in the string with `white-space: pre-line`
  on the element so line breaks render.
- **Child DCs**: `<dc-import name="Card" item="{{ it }}"
  hint-size="100%,120px"></dc-import>` mounts sibling `Card.dc.html`
  (kebab-case attrs become camelCase `this.props`). Always pass
  `hint-size`, never self-close `<dc-import />`, and never write
  `<Card />`. A child's `<helmet>` styles hoist into the host artboard's
  `<head>`, so scope child CSS selectors under a component root class.
