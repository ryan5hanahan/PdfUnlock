/**
 * Watermark detection and removal.
 *
 * Operates on qpdf's QDF form, in which every content stream is uncompressed
 * and every /Length is an indirect reference — so a stream can be edited as
 * plain bytes and `fix-qdf` recomputes the offsets and lengths afterwards.
 *
 * Removal is deliberately conservative. Only content inside a balanced `q…Q`
 * graphics block or a `BDC…EMC` marked-content span is ever deleted, because
 * those are the only spans that can be excised without corrupting the graphics
 * state of everything that follows. Watermark drawing that is interleaved with
 * real page content is reported but left alone — see UNREMOVABLE findings.
 */

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Fill/stroke alpha at or below this reads as "wash", not real content. */
const ALPHA_THRESHOLD = 0.6;
/** Font size at or above this, for a short string, reads as a stamp. */
const LARGE_FONT_PT = 36;
/** Fraction of the page an image must cover to count as an overlay. */
const IMAGE_COVERAGE = 0.5;
/** Signal score at which a block is treated as a watermark. */
const SCORE_THRESHOLD = 2;
/** A keyword must be at least this share of the block's text to count. */
const KEYWORD_DOMINANCE = 0.6;

const WATERMARK_PHRASES = [
  "CONFIDENTIAL", "DRAFT", "COPY", "DO NOT COPY", "DO NOT DISTRIBUTE",
  "SAMPLE", "SPECIMEN", "PROOF", "VOID", "UNREGISTERED", "EVALUATION",
  "EVALUATION COPY", "TRIAL", "TRIAL VERSION", "WATERMARK", "PREVIEW",
  "NOT FOR DISTRIBUTION", "INTERNAL USE ONLY", "EXPIRED", "DUPLICATE",
  "UNLICENSED", "TOP SECRET", "CLASSIFIED", "FOR REVIEW ONLY",
  "PERSONAL COPY", "REDACTED", "ARCHIVE COPY", "UNCONTROLLED COPY",
];

/** OCG layer names that self-identify as decoration rather than content. */
const WATERMARK_LAYER_NAMES = /watermark|background|stamp|overlay|draft/i;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WatermarkKind = "text" | "image" | "layer" | "annotation";

export interface Finding {
  page: number;
  kind: WatermarkKind;
  label: string;
  evidence: string[];
  score: number;
  /** Absolute byte range in the QDF buffer, when the span is safely excisable. */
  cut?: { start: number; end: number };
  /** Set when detected but not safely removable. */
  unremovable?: string;
}

interface QdfObject {
  num: number;
  bodyStart: number;
  bodyEnd: number;
  dictText: string;
  streamStart?: number;
  streamEnd?: number;
}

// ---------------------------------------------------------------------------
// Byte/string helpers — QDF is latin1-safe, so 1 char == 1 byte
// ---------------------------------------------------------------------------

export const toText = (b: Uint8Array): string =>
  Buffer.from(b).toString("latin1");
export const toBytes = (s: string): Uint8Array =>
  new Uint8Array(Buffer.from(s, "latin1"));

/** Match `<<` … `>>` starting at `from`, respecting nesting. Returns end index. */
function matchDict(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length - 1; i++) {
    if (text[i] === "<" && text[i + 1] === "<") {
      depth++;
      i++;
    } else if (text[i] === ">" && text[i + 1] === ">") {
      depth--;
      i++;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

// ---------------------------------------------------------------------------
// QDF object parsing
// ---------------------------------------------------------------------------

export function parseObjects(text: string): Map<number, QdfObject> {
  const objs = new Map<number, QdfObject>();
  const re = /^(\d+) 0 obj\s*$/gm;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text))) {
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length + 1;
    const endObj = text.indexOf("\nendobj", bodyStart);
    if (endObj === -1) continue;

    const obj: QdfObject = {
      num,
      bodyStart,
      bodyEnd: endObj,
      dictText: "",
    };

    const dictAt = text.indexOf("<<", bodyStart);
    if (dictAt !== -1 && dictAt < endObj) {
      const dictEnd = matchDict(text, dictAt);
      obj.dictText = text.slice(dictAt, dictEnd);

      const streamKw = text.indexOf("stream", dictEnd);
      if (streamKw !== -1 && streamKw < endObj) {
        let s = streamKw + "stream".length;
        if (text[s] === "\r") s++;
        if (text[s] === "\n") s++;
        const e = text.lastIndexOf("endstream", endObj);
        obj.streamStart = s;
        // QDF writes "\nendstream"; the trailing newline is not stream data.
        obj.streamEnd = e > s && text[e - 1] === "\n" ? e - 1 : e;
      }
    }
    objs.set(num, obj);
  }
  return objs;
}

