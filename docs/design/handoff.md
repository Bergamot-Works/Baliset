---
title: Baliset - Design Handoff
status: draft
created: 2026-12-11
tags: [baliset, design, handoff]
---

# Baliset web UI: design hand-off (Stage 2 prototype)

Companion to [the charter](../charter.md), [the Claude Code handoff](../handoff.md) and [the project plan](../plan.md).

Direction: **Slate palette, Soft intensity**. Flat hairline cards, key-cap buttons with a 2px offset shadow, 1.5px control borders, highlighter-marker word in page titles. Prototype lives in the "Baliset prototype" artifact (single-file React). `#/system` inside it renders these tokens live.

**The prototype is a visual and behavioral reference, not code to ship.** Its components are hand-built. Production builds the same look on React Aria Components with plain CSS (section 7, decided 2026-12-11).

## 1. Tokens

Single source: `STRUCT`, `SOFT`, `COLORS` objects; CSS custom properties are generated from them under `.app[data-mode="light|dark"]`. In production these become a hand-written `tokens.css` (section 7).

### Colour

| token                | light             | dark              |
| -------------------- | ----------------- | ----------------- |
| background           | #EDF0F4           | #12161D           |
| foreground           | #141A24           | #EDF1F7           |
| card                 | #FAFBFD           | #1A1F28           |
| muted                | #E1E6ED           | #242B36           |
| muted-foreground     | #4F5B6C           | #B2BCCB           |
| border               | #141A24           | #76849A           |
| hairline             | #CFD6E0           | #2D3544           |
| primary / on-primary | #1E5FD8 / #FFFFFF | #6AA6FF / #0B1220 |
| accent / on-accent   | #F5C84B / #141A24 | #F5C84B / #141A24 |
| destructive          | #B3261E           | #FF8A80           |
| success              | #1E7A44           | #6BD38E           |
| warning              | #8A5300           | #F5C84B           |
| sidebar / on-sidebar | #E4E9F0 / #141A24 | #0F131A / #EDF1F7 |
| ring (focus)         | #7A3FD0           | #F5C84B           |
| grid                 | #DCE2EA           | #262D39           |
| heat-lo / heat-hi    | #FAFBFD / #1E5FD8 | #1A1F28 / #6AA6FF |

### Chart series (fixed order, never cycled)

|         | light   | dark    | dash      | marker   |
| ------- | ------- | ------- | --------- | -------- |
| chart-1 | #2563C9 | #5B97F0 | solid     | circle   |
| chart-2 | #D98A1F | #D08E24 | dashed    | square   |
| chart-3 | #0B8F86 | #2FB0A6 | dotted    | diamond  |
| chart-4 | #7A3FD0 | #9C7CE8 | dash-dot  | triangle |
| chart-5 | #C2406F | #E0587F | fine dots | cross    |

Validated with the dataviz `validate_palette.js`: both modes pass. Light amber is 2.67:1 against the surface (WARN), so identity must also come from pattern, labels and the data-table toggle. Anything past 5 series folds into "Other".

### Structure

radius 6px; chip radius 999px; control/row height 32px; card padding 14px; body 14px, dense 13px, caption 12px; h1 28px/800, -0.02em; label tracking .08em.
Soft elevation: `hair 1px`, `bw 1.5px`, `panel-border` = 38% border into hairline, `ctl-border` = border, `card-shadow none`, `btn-shadow 2px 2px 0 border`, hover `1px 1px 0` + 1px offset, press 2px offset (shadow flat).

### Type

Display: Bricolage Grotesque. Body: Instrument Sans. Mono: JetBrains Mono (labels, ids, numbers). Production should self-host all three (no third-party requests).

## 2. Components

The prototype column is what exists in the artifact. The last column is the React Aria Components (RAC) building block each should wrap in production. Component names are from memory of the RAC API; check them against the current docs before building, and record any substitution in an ADR.

