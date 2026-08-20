#!/usr/bin/env bun
/**
 * PdfUnlock — remove password protection and permission restrictions from PDFs.
 *
 * Scope: PDFs you can already open. Two cases:
 *   1. Owner-password ("permissions") encryption — the file opens without a
 *      password, but flags tell readers to forbid printing / copying /
 *      annotating. qpdf rewrites the file without those flags.
 *   2. User-password encryption — you supply the password with -p, and the
 *      output is written unencrypted.
 *
 * Out of scope, by design: licence-server DRM (Adobe ADEPT/.acsm, FileOpen,
 * Vitrium, Locklizard) and password cracking. See detectManagedDrm().
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

import { analyze, strip, type Finding } from "./Watermark.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const DIM = "\x1b[2m";

interface Options {
  input: string;
  output?: string;
  password?: string;
  inspectOnly: boolean;
  force: boolean;
  removeWatermarks: boolean;
}

/** Signatures for DRM that a licence server enforces, not the PDF itself. */
const MANAGED_DRM_SIGNATURES: Array<{ marker: string; name: string }> = [
  { marker: "FOPN_foweb", name: "FileOpen" },
  { marker: "FileOpen", name: "FileOpen" },
  { marker: "ADEPT", name: "Adobe ADEPT (Digital Editions)" },
  { marker: "http://ns.adobe.com/adept", name: "Adobe ADEPT (Digital Editions)" },
  { marker: "Vitrium", name: "Vitrium" },
  { marker: "Locklizard", name: "Locklizard Safeguard" },
  { marker: "safeGuard", name: "Locklizard Safeguard" },
  { marker: "EBX_HANDLER", name: "EBX / Adobe eBook" },
];

function die(message: string, hint?: string): never {
  console.error(`${RED}${BOLD}error:${RESET} ${message}`);
  if (hint) console.error(`${DIM}${hint}${RESET}`);
  process.exit(1);
}

function requireQpdf(): void {
  const probe = spawnSync("qpdf", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    die(
      "qpdf is not installed or not on PATH.",
      "Install it with:  brew install qpdf",
    );
  }
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    input: "",
    inspectOnly: false,
    force: false,
    removeWatermarks: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-o":
      case "--output":
        opts.output = argv[++i];
        break;
      case "-p":
      case "--password":
        opts.password = argv[++i];
        break;
      case "-w":
      case "--remove-watermarks":
        opts.removeWatermarks = true;
        break;
      case "--inspect":
        opts.inspectOnly = true;
        break;
      case "--force":
        opts.force = true;
        break;
      case "-h":
      case "--help":
        printUsage();
        process.exit(0);
      default:
        if (arg.startsWith("-")) die(`unknown flag: ${arg}`, "Run with --help.");
        if (opts.input) die("more than one input file given.");
        opts.input = arg;
    }
  }

  if (!opts.input) {
    printUsage();
    process.exit(1);
  }
  return opts;
}

function printUsage(): void {
  console.log(`${BOLD}PdfUnlock${RESET} — strip password protection and permission flags from a PDF.

${BOLD}USAGE${RESET}
  bun PdfUnlock.ts <input.pdf> [options]

${BOLD}OPTIONS${RESET}
  -o, --output <file>       Output path. Default: <input>-unlocked.pdf
  -p, --password <pw>       Password to open the PDF, if it needs one.
  -w, --remove-watermarks   Also strip detected watermark overlays.
      --inspect             Report encryption and watermarks, change nothing.
      --force               Overwrite the output file if it already exists.
  -h, --help                Show this help.

${BOLD}EXAMPLES${RESET}
  ${DIM}# What protection and watermarks are on this file?${RESET}
  bun PdfUnlock.ts report.pdf --inspect

  ${DIM}# Owner-password PDF: opens fine, but printing is blocked${RESET}
  bun PdfUnlock.ts report.pdf

  ${DIM}# Strip watermark overlays too${RESET}
  bun PdfUnlock.ts report.pdf -w -o clean.pdf

  ${DIM}# User-password PDF: you know the password${RESET}
  bun PdfUnlock.ts report.pdf -p 'hunter2' -o clean.pdf

${BOLD}SCOPE${RESET}
  Works on PDFs you can already open. It does not crack unknown passwords
  and it does not touch licence-server DRM (Adobe ADEPT/.acsm, FileOpen,
  Vitrium, Locklizard) — those are detected and reported, not bypassed.

  Watermark removal only excises overlays that sit in their own graphics
  block or layer. Marks rasterised into the page image, or drawn inline with
  real content, are reported as unremovable rather than guessed at.`);
}

