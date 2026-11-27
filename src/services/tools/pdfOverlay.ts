import { PDFDocument, degrees } from "pdf-lib";
import sharp from "sharp";

export type Placement =
  | "center"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";
export async function overlayImage(
  pdf: Uint8Array,
  image: Uint8Array,
  pageNumber: number,
  position: Placement,
  widthPercent: number,
) {
  const doc = await PDFDocument.load(pdf);
  const count = doc.getPageCount();
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > count)
    throw new Error(
      `PDF berisi ${count} halaman. Pilih halaman 1 sampai ${count}.`,
    );
  const page = doc.getPage(pageNumber - 1);
  const box = page.getCropBox();
  const angle = ((page.getRotation().angle % 360) + 360) % 360;
  if (![0, 90, 180, 270].includes(angle))
    throw new Error("Rotasi halaman tidak didukung.");
  const sideways = angle === 90 || angle === 270;
  const w = sideways ? box.height : box.width;
  const h = sideways ? box.width : box.height;
  const png = await sharp(image, { limitInputPixels: 40000000 })
    .rotate()
    .resize({
      width: 3000,
      height: 3000,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
  const embedded = await doc.embedPng(png);
  const margin = Math.min(18, w * 0.025, h * 0.025);
  const size = embedded.scaleToFit(
    Math.min(w - 2 * margin, (w * widthPercent) / 100),
    h - 2 * margin,
  );
  const left = position.endsWith("left")
    ? margin
    : position.endsWith("right")
      ? w - margin - size.width
      : (w - size.width) / 2;
  const bottom = position.startsWith("top")
    ? h - margin - size.height
    : position.startsWith("bottom")
      ? margin
      : (h - size.height) / 2;
  // Map displayed bottom-left coordinates into the unrotated PDF crop box.
  const origins: Record<number, [number, number]> = {
    0: [left, bottom],
    90: [box.width - bottom, left],
    180: [box.width - left, box.height - bottom],
    270: [bottom, box.height - left],
  };
  const [x, y] = origins[angle]!;
  page.drawImage(embedded, {
    x: box.x + x,
    y: box.y + y,
    ...size,
    rotate: degrees(angle),
  });
  return Buffer.from(await doc.save());
}
