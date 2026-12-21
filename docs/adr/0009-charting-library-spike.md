# 0009. Charting approach per visual (TanStack Charts spike)

Status: accepted · Date: 2026-12-19

## Context

The reporting UI needs four visuals: a funnel with drop-off annotations, a retention heatmap, a path (Sankey-style) diagram and a time series of about 100k points. ADR-0005 fixes the component layer (React Aria Components, plain CSS, tokens) but not the charts. The chart contract in the design hand-off has four items:

1. Series differ by colour plus a dash or marker (`docs/design/design-language.md`: solid/circle, dashed/square, dotted/diamond, dash-dot/triangle, fine dots/cross; colours `--chart-1` to `--chart-5` in `docs/design/tokens.css`).
2. Arrow keys move a cursor with a live readout.
3. Every chart has a native `<table>` twin.
4. The layout mirrors in right-to-left.

This ADR records a time-boxed spike that scored TanStack Charts 1.5.1 (MIT, the registry `latest` at spike time) per visual against that contract. The spike ran in a sandbox outside the workspace; no spike code is in the repository. The owner settled the two open questions of the spike (time-series rule deviation and screen-reader evidence); what remains open is listed at the end.

## Scoring rules (written in the approved design before any probe ran)

- "Draws it" is a gate. Contract cells: series identity, arrow keys with live readout, data-table twin, right-to-left. Performance is a fifth cell for the time series only.
- Cell scores: **pass** (documented options only), **thin layer** (our code of at most about 50 lines, or one small custom mark or wrapper, no fork or private API), **fail** (larger, or needs patching the library), **n/a**. Data-table twin measures only whether the plotted data reaches our native `<table>` without a second copy of the logic; the table itself is always ours.
- Verdict, first match wins: (1) needs D3 or ECharts if the gate or any cell fails; (2) unconfirmed if an applicable cell is not tested; (3) needs D3 or ECharts if three or more cells are thin layer; (4) thin layer for one or two; (5) covered if all pass.
- Performance thresholds, approved by the owner with the design and before the first measurement: pass = 100k-point initial render at most 1 s and cursor-move latency at most 50 ms (95th percentile); thin layer = both met only after sampling, binning or Canvas that we configure in about 50 lines; fail otherwise. Memory is recorded, not scored.
- Process note: the thresholds were fixed in the approved design, but this ADR was written after the measurements, so the record in this file is not in the order the rules wanted. The numbers were not changed after they were seen.

## Results

Environment: Apple M1 Max, macOS 26.7.3, Node 26.14.0, Chromium 161.0.8219.4 driven by Playwright 1.66.1, React 19.3.1, Vite 8.4.4, viewport 1000 x 700, `react-aria-components` 1.23.0, `d3-sankey` 0.12.3.

| Visual                    | Draws it | Series identity               | Arrow keys and readout                     | Table twin | Right-to-left                             | Performance                | Verdict                           |
| ------------------------- | -------- | ----------------------------- | ------------------------------------------ | ---------- | ----------------------------------------- | -------------------------- | --------------------------------- |
| Funnel                    | pass     | n/a                           | thin (sort the navigation order, ~5 lines) | pass       | thin (axis side, label anchors, ~5 lines) | n/a                        | **thin layer**                    |
| Retention heatmap (table) | pass     | n/a                           | pass                                       | pass       | pass (needs the RAC locale, see below)    | n/a                        | **covered**                       |
| Path diagram              | pass     | n/a                           | thin (de-duplicate focus stops, ~5 lines)  | pass       | thin (mirror node and link x, ~8 lines)   | n/a                        | **thin layer**                    |
| Time series, 100k         | pass     | thin (marker mark, ~40 lines) | pass                                       | pass       | thin (reverse navigation, ~3 lines)       | thin (envelope, ~25 lines) | **needs D3 or ECharts by rule 3** |

Screen-reader evidence. Real speech output (VoiceOver, NVDA) was not tested. The owner accepted the accessibility-tree evidence instead, with speech testing as a follow-up and not a release gate. The tree was read through the Chrome DevTools Protocol after Tab, ArrowRight, ArrowRight on the line, funnel, Sankey, SVG time series and Canvas time series pages: the focused element is the chart with role `img` and its `ariaLabel` as the name (on Canvas the focused element is a `div` with role `img`, so the Canvas renderer is not a regression), and one `role=status` live region with `aria-live=polite`, `aria-atomic=true`, not hidden, whose text updates on every arrow key (for example "Week: 3 Email: 243 API: 196 ..." and "Created project: 3,900 users (39% of first step, −37% from previous)"). That shows the browser exposes the contract; it does not show what a screen reader says. The time series readout prints raw ISO timestamps ("x: 2026-01-01T00:02:00.000Z"), so a tooltip `format` with a readable date is required there.

