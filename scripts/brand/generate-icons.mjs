import { Buffer } from "node:buffer"
import { copyFile, readFile, writeFile } from "node:fs/promises"
import { fileURLToPath, URL } from "node:url"

// Generates favicon, touch icons and the social preview from docs/brand/logo/*.svg.
// Run with `mise run brand:icons`. Outputs are committed; rerun after changing a logo.
import { Resvg } from "@resvg/resvg-js"

const root = fileURLToPath(new URL("../../", import.meta.url))
const logo = (name) => `${root}docs/brand/logo/${name}.svg`
const publicDir = `${root}apps/web/public/`

const render = (svg, width) =>
  new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().asPng()

const png = async (name, size) =>
  render(await readFile(logo(name), "utf8"), size)

// ICO container holding PNG images (supported by every current browser).
const ico = (images) => {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  let offset = 6 + images.length * 16
  const entries = images.map(({ data, size }) => {
    const entry = Buffer.alloc(16)
    entry.writeUInt8(size, 0)
    entry.writeUInt8(size, 1)
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(data.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += data.length
    return entry
  })
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)])
}

await copyFile(logo("baliset-icon"), `${publicDir}favicon.svg`)
await writeFile(
  `${publicDir}favicon.ico`,
  ico([
    { data: await png("baliset-icon-small", 16), size: 16 },
    { data: await png("baliset-icon", 32), size: 32 },
    { data: await png("baliset-icon", 48), size: 48 },
  ]),
)
await writeFile(
  `${publicDir}apple-touch-icon.png`,
  await png("baliset-icon", 180),
)
await writeFile(`${publicDir}icon-192.png`, await png("baliset-icon", 192))
await writeFile(`${publicDir}icon-512.png`, await png("baliset-icon", 512))

// Social preview: 1280x640, the stacked lockup centred on the Slate light background.
const stacked = await readFile(logo("baliset-logo-stacked-light"), "utf8")
const inner = stacked.replace(/^<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "")
const [, w, h] = stacked.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/)
const scale = 400 / Number(h)
const x = (1280 - Number(w) * scale) / 2
await writeFile(
  `${root}docs/brand/social-preview.png`,
  render(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 640" width="1280" height="640"><rect width="1280" height="640" fill="#EDF0F4"/><g transform="translate(${x},120) scale(${scale})">${inner}</g></svg>`,
    1280,
  ),
)