| Component                 | Prototype export                                    | Key props                                             | Notes                                                                                | Production base (RAC)                                                                                                           |
| ------------------------- | --------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Button                    | Btn                                                 | kind primary/hi/danger/ghost/flat, sm, icon, iconOnly | key-cap shadow; press and hover offsets driven by `[data-pressed]`, `[data-hovered]` | Button                                                                                                                          |
| Input, Field              | Input, Field                                        | label, hint, error, mono                              | label always visible                                                                 | TextField, Label, Input, Text (description), FieldError                                                                         |
| Select                    | Select                                              | label, options, hideLabel                             | prototype uses a native select                                                       | Select, Popover, ListBox (native select is an acceptable fallback on mobile)                                                    |
| Segmented                 | Seg                                                 | label, options                                        | aria-pressed group                                                                   | ToggleButtonGroup / ToggleButton                                                                                                |
| Tabs                      | Tabs, TabPanel                                      | options, idBase                                       | arrow/Home/End; RTL-aware                                                            | Tabs, TabList, Tab, TabPanel                                                                                                    |
| Card                      | Card                                                | title or label, right, headLeft, pad                  | hairline, no shadow                                                                  | none (plain element)                                                                                                            |
| Filter chip               | Chip, AddFilter, FilterChips                        | k, v, onRemove                                        | remove is a real button                                                              | TagGroup, Tag; AddFilter uses Popover + ComboBox                                                                                |
| Tag                       | Tag                                                 | kind ok/warn/bad/info/vio                             | text always present                                                                  | none (plain element)                                                                                                            |
| Table                     | .tbl                                                | caption, th scope, .n                                 | 32px rows, tabular numerals                                                          | TanStack Table for logic; render as a semantic table. Decide in an ADR whether RAC Table is needed for grid keyboard navigation |
| Chart frame               | TimeChart, FunnelChart, Sankey, HistChart, MiniBars | labels, series, prev, kind, stacked                   | colour+pattern+dash+marker; data-table twin                                          | none (see section 4)                                                                                                            |
| Heatmap                   | heat table                                          | cell values                                           | HTML table, ink by contrast                                                          | none                                                                                                                            |
| Empty / error             | EmptyState, ErrorState                              | title, body, actions, code                            |                                                                                      | none                                                                                                                            |
| Gate                      | Gate                                                | h, empty, error                                       | loading/empty/error wrapper                                                          | none                                                                                                                            |
| Menu                      | Menu                                                | items                                                 | arrows, Escape                                                                       | MenuTrigger, Menu, MenuItem, Popover                                                                                            |
| Dialog                    | Dialog, Confirm                                     | title, footer, danger                                 | focus trap                                                                           | ModalOverlay, Modal, Dialog                                                                                                     |
| Switch / radio / checkbox | Switch, .radio, .chk                                | label, hint                                           | radios are cards for long descriptions                                               | Switch, RadioGroup, Radio, Checkbox                                                                                             |
| Banner                    | .banner, PrivacyBanner                              | kind                                                  | status role                                                                          | none (`role="status"`)                                                                                                          |
| Command palette           | Palette                                             | grouped items                                         | combobox + listbox, Cmd/Ctrl-K                                                       | ComboBox or Autocomplete inside a Modal (check current API)                                                                     |
| Date range                | select of presets                                   |                                                       | custom range not built in the prototype                                              | DateRangePicker, RangeCalendar                                                                                                  |
| Toast                     | toast in context                                    |                                                       |                                                                                      | Toast region (check current API)                                                                                                |
| Tooltip                   | not built                                           |                                                       | needed for icon-only buttons and truncated values                                    | Tooltip, TooltipTrigger                                                                                                         |

## 3. Screens (hash routes)

Explore, Funnels, Retention (heatmap + curves), Paths (Sankey), Dashboards (shared date range and filters), Users and user profile (masked email, reveal writes audit, erase, identity merge/unmerge), Tracking plan (enforcement reject/warn/quarantine, versions, violations), Settings (Privacy, SSO SAML/OIDC, SCIM, Roles matrix, Audit), `#/system`.

## 4. Chart-layer swap contract

Charts are SVG components behind a small API so TanStack Charts (pending the charter spike) can replace them:

