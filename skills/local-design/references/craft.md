# Design for the task

Use this when choosing a visual direction or checking usability. The user's
brief wins. Existing product conventions govern extensions; an explicitly
requested redesign may replace them. Font and palette choices serve the
surface rather than universal bans.

## Choose the purpose

| Purpose | Typical work | Default priorities |
|---|---|---|
| Operate | Dashboards, settings, forms, internal tools | Familiar controls, scanability, useful density, clear state feedback |
| Persuade | Landing pages, campaigns, pricing, posters | Concrete offer, credible proof, deliberate focal hierarchy, one primary action |
| Read | Reports, documentation, long-form print/docs | Reading rhythm, clear navigation, labeled tables, clean pagination |
| Experience | Portfolios, galleries, editorial showcases | Let the work lead; strong spatial pacing; quiet surrounding chrome |

Choose per surface: a product's marketing page can Persuade while its settings
Operate. When no design system exists, commit to a cohesive palette, type pair
(or single expressive family), and spacing rhythm before writing markup.

## Operate

- One legible family can carry headings, controls, and data. System fonts and
  clean sans/mono pairs work well; apply `font-variant-numeric: tabular-nums`
  wherever numbers align or update.
- Match control heights, radii, border weight, and interaction conventions
  across artboards. Reserve accent color for primary actions, active selection,
  and semantic status.
- Represent requested default, hover, focus, active, disabled, loading, empty,
  and error states. Loading states preserve layout stability; error states keep
  user input intact and name the recovery action.
- Reflow structurally at phone widths (`390×844`): stack multi-column grids via
  `@media`, simplify navigation, and handle wide tables deliberately (horizontal
  scroll container or stacked key-value cards) without shrinking text below
  legible sizes.
- Use motion to clarify state transitions rather than entrance choreography.

## Persuade

- Lead with a specific value proposition, a clear visual focal point, and one
  unmistakable primary action. Build supporting sections around real buyer
  questions and supplied proof rather than generic three-card filler.
- Commit to deliberate typographic scale contrast (e.g. a decisive hero headline
  paired with calm, readable body copy) and intentional surface hierarchy —
  avoid flat wireframe-like stacks of identical 1px gray boxes.
- Use supplied facts verbatim; mark missing prices, dates, metrics, or quotes as
  explicit placeholders, and call out sample data used for interactive toggles
  at handover.
- Present multiple visual directions only when requested; once chosen, build the
  selected deliverable in `Main.dc.html`.

## Read and print

- Establish a comfortable line measure (~60–75 characters), unmistakable heading
  hierarchy, and self-explanatory table headers with units. Never invent
  statistics or filler sections.
- Use fixed artboards (`"print": "fixed"`) for posters and explicitly paginated
  spreads; use one `"print": "flow"` artboard for multi-page documents whose
  copy should paginate naturally.
- Author physical sizes at 96 CSS px/in: A4 `794×1123`, Letter `816×1056`, A5
  `559×794`, Tabloid `1056×1632`. Put `box-sizing: border-box` on fixed roots.
  Body copy typically starts around `12pt`/`16px`; posters require decisive
  display scale readable from distance.
- Verify trifold panel order: outside face is inside-flap, back-cover,
  front-cover (left to right); inside face is the three-panel spread.
- On flowing print documents, set `@page` margins and `break-inside: avoid` on
  callouts, figures, and rows that must stay whole. Always inspect the exported
  PDF page breaks and final page — a single tall PNG cannot verify pagination.
- Prefer named or `--font`-embedded families over `system-ui` when exported PDF
  text must remain selectable and searchable.

## Experience

Give the featured work the opening viewport. Keep navigation, captions, and
filters discoverable without competing visually with the subject. Pair any
choreographed motion with a `prefers-reduced-motion: reduce` fallback that
preserves meaning.

## Shared acceptance checks

- **Content:** Every requested element is present; claims come from the brief or
  carry a visible placeholder; targeted edits respect scope boundaries.
- **Keyboard & semantics:** Primary flows work by keyboard with visible
  `:focus-visible` outlines, semantic `<button>`/`<a>`/`<label>` elements,
  Escape/back handling, and meaningful `alt` text.
- **Contrast:** Target >=4.5:1 for body text and >=3:1 for large text and
  essential control boundaries; never rely on color alone for status.
- **Motion:** Honor `@media (prefers-reduced-motion: reduce)`.
- **Responsive:** Verify both desktop and phone (`--width 390 --height 844
  --full`) for web/app surfaces, keeping touch targets >=44×44 px on mobile.
- **Interaction:** Exercise state changes, form input, and edge states via
  `driver.mjs shot` steps — an initial-state screenshot never proves a prototype
  works.
- **Assets:** Confirm zero broken images or unexpected font fallbacks in
  `driver.mjs check`; embed assets required for offline portability.
