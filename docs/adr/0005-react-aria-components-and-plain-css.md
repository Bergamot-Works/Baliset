# 0005. React Aria Components with plain CSS

Status: proposed · Date: 2026-12-13

## Context

The UI is built from React Aria Components (RAC) wrapped in our own components, styled with plain CSS and the design tokens in `docs/design/tokens.css` (light and dark under `[data-mode]`; right-to-left is decided here for the component library to implement under `dir`, and is not yet in `tokens.css`). The design language leaves one choice open: one CSS Module per component, or a single `@layer`-ordered stylesheet. This ADR makes that choice and records what a time-boxed spike found about RAC 1.23.0 against the design hand-off. The spike ran in a sandbox outside the workspace, and no spike code is in the repository.

## Decision

1. **Styling is CSS Modules per component, with one layer order.** `@layer tokens, base, components, screens;` is declared once, in an always-loaded global stylesheet. It is never declared in a lazy-loaded or per-component file. Component rules sit in `@layer components`, screen layout in `@layer screens`, and consumers override without `!important`. Measured, strategy A (CSS Modules) passed 5 of 6 cascade sub-checks and strategy B (one global layered stylesheet) passed 3 of 6. The criteria file defines 4 criteria, where (b) and (c) fail if either of their sub-checks fails, so by that count A passed 3 of 4 and B 1 of 4; the conclusion is the same. B failed selector collision (global class names) and lazy loading (the layer declaration sat in the lazy sheet). Both failed reversed import order, because the first `@layer` statement the browser sees fixes the order. B's lazy failure should be fixable by splitting the declaration into its own file (not tested); its collision failure cannot, because the names are global. CSS size was within about 3% (6300 and 6123 bytes), dark mode and RTL cost 0 CSS lines in both, and both used 0 `!important`.
2. **Component state comes from RAC data attributes.** Styles select on `[data-pressed]`, `[data-selected]` and the other attributes in the table below. State is never toggled with classes.
3. **Theme and direction are set on the document root.** RAC portals popovers, modals and tooltips to `body`, outside any app sub-tree. `data-mode` and `dir` go on `<html>` (or a portal container carrying the same attributes is supplied). The same switch must also drive the RAC `I18nProvider` locale, because RAC places popovers and sets their direction from the locale, not from `dir`. Setting them on a sub-tree only failed the portal test: the overlays stayed light and left-to-right, and the popover took its direction from the RAC locale while its trigger did not. **Known limitation:** if direction changes while a popover is open, the popover does not re-place itself until a resize or scroll (it was off by about 124px). Colours and direction update immediately.
4. **Right-to-left uses logical properties only.** The key-cap shadow and offset tokens (`--btn-shadow*`, `--btn-offset*`) have a physical x offset and do not mirror. Decision: the component library flips them under `[dir="rtl"]`. This is not yet present in `tokens.css`, and the spike did not implement it.
5. **Hand-off conformance** is in the table below. Toast is still `UNSTABLE_` prefixed: alias it on import and wrap it in our own component. Newer composed parts exist for Switch, Radio and Checkbox (`SwitchField` and `SwitchButton`, `RadioField` and `RadioButton`, `CheckboxField` and `CheckboxButton`) and for Tabs (`TabPanels`). The old names still work. The library picks one set and uses it throughout.
6. **Segmented control** is `ToggleButtonGroup` with `ToggleButton` and `SelectionIndicator`. Use `Tabs` when the control swaps content.
7. **Autocomplete (command palette) is a risk, not a blocker.** The design hand-off recorded the React Aria docs as labelling it beta. The 1.23.0 export is unprefixed and the current docs page shows no label. Treat it as a risk either way: wrap it in our own component so screens never import it, record the tested version (1.23.0), and re-check before building the command palette.
8. **Tables.** Read-only tables and the data-table twin of every chart use a native semantic `<table>` (caption, `th scope`), with TanStack Table for headless state if needed. RAC `Table` (`role="grid"`) is for an interactive grid that needs selection, sort announcements or two-dimensional cell navigation, and only then. RAC `Table` was not exercised in the spike. This decision rests on a probe of a native table with TanStack Table and hand-written keyboard handling. Do not add RAC `Table` to the library now.
9. **Agent skill.** The official React Aria skill is installed with `npx skills add https://react-aria.adobe.com -a codex` and pinned in `skills-lock.json` (170 markdown files plus `llms.txt`, Apache-2.0, no scripts). It does not change the hand-off assumptions beyond naming: agents will prefer the `Field` and `Button` names. Its examples use Jest and some use Tailwind, so agents follow the "Vanilla CSS" examples and write Vitest tests. The `@react-aria/mcp` server (runs unpinned `npx @react-aria/mcp@latest`) and `llms.txt` are not added; the pinned skill covers the same documentation.
10. **Integration prerequisites** are listed under Consequences.