/** Pull `/Key << … >>` out of a dict as a name -> object-number map. */
function subDictRefs(dictText: string, key: string): Map<string, number> {
  const out = new Map<string, number>();
  const at = dictText.indexOf(`/${key}`);
  if (at === -1) return out;
  const open = dictText.indexOf("<<", at);
  if (open === -1) return out;
  const body = dictText.slice(open, matchDict(dictText, open));
  const re = /\/([A-Za-z0-9#_.-]+)\s+(\d+)\s+0\s+R/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.set(m[1], Number(m[2]));
  return out;
}

function numFromDict(dictText: string, key: string): number | undefined {
  const m = new RegExp(`/${key}\\s+(-?[\\d.]+)`).exec(dictText);
  return m ? Number(m[1]) : undefined;
}

// ---------------------------------------------------------------------------
// Content stream tokenizer
// ---------------------------------------------------------------------------

type Token = { kind: string; value: string; pos: number; end: number };

const WS = new Set([" ", "\t", "\r", "\n", "\f", "\0"]);
const DELIM = new Set(["(", ")", "<", ">", "[", "]", "{", "}", "/", "%"]);

function tokenize(s: string): Token[] {
  const out: Token[] = [];
  let i = 0;

  while (i < s.length) {
    const c = s[i];

    if (WS.has(c)) { i++; continue; }

    if (c === "%") {                                   // comment to EOL
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }

    if (c === "(") {                                   // literal string
      const start = i++;
      let depth = 1, text = "";
      while (i < s.length && depth > 0) {
        if (s[i] === "\\") { text += s[i + 1] ?? ""; i += 2; continue; }
        if (s[i] === "(") depth++;
        else if (s[i] === ")" && --depth === 0) { i++; break; }
        text += s[i++];
      }
      out.push({ kind: "str", value: text, pos: start, end: i });
      continue;
    }

    if (c === "<" && s[i + 1] === "<") {
      out.push({ kind: "dict_open", value: "<<", pos: i, end: i + 2 }); i += 2; continue;
    }
    if (c === ">" && s[i + 1] === ">") {
      out.push({ kind: "dict_close", value: ">>", pos: i, end: i + 2 }); i += 2; continue;
    }

    if (c === "<") {                                   // hex string
      const start = i++;
      let hex = "";
      while (i < s.length && s[i] !== ">") hex += s[i++];
      i++;
      const bytes = hex.replace(/\s/g, "").match(/../g) ?? [];
      out.push({
        kind: "str",
        value: bytes.map((h) => String.fromCharCode(parseInt(h, 16))).join(""),
        pos: start,
        end: i,
      });
      continue;
    }

    if (c === "[" || c === "]") {
      out.push({ kind: c === "[" ? "arr_open" : "arr_close", value: c, pos: i, end: i + 1 });
      i++; continue;
    }

    if (c === "/") {                                   // name
      const start = i++;
      let n = "";
      while (i < s.length && !WS.has(s[i]) && !DELIM.has(s[i])) n += s[i++];
      out.push({ kind: "name", value: n, pos: start, end: i });
      continue;
    }

    if (/[-+.\d]/.test(c)) {                           // number
      const start = i;
      let n = "";
      while (i < s.length && /[-+.\d]/.test(s[i])) n += s[i++];
      out.push({ kind: "num", value: n, pos: start, end: i });
      continue;
    }

    const start = i;                                   // operator
    let op = "";
    while (i < s.length && !WS.has(s[i]) && !DELIM.has(s[i])) op += s[i++];
    if (!op) { i++; continue; }
    out.push({ kind: "op", value: op, pos: start, end: i });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

const normalize = (s: string): string =>
  s.toUpperCase().replace(/\s+/g, " ").trim();

/**
 * True when a watermark phrase dominates the string. Guards against body text
 * that merely mentions a keyword ("this DRAFT paragraph…").
 */
function keywordHit(text: string): string | null {
  const norm = normalize(text);
  if (!norm) return null;
  const density = norm.replace(/\s/g, "").length || 1;

  let best: string | null = null;
  for (const phrase of WATERMARK_PHRASES) {
    if (!new RegExp(`\\b${phrase.replace(/ /g, "\\s+")}\\b`).test(norm)) continue;
    const share = phrase.replace(/\s/g, "").length / density;
    if (norm === phrase || share >= KEYWORD_DOMINANCE) {
      if (!best || phrase.length > best.length) best = phrase;
    }
  }
  return best;
}

interface BlockScan {
  text: string;
  maxFont: number;
  rotated: boolean;
  alpha?: number;
  imageCoverage: number;
  imageHasSMask: boolean;
  drawsSomething: boolean;
}

function scanBlock(
  toks: Token[],
  lo: number,
  hi: number,
  ctx: {
    alphaByName: Map<string, number>;
    xobjSMask: Map<string, boolean>;
    pageW: number;
    pageH: number;
  },
): BlockScan {
  const r: BlockScan = {
    text: "", maxFont: 0, rotated: false,
    imageCoverage: 0, imageHasSMask: false, drawsSomething: false,
  };
  const operands: Token[] = [];
  let cm: number[] | null = null;

  for (let i = lo; i < hi; i++) {
    const t = toks[i];
    if (t.kind !== "op") { operands.push(t); continue; }

    const nums = operands.filter((o) => o.kind === "num").map((o) => Number(o.value));
    const names = operands.filter((o) => o.kind === "name").map((o) => o.value);

    switch (t.value) {
      case "gs": {
        const a = names.length ? ctx.alphaByName.get(names[names.length - 1]) : undefined;
        if (a !== undefined) r.alpha = r.alpha === undefined ? a : Math.min(r.alpha, a);
        break;
      }
      case "Tf":
        if (nums.length) r.maxFont = Math.max(r.maxFont, Math.abs(nums[nums.length - 1]));
        break;
      case "Tm":
        if (nums.length >= 6) {
          const [a, b, c] = nums.slice(-6);
          if (Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6) r.rotated = true;
          if (Math.abs(a) > 1e-6) r.maxFont = Math.max(r.maxFont, r.maxFont * Math.abs(a));
        }
        break;
      case "cm":
        if (nums.length >= 6) cm = nums.slice(-6);
        break;
      case "Tj": case "'": case "\"":
        r.drawsSomething = true;
        for (const o of operands) if (o.kind === "str") r.text += `${o.value} `;
        break;
      case "TJ":
        r.drawsSomething = true;
        for (const o of operands) if (o.kind === "str") r.text += o.value;
        r.text += " ";
        break;
      case "Do": {
        r.drawsSomething = true;
        const n = names[names.length - 1];
        if (n && ctx.xobjSMask.has(n)) {
          r.imageHasSMask = r.imageHasSMask || ctx.xobjSMask.get(n) === true;
          if (cm) {
            const cover = Math.abs(cm[0] * cm[3]) / (ctx.pageW * ctx.pageH);
            r.imageCoverage = Math.max(r.imageCoverage, cover);
          }
        }
        break;
      }
      case "S": case "s": case "f": case "F": case "f*":
      case "B": case "B*": case "b": case "b*": case "sh":
        r.drawsSomething = true;
        break;
    }
    operands.length = 0;
  }
  return r;
}

function scoreBlock(b: BlockScan): { score: number; evidence: string[] } {
  const evidence: string[] = [];
  let score = 0;

  if (b.alpha !== undefined && b.alpha <= ALPHA_THRESHOLD) {
    score += 2;
    evidence.push(`drawn at ${Math.round(b.alpha * 100)}% opacity`);
  }
  const kw = keywordHit(b.text);
  if (kw) {
    score += 2;
    evidence.push(`stamp text "${kw}"`);
  }
  if (b.rotated) {
    score += 1;
    evidence.push("rotated text matrix (diagonal)");
  }
  if (b.maxFont >= LARGE_FONT_PT) {
    score += 1;
    evidence.push(`oversized type (${Math.round(b.maxFont)}pt)`);
  }
  if (b.imageHasSMask && b.imageCoverage >= IMAGE_COVERAGE) {
    score += 2;
    evidence.push(
      `transparent image covering ${Math.round(b.imageCoverage * 100)}% of page`,
    );
  }
  return { score, evidence };
}

// ---------------------------------------------------------------------------
// Resource resolution
// ---------------------------------------------------------------------------

interface ResourceCtx {
  alphaByName: Map<string, number>;
  xobjSMask: Map<string, boolean>;
  formRefs: Map<string, number>;
  layerName: Map<string, string>;
  pageW: number;
  pageH: number;
}

/**
 * Resolves the /Resources of a page or form into the lookups the scanner
 * needs: name -> alpha, name -> image-has-softmask, name -> form object,
 * name -> OCG layer title.
 */
function resolveResources(
  objs: Map<number, QdfObject>,
  dictText: string,
  pageW: number,
  pageH: number,
  inherited?: ResourceCtx,
): ResourceCtx {
  const ctx: ResourceCtx = {
    alphaByName: new Map(inherited?.alphaByName),
    xobjSMask: new Map(inherited?.xobjSMask),
    formRefs: new Map(inherited?.formRefs),
    layerName: new Map(inherited?.layerName),
    pageW,
    pageH,
  };

  for (const [name, num] of subDictRefs(dictText, "ExtGState")) {
    const o = objs.get(num);
    if (!o) continue;
    const a = Math.min(
      numFromDict(o.dictText, "ca") ?? 1,
      numFromDict(o.dictText, "CA") ?? 1,
    );
    if (a < 1) ctx.alphaByName.set(name, a);
  }

  for (const [name, num] of subDictRefs(dictText, "XObject")) {
    const o = objs.get(num);
    if (!o) continue;
    if (/\/Subtype\s*\/Form/.test(o.dictText)) {
      ctx.formRefs.set(name, num);
    } else {
      ctx.xobjSMask.set(name, /\/SMask\s+\d+\s+0\s+R/.test(o.dictText));
    }
  }

  for (const [name, num] of subDictRefs(dictText, "Properties")) {
    const nm = /\/Name\s*\(([^)]*)\)/.exec(objs.get(num)?.dictText ?? "");
    if (nm) ctx.layerName.set(name, nm[1]);
  }

  return ctx;
}

// ---------------------------------------------------------------------------
// Stream scanning
// ---------------------------------------------------------------------------

/**
 * Scans one content stream (a page's, or a form XObject's) for watermark
 * blocks, recursing into any form XObjects it invokes.
 *
 * Forms are scanned once each even when shared across pages, so a single edit
 * inside a shared overlay clears it everywhere it appears.
 */
function scanStream(
  qdfText: string,
  objs: Map<number, QdfObject>,
  cs: QdfObject,
  ctx: ResourceCtx,
  pageNo: number,
  findings: Finding[],
  visitedForms: Set<number>,
  depth: number,
): void {
  if (cs.streamStart === undefined || cs.streamEnd === undefined) return;
  if (depth > 4) return;

  const body = qdfText.slice(cs.streamStart, cs.streamEnd);
  const base = cs.streamStart;
  const toks = tokenize(body);

  // --- recurse into invoked form XObjects ---
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.kind !== "op" || t.value !== "Do") continue;
    const nameTok = toks[i - 1];
    if (!nameTok || nameTok.kind !== "name") continue;
    const formNum = ctx.formRefs.get(nameTok.value);
    if (formNum === undefined || visitedForms.has(formNum)) continue;
    visitedForms.add(formNum);
    const form = objs.get(formNum);
    if (!form) continue;
    const formCtx = resolveResources(objs, form.dictText, ctx.pageW, ctx.pageH, ctx);
    scanStream(qdfText, objs, form, formCtx, pageNo, findings, visitedForms, depth + 1);
  }

  // --- balanced q…Q blocks at nesting depth 0 ---
  let depthQ = 0, blockStart = -1, startTok = -1;
  const mcStack: Array<{ pos: number; layer?: string }> = [];

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.kind !== "op") continue;

    if (t.value === "q") {
      if (depthQ === 0) { blockStart = t.pos; startTok = i; }
      depthQ++;
    } else if (t.value === "Q") {
      depthQ = Math.max(0, depthQ - 1);
      if (depthQ === 0 && blockStart >= 0) {
        const scan = scanBlock(toks, startTok + 1, i, ctx);
        const { score, evidence } = scoreBlock(scan);
        if (scan.drawsSomething && score >= SCORE_THRESHOLD) {
          const isImage = scan.imageHasSMask && scan.imageCoverage >= IMAGE_COVERAGE;
          findings.push({
            page: pageNo,
            kind: isImage ? "image" : "text",
            label: isImage
              ? "Semi-transparent image overlay"
              : `Text watermark ${normalize(scan.text).slice(0, 40) || "(graphic)"}`,
            evidence: depth > 0 ? [...evidence, "inside a form XObject overlay"] : evidence,
            score,
            cut: { start: base + blockStart, end: base + t.end },
          });
        }
        blockStart = -1;
      }
    } else if (t.value === "BDC") {
      const names: string[] = [];
      for (let k = Math.max(0, i - 3); k < i; k++) {
        if (toks[k].kind === "name") names.push(toks[k].value);
      }
      const startPos = names.length ? toks[Math.max(0, i - names.length)].pos : t.pos;
      mcStack.push({
        pos: startPos,
        layer: names.length > 1 ? ctx.layerName.get(names[1]) : undefined,
      });
    } else if (t.value === "EMC") {
      const open = mcStack.pop();
      if (!open?.layer || !WATERMARK_LAYER_NAMES.test(open.layer)) continue;
      // The layer span subsumes any q…Q findings inside it; drop those so the
      // two cuts cannot overlap during strip().
      for (const f of findings.filter(
        (f) => f.cut && f.cut.start >= base + open.pos && f.cut.end <= base + t.end,
      )) {
        findings.splice(findings.indexOf(f), 1);
      }
      findings.push({
        page: pageNo,
        kind: "layer",
        label: `Optional-content layer "${open.layer}"`,
        evidence: [`OCG layer named "${open.layer}"`],
        score: 3,
        cut: { start: base + open.pos, end: base + t.end },
      });
    }
  }

  // --- watermark text drawn outside any q…Q block cannot be excised ---
  let inText = false, btTok = -1, qDepth = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.kind !== "op") continue;
    if (t.value === "q") qDepth++;
    else if (t.value === "Q") qDepth = Math.max(0, qDepth - 1);
    else if (t.value === "BT") { inText = true; btTok = i; }
    else if (t.value === "ET" && inText) {
      inText = false;
      if (qDepth > 0) continue;
      const scan = scanBlock(toks, btTok + 1, i, ctx);
      const { score, evidence } = scoreBlock(scan);
      if (score >= SCORE_THRESHOLD) {
        findings.push({
          page: pageNo,
          kind: "text",
          label: `Text watermark ${normalize(scan.text).slice(0, 40)}`,
          evidence,
          score,
          unremovable:
            "drawn outside a q…Q block — removing it would alter the " +
            "graphics state of following content",
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

export function analyze(qdfText: string): Finding[] {
  const objs = parseObjects(qdfText);
  const findings: Finding[] = [];
  // Forms shared across pages are scanned once; one edit clears every use.
  const visitedForms = new Set<number>();

  const pages = [...objs.values()].filter((o) =>
    /\/Type\s*\/Page(?![sA-Za-z])/.test(o.dictText),
  );

  pages.forEach((page, pageIdx) => {
    const pageNo = pageIdx + 1;

    const mb = /\/MediaBox\s*\[([^\]]*)\]/.exec(page.dictText);
    const box = mb ? mb[1].trim().split(/\s+/).map(Number) : [0, 0, 612, 792];
    const pageW = Math.abs(box[2] - box[0]) || 612;
    const pageH = Math.abs(box[3] - box[1]) || 792;

    const ctx = resolveResources(objs, page.dictText, pageW, pageH);

    // --- annotation watermarks ---
    const annots = /\/Annots\s*\[([\s\S]*?)\]/.exec(page.dictText);
    if (annots) {
      for (const m of annots[1].matchAll(/(\d+)\s+0\s+R/g)) {
        const num = Number(m[1]);
        const o = objs.get(num);
        if (!o || !/\/Subtype\s*\/Watermark/.test(o.dictText)) continue;
        const label = /\/Contents\s*\(([^)]*)\)/.exec(o.dictText)?.[1] ?? "(untitled)";
        // No `cut`: annotations are removed by rewriting /Annots, not splicing.
        const finding: Finding & { annotRef: number } = {
          page: pageNo,
          kind: "annotation",
          label: `Watermark annotation "${label}"`,
          evidence: ["/Subtype /Watermark annotation"],
          score: 99,
          annotRef: num,
        };
        findings.push(finding);
      }
    }

    // --- page content streams (recursing into form overlays) ---
    const refs = (() => {
      const single = /\/Contents\s+(\d+)\s+0\s+R/.exec(page.dictText);
      if (single) return [Number(single[1])];
      const arr = /\/Contents\s*\[([\s\S]*?)\]/.exec(page.dictText);
      return arr ? [...arr[1].matchAll(/(\d+)\s+0\s+R/g)].map((x) => Number(x[1])) : [];
    })();

    for (const ref of refs) {
      const cs = objs.get(ref);
      if (cs) scanStream(qdfText, objs, cs, ctx, pageNo, findings, visitedForms, 0);
    }
  });

  return findings;
}

// ---------------------------------------------------------------------------
// Removal
// ---------------------------------------------------------------------------

/**
 * Applies the removable findings to the QDF text. Byte ranges are spliced
 * back-to-front so earlier offsets stay valid; `fix-qdf` then repairs
 * /Length values and the xref.
 */
export function strip(qdfText: string, findings: Finding[]): {
  text: string;
  removed: Finding[];
  skipped: Finding[];
} {
  const removed: Finding[] = [];
  const skipped: Finding[] = [];
  let text = qdfText;

  // --- 1. content-stream splices, back to front -----------------------------
  // Done first, while the recorded byte offsets still match `text` exactly.
  const cuts = findings
    .filter((f): f is Finding & { cut: { start: number; end: number } } => !!f.cut)
    .sort((a, b) => b.cut.start - a.cut.start);

  let lastStart = Infinity; // guards against overlapping/nested ranges
  for (const f of cuts) {
    if (f.cut.end > lastStart || f.cut.start >= f.cut.end || f.cut.end > text.length) {
      skipped.push(f);
      continue;
    }
    text = text.slice(0, f.cut.start) + text.slice(f.cut.end);
    lastStart = f.cut.start;
    removed.push(f);
  }

  // --- 2. annotation removals, by dict rewrite ------------------------------
  // Regex-based, so it is safe to run after the offsets have shifted.
  for (const f of findings.filter((x) => x.kind === "annotation")) {
    const ref = (f as Finding & { annotRef?: number }).annotRef;
    if (!ref) { skipped.push(f); continue; }
    const before = text;
    text = text.replace(/\/Annots\s*\[([\s\S]*?)\]/g, (whole, inner: string) => {
      if (!new RegExp(`(?<!\\d)${ref}\\s+0\\s+R`).test(inner)) return whole;
      const kept = inner
        .replace(new RegExp(`\\s*(?<!\\d)${ref}\\s+0\\s+R`, "g"), "")
        .trim();
      return `/Annots [${kept ? `\n    ${kept}\n  ` : ""}]`;
    });
    (text !== before ? removed : skipped).push(f);
  }

  for (const f of findings) {
    if (f.unremovable && !skipped.includes(f)) skipped.push(f);
  }

  return { text, removed, skipped };
}
