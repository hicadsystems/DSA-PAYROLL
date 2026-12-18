/**
 * Page numbers ("1/n") on every page of a finished PDF, in very small grey
 * type at the bottom centre, inside the bottom margin.
 *
 * Applied where PDFs leave the shared generators (reports, payslips and the
 * pages that drive Chromium themselves), so every report gets them the same
 * way whether jsreport or the Chromium fallback made it. Anything that is not
 * a PDF, or a PDF that cannot be read, is returned unchanged.
 */
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

const FONT_SIZE = 6;
const BOTTOM = 5; // points from the bottom edge; report margins are 5mm (~14pt)

function isPdf(buf) {
  return (
    buf && buf.length > 5 &&
    buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 // %PDF
  );
}

async function addPageNumbers(input) {
  if (!isPdf(input)) return input;
  try {
    const doc = await PDFDocument.load(input, { ignoreEncryption: true, updateMetadata: false });
    const pages = doc.getPages();
    const total = pages.length;
    const font = await doc.embedFont(StandardFonts.Helvetica);
    pages.forEach((page, i) => {
      const text = `${i + 1}/${total}`;
      const box = page.getMediaBox();
      const width = font.widthOfTextAtSize(text, FONT_SIZE);
      page.drawText(text, {
        x: box.x + (box.width - width) / 2,
        y: box.y + BOTTOM,
        size: FONT_SIZE,
        font,
        color: rgb(0.45, 0.45, 0.45),
      });
    });
    return Buffer.from(await doc.save());
  } catch (err) {
    console.warn("⚠️ Page numbers not added:", err.message);
    return input;
  }
}

module.exports = { addPageNumbers };