### Hand-off conformance

| Hand-off item                                       | Current name(s) in 1.23.0                                                                                      | Stability                    | Substitution                                             |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------- | -------------------------------------------------------- |
| Button                                              | `Button`                                                                                                       | stable                       | none                                                     |
| TextField, Label, Input, Text, FieldError           | same                                                                                                           | stable                       | none                                                     |
| Select, Popover, ListBox                            | `Select`, `SelectValue`, `Popover`, `ListBox`, `ListBoxItem`                                                   | stable                       | compose Button, SelectValue, Popover, ListBox            |
| ToggleButtonGroup, ToggleButton, SelectionIndicator | all three                                                                                                      | stable                       | none                                                     |
| Tabs, TabList, Tab, TabPanel                        | same, plus `TabPanels`                                                                                         | stable                       | `TabPanels` optional                                     |
| TagGroup, Tag                                       | `TagGroup`, `TagList`, `Tag`                                                                                   | stable                       | none                                                     |
| ComboBox                                            | `ComboBox`, `ComboBoxValue`                                                                                    | stable                       | none                                                     |
| Menu, MenuTrigger, MenuItem                         | `MenuTrigger`, `Menu`, `MenuItem`, `MenuSection`, `SubmenuTrigger`                                             | stable                       | none                                                     |
| ModalOverlay, Modal, Dialog                         | `DialogTrigger`, `ModalOverlay`, `Modal`, `Dialog`                                                             | stable                       | none                                                     |
| Switch, RadioGroup, Radio, Checkbox                 | old names plus `SwitchField`/`SwitchButton`, `RadioField`/`RadioButton`, `CheckboxField`/`CheckboxButton`      | stable                       | old names work; composed parts add description and error |
| Autocomplete (command palette)                      | `Autocomplete`, `useFilter`                                                                                    | unprefixed, no label in docs | use `Autocomplete` with `Menu`, not `ComboBox`           |
| Tooltip, TooltipTrigger                             | `TooltipTrigger`, `Tooltip`, `OverlayArrow`                                                                    | stable                       | none; warmup and cooldown delay built in                 |
| DateRangePicker, RangeCalendar                      | `DateRangePicker` (with `DateInput`, `DateSegment`, `Group`, `Popover`, `Dialog`), `RangeCalendar`             | stable                       | needs `@internationalized/date` values (see below)       |
| Toast                                               | `UNSTABLE_ToastRegion`, `UNSTABLE_Toast`, `UNSTABLE_ToastList`, `UNSTABLE_ToastContent`, `UNSTABLE_ToastQueue` | unstable (alpha)             | alias on import, wrap in our component                   |

`DateRangePicker` needs `@internationalized/date` (for example `CalendarDate` values). That is a new dependency and passes the licence check before it is added.

### State data attributes used for styling

Boolean attributes are present or absent.

