# Baliset design language

Visual direction for the web UI: Slate palette, Soft intensity, light and dark.

How to use: `tokens.css` is the source of every value on this page. Open `preview.html` in a browser to see it rendered, with light/dark and LTR/RTL toggles. Change a value in `tokens.css` only; this document and the preview follow it.

## Direction

- Slate palette, Soft intensity.
- Flat hairline cards with no shadow.
- Key-cap buttons with a 2px offset shadow.
- 1.5px control borders.
- A highlighter-marker word in page titles.

## Colour

Token names are CSS custom properties in `tokens.css`. Light is the default; `[data-mode="dark"]` switches to dark.

| Token                      | Light     | Dark      |
| -------------------------- | --------- | --------- |
| `--color-background`       | `#EDF0F4` | `#12161D` |
| `--color-foreground`       | `#141A24` | `#EDF1F7` |
| `--color-card`             | `#FAFBFD` | `#1A1F28` |
| `--color-muted`            | `#E1E6ED` | `#242B36` |
| `--color-muted-foreground` | `#4F5B6C` | `#B2BCCB` |
| `--color-border`           | `#141A24` | `#76849A` |
| `--color-hairline`         | `#CFD6E0` | `#2D3544` |
| `--color-primary`          | `#1E5FD8` | `#6AA6FF` |
| `--color-on-primary`       | `#FFFFFF` | `#0B1220` |
| `--color-accent`           | `#F5C84B` | `#F5C84B` |
| `--color-on-accent`        | `#141A24` | `#141A24` |
| `--color-destructive`      | `#B3261E` | `#FF8A80` |
| `--color-success`          | `#1E7A44` | `#6BD38E` |
| `--color-warning`          | `#8A5300` | `#F5C84B` |
| `--color-sidebar`          | `#E4E9F0` | `#0F131A` |
| `--color-on-sidebar`       | `#141A24` | `#EDF1F7` |
| `--color-ring` (focus)     | `#7A3FD0` | `#F5C84B` |
| `--color-grid`             | `#DCE2EA` | `#262D39` |
| `--color-heat-lo`          | `#FAFBFD` | `#1A1F28` |
| `--color-heat-hi`          | `#1E5FD8` | `#6AA6FF` |

## Chart series

Fixed order, never cycled. Anything past five series folds into "Other".

| Token       | Light     | Dark      | Dash      | Marker   |
| ----------- | --------- | --------- | --------- | -------- |
| `--chart-1` | `#2563C9` | `#5B97F0` | solid     | circle   |
| `--chart-2` | `#D98A1F` | `#D08E24` | dashed    | square   |
| `--chart-3` | `#0B8F86` | `#2FB0A6` | dotted    | diamond  |
| `--chart-4` | `#7A3FD0` | `#9C7CE8` | dash-dot  | triangle |
| `--chart-5` | `#C2406F` | `#E0587F` | fine dots | cross    |

Both modes pass the palette validation. Light amber (`--chart-2`) is 2.67:1 against the surface, so series identity must also come from pattern (dash and marker), direct labels and the data-table toggle. Colour is never the only signal, and every chart offers a data table.

## Structure and elevation

| Token                                      | Value                                       |
| ------------------------------------------ | ------------------------------------------- |
| `--radius`                                 | 6px                                         |
| `--radius-chip`                            | 999px                                       |
| `--control-height`, `--row-height`         | 32px                                        |
| `--card-padding`                           | 14px                                        |
| `--font-size-body`                         | 14px                                        |
| `--font-size-dense`                        | 13px                                        |
| `--font-size-caption`                      | 12px                                        |
| `--h1-size`, `--h1-weight`                 | 28px, 800                                   |
| `--h1-letter-spacing`                      | -0.02em                                     |
| `--label-tracking`                         | 0.08em                                      |
| `--hairline-width`                         | 1px                                         |
| `--control-border-width`                   | 1.5px                                       |
| `--panel-border`                           | 38% of `--color-border` mixed into hairline |
| `--control-border`                         | `--color-border`                            |
| `--card-shadow`                            | none                                        |
| `--btn-shadow`                             | `2px 2px 0` in `--color-border`             |
| `--btn-shadow-hover`, `--btn-offset-hover` | `1px 1px 0`, button moves 1px               |
| `--btn-shadow-press`, `--btn-offset-press` | none (flat), button moves 2px               |

## Type

- Display: Bricolage Grotesque.
- Body: Instrument Sans.
- Mono: JetBrains Mono, for labels, ids and numbers.

All three are self-hosted. The app makes no third-party requests. `tokens.css` names the families (`--font-display`, `--font-body`, `--font-mono`) with system fallbacks and loads no font files.

## Components

Each row is the React Aria Components (RAC) building block our component wraps. Component and prop names come from memory of the RAC API: check them against the current RAC docs before building, and record any substitution in an ADR.

