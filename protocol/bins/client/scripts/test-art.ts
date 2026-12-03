// Makes the random test art the Bins test assets point to: abstract SVG images and their Metaplex
// metadata JSON, written to <repo>/public/test-art/ so the app serves them. It is generated art, not
// AZAT and not anyone's artwork. Deterministic: the same count gives byte-identical files.
//
//   npm --prefix protocol/bins/client run test-art [-- --count 24]
//
// The metadata's `image` is relative ("07.svg"); readers resolve it against the metadata's own URL, so
// the files work wherever the app is served. An asset's on-chain URI is `<base>/test-art/07.json`, with
// the base set by the seed script (BINS_ART_BASE_URL).

import { sha256 } from "@noble/hashes/sha256";
import { mkdirSync, writeFileSync } from "node:fs";

const OUT = new URL("../../../../public/test-art/", import.meta.url);
const flag = process.argv.indexOf("--count");
const count = flag >= 0 ? Number(process.argv[flag + 1]) : 24;
if (!Number.isInteger(count) || count < 1 || count > 99) throw new Error("--count must be 1 to 99");

/** A reproducible stream of numbers in [0, 1) from a seed. */
function random(seed: string): () => number {
  let state = sha256(new TextEncoder().encode(seed));
  let index = 0;
  return () => {
    if (index + 4 > state.length) {
      state = sha256(state);
      index = 0;
    }
    const value = (state[index] << 24) | (state[index + 1] << 16) | (state[index + 2] << 8) | state[index + 3];
    index += 4;
    return (value >>> 0) / 2 ** 32;
  };
}

const hsl = (h: number, s: number, l: number) => `hsl(${Math.round(h)} ${Math.round(s)}% ${Math.round(l)}%)`;

function art(n: number): { svg: string; palette: string } {
  const next = random(`bitkoko-test-art-${n}`);
  const hue = next() * 360;
  const spread = 40 + next() * 140;
  const shapes: string[] = [];
  const pieces = 6 + Math.floor(next() * 6);
  for (let i = 0; i < pieces; i++) {
    const fill = hsl(hue + (next() - 0.5) * spread * 2, 55 + next() * 40, 35 + next() * 40);
    const opacity = (0.55 + next() * 0.4).toFixed(2);
    const x = Math.round(next() * 400);
    const y = Math.round(next() * 400);
    const size = Math.round(40 + next() * 160);
    const kind = Math.floor(next() * 3);
    if (kind === 0) shapes.push(`<circle cx="${x}" cy="${y}" r="${Math.round(size / 2)}" fill="${fill}" opacity="${opacity}"/>`);
    else if (kind === 1) shapes.push(`<rect x="${x - size / 2}" y="${y - size / 2}" width="${size}" height="${Math.round(size * (0.5 + next()))}" rx="${Math.round(next() * 30)}" fill="${fill}" opacity="${opacity}" transform="rotate(${Math.round(next() * 90)} ${x} ${y})"/>`);
    else shapes.push(`<polygon points="${x},${y - size / 2} ${x + size / 2},${y + size / 2} ${x - size / 2},${y + size / 2}" fill="${fill}" opacity="${opacity}"/>`);
  }
  const top = hsl(hue, 45, 14);
  const bottom = hsl(hue + spread / 2, 55, 28);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400"><title>Test art ${String(n).padStart(2, "0")}</title>` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient></defs>` +
    `<rect width="400" height="400" fill="url(#g)"/>${shapes.join("")}</svg>\n`;
  return { svg, palette: `${Math.round(hue)}` };
}

mkdirSync(OUT, { recursive: true });
for (let n = 1; n <= count; n++) {
  const id = String(n).padStart(2, "0");
  const { svg, palette } = art(n);
  writeFileSync(new URL(`${id}.svg`, OUT), svg);
  const metadata = {
    name: `Test art ${id}`,
    symbol: "TEST",
    description: "Randomly generated test art for the Bitkoko Bins pilot. It is not AZAT, not anyone's artwork, and not for sale.",
    image: `${id}.svg`,
    attributes: [
      { trait_type: "Generated", value: "yes" },
      { trait_type: "Hue", value: palette },
    ],
    properties: { files: [{ uri: `${id}.svg`, type: "image/svg+xml" }], category: "image" },
  };
  writeFileSync(new URL(`${id}.json`, OUT), JSON.stringify(metadata, null, 2) + "\n");
}
console.log(`wrote ${count} pieces to ${OUT.pathname}`);