| Component               | Attributes                                                                                                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Button                  | `data-pressed`, `data-hovered`, `data-focused`, `data-focus-visible`, `data-disabled`, `data-pending`                                                                                        |
| ToggleButton, Tab       | `data-selected`, `data-pressed`, `data-hovered`, `data-focused`, `data-focus-visible`, `data-disabled`                                                                                       |
| TextField               | `data-invalid`, `data-disabled`, `data-readonly`, `data-required`                                                                                                                            |
| Input                   | `data-hovered`, `data-focused`, `data-focus-visible`, `data-disabled`, `data-invalid`                                                                                                        |
| Select                  | `data-open`, `data-focused`, `data-focus-visible`, `data-disabled`, `data-invalid`, `data-required`; `data-placeholder` on `SelectValue`                                                     |
| ListBoxItem, MenuItem   | `data-selected`, `data-focused`, `data-focus-visible`, `data-hovered`, `data-pressed`, `data-disabled`                                                                                       |
| Popover                 | `data-placement`, `data-trigger`, `data-entering`, `data-exiting`                                                                                                                            |
| Modal, ModalOverlay     | `data-entering`, `data-exiting`                                                                                                                                                              |
| Switch, Radio, Checkbox | `data-selected`, `data-pressed`, `data-hovered`, `data-focused`, `data-focus-visible`, `data-disabled`, `data-invalid`, `data-readonly`, `data-required`; Checkbox also `data-indeterminate` |
| Toast                   | `data-hovered`, `data-focused`, `data-focus-visible` only                                                                                                                                    |

`Dialog`, `Label`, `Text` and `Autocomplete` emit none. There is no `data-focus-ring`. `SelectionIndicator` has no attributes of its own in 1.23.0, so a selected state is passed to it manually.

## Alternatives

- **One global `@layer` stylesheet.** Smaller to author, but class names are global, so a same-named class in another component silently overrides a real one. Only a naming convention would protect it. Rejected.
- **CSS-in-JS or a utility framework.** Excluded by the stack decision (no Tailwind, no styled component kit).
- **RAC `Table` for every table.** It renders `role="grid"`, which is wrong for read-only data twins, and carries interaction cost nobody needs there. Deferred until an interactive grid exists.
- **MCP server and `llms.txt` for agent documentation.** They add unpinned network-fetched code or duplicate the pinned skill. Not added.

## Consequences

- The component library declares the layer order once in a global stylesheet loaded first (inline in the HTML or a dedicated file) and imports `tokens.css` into `@layer tokens`.
- The library sets `data-mode` and `dir` on `<html>` and exposes one switch for both, which also sets the RAC `I18nProvider` locale. Supplying a portal container is the only alternative.
- The library implements the `[dir="rtl"]` flip of the key-cap shadow and offset tokens.
- The library fixes the Dialog initial focus: focus lands on the dialog element with `outline: none`, so no ring shows until the first Tab.
- Screens import only our wrappers, never RAC directly. Toast and Autocomplete are wrapped first.
- The library picks one set of Switch, Radio, Checkbox and Tabs names and documents it.
- Pin `react-aria-components` so the skill's references match the installed API.
- Integration prerequisites in this repo, checked against the current files:
  - `tsconfig.base.json` sets `lib` to `["ES2023"]` only. There is no DOM lib, so a browser project needs `DOM` and `DOM.Iterable`.
  - `apps/web` has no JSX setting in `tsconfig.json` and no frontend dependencies (`react`, `react-dom`, `react-aria-components`, a bundler). Add `jsx` and the dependencies.
  - Vite (with the React plugin) and a CSS Modules type declaration are needed. Neither exists yet. Add a `mise` task for the dev server and build; scripts stay out of `package.json`.
  - Any new dependency passes the licence check first.

## Open risks and limits of the spike

- The spike used a sandbox only, never the workspace. Versions and results may shift once integrated.
- The cascade criteria were amended once, with the amendment appended after the first run, after a harness fix. A no-op `ref` scenario was added for visual parity only, and the import order for B's `norm` and `ref` scenarios was corrected. The amendment is recorded in the criteria file written before the run. The verdicts above use the final run.
- The portal test covered the strategy A kit only. Behaviour is independent of the CSS strategy, but it was not run for B.
- Select popover: opening with Space and Tab inside the open popover were not tested. `UNSTABLE_PortalProvider` and a supplied container were not tested.
- Only 7 of 16 accessibility screenshots were viewed by a person or agent. The rest were verified by computed style.
- `@axe-core/playwright` is MPL-2.0 and the licence of `@react-aria/test-utils` is not confirmed. Both need a licence check before entering the repository; neither was added.
- RAC `Table` was not exercised. The table decision rests on the native and TanStack probe.
- Autocomplete stability is uncertain (decision 7).
- The spike finished within its two-day timebox.

