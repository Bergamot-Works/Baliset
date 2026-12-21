# Project identifiers

Where the name "Baliset" is used or reserved outside this repository. This is a status record, not legal advice, and it draws no legal conclusions. Last checked 2026-12-21; recheck before a public announcement.

## Decided

- **Primary domain: `baliset.dev`.** The project is Apache-2.0 and developer-first (SDK, docs, self-hosting), and `.dev` fits that.
- **Secondary domain: `baliset.app`**, registered as well and redirecting to the primary until there is a reason to use it separately (for example a hosted product).
- Both TLDs are on the browser HSTS preload list, so every host under them needs a valid HTTPS certificate from the start.

## Status

| Identifier                   | State on 2026-12-21                                                                                                            | Action                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `baliset.dev`                | Unregistered at the Google registry (RDAP 404, no DNS).                                                                        | Maintainer registers. Record the registrar and renewal date here once done. |
| `baliset.app`                | Unregistered at the Google registry (RDAP 404, no DNS).                                                                        | Maintainer registers. Record the registrar and renewal date here once done. |
| GitHub                       | The organisation is `Bergamot-Works`. A separate, unrelated `baliset` GitHub organisation has existed since 2017.              | None. Links must use `Bergamot-Works/Baliset`, not `github.com/baliset`.    |
| Container images             | `ghcr.io/bergamot-works/*` belongs to the organisation. Docker Hub `baliset` returned 404 for both a user and an organisation. | Create a Docker Hub organisation only if images are published there.        |
| npm unscoped name `baliset`  | Not published (registry 404).                                                                                                  | Not reserved. See "Publishing names" below.                                 |
| npm scope `@baliset`         | **Taken** by another user (`hzamir`), with one package, `@baliset/mmap-io`, last published 2022-11-09.                         | Not available to us. See "Publishing names" below.                          |
| PyPI and crates.io `baliset` | Not published (404).                                                                                                           | Reserve only when a package in that ecosystem is planned.                   |

Other domains seen on 2026-12-21: `baliset.com` (registered 2020-11-09), `baliset.net` (2023-02-16) and `baliset.ai` (2026-11-20) are registered by others. `baliset.io`, `baliset.org` and `baliset.co` returned no registration in RDAP.

## Publishing names

All workspace packages are named `@baliset/*` and are `private: true`, so nothing is published under the taken scope today. This only matters at the first publish, most likely the web SDK. Options, to be settled by an ADR before then:

1. Publish under the unscoped name `baliset` (or `baliset-web`), keeping `@baliset/*` as internal workspace names that npm never sees.
2. Use a scope the project can own (for example `@baliset-dev`). Availability of a scope can only be checked by trying to create the organisation on npmjs.com while logged in.
3. Ask npm to release the `@baliset` scope. The outcome and timing are unknown; do not depend on it.

## Trademark

- **United States (USPTO).** The maintainer reported on 2026-12-21 that a search for "Baliset" found no registration. The search itself was not repeated or documented here.
- **Not searched:** other jurisdictions (EUIPO TMview, WIPO Global Brand Database), close variants and phonetic spellings, and common-law use.
- **Other uses of the name seen on 2026-12-21,** none checked for registration: "baliset" is the name of a fictional instrument in the Dune novels; a furniture line by Visionnaire; and several unrelated GitHub projects, mostly music or audio tools.

## Open items

- Register `baliset.dev` and `baliset.app`, then fill in the registrar and renewal dates above.
- Decide the npm publishing name before the first publish (ADR).
- Search outside the United States before any public announcement outside it.
