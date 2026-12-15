# Baliset brand

Logo direction A: four strings with tuning pegs rise over a soundbox with a sound hole. It reads as a stringed instrument and as a growth chart. The tallest string is amber. Chosen 2026-12-12. Tracked in #58.

The wordmark is Bricolage Grotesque ExtraBold converted to outlines, so it renders the same on every machine. The font is licensed under the SIL Open Font License.

## Files (`docs/brand/logo/`)

| File                                              | Use                                                                                                                               |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `baliset-icon.svg`                                | App icon, avatar, social image. Blue tile, white strings, amber accent.                                                           |
| `baliset-icon-small.svg`                          | The same icon with three strings. Use below 24 px (favicon, tabs).                                                                |
| `baliset-logo-horizontal-light.svg` / `-dark.svg` | Header and sign-in lockup. `light` is for light surfaces, `dark` for dark surfaces.                                               |
| `baliset-logo-stacked-light.svg` / `-dark.svg`    | Square spaces, posters, README header.                                                                                            |
| `baliset-mark-light.svg` / `-dark.svg`            | The strings without the tile. On light surfaces the accent string is blue, because amber is only 1.4:1 against the light surface. |
| `baliset-mark-small-light.svg` / `-dark.svg`      | Three-string mark for small sizes.                                                                                                |

## Rules

- Keep clear space around the logo equal to the width of one peg on every side.
- Minimum size: 16 px for the small icon, 32 px for the full icon, 96 px wide for a lockup.
- Do not recolour, stretch, rotate, outline or add effects. Pick the light or dark file for the surface instead.
- The tile colour is the Slate primary (`#1E5FD8`) and the accent is `#F5C84B`. White on the tile is 5.7:1, amber on the tile is 3.6:1.
- Do not place the amber-accented mark on a light surface. Use the `light` mark files, which switch the accent to blue.

## Generated assets

`mise run brand:icons` renders the favicon (`favicon.svg`, and `favicon.ico` with 16, 32 and 48 px images, the 16 px one from the small icon), `apple-touch-icon.png`, `icon-192.png` and `icon-512.png` into `apps/web/public/`, and the 1280x640 social preview into `docs/brand/social-preview.png`. Rerun it after changing a logo file and commit the output. GitHub has no API for the repository social preview, so upload `social-preview.png` under Settings, Social preview.