- `TimeChart`: labels[], series[{name,values}], optional prev period, kind line/area/bar, stacked, spark mode; emits cursor index; keyboard cursor + aria-live readout.
- `FunnelChart`: steps[], series[], total, active/setActive.
- `Sankey`: nodes/links per column from `sankeyData(mode, event, topK)`; nodes focusable with aria-labels.
- `SeriesTable`: data-table twin for every chart.
  A replacement must keep: pattern/dash/marker per series, arrow-key cursor, readout, table toggle, logical (RTL-mirrored) coordinates.

## 5. Accessibility, i18n, RTL

- Every visible string goes through `t()`; the prototype's "Text length +40%" is a pseudo-locale. Hand-off: wire Paraglide.
- Logical CSS properties throughout; `dir="rtl"` mirrors layout and charts. React Aria Components handle RTL for keyboard behavior (arrow keys, tab order) and date and number formatting when given the active locale (via its I18nProvider); our CSS must still mirror correctly with logical properties only.
- Focus ring is a distinct colour (violet light, amber dark); route change moves focus to `<main>`; skip link present. Style focus from RAC's `[data-focus-visible]`.
- Contrast pairs computed live on `#/system`.

## 6. Verified vs not

Verified: SSR render of 259 screen x state x theme x direction combinations, 0 failures; real-viewer screenshots of light and dark across Funnels, Paths, Retention (RTL, dark), Dashboards, Users, a profile, SSO settings and the empty state; no console errors.
Not verified or not built: Loading and Error states by eye, command palette and dialogs visually, narrow/mobile widths, real RTL strings, screen-reader testing, dashboard layout editing, self-hosted fonts. Data is fake and seeded.
The prototype's hand-rolled Menu, Dialog, Tabs and command palette are not production-grade accessibility. Replacing them with React Aria Components is the point of section 7; re-run keyboard and screen-reader checks after the port.

## 7. Styling and primitives (decided 2026-12-11)

**Primitives: React Aria Components.** Headless and unstyled. Chosen for accessibility, internationalization and RTL depth, which match the WCAG AA, localization and RTL requirements. Cost: more verbose than Radix or Base UI. Alternatives considered: Radix, Base UI (lighter), shadcn/ui (Tailwind-styled, would need heavy overriding for the Soft look), RetroUI and other styled kits (rejected: pull in Tailwind and a look we would override).

**Styling: plain CSS, no framework.**

1. Design tokens live in one `tokens.css` as custom properties: light and dark under `[data-mode]` (or `prefers-color-scheme` plus an override). Values are in section 1.
2. One CSS Module per component for scoping, so editing a button cannot break a report page. A single `@layer`-ordered stylesheet (tokens, base, components, screens) is an acceptable alternative at this size; choose one and record it in an ADR.
3. Style states with RAC data attributes: `[data-pressed]`, `[data-hovered]`, `[data-focus-visible]`, `[data-selected]`, `[data-disabled]`, `[data-invalid]`. Check the attribute names against the current RAC docs.
4. Logical properties only (`margin-inline-start`, `inset-inline-end`, `text-align: start`). No `left`/`right` in component CSS.
5. Our components wrap RAC and keep the prop API in section 2. Screens import only our components, never RAC directly, the same way charts sit behind a swappable layer.
6. Fonts self-hosted. No third-party requests from the app.
7. No Tailwind, no CSS-in-JS runtime, no component kit.

Why not Tailwind: it was the first suggestion (for contributor familiarity), but the prototype is already plain CSS on custom properties, RAC state selectors are data attributes (clean in CSS, noisy as utility variants), and plain CSS has the lowest barrier for contributors and no build-time dependency on a framework.

**Port plan for Claude Code:** extract the prototype's tokens and `base.css` into `tokens.css` and per-component modules; rebuild primitives on RAC one at a time (Button, fields, Select, Tabs, Menu, Dialog first); keep the chart layer as is until the TanStack Charts spike is done; keep `#/system` as a living style page (Storybook is not required).

## 8. Tickets

Design work is tracked in GitHub issues #34 to #54 (design system, screens, follow-ups). Order of work is in [the project plan](../plan.md).
