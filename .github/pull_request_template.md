<!--
  CI (`mise run pr:check`) fails until "What and why" has a real summary, a linked issue is
  given, and every checkbox is ticked. Delete a whole section that does not apply to your
  change. HTML comments like this one are ignored.
-->

## What and why

<!-- What changes, and why it is needed. -->

## Linked issue

<!-- One of: "Closes #123", "Refs #123", or "No issue: <reason>". -->

## Checklist

- [ ] `mise run check` passes
- [ ] Every commit is signed off (`git commit -s`, see CONTRIBUTING)
- [ ] Docs, or an ADR in `docs/adr/`, updated if behaviour or architecture changed

## New dependencies

<!-- Delete this section if you add no dependency. -->

- [ ] Licence is Apache-2.0 compatible (no AGPL, SSPL or commercial-only) and `mise run license` passes
- [ ] Checked for an official agent skill; result: <!-- installed, or "none found" -->

## UI changes

<!-- Delete this section if you change no UI. -->

- [ ] Every user-facing string goes through i18n
- [ ] Logical CSS properties only, and checked in right-to-left
- [ ] Loading, empty and error states exist
- [ ] Charts offer a data table and do not rely on colour alone
