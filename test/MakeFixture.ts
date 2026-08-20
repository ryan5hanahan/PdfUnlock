#!/usr/bin/env bun
/**
 * Generates watermarked PDF fixtures for the PdfUnlock test suite.
 *
 * The main fixture carries five watermark styles at once, plus body text that
 * must survive removal — including a paragraph that says "DRAFT" inline, to
 * catch over-eager keyword matching.
 *
 * Objects are assembled byte-accurately with a real xref table so the output
 * needs no qpdf reconstruction.
 */

const enc = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};

const concat = (parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** A stream object with a byte-correct /Length. */
const stream = (dict: string, data: string): Uint8Array =>
  concat([
    enc(`<<${dict}/Length ${data.length}>>\nstream\n`),
    enc(data),
    enc(`\nendstream`),
  ]);

const dict = (d: string): Uint8Array => enc(d);

function assemble(objects: Uint8Array[], rootRef = "1 0 R"): Uint8Array {
  const parts: Uint8Array[] = [enc("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")];
  const offsets: number[] = [];
  let pos = parts[0].length;

  objects.forEach((body, i) => {
    const head = enc(`${i + 1} 0 obj\n`);
    const tail = enc(`\nendobj\n`);
    offsets.push(pos);
    parts.push(head, body, tail);
    pos += head.length + body.length + tail.length;
  });

  const xrefAt = pos;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<</Size ${objects.length + 1}/Root ${rootRef}>>\nstartxref\n${xrefAt}\n%%EOF\n`;
  parts.push(enc(xref));

  return concat(parts);
}

// --- Fixture 1: every watermark style at once -------------------------------

// 2x2 RGB image plus a soft mask -> a genuine semi-transparent overlay.
const PX = "\xff\x00\x00\x00\xff\x00\x00\x00\xff\xff\xff\x00";
const SMASK = "\x40\x40\x40\x40";

const content = `% --- real page content, must survive ---
BT /F1 12 Tf 72 720 Td (Quarterly results for the Northwind account.) Tj ET
BT /F1 12 Tf 72 700 Td (This DRAFT paragraph mentions the word inline.) Tj ET
BT /F1 12 Tf 72 680 Td (Revenue rose 12 percent year over year.) Tj ET
% --- wm1: diagonal low-opacity text ---
q
/GS0 gs
BT /F1 60 Tf 0.7071 0.7071 -0.7071 0.7071 140 240 Tm (CONFIDENTIAL) Tj ET
Q
% --- wm2: semi-transparent near-full-page image overlay ---
q
/GS0 gs
460 0 0 620 76 86 cm
/Im0 Do
Q
% --- wm3: optional-content (layer) watermark ---
/OC /MC0 BDC
q
/GS0 gs
BT /F1 48 Tf 1 0 0 1 180 400 Tm (SPECIMEN) Tj ET
Q
EMC
% --- wm4: upright low-opacity stamp ---
q
/GS0 gs
BT /F1 40 Tf 1 0 0 1 200 120 Tm (DO NOT COPY) Tj ET
Q`;

await Bun.write(
  "watermarked.pdf",
  assemble([
    dict(`<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[8 0 R]/D<</ON[8 0 R]>>>>>>`),
    dict(`<</Type/Pages/Kids[3 0 R]/Count 1>>`),
    dict(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]` +
        `/Resources<</Font<</F1 5 0 R>>/ExtGState<</GS0 6 0 R>>` +
        `/XObject<</Im0 7 0 R>>/Properties<</MC0 8 0 R>>>>` +
        `/Contents 4 0 R/Annots[9 0 R]>>`,
    ),
    stream(``, content),
    dict(`<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>`),
    dict(`<</Type/ExtGState/ca 0.15/CA 0.15/BM/Normal>>`),
    stream(
      `/Type/XObject/Subtype/Image/Width 2/Height 2/ColorSpace/DeviceRGB` +
        `/BitsPerComponent 8/SMask 10 0 R`,
      PX,
    ),
    dict(`<</Type/OCG/Name(Watermark)>>`),
    // wm5: an Acrobat-native Watermark annotation
    dict(`<</Type/Annot/Subtype/Watermark/Rect[100 300 500 500]/F 4/Contents(SAMPLE)>>`),
    stream(
      `/Type/XObject/Subtype/Image/Width 2/Height 2/ColorSpace/DeviceGray` +
        `/BitsPerComponent 8`,
      SMASK,
    ),
  ]),
);

// --- Fixture 2: clean control, no watermarks --------------------------------

const cleanContent = `BT /F1 12 Tf 72 720 Td (Quarterly results for the Northwind account.) Tj ET
BT /F1 12 Tf 72 700 Td (This DRAFT paragraph mentions the word inline.) Tj ET
BT /F1 12 Tf 72 680 Td (Revenue rose 12 percent year over year.) Tj ET`;

await Bun.write(
  "clean.pdf",
  assemble([
    dict(`<</Type/Catalog/Pages 2 0 R>>`),
    dict(`<</Type/Pages/Kids[3 0 R]/Count 1>>`),
    dict(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]` +
        `/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>`,
    ),
    stream(``, cleanContent),
    dict(`<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>`),
  ]),
);

// --- Fixture 3: watermark drawn inline, outside any q…Q block ---------------
// Cannot be excised safely; must be reported as unremovable.

const inlineContent = `BT /F1 12 Tf 72 720 Td (Body copy that must be preserved.) Tj ET
/GS0 gs
BT /F1 60 Tf 0.7071 0.7071 -0.7071 0.7071 140 240 Tm (CONFIDENTIAL) Tj ET
BT /F1 12 Tf 72 680 Td (More body copy after the stamp.) Tj ET`;

await Bun.write(
  "inline-watermark.pdf",
  assemble([
    dict(`<</Type/Catalog/Pages 2 0 R>>`),
    dict(`<</Type/Pages/Kids[3 0 R]/Count 1>>`),
    dict(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]` +
        `/Resources<</Font<</F1 5 0 R>>/ExtGState<</GS0 6 0 R>>>>/Contents 4 0 R>>`,
    ),
    stream(``, inlineContent),
    dict(`<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>`),
    dict(`<</Type/ExtGState/ca 0.15/CA 0.15/BM/Normal>>`),
  ]),
);

console.log("wrote watermarked.pdf, clean.pdf and inline-watermark.pdf");

export {};