Table-twin scoring is a judgement, now checked against the code: the line, funnel and Sankey tables render the same arrays the charts plot (the funnel's drop-off percentages are computed once in the shared step list, the Sankey table lists the same link array the layout reads). The time series table was added after the first measurements: a daily min, mean and max summary per series built from the same rows (210 rows for 3 series at 100k points), because a 100k-row table is not usable; the raw rows stay available through paging in the real component. Its effect on render time was measured in a quiet rerun (see Performance). A stricter reading, where derived values count as an adapter, would send the funnel to rule 3.

### Findings per contract item

- **Series identity.** Stroke dash per series is a documented `lineY` option (`strokeDasharray`). Marker shape per series is not supported. A custom mark built with the library's `createMark` draws the five shapes as closed polylines (circle, square, diamond, triangle, cross). Probe output: 5 dash patterns and 5 marker shapes rendered, colours equal to `--chart-1` to `--chart-5` in light mode.
- **Arrow keys.** Focus is built in: the SVG has role `img`, a description and `tabIndex` 0; ArrowLeft/ArrowRight, Home, End work with `focusGroupX`/nearest-point modes. The built-in tooltip writes the readout into a polite live region. For the funnel the default navigation order followed the band scale and was inverted in right-to-left, and in the Sankey every node appeared twice as a focus stop; those are the thin layers in those rows. The heatmap `cell` mark's keyboard behaviour worked unchanged.
- **Right-to-left.** Scale `reverse` flips the range, axis `side` stays physical and text anchors are logical. Arrow keys do not swap meaning on their own: with a reversed x scale ArrowRight still moves to the next data point in data order. Reversing the navigation (3 lines) fixes it; an arrow-swap keydown handler did not give a clear result and is not recommended. The React Aria `Table` mirrors its arrow keys correctly only when an `I18nProvider` locale is right-to-left; setting `dir` alone does not. The first heatmap run set only `dir`, saw unmirrored keys, and was corrected by re-running with `locale="ar-EG"`.
- **Data table.** No built-in table. The native `<table>` twin was written per page from the same rows or arrays.
- **Funnel.** No funnel mark exists. It is composed from documented marks only: `rect` bars centred on zero, `text` labels, `arrow` marks for drops, all wrapped in `decorative()` so they do not own focus, plus `focusNearestY` with a sorted navigation and a tooltip `format`. No custom geometry.
- **Sankey.** `sankeyDiagram` from the `network/sankey` subpath: 20 nodes, 36 links, 4 steps, 0 page errors, 54 distinct focus stops in both directions after the de-duplication. `decorative()` on text over Sankey nodes threw "Resolved layout cannot compose child mark", so node labels are plain `text`.
- **Heatmap.** The `cell` mark draws a 36-cell retention grid with keyboard focus and a readout. Per the design language the heatmap stays an HTML table; the React Aria `Table` was the scored option and is covered. **Contrast, corrected:** the first run used a naive ink rule (white above 55%, dark below), which gave a minimum of 2.16:1 on the `cell` mark and 2.53:1 on the table. The design language already requires ink "chosen by contrast". Choosing the better of white and `#0f172a` for each value on the sandbox ramp (`#eff6ff` to `#2563c9`, interpolated in sRGB, not a design token) gives a minimum of 4.26:1 at the mid-ramp, still just under 4.5:1. The finding for the chart frame is to choose the ramp so that every step reaches 4.5:1 with one of the two inks; this is not a library problem.
- **Skills.** `npx @tanstack/intent@latest list`, run inside the sandbox, reports one intent-enabled package, `@tanstack/charts` 1.5.1, source local, 12 skills (including design-a-chart, compose-marks-and-views, build-chart-interactions, debug-and-verify-charts, migrate-to-tanstack-charts). Per ADR-0007 an official skill exists; whether to install it is not decided here.
- **Packaging.** Each sandbox page was bundled alone with esbuild (minified, production React) and gzipped. A page with only React and `react-dom` is 69.3 kB gzip. Added by the first chart page: line 38.5 kB, funnel 41.0 kB, time series 46.6 kB (SVG and Canvas renderers both imported), Sankey 44.9 kB (includes `d3-sankey`). The library core is shared, so a second chart on the same screen adds a few kB, not the full amount. The heatmap page measured 111 kB over baseline, but that is mostly React Aria Components, which the project already uses, and the `cell` mark is not adopted.
- **Licences.** `@tanstack/charts` MIT; `d3-sankey` BSD-3-Clause; other `d3-*` ISC or BSD; `react`, `react-dom`, `vite`, `@vitejs/plugin-react` MIT; `react-aria-components` Apache-2.0; `playwright` Apache-2.0. None is AGPL, SSPL or commercial-only.

### Performance (time series, medians of 5 fresh runs, 1 or 3 series, 100k points per series)

Initial render includes data preparation and runs until the chart reports rendered. Cursor latency is the time from a `pointermove` or `keydown` to the next frame after the readout updated, measured with a `requestAnimationFrame` plus `MessageChannel` recorder. Heap is read through the Chrome DevTools Protocol at load and at the end. Record the system load average with every run.

| Variant                          | Initial render | Cursor p95  | Arrow-key p95 | Heap load / end  | DOM nodes |
| -------------------------------- | -------------- | ----------- | ------------- | ---------------- | --------- |
| SVG, 1 series, 100 points        | 65 ms          | 19.9 ms     | 14.5 ms       | 6.2 / 7.6 MB     | 76        |
| SVG, 1 series                    | 220 ms         | 30 ms       | 21.9 ms       | 128.4 / 64.8 MB  | 82        |
| Canvas, 1 series                 | 207 ms         | 33.5 ms     | 17.3 ms       | 128.3 / 64.7 MB  | 32        |
| Envelope, 1 series (800 buckets) | 84 ms          | 19.2 ms     | 14.5 ms       | 28.3 / 29.7 MB   | 82        |
| SVG, 3 series                    | 592 ms         | **62 ms**   | 43.4 ms       | 188.2 / 183 MB   | 82        |
| Canvas, 3 series                 | 539 ms         | **55.4 ms** | 34.4 ms       | 373.1 / 182.8 MB | 32        |
| Envelope, 3 series               | 110 ms         | 17.6 ms     | 17.4 ms       | 37.8 / 39.2 MB   | 82        |

One series passes with no remedy, in SVG or Canvas. Three series miss the 50 ms cursor limit in both SVG (62 ms) and Canvas (55.4 ms); the values are between 50 and 100 ms, which is a fail unless a remedy within the budget brings it under. The envelope remedy does (first, minimum, maximum and last point per bucket, about 25 lines): so the performance cell is a thin layer. Canvas alone was not enough, which matches the library's large-data guide that Canvas does not remove the channel and path work. The envelope costs fidelity: the table twin for a 100k series must come from the raw rows or a server-side aggregate, not from the plotted envelope.

Table rerun (three series, 100k points, median of five runs, same page with and without the twin table, 210 rows for 3 series):

| Variant  | Initial render, no table | Initial render, table | Cursor p95, no / table | Key p95, no / table | DOM nodes, no / table |
| -------- | ------------------------ | --------------------- | ---------------------- | ------------------- | --------------------- |
| SVG      | 570 ms                   | 730 ms                | 59.2 / 59.1 ms         | 42.5 / 43.6 ms      | 82 / 1,352            |
| Canvas   | 511 ms                   | 666 ms                | 54.9 / 54.7 ms         | 35.3 / 35.8 ms      | 32 / 1,302            |
| Envelope | 102 ms                   | 258 ms                | 17.7 / 18.6 ms         | 17.3 / 18.2 ms      | 82 / 1,352            |

The table adds about 155 ms to the initial render in all three variants, which is the time to build the daily min, mean and max from the 300k raw rows. It does not change cursor or key latency. It is a fixed cost that does not depend on the chart variant, so with the envelope remedy it is the larger part of the render time (258 ms against 102 ms). The twin should be computed from a server-side daily aggregate, or deferred until the table is opened, so that it is not paid on every render. The no-table figures differ a little from the matrix above (for example SVG 570 against 592 ms), which is run-to-run and load variation.

## Fallback check (time series, rule 3)

The time series reached three thin layers, so the rule requires a named fallback and a paper check against the same cells. This is a documentation read only; nothing was built.

- **Apache ECharts** (Apache-2.0). Series identity: documented `aria.decal` options (symbol, dash arrays, rotation) and per-series line type and symbol (the latter from general knowledge of the option reference, not verified in this read), so likely a pass. Arrow keys with a live readout: the ARIA option generates a static chart description; a keyboard-driven cursor with a live readout was not found in the documentation read. Table twin: the toolbox data view exists but was not verified as accessible; our own table would be needed anyway. Right-to-left: no documentation found. Two cells are therefore unconfirmed or likely custom, so ECharts does not clearly beat three thin layers.
- **D3 primitives** (ISC/BSD, which the library itself builds on): all four cells would be custom code.

By the rule, a fallback that also misses cells makes the recommendation "custom build". That outcome is more expensive than the three thin layers measured (about 75 lines in total: markers 40, envelope 25, navigation reversal 3, plus a few lines of anchors).

## Decision

1. **Funnel and path diagram: TanStack Charts**, with the thin layers above (focus order, right-to-left mirror).
2. **Retention heatmap: keep the HTML table** (React Aria `Table`, as the design language says). The `cell` mark is not adopted. The ramp must be chosen so that every step reaches 4.5:1 with a per-value ink (the sandbox ramp reached 4.26:1 at its worst step).
3. **Time series (100k): TanStack Charts, as a deliberate deviation from rule 3.** The owner decided to keep the library plus the three layers (downsampling step with an envelope per pixel column, the marker mark, reversed navigation). The pre-registered rule counts layers, not lines, and the paper check found no fallback that fits the contract better; a custom D3 build was the alternative and was rejected.
4. A right-to-left rule for every chart: reverse the scale, reverse the navigation order, set the axis `side` explicitly, and give React Aria components an `I18nProvider` locale, not only `dir`.

## Open items

- Real screen-reader speech (VoiceOver, NVDA) on the line, funnel and Sankey readouts: a follow-up, not a gate. Rerun with the probe procedure below plus a manual pass when the chart frame exists.
- Agent skills: `@tanstack/charts` ships 12 official skills inside its npm package. Under ADR-0007 (official sources first, check when adding a library) they are installed in the pull request that adds the library, after each `SKILL.md` is read. No skills are installed by this ADR, since the library is not yet a dependency.
- `docs/design/preview.html` contains only the five series swatches, and the design language has no layout for the funnel, retention or path visuals. There was nothing to compare the sandbox pages against beyond the written contract, so no visual comparison was done.
- Measurement load: the matrix above was taken in a quiet run (low spread across the five runs, for example 218 to 229 ms for one series at 100k), but the machine load average was not recorded. The table rerun below was taken at a load average of 8.5 at the start and 2.1 at the end, after the earlier attempt at a load above 20 had to be discarded. Record the load average and quit other applications when rerunning.

## Probe procedure (to rerun without the sandbox)

Create a Vite + React 19 app outside the repository, pin `@tanstack/charts@1.5.1`, copy `docs/design/tokens.css`, and serve it on a fixed port. Drive it with Playwright using `channel: 'chromium'`.

1. **Line probe.** 5 series x 12 weekly points; each series gets `--chart-N`, the dash arrays `none`, `8 4`, `2 3`, `10 3 2 3`, `1 3`, and a marker mark. Press ArrowRight, ArrowLeft, End, Home and read the `[role=status]` text, in `dir=ltr` and `dir=rtl` (reversed x scale, reversed navigation, y axis on the right).
2. **Funnel probe.** Steps of decreasing counts (for example 5 steps); bars, labels and drop arrows as in the findings; keyboard order must follow the steps.
3. **Sankey probe.** 20 nodes, 36 links across 4 steps; count rendered nodes and paths, count distinct focus stops by pressing ArrowRight until the readout repeats, in both directions.
4. **Heatmap probe.** 8 cohorts x 8 periods (36 cells where the triangle is filled). Compute the WCAG contrast ratio of every label against its fill (with ink chosen per value by contrast), and press the arrow keys on the React Aria `Table` with `I18nProvider` set to `en-US` and then `ar-EG`.
5. **Time series probe.** Deterministic data, 1 or 3 series, n = 100 and 100,000; variants SVG, Canvas (`@tanstack/charts/react/canvas`) and envelope. For each row run 5 fresh browser contexts. Initial render: from navigation start to the chart-rendered flag. Cursor latency: 200 pointer moves and 30 key presses, p95 per run, median of the 5 runs. Heap through CDP `Performance.getMetrics`. Report the machine and browser.
6. `npx @tanstack/intent@latest list` inside the sandbox; record the version it prints.

## Consequences

- Charts feed the chart frame with a small set of our own layers: a marker mark, an envelope function, a navigation-order helper and an RTL helper. Each has to be tested in the frame, in light, dark and right-to-left.
- The library is young (1.0 in October 2026 per its documentation; this spike tested 1.5.1). Pin the version and rerun the probes on upgrades.
- The scorecard and the procedure above are the rerun checklist for a new library version.
