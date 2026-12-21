# 0010. Internationalization with Paraglide JS

Status: accepted · Date: 2026-12-20

## Context

Every user-facing string is translatable, and every layout works left to right and right to left. The owner chose Paraglide JS as the i18n library before this work started, so no other library was evaluated. This ADR records a time-boxed spike that checked whether Paraglide works with the rest of the stack (ADR-0005: React Aria Components and plain CSS with logical properties; the TanStack Router SPA; ADR-0009: every chart follows a right-to-left rule that includes a React Aria `I18nProvider` locale), and fixes the choices Paraglide leaves open: locale detection, file format, formatting, switching, and the translation workflow.

The spike ran in a sandbox outside the workspace; no spike code is in the repository. Environment: Paraglide JS 3.5.1 (MIT, maintained by General Translation, created by inlang), `@inlang/plugin-message-format` 4.6.4, `@inlang/sdk` 4.3.2, `@tanstack/react-router` 1.171.0, `react-aria-components` 1.23.0, `@internationalized/date` 3.12.4, React 19.3.1, Vite 8.4.4, Node 26.14.0, Chromium 161.0.8219.4 driven by Playwright 1.66.1. Locales tested: `en`, `de`, `ar` (right-to-left, six plural forms) and a pseudo-locale `en-XA`.

## Decision

1. **Paraglide JS, default inlang message format.** Messages live in `messages/{locale}.json`, read by `@inlang/plugin-message-format`. The plugin is installed from npm (pinned by the lockfile) and referenced by a local path in `project.inlang/settings.json`. A CDN URL in `modules` is not allowed: Paraglide's documentation uses one, which would run unpinned code fetched at build time (the concern ADR-0007 gives for rejecting MCP documentation servers). A CI check fails on any `http://` or `https://` entry in `modules`.
2. **No locale in URLs.** Strategy `["cookie", "preferredLanguage", "baseLocale"]`: the cookie wins, then the browser language, then the base locale. This is an authenticated app with nothing to index, so prefixed URLs would add a router rewrite, a redirect step and locale-carrying links for no benefit, and shared report links stay language-neutral. A saved per-user language may later sit above the cookie.
3. **In-place language switch.** Switching calls `setLocale(locale, { reload: false })`, which writes the cookie, then re-renders from a React state change. Paraglide's documentation calls this a narrow escape hatch, not an ordinary locale picker: it does not re-render the framework or update `lang` and `dir`, and it must never be used with the `url` strategy (which we do not use). The documented use case is a fully client-rendered surface that must keep in-memory work, which is what this SPA is. We update `lang` and `dir` and re-render ourselves, and the in-place switch is covered by the end-to-end test described in Consequences.
4. **Document language and direction follow the locale.** `document.documentElement.lang` is the locale and `dir` is `getTextDirection()` (built into Paraglide). The app root wraps everything in React Aria's `<I18nProvider locale={getLocale()}>`. This is the right-to-left rule from ADR-0009 applied app-wide: setting `dir` alone does not mirror React Aria's keyboard behaviour.
5. **Messages hold text, variables and plurals only.** Numbers, currency, dates, times and relative times are formatted by our own module (one small `format` module that takes the active locale), using `Intl.NumberFormat`, `Intl.RelativeTimeFormat` and Temporal's `toLocaleString`, and are passed into messages as strings. A plural message receives the number for choosing the form and a formatted string for display (for example `m.events_count({ count: 1234567, countText: "1,234,567" })`). Messages must not use `local x = value: number` or `datetime` declarations. This keeps the files convertible to other formats (see Findings) and keeps report values formatted identically in charts, tables and exports.
6. **Temporal for time.** `Temporal.ZonedDateTime` carries the report time zone, and `toLocaleString(locale, options)` formats in that zone. Temporal is unflagged in Node 26 and Chromium 161; Safari and Firefox support was not tested, so a polyfill decision is open (below). React Aria's date components use `@internationalized/date`, so values are converted at the boundary.
7. **Currency formatting needs no library.** `Intl.NumberFormat` with `style: "currency"` formats per locale. A money-arithmetic library is a separate decision that applies only if the code computes with monetary values.
8. **Pseudo-locale for layout testing, development only.** A script generates `messages/en-XA.json` from `en.json`: accented letters, `{placeholders}` untouched, brackets, and padding to about 1.4 times the source length. Two inlang projects share the same message files: the development project lists `en-XA`, the production project does not. In the spike the production bundle contained no pseudo strings and no `en-XA` tag.
9. **Translation workflow: machine translation plus review.** `inlang machine translate` or a coding agent fills missing locales, and the result is reviewed as a diff in the pull request. `inlang check` reports missing translations and variables, and unused keys. If a translation platform is adopted later, the message files can be converted then; see Findings.
10. **Configure by hand.** Do not run `paraglide-js init`: it adds `package.json` scripts (forbidden by ADR-0004) and can propose edits to `AGENTS.md`. Compile through the Vite plugin, and expose `compile` and `check` as mise tasks that call Nx.

