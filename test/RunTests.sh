#!/usr/bin/env bash
# PdfUnlock test suite. Run from the test/ directory.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TOOL="$HERE/../PdfUnlock.ts"
cd "$HERE" || exit 1

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf '  \033[32mPASS\033[0m %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  \033[31mFAIL\033[0m %s\n' "$1"; }
check(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (want '$3', got '$2')"; fi; }
# presence assertion: a term may legitimately appear on both the label and the
# evidence line, so assert "at least once" rather than an exact line count
has(){ if [ "$2" -ge 1 ]; then ok "$1"; else bad "$1 (expected at least one match)"; fi; }

echo "── building fixtures ──"
rm -f ./*.pdf
bun MakeFixture.ts >/dev/null || { echo "fixture build failed"; exit 1; }

# encrypted variants of the plain fixture
qpdf --encrypt --owner-password=own --user-password= --bits=256 \
     --print=none --modify=none --extract=n -- clean.pdf owner-locked.pdf
qpdf --encrypt --owner-password=own2 --user-password=hunter2 --bits=256 \
     -- clean.pdf user-locked.pdf
# encrypted AND watermarked
qpdf --encrypt --owner-password=own3 --user-password= --bits=256 \
     --print=none -- watermarked.pdf both.pdf
printf '%%PDF-1.7\n1 0 obj<</Filter/FOPN_foweb>>endobj\ntrailer<</Encrypt 1 0 R>>\n%%%%EOF\n' > fileopen.pdf

txt() { qpdf --qdf --object-streams=disable "$1" - 2>/dev/null; }
count() { txt "$1" | grep -a -c "$2"; }

echo
echo "── encryption (regression) ──"
bun "$TOOL" owner-locked.pdf --inspect >/dev/null 2>&1
check "inspect owner-locked exits 0" "$?" "0"

rm -f t2.pdf; bun "$TOOL" owner-locked.pdf -o t2.pdf >/dev/null 2>&1
check "owner-password stripped" "$?" "0"
check "  output unencrypted" "$(qpdf --show-encryption t2.pdf 2>&1)" "File is not encrypted"

bun "$TOOL" user-locked.pdf -o t3.pdf >/dev/null 2>&1
check "missing password refused" "$?" "1"

bun "$TOOL" user-locked.pdf -p wrong -o t4.pdf >/dev/null 2>&1
check "wrong password refused" "$?" "1"

rm -f t5.pdf; bun "$TOOL" user-locked.pdf -p hunter2 -o t5.pdf >/dev/null 2>&1
check "correct password accepted" "$?" "0"
check "  password redacted in output" \
  "$(bun "$TOOL" user-locked.pdf -p hunter2 --inspect 2>&1 | grep -c 'hunter2')" "0"

bun "$TOOL" fileopen.pdf >/dev/null 2>&1
check "licence-DRM gate fires" "$?" "2"

echo
echo "── watermark detection ──"
OUT="$(bun "$TOOL" watermarked.pdf --inspect 2>&1)"
check "detects 5 watermarks" "$(echo "$OUT" | grep -c '5 detected')" "1"
for s in CONFIDENTIAL "DO NOT COPY" "image overlay" "Optional-content" "annotation"; do
  has "  finds $s" "$(echo "$OUT" | grep -c "$s")"
done
check "no false positive on inline DRAFT body text" \
  "$(bun "$TOOL" clean.pdf --inspect 2>&1 | grep -c 'none detected')" "1"

echo
echo "── watermark removal ──"
rm -f out.pdf; bun "$TOOL" watermarked.pdf -w -o out.pdf >/dev/null 2>&1
check "removal exits 0" "$?" "0"
check "  qpdf --check valid" "$(qpdf --check out.pdf >/dev/null 2>&1; echo $?)" "0"
for s in CONFIDENTIAL "DO NOT COPY" SPECIMEN SAMPLE "/Im0 Do"; do
  check "  removed: $s" "$(count out.pdf "$s")" "0"
done
for s in Northwind "DRAFT paragraph" "Revenue rose"; do
  check "  preserved: $s" "$(count out.pdf "$s")" "1"
done

echo
echo "── combined encryption + watermarks ──"
rm -f both-out.pdf; bun "$TOOL" both.pdf -w -o both-out.pdf >/dev/null 2>&1
check "combined exits 0" "$?" "0"
check "  unencrypted" "$(qpdf --show-encryption both-out.pdf 2>&1)" "File is not encrypted"
check "  watermark gone" "$(count both-out.pdf CONFIDENTIAL)" "0"
check "  body preserved" "$(count both-out.pdf Northwind)" "1"

echo
echo "── honest limitation: inline watermark ──"
OUT="$(bun "$TOOL" inline-watermark.pdf --inspect 2>&1)"
check "reported as unremovable" "$(echo "$OUT" | grep -c 'cannot remove')" "1"
rm -f inline-out.pdf
bun "$TOOL" inline-watermark.pdf -w -o inline-out.pdf >/dev/null 2>&1
check "no-op rather than corrupt" "$([ -f inline-out.pdf ] && echo wrote || echo skipped)" "skipped"

echo
echo "── form-XObject overlay (how Acrobat/qpdf actually stamp) ──"
# qpdf --overlay wraps the stamp in a form XObject, so the watermark is nested
# one level below the page content stream.
qpdf clean.pdf --overlay watermarked.pdf --repeat=1 -- form-stamped.pdf 2>/dev/null
OUT="$(bun "$TOOL" form-stamped.pdf --inspect 2>&1)"
has "detects watermark inside form XObject" "$(echo "$OUT" | grep -c 'form XObject overlay')"
rm -f form-out.pdf; bun "$TOOL" form-stamped.pdf -w -o form-out.pdf >/dev/null 2>&1
check "removal exits 0" "$?" "0"
check "  qpdf --check valid" "$(qpdf --check form-out.pdf >/dev/null 2>&1; echo $?)" "0"
check "  removed: CONFIDENTIAL" "$(count form-out.pdf CONFIDENTIAL)" "0"
# overlay merges two fixtures that both carry this line, so assert presence
has "  preserved: Northwind" "$(count form-out.pdf Northwind)"
# output must not balloon: QDF is uncompressed, so recompression has to happen
IN_SZ=$(stat -f%z form-stamped.pdf); OUT_SZ=$(stat -f%z form-out.pdf)
check "  output not bloated" "$([ "$OUT_SZ" -lt $((IN_SZ * 2)) ] && echo ok || echo bloated)" "ok"

echo
echo "── no-op paths ──"
bun "$TOOL" clean.pdf -w -o never.pdf >/dev/null 2>&1
check "clean pdf + -w is a no-op" "$([ -f never.pdf ] && echo wrote || echo skipped)" "skipped"

echo
printf '\033[1m%d passed, %d failed\033[0m\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