## Appendix: reproduction record

Environment: Node v26.14.0, pnpm 12.29.0, `react` 19.3.1, `react-dom` 19.3.1, `react-aria-components` 1.23.0, `typescript` 7.0.2, `vite` 8.4.2, `@vitejs/plugin-react` 6.3.1, `@types/react` 19.3.3, `@types/react-dom` 19.3.0. Test tooling: Playwright 1.66.0 (Chromium headless shell 160.0.8195.19), `@axe-core/playwright` 4.14.1 (MPL-2.0), `@tanstack/react-table` 9.3.1 (MIT).

Build: Vite production build per entry (`ENTRY=<name> vite build` into `dist-<name>`), `base: "./"`, `@vitejs/plugin-react`, one HTML entry per scenario, served over local HTTP. Size is all emitted CSS (default zlib gzip).

Metrics (Dialog, Select and Button, with tokens and base):

| Measure                                         | A (CSS Modules)        | B (one layered sheet)  |
| ----------------------------------------------- | ---------------------- | ---------------------- |
| CSS bytes / gzip                                | 6300 / 1819            | 6123 / 1754            |
| Component CSS lines (Button, Dialog, Select)    | 50, 45, 91 (186 total) | 48, 43, 89 (180 total) |
| `!important`                                    | 0                      | 0                      |
| Specificity hacks (more than 2 classes, or ids) | 0                      | 0                      |
| Dark-mode and RTL rule lines                    | 0                      | 0                      |
| Physical-direction declarations                 | 0                      | 0                      |

Cascade matrix (consumer override is `@layer screens { :where(.consumer-scope) button { border-radius: 20px } }`):

| Check                                     | A    | B    |
| ----------------------------------------- | ---- | ---- |
| (a) selector collision with a rogue sheet | pass | fail |
| (b1) reversed import order, styles intact | pass | pass |
| (b2) reversed import order, override wins | fail | fail |
| (c) lazy load, styles intact              | pass | pass |
| (c) lazy load, override wins              | pass | fail |
| (d) override without `!important`         | pass | pass |
| Total                                     | 5/6  | 3/6  |

Note: B's "(c) lazy load, styles intact" compares against B's own `norm` scenario, which the selector collision had already broken, so that pass is relative.

A and B produced equal computed fingerprints in the rogue-free `ref` scenario.

Portal test (Select inside Dialog, RAC 1.23.0): with tokens and `dir` on the root, 23 of 24 checks passed in each of LTR and RTL; the failure in both was placement after a direction change without a resize (it passes after a resize). Behaviour checks passed: Escape closes the popover first and returns focus to the trigger, a second Escape closes the dialog, outside click closes the popover only, an overlay click closes the dialog, and selecting an option closes the popover. With tokens and `dir` on a sub-tree only, 7 checks failed in LTR and 4 in RTL (dark backgrounds, direction, placement).

axe: 12 runs (light and dark, LTR and RTL, each with base, select-open and dialog-open). The only violation was `page-has-heading-one` (moderate) in the 4 base runs, a demo-page artefact. There were no colour-contrast violations. With an overlay open, axe sees the rest of the page as hidden, so those runs cover the open surface only.

Keyboard (LTR and RTL): TextField tab order is correct, and an invalid field has `aria-invalid` and an `aria-describedby` that resolves to its error text. Button activates on Enter and Space and a disabled button is skipped. Select opens on Enter and ArrowDown, moves with arrows, supports typeahead open and closed, and Escape restores focus to the trigger. Tabs wrap, Home and End work, and arrows mirror in RTL. Dialog traps focus over 6 Tabs, closes on Escape and returns focus to the trigger. The native table probe (5 by 5, roving tabindex) navigated by arrows, Home, End and Ctrl+Home/End, and mirrored in RTL only because the hand-written handler reads direction. It has no `role="grid"`, `aria-sort`, selection or focus recovery after a re-sort.