## Findings

Each row was tested with Playwright against a sandbox SPA; none depends on Paraglide's documentation alone.

| Check                                           | Result                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Locale selection (cookie strategy)              | German browser gets German; unsupported language (French) falls back to English; a stored cookie beats the browser language; the choice persists across navigation and reload with the URL unchanged.                                                                                                |
| Switch in place                                 | Switching to Arabic re-rendered without a document reload (an in-memory marker survived), set the cookie, and flipped `lang` to `ar` and `dir` to `rtl`.                                                                                                                                             |
| Plurals                                         | English and German `one`/`other`; Arabic all six forms (0 zero, 1 one, 2 two, 3 few, 11 many, 100 other, 1,234,567 many).                                                                                                                                                                            |
| Number, date, relative time (inlang formatters) | Correct per locale for compact numbers, percent, currency, dates with an explicit time zone, and relative time. Not used by the decision above; recorded for completeness.                                                                                                                           |
| React Aria with `I18nProvider`                  | Date segment order, week start (Monday for `de`, Saturday for `ar`), month names and ARIA labels follow the locale. Calendar arrow keys mirror in Arabic.                                                                                                                                            |
| React Aria without the provider locale          | Under `dir=rtl` with an English provider, Tabs are mirrored visually but ArrowRight still moves to the next tab (the wrong way). This repeats ADR-0009's finding.                                                                                                                                    |
| Layout in right-to-left                         | With logical CSS only, the header mirrored with no extra code.                                                                                                                                                                                                                                       |
| Pseudo-locale                                   | About 1.4 times longer for strings of 17 or more characters; short strings reach 1.25 to 1.33 times. It clipped a fixed-width element that English fit in. It does not change `Intl` output such as dates and relative times.                                                                        |
| Bundle cost                                     | A minimal entry that uses two messages, `getLocale` and `localizeHref` is 8.2 kB raw and 3.2 kB gzip (3 locales). The sandbox's whole app bundle was 714 kB raw and 221 kB gzip, mostly React Aria Components.                                                                                       |
| Licences                                        | No AGPL, SSPL or commercial-only packages in the production or build-time dependencies. `lightningcss` (MPL-2.0, a Vite dependency, build time only) and `caniuse-lite` (CC-BY-4.0) are the only non-permissive entries. Neither is on the forbidden list.                                           |
| Agent skill (ADR-0007)                          | None found: no `SKILL.md` in the Paraglide repository, in its npm package or in the inlang repository; a community search returned nothing relevant. The project publishes `llms.txt` and `llms-full.txt` as agent-readable documentation, which is not an installable skill. No skill is installed. |
| ESLint                                          | The package's plugin has one rule, `no-dynamic-message-access`. It does not flag string literals in components.                                                                                                                                                                                      |

### Why messages carry no formatting declarations

Paraglide compiles any message format its plugins read. The format plugins can also write files, so message files can be converted to a translation platform's format. The spike exported each message through `@inlang/plugin-i18next` 6.5.7 and `@inlang/plugin-icu1` 1.3.12:

- Plain messages and plurals with plain variables export correctly to i18next JSON (`events_count_one`, `events_count_other`; Arabic gets all six suffixes), and a German file added by hand in that format compiled and rendered correctly.
- A message that formats a number or date inside the message (`local formatted = count: number`) does not export. The i18next exporter throws ("cannot represent selector") on formatting-only messages and silently drops the local variable on plurals, leaving a dangling `{{formatted}}`. The ICU exporter emits `select` wrappers and also loses the variable.
- ICU as the source format works for plurals (including Arabic) and percent, but its plugin ignores currency skeletons (`::currency/USD`), has no time zone option (a UTC-midnight date printed as the previous day on a machine west of UTC) and no relative time.