/**
 * Scan the file for licence-server DRM markers. These systems keep the content
 * key on a remote server, so there is nothing local to "strip" — and
 * circumventing them is a different legal question from clearing a
 * permissions flag on your own document.
 */
function detectManagedDrm(path: string): string | null {
  if (extname(path).toLowerCase() === ".acsm") {
    return "Adobe ADEPT (.acsm licence file, not a PDF)";
  }

  // DRM markers live in the /Encrypt dictionary near the trailer, but can also
  // sit in metadata near the head. Read up to 2 MB from each end.
  const size = statSync(path).size;
  const window = Math.min(size, 2 * 1024 * 1024);
  const fd = readFileSync(path);
  const head = fd.subarray(0, window).toString("latin1");
  const tail = fd.subarray(Math.max(0, size - window)).toString("latin1");
  const haystack = head + tail;

  for (const { marker, name } of MANAGED_DRM_SIGNATURES) {
    if (haystack.includes(marker)) return name;
  }
  return null;
}

interface Encryption {
  encrypted: boolean;
  needsPassword: boolean;
  raw: string;
}

function inspectEncryption(path: string, password?: string): Encryption {
  const args = ["--show-encryption"];
  if (password) args.push(`--password=${password}`);
  args.push(path);

  const result = spawnSync("qpdf", args, { encoding: "utf8" });
  let raw = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();

  // qpdf echoes a recovered user password in plaintext. Keep it out of the
  // terminal and out of shell scrollback.
  raw = raw.replace(/^(\s*User password = ).*$/gim, "$1<redacted>");

  // qpdf reports a bad/absent open password as "Incorrect password supplied"
  // in --show-encryption, and as "invalid password" from other subcommands.
  const needsPassword =
    /incorrect password supplied/i.test(raw) ||
    /invalid password/i.test(raw) ||
    /password.*required/i.test(raw);

  return {
    encrypted: !/^File is not encrypted$/im.test(raw) && raw.length > 0,
    needsPassword,
    raw,
  };
}

function defaultOutputPath(input: string): string {
  const dir = dirname(input);
  const stem = basename(input, extname(input));
  return join(dir, `${stem}-unlocked.pdf`);
}

// ---------------------------------------------------------------------------
// Watermark pipeline
// ---------------------------------------------------------------------------

/**
 * Rewrites the PDF into qpdf's QDF form: uncompressed content streams and
 * indirect /Length values, which is what makes byte-level stream editing
 * safe. Decryption happens in the same pass.
 */
function toQdf(input: string, password: string | undefined, dest: string): void {
  const args = ["--qdf", "--object-streams=disable", "--decrypt"];
  if (password) args.push(`--password=${password}`);
  args.push(input, dest);

  const run = spawnSync("qpdf", args, { encoding: "utf8" });
  if (run.status !== 0 && run.status !== 3) {
    die(`qpdf could not normalise the PDF (exit ${run.status}):\n${run.stderr ?? ""}`);
  }
}

/**
 * Repairs offsets and /Length values after a QDF edit, then recompresses.
 *
 * QDF form leaves every stream uncompressed, which can triple the file size,
 * so the repaired file is passed back through qpdf to restore normal stream
 * compression and object streams.
 */
