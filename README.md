# PdfUnlock

Removes password protection, permission restrictions, and watermark overlays from PDFs **you can already open**.

## Install

```bash
brew install qpdf   # provides both `qpdf` and `fix-qdf`
bun install         # dev types only; the tool itself has no runtime deps
```

## Use

```bash
# What protection and watermarks are on this file?
bun PdfUnlock.ts report.pdf --inspect

# Owner-password PDF — opens fine, but printing/copying is blocked
bun PdfUnlock.ts report.pdf                    # → report-unlocked.pdf

# Strip watermark overlays too
bun PdfUnlock.ts report.pdf -w -o clean.pdf

# User-password PDF — you know the password
bun PdfUnlock.ts report.pdf -p 'hunter2' -o clean.pdf
```

| Flag | Meaning |
|---|---|
| `-o, --output <file>` | Output path (default `<input>-unlocked.pdf`) |
| `-p, --password <pw>` | Password to open the PDF, if it needs one |
| `-w, --remove-watermarks` | Also strip detected watermark overlays |
| `--inspect` | Report encryption and watermarks, change nothing |
| `--force` | Overwrite an existing output file |

## Encryption

**Owner-password / permissions encryption.** The file opens without a password, but carries flags telling readers to forbid printing, copying, or annotating. Nothing is really secret here — every compliant reader just volunteers to obey the flag. qpdf rewrites the file without them. This is the common case behind "I bought this PDF and it won't let me print it."

**User-password encryption**, when you supply the password with `-p`. RC4-40/128 and AES-128/256 all work.

**Not handled:** unknown passwords (no brute force, no dictionary attack) and licence-server DRM — Adobe ADEPT/`.acsm`, FileOpen, Vitrium, Locklizard. Those are detected by signature and the tool exits 2 with an explanation. The decryption key lives on a licence server and isn't in the file, so there is nothing local to strip; and circumventing that class of DRM is a materially different legal question from clearing a print flag on your own document.

## Watermarks

### How detection works

The PDF is rewritten into qpdf's QDF form — every content stream uncompressed, every `/Length` an indirect reference — so streams can be edited as bytes and `fix-qdf` repairs the offsets afterwards. The output is then recompressed, so it does not balloon.

Each balanced `q…Q` graphics block is scored against weighted signals rather than a single rule, which keeps the false-positive rate down:

| Signal | Weight |
|---|---|
| Drawn at ≤60% opacity (`/ca` or `/CA` in an ExtGState) | 2 |
| Stamp phrase dominates the block's text | 2 |
| Transparent image covering ≥50% of the page | 2 |
| Optional-content layer named *watermark/background/stamp/overlay* | 3 |
| Rotated text matrix (diagonal) | 1 |
| Oversized type (≥36pt) | 1 |

A block is treated as a watermark at a score of 2 or more. Scanning recurses into **form XObjects**, which is how Acrobat and qpdf's own `--overlay` actually apply stamps — the watermark usually sits one level below the page content stream, not in it.

Recognised as watermarks: `/Subtype /Watermark` annotations, optional-content layers, semi-transparent image overlays, and stamp text (CONFIDENTIAL, DRAFT, DO NOT COPY, SPECIMEN, SAMPLE, VOID, EVALUATION, and ~20 more).

### The false-positive guard

A stamp phrase only counts when it *dominates* the string — the whole text equals the phrase, or the phrase is ≥60% of its non-space characters. So a body paragraph reading *"This DRAFT paragraph mentions the word inline"* is not flagged, while a lone `DRAFT` stamp is. Both real documents this was tested against (47pp and 14pp) report **none detected**.

### Limitations — read this before trusting it

Watermark removal is not a solved problem, and this tool does not pretend otherwise.

- **Rasterised marks cannot be removed.** If the watermark was flattened into the page image — scanned documents, "print to PDF" exports, most image-only PDFs — the pixels *are* the content. There is nothing to separate. This tool will not detect them and cannot remove them. Getting those out means inpainting, which is image editing, not PDF editing.
- **Inline marks are reported, not removed.** A watermark drawn outside a `q…Q` block shares graphics state with the real content around it. Cutting it would change how the following content renders, so it is listed as `(cannot remove)` with the reason. This is deliberate: a corrupted page is worse than a watermarked one.
- **Detection is heuristic.** It is tuned to prefer misses over false positives. An unusual watermark — full opacity, no keyword, no rotation, small type — will score below threshold and be left alone. Run `--inspect` first and read what it found before committing to `-w`.
- **An emptied optional-content layer leaves its name behind** in the catalog's `/OCProperties`. Harmless, but a determined reader can still see that a layer called "Watermark" once existed.
- **Removing a marking is not the same as declassifying a document.** If a PDF says CONFIDENTIAL because someone else needs to see that when they open it, stripping it changes what the file communicates to the next person. That is a judgement call this tool cannot make for you.

## Verified

`test/RunTests.sh` — 38 assertions, all passing against fixtures built by `test/MakeFixture.ts`.

| Group | Coverage |
|---|---|
| Encryption regression | inspect, owner-password strip, missing/wrong/correct password, password redaction, licence-DRM gate |
| Watermark detection | all five styles found; no false positive on inline "DRAFT" body text |
| Watermark removal | all five removed, `qpdf --check` valid, body text preserved |
| Combined | encrypted **and** watermarked in one pass |
| Limitations | inline watermark reported unremovable; no-op rather than corrupt output |
| Form XObject | overlay-style stamp detected and removed; output not bloated |

Also checked against two real documents (47pp, 14pp): no watermarks falsely detected, and a QDF round-trip is byte-for-byte lossless on page text.

```bash
cd test && ./RunTests.sh
```