The rule in the decision above follows from this: with formatting done in code, the message files stay in the subset every format handles, so adopting a translation platform later means converting files, not rewriting messages.

### Other behaviours worth knowing

- With the `url` strategy and the base locale left unprefixed (Paraglide's default patterns), the URL strategy resolves bare paths to the base locale before the cookie is read, so cookie and browser-language detection never ran. A `beforeLoad` redirect with `shouldRedirect` looped forever in TanStack Router; one `shouldRedirect` call before mounting the router worked. Neither applies once URLs carry no locale.
- `setLocale()` with its default options does a full document navigation, which loses in-memory state; with no URL strategy and `reload: false` it does not.
- The pseudo-locale tag `en-XA` has no real region, and React Aria gave it a Monday week start where `en-US` starts on Sunday.

## Alternatives

- **Other i18n libraries.** Not evaluated: the library was fixed by the owner before the spike.
- **Locale prefix in the URL** (`/de/funnel`, the router `rewrite` and boot redirect, the library's default for content sites). Tested and working, but rejected for this app for the reasons in decision 2.
- **Locale in a query parameter.** Not tested. Links and redirects would have to carry it everywhere or the language silently resets, and shared report links would carry the sender's language.
- **ICU MessageFormat as the source format** (`@inlang/plugin-icu1`). Works for text and plurals, and is the format most translation platforms read natively. Rejected for now: no translation platform is planned, the format cannot express currency, time zone or relative time, and the files can be converted later under decision 5.
- **i18next JSON as the source or exchange format.** Rejected: it adds nothing the default format lacks for our needs, and its exporter fails on formatting messages.
- **A hard locale switch** (`setLocale` with a reload). Simpler and the documented default, but it loses in-memory state in the middle of an edit or a report build.

## Open items

- **Temporal polyfill.** Decide between `temporal-polyfill` and `@js-temporal/polyfill` (licences not checked) or no polyfill, once the supported browser list is fixed.
- **Literal-string lint rule.** The package's ESLint plugin does not flag literals. Evaluate `eslint-plugin-i18next` (its `no-literal-string` rule, which is an ESLint rule and not the i18next runtime) and FormatJS's `no-literal-string-in-jsx`; neither was checked for licence, configuration or noise. Also type component props that take text as `LocalizedString`, so a plain string is a compile error.
- **Pseudo-locale tag.** Try `en-US-x-pseudo` so React Aria keeps the US week start; not verified that Paraglide accepts it.
- **Generated output in Git.** Whether `paraglide/` is git-ignored and compiled in the build, or committed, was not decided; Paraglide's build-workflow guide covers both.
- **Project skill.** No official skill exists. Recommend writing a short project skill after the first screens use Paraglide, recording the rules in this ADR (flat messages, formatted values passed as strings, no `init`, no CDN modules, `I18nProvider` locale). Not written here, since there is no code to ground it in.
- **Real translators and right-to-left review.** The Arabic strings in the spike were written for testing. A right-to-left review of every screen and chart with real strings is a separate task once the screens exist.

## Consequences

- Every screen reads text through generated, typed message functions (`m.key(params)`), and every number, date, time and currency goes through the `format` module. Both are reviewed together in each screen.
- The in-place switch is outside Paraglide's ordinary path, so the screens that ship it need an end-to-end test covering first visit, cookie precedence, switch without reload, `lang` and `dir`, and arrow keys in a right-to-left locale (the probes in the spike).
- The language switch needs a small amount of our own code: write the cookie through `setLocale`, update `lang` and `dir`, and re-render the root. Paraglide does not do this for a client-only app.
- Translation quality depends on review of machine-translated diffs; there is no external translator workflow to document yet.
- Right-to-left support is ongoing, not a one-time task: logical CSS only (already required by ADR-0005), `I18nProvider` locale at the root, and the ADR-0009 chart rule.
- Adopting a translation platform later is a file conversion, provided messages keep to text, variables and plurals.