function fixQdf(src: string, dest: string, scratch: string): void {
  const probe = spawnSync("fix-qdf", ["--version"], { encoding: "utf8" });
  if (probe.error) {
    die(
      "fix-qdf is not on PATH (it ships with qpdf).",
      "Install or reinstall qpdf:  brew install qpdf",
    );
  }

  const run = spawnSync("fix-qdf", [src], {
    encoding: "buffer",
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (run.status !== 0) {
    die(`fix-qdf failed (exit ${run.status}):\n${run.stderr?.toString() ?? ""}`);
  }

  const repaired = join(scratch, "repaired.pdf");
  writeFileSync(repaired, run.stdout);

  const squash = spawnSync(
    "qpdf",
    [
      "--compress-streams=y",
      "--object-streams=generate",
      "--recompress-flate",
      repaired,
      dest,
    ],
    { encoding: "utf8" },
  );
  if (squash.status !== 0 && squash.status !== 3) {
    // Compression is a nicety; keep the valid uncompressed file rather than fail.
    writeFileSync(dest, run.stdout);
  }
}

const KIND_ICON: Record<string, string> = {
  text: "✎", image: "▨", layer: "≡", annotation: "◈",
};

function reportFindings(findings: Finding[]): void {
  if (!findings.length) {
    console.log(`\n${BOLD}Watermarks:${RESET} ${DIM}none detected${RESET}`);
    return;
  }

  const removable = findings.filter((f) => !f.unremovable);
  const stuck = findings.filter((f) => f.unremovable);

  console.log(`\n${BOLD}Watermarks:${RESET} ${findings.length} detected`);
  for (const f of removable) {
    console.log(
      `  ${KIND_ICON[f.kind] ?? "•"} ${BOLD}p${f.page}${RESET} ${f.label}\n` +
        `      ${DIM}${f.evidence.join("; ")}${RESET}`,
    );
  }
  for (const f of stuck) {
    console.log(
      `  ${YELLOW}✗${RESET} ${BOLD}p${f.page}${RESET} ${f.label} ${YELLOW}(cannot remove)${RESET}\n` +
        `      ${DIM}${f.evidence.join("; ")}${RESET}\n` +
        `      ${DIM}${f.unremovable}${RESET}`,
    );
  }
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  requireQpdf();

  const input = resolve(opts.input);
  if (!existsSync(input)) die(`no such file: ${input}`);

  console.log(`${BOLD}Input:${RESET} ${input}`);

  // --- Gate 1: licence-server DRM -----------------------------------------
  const managed = detectManagedDrm(input);
  if (managed) {
    console.error(`
${YELLOW}${BOLD}Licence-managed DRM detected: ${managed}${RESET}

This is not permission-flag protection. The decryption key is held by a
licence server and is not present in the file, so there is nothing here for
this tool to remove. Bypassing this class of DRM is also a materially
different legal question from clearing a print/copy flag on your own
document, so PdfUnlock stops here deliberately.

Legitimate routes to an unrestricted copy:
  - Ask the publisher or vendor for a DRM-free copy. Many technical
    publishers (O'Reilly, Manning, No Starch, Pragmatic) sell DRM-free by
    default or will swap a licensed copy on request.
  - If you need it for accessibility (screen reader, print disability),
    say so to the vendor — most have an accessibility channel, and this is
    a recognised exemption in several jurisdictions.
  - If your institution bought the licence, your library can often supply
    an unrestricted or alternate-format copy.
`);
    process.exit(2);
  }

  // --- Gate 2: read the existing encryption --------------------------------
  const enc = inspectEncryption(input, opts.password);

  if (enc.needsPassword && !opts.password) {
    die(
      "this PDF needs a password to open, and none was supplied.",
      "Re-run with -p '<password>'. PdfUnlock does not crack unknown passwords.",
    );
  }
  if (enc.needsPassword && opts.password) {
    die(
      "the supplied password was rejected by the PDF.",
      "Check the password. PdfUnlock does not brute-force.",
    );
  }

  console.log(`${BOLD}Encryption:${RESET}`);
  console.log(
    enc.raw
      ? enc.raw.split("\n").map((l) => `  ${DIM}${l}${RESET}`).join("\n")
      : `  ${DIM}(none reported)${RESET}`,
  );

  // --- Gate 3: watermark survey --------------------------------------------
  // Needed for --inspect and for -w. The QDF pass also decrypts, so it doubles
  // as the working copy when watermarks are being removed.
  const scratch = mkdtempSync(join(tmpdir(), "pdfunlock-"));
  const qdfPath = join(scratch, "work.qdf.pdf");
  let findings: Finding[] = [];

  try {
    if (opts.inspectOnly || opts.removeWatermarks) {
      toQdf(input, opts.password, qdfPath);
      findings = analyze(readFileSync(qdfPath).toString("latin1"));
      reportFindings(findings);
    }

    if (opts.inspectOnly) {
      console.log(`\n${DIM}--inspect given; no file written.${RESET}`);
      return;
    }

    const wantsWatermarkWork = opts.removeWatermarks && findings.some((f) => !f.unremovable);

    if (!enc.encrypted && !wantsWatermarkWork) {
      const why = opts.removeWatermarks
        ? "no encryption, and no removable watermarks"
        : "this PDF carries no encryption or restrictions";
      console.log(`\n${GREEN}Nothing to do${RESET} — ${why}.`);
      return;
    }

    const output = resolve(opts.output ?? defaultOutputPath(input));
    if (output === input) die("output path is the same as the input.");
    if (existsSync(output) && !opts.force) {
      die(`output already exists: ${output}`, "Pass --force to overwrite it.");
    }

    let removedCount = 0;
    let skippedCount = 0;

    if (opts.removeWatermarks) {
      // --- decrypt + de-watermark in one pass through the QDF copy ---
      const qdfText = readFileSync(qdfPath).toString("latin1");
      const result = strip(qdfText, findings);
      removedCount = result.removed.length;
      skippedCount = result.skipped.length;

      const editedPath = join(scratch, "edited.qdf.pdf");
      writeFileSync(editedPath, Buffer.from(result.text, "latin1"));
      fixQdf(editedPath, output, scratch);
    } else {
      // --- decrypt only ---
      const args = ["--decrypt"];
      if (opts.password) args.push(`--password=${opts.password}`);
      args.push(input, output);

      const run = spawnSync("qpdf", args, { encoding: "utf8" });
      const log = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();

      // qpdf uses exit 3 for warnings — the output file is still valid.
      if (run.status !== 0 && run.status !== 3) {
        die(`qpdf failed (exit ${run.status}):\n${log}`);
      }
      if (run.status === 3) {
        console.log(`\n${YELLOW}qpdf warnings (output still written):${RESET}\n${DIM}${log}${RESET}`);
      }
    }

    // --- verify ---------------------------------------------------------------
    const after = inspectEncryption(output);
    const clean = /^File is not encrypted$/im.test(after.raw);
    const structural = spawnSync("qpdf", ["--check", output], { encoding: "utf8" });
    const structOk = structural.status === 0 || structural.status === 3;

    let residual: Finding[] = [];
    if (opts.removeWatermarks) {
      const verifyPath = join(scratch, "verify.qdf.pdf");
      toQdf(output, undefined, verifyPath);
      residual = analyze(readFileSync(verifyPath).toString("latin1"))
        .filter((f) => !f.unremovable);
    }

    console.log(`
${GREEN}${BOLD}Done.${RESET} ${output}
  ${BOLD}Encryption:${RESET} ${clean ? `${GREEN}removed${RESET}` : `${YELLOW}still present — check manually${RESET}`}
  ${BOLD}Structure:${RESET}  ${structOk ? `${GREEN}valid (qpdf --check)${RESET}` : `${RED}invalid${RESET}`}${
      opts.removeWatermarks
        ? `
  ${BOLD}Watermarks:${RESET} ${GREEN}${removedCount} removed${RESET}${
            skippedCount ? `, ${YELLOW}${skippedCount} left in place${RESET}` : ""
          }${
            residual.length
              ? `\n  ${YELLOW}Residual:${RESET}   ${residual.length} still detected in output`
              : ""
          }`
        : ""
    }
  ${BOLD}Size:${RESET}       ${(statSync(output).size / 1024).toFixed(1)} KB ${DIM}(input ${(statSync(input).size / 1024).toFixed(1)} KB)${RESET}`);

    if (!clean || !structOk) process.exit(1);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main();