| Component                 | Key props                                             | State attributes                      | RAC base                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Button                    | kind primary/hi/danger/ghost/flat, sm, icon, iconOnly | `data-pressed`, `data-hovered`        | Button. Key-cap shadow; press and hover offsets                                                                                                                |
| Input, Field              | label, hint, error, mono                              | `data-invalid`, `data-focus-visible`  | TextField, Label, Input, Text (description), FieldError. Label always visible                                                                                  |
| Select                    | label, options, hideLabel                             | `data-selected`, `data-disabled`      | Select, Popover, ListBox (native select is an acceptable fallback on mobile)                                                                                   |
| Segmented                 | label, options                                        | `data-selected`                       | ToggleButtonGroup, ToggleButton                                                                                                                                |
| Tabs                      | options, idBase                                       | `data-selected`                       | Tabs, TabList, Tab, TabPanel. Arrow/Home/End; RTL-aware                                                                                                        |
| Card                      | title or label, right, headLeft, pad                  |                                       | None (plain element). Hairline, no shadow                                                                                                                      |
| Filter chip               | k, v, onRemove                                        | `data-selected`                       | TagGroup, Tag; add-filter uses Popover and ComboBox. Remove is a real button                                                                                   |
| Tag                       | kind ok/warn/bad/info/vio                             |                                       | None (plain element). Text always present                                                                                                                      |
| Table                     | caption, th scope, numeric column                     |                                       | TanStack Table for logic, rendered as a semantic table. 32px rows, tabular numerals. Decide in an ADR whether RAC Table is needed for grid keyboard navigation |
| Chart frame               | labels, series, prev, kind, stacked                   |                                       | None. Colour, pattern, dash and marker; data-table twin                                                                                                        |
| Heatmap                   | cell values                                           |                                       | None. HTML table, ink chosen by contrast                                                                                                                       |
| Empty / error             | title, body, actions, code                            |                                       | None                                                                                                                                                           |
| Gate                      | h, empty, error                                       |                                       | None. Loading/empty/error wrapper                                                                                                                              |
| Menu                      | items                                                 | `data-focus-visible`, `data-disabled` | MenuTrigger, Menu, MenuItem, Popover                                                                                                                           |
| Dialog                    | title, footer, danger                                 |                                       | ModalOverlay, Modal, Dialog. Focus trap                                                                                                                        |
| Switch / radio / checkbox | label, hint                                           | `data-selected`, `data-disabled`      | Switch, RadioGroup, Radio, Checkbox. Radios are cards for long descriptions                                                                                    |
| Banner                    | kind                                                  |                                       | None (`role="status"`)                                                                                                                                         |
| Command palette           | grouped items                                         | `data-focus-visible`                  | ComboBox or Autocomplete inside a Modal (check current API; see ADR-0005: `Autocomplete` with `Menu`). Cmd/Ctrl-K                                              |
| Date range                | presets; custom range                                 |                                       | DateRangePicker, RangeCalendar                                                                                                                                 |
| Toast                     |                                                       |                                       | Toast region (check current API; see ADR-0005: `UNSTABLE_` toast, aliased on import)                                                                           |
| Tooltip                   |                                                       |                                       | Tooltip, TooltipTrigger. Needed for icon-only buttons and truncated values                                                                                     |

## Styling rules

1. Design tokens live in one `tokens.css` as custom properties, light and dark under `[data-mode]`.
2. One CSS Module per component for scoping, so editing a button cannot break a report page. ADR-0005 chose CSS Modules with one `@layer` order over a single layered stylesheet.
3. Style states with RAC data attributes: `[data-pressed]`, `[data-hovered]`, `[data-focus-visible]`, `[data-selected]`, `[data-disabled]`, `[data-invalid]`. Check the names against the current RAC docs.
4. Logical properties only (`margin-inline-start`, `inset-inline-end`, `text-align: start`). No `left` or `right` in component CSS.
5. Our components wrap RAC and keep the prop API above. Screens import only our components, never RAC directly.
6. Fonts are self-hosted. No third-party requests from the app.
7. No Tailwind, no CSS-in-JS runtime, no component kit.

## Accessibility, i18n and RTL

- Every visible string goes through `t()`.
- Logical CSS properties throughout; `dir="rtl"` mirrors layout and charts. RAC handles RTL for keyboard behaviour (arrow keys, tab order) and date and number formatting when given the active locale through its `I18nProvider`. Our CSS must still mirror correctly using logical properties only.
- The focus ring is a distinct colour: violet in light, amber in dark. Style it from RAC's `[data-focus-visible]`.
- Route changes move focus to `<main>`; a skip link is present.
- Every screen has loading, empty and error states.

## Logo colours

- Tile `#1E5FD8` with white strings and amber `#F5C84B` accent. White on the tile is 5.7:1, amber on the tile 3.6:1.
- On light surfaces the tile-less mark's accent string is blue, because amber is only 1.4:1 on the light surface. Amber is used only on the tile and on dark.

- Clear space equals one peg width on every side. Minimum sizes: 16 px small icon, 32 px full icon, 96 px wide lockup.
- Never recolour, stretch, rotate, outline or add effects. Choose the `light` or `dark` file for the surface; the logo colours come from the tokens above and are not themed at runtime.
- Favicon, touch icons and the social preview are generated by `mise run brand:icons`.

Files and usage rules: [docs/brand/README.md](../brand/README.md).

## Known risks

- React Aria `Autocomplete` (command palette, add-filter combobox) was labelled beta in the React Aria docs by the design hand-off. In 1.23.0 the export is unprefixed and the current docs page shows no label (see ADR-0005); treat it as a risk either way: API or behaviour may change before the command palette is built. Mitigation: wrap it in our own component so screens never import it, record the version tested in the spike ADR, re-check before building the palette.
