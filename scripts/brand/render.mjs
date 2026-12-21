#!/usr/bin/env node
// Renders the Postyard brand images from scripts/brand/brand.html: every element with a
// data-out attribute is saved as a PNG at that path (relative to the repository root), and
// public/favicon/favicon.ico is built from the 16 and 32 px PNGs. The page loads its fonts
// from Google Fonts, so this needs a network connection. Run: node scripts/brand/render.mjs
import { realpathSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

/** An ICO file that holds the given PNG images as they are (supported since Windows Vista). */
export function icoFromPngs(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4);
  const entries = [];
  let offset = 6 + 16 * pngs.length;
  for (const png of pngs) {
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    const entry = Buffer.alloc(16);
    entry.writeUInt8(width >= 256 ? 0 : width, 0);
    entry.writeUInt8(height >= 256 ? 0 : height, 1);
    entry.writeUInt8(0, 2); // no palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...pngs]);
}

async function main() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    await page.goto(pathToFileURL(join(here, "brand.html")).href, {
      waitUntil: "networkidle",
    });
    await page.evaluate(() => document.fonts.ready);
    const ready = await page.evaluate(() =>
      document.fonts.check('800 40px "JetBrains Mono"'),
    );
    if (!ready)
      throw new Error(
        "JetBrains Mono did not load; check the network connection",
      );
    const targets = page.locator("[data-out]");
    for (let i = 0; i < (await targets.count()); i++) {
      const el = targets.nth(i);
      const out = await el.getAttribute("data-out");
      await el.screenshot({ path: join(root, out), omitBackground: true });
      console.log(`wrote ${out}`);
    }
  } finally {
    await browser.close();
  }
  const ico = icoFromPngs(
    ["favicon-16x16.png", "favicon-32x32.png"].map((f) =>
      readFileSync(join(root, "public", "favicon", f)),
    ),
  );
  writeFileSync(join(root, "public", "favicon", "favicon.ico"), ico);
  console.log("wrote public/favicon/favicon.ico");
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
