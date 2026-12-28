import fs from 'node:fs';

/** MUST-7.15: below this, the PDF is a scan, not a text-layer document. */
export const MIN_PDF_TEXT_CHARS = 20;

export const SCANNED_PDF_MESSAGE =
  'This PDF has no text in it, so it looks like a scan. Scanned-PDF OCR is not supported yet; photograph the receipt instead.';

export class ScannedPdfError extends Error {
  constructor() {
    super(SCANNED_PDF_MESSAGE);
    this.name = 'ScannedPdfError';
  }
}

/** Review S-06 (2026-09-02). One pathological PDF must not run the job to its timeout. */
export const MAX_PDF_PAGES = 20;
/** The most text extractPdfText collects from one document; it stops reading pages past it. */
export const MAX_PDF_TEXT_CHARS = 200_000;
/** Items whose baselines differ by less than this fraction of the median text height share a line. */
export const PDF_LINE_TOLERANCE_RATIO = 0.5;

export interface PdfTextItem {
  str: string;
  /** transform[4], [5]: the item's origin in PDF user space (y grows UP the page). */
  x: number;
  y: number;
  height: number;
  hasEOL: boolean;
}

/**
 * Spec 2026-09-30 §2.2. pdfjs hands back items in content-stream order with no line structure.
 * Grouped by baseline (top of page first), ordered left to right within a line, split on hasEOL.
 * One joined paragraph per page -- what this did before -- made the vendor the first 60 characters
 * of the page and gave the total and date heuristics one line to work with.
 */
export function linesFromItems(items: readonly PdfTextItem[]): string[] {
  // seq is the content-stream index, taken before anything is dropped or reordered.
  const all = items.map((item, seq) => ({ ...item, seq }));
  const kept = all.filter((item) => item.str.trim().length > 0);
  if (kept.length === 0) return [];
  // An end-of-line mark on any item, blank or not, ends the line before the next non-blank item in stream order.
  const breakBefore = new Set<number>();
  let nextKeptSeq: number | undefined;
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (all[i].hasEOL && nextKeptSeq !== undefined) breakBefore.add(nextKeptSeq);
    if (all[i].str.trim().length > 0) nextKeptSeq = all[i].seq;
  }
  // Stream predecessor among kept items, so the break only applies where the assembly keeps that order.
  const keptPredecessor = new Map<number, number>();
  kept.forEach((item, index) => {
    if (index > 0) keptPredecessor.set(item.seq, kept[index - 1].seq);
  });
  const heights = kept.map((item) => item.height).filter((h) => h > 0).sort((a, b) => a - b);
  const medianHeight = heights.length === 0 ? 10 : heights[Math.floor(heights.length / 2)];
  const tolerance = medianHeight * PDF_LINE_TOLERANCE_RATIO;
  // By y alone: a y-then-x comparator is not transitive when baselines drift. The join sorts by x.
  const ordered = [...kept].sort((a, b) => b.y - a.y);
  const lines: { y: number; items: PdfTextItem[] }[] = [];
  let prev: (typeof ordered)[number] | undefined;
  for (const item of ordered) {
    const current = lines[lines.length - 1];
    // pdfjs sets hasEOL in stream order, so it ends a line only before the item the stream wrote next.
    const forceBreak = prev !== undefined && breakBefore.has(item.seq) && keptPredecessor.get(item.seq) === prev.seq;
    if (!forceBreak && current !== undefined && Math.abs(item.y - current.y) <= tolerance) current.items.push(item);
    else lines.push({ y: item.y, items: [item] });
    prev = item;
  }
  return lines.map((line) =>
    line.items
      .sort((a, b) => a.x - b.x)
      .map((item) => item.str)
      .join(' ')
      .replace(/[ \t]+/g, ' ')
      .trim(),
  );
}

/**
 * MUST-7.14: PDFs are NOT rasterised and NOT run through Tesseract. Text comes from the
 * document's own text layer via pdfjs-dist's legacy Node build, with every remote fetch
 * disabled (no font URL, no CMap URL, no worker fetch) so this path makes no network call.
 *
 * pdf-parse was rejected (§17.10): its published build executes a demo-file read at
 * require time when module.parent is unset, which breaks under bundlers and in ESM, and
 * it is unmaintained.
 *
 * Takes a path or the document's bytes. Collects at most MAX_PDF_TEXT_CHARS. An aborted `signal`
 * ends the read at the next page boundary, and the document is destroyed either way.
 */
export async function extractPdfText(
  source: string | Uint8Array,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const { signal } = options;
  signal?.throwIfAborted();
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = typeof source === 'string' ? new Uint8Array(fs.readFileSync(source)) : source;
  const doc = await pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    // Fix report RIDER 4: the literal 0 is pdfjs-dist's VerbosityLevel.ERRORS — importing
    // the enum just for this one constant isn't worth it. Suppresses the per-PDF standard-
    // font warnings pdfjs otherwise logs to stdout/stderr in production for every receipt.
    verbosity: 0,
  }).promise;

  try {
    const pages: string[] = [];
    // Characters collected so far, page separators included. Collection stops at the cap.
    let collected = 0;
    const pageCount = Math.min(doc.numPages, MAX_PDF_PAGES);
    for (let pageNumber = 1; pageNumber <= pageCount && collected < MAX_PDF_TEXT_CHARS; pageNumber += 1) {
      // Each page boundary is where a stopped read ends; the finally below destroys the document.
      signal?.throwIfAborted();
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      const items: PdfTextItem[] = [];
      let pageChars = 0;
      for (const item of content.items) {
        if (!('str' in item)) continue;
        if (collected + pageChars >= MAX_PDF_TEXT_CHARS) break;
        pageChars += item.str.length + 1;
        items.push({ str: item.str, x: item.transform[4], y: item.transform[5], height: item.height || Math.abs(item.transform[3]) || 0, hasEOL: Boolean(item.hasEOL) });
      }
      const pageText = linesFromItems(items).join('\n');
      pages.push(pageText);
      collected += pageText.length + 1;
      page.cleanup();
    }
    signal?.throwIfAborted();
    const text = pages.join('\n').slice(0, MAX_PDF_TEXT_CHARS);
    if (text.replace(/\s/g, '').length < MIN_PDF_TEXT_CHARS) throw new ScannedPdfError();
    return text;
  } finally {
    await doc.destroy();
  }
}
