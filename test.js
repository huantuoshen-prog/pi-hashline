/**
 * End-to-end test for hashline extension
 *
 * Simulates: read → model sees numbered output → hashline_edit → diff → verify
 */
const { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync } = require("fs");
const { resolve, join } = require("path");
const { execSync } = require("child_process");

let passed = 0;
let failed = 0;

const OK = (name) => { passed++; console.log(`  ✅ ${name}`); };
const FAIL = (name, why) => { failed++; console.log(`  ❌ ${name}: ${why}`); };

// ── Helper: clone the hashline logic in pure JS for direct testing ──
function detectLineEnding(txt) {
  const crlf = txt.indexOf("\r\n"), lf = txt.indexOf("\n");
  if (lf === -1) return "\n";
  if (crlf === -1) return "\n";
  return crlf < lf ? "\r\n" : "\n";
}

function parseHashlinePatch(input) {
  const rawLines = input.replace(/\r\n/g, "\n").split("\n");
  const ops = [];
  let i = 0;
  while (i < rawLines.length) {
    const raw = rawLines[i];
    if (raw.trim() === "" || raw.startsWith("#")) { i++; continue; }
    if (raw.startsWith("+")) {
      if (ops.length === 0) { i++; continue; }
      const prev = ops[ops.length - 1];
      const text = raw.slice(1).replace(/^\+/, "+");
      if ("payload" in prev) prev.payload = prev.payload ? prev.payload + "\n" + text : text;
      i++; continue;
    }
    const rangeMatch = raw.match(/^(\d+)-(\d+):(.*)/);
    if (rangeMatch) {
      ops.push({ kind: "replace", line: +rangeMatch[1], endLine: +rangeMatch[2], payload: rangeMatch[3] });
      i++; continue;
    }
    const singleMatch = raw.match(/^(\d+):(.*)/);
    if (singleMatch) {
      ops.push({ kind: "replace", line: +singleMatch[1], payload: singleMatch[2] });
      i++; continue;
    }
    const afterMatch = raw.match(/^(\d+)↑(.*)/);
    if (afterMatch) {
      ops.push({ kind: "insert_after", line: +afterMatch[1], payload: afterMatch[2] });
      i++; continue;
    }
    const beforeMatch = raw.match(/^(\d+)↓(.*)/);
    if (beforeMatch) {
      ops.push({ kind: "insert_before", line: +beforeMatch[1], payload: beforeMatch[2] });
      i++; continue;
    }
    const deleteMatch = raw.match(/^(\d+)!$/);
    if (deleteMatch) { ops.push({ kind: "delete", line: +deleteMatch[1] }); i++; continue; }
    if (ops.length > 0 && ops[ops.length - 1].kind === "replace" && raw.trim() !== "") {
      const prev = ops[ops.length - 1];
      prev.payload = prev.payload ? prev.payload + "\n" + raw : raw;
    }
    i++;
  }
  return ops;
}

function applyHashlinePatch(lines, ops) {
  const warnings = [];
  for (const op of ops) {
    const maxLine = op.kind === "replace" && op.endLine ? op.endLine : op.line;
    if (op.line < 1 || op.line > lines.length)
      throw new Error(`Line ${op.line} out of range (max ${lines.length})`);
    if (op.kind === "replace" && op.endLine && op.endLine > lines.length)
      throw new Error(`Range end ${op.endLine} out of range (max ${lines.length})`);
  }
  const sorted = [...ops].sort((a, b) => {
    const aLine = a.kind === "replace" && a.endLine ? a.endLine : a.line;
    const bLine = b.kind === "replace" && b.endLine ? b.endLine : b.line;
    return bLine - aLine;
  });
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    const prevIsRange =
      prev.kind === "replace" &&
      prev.endLine !== undefined &&
      prev.endLine > prev.line;
    const prevEnd = prevIsRange ? prev.endLine : -1;
    if (prevEnd >= curr.line) {
      throw new Error("Operations on lines " + prev.line + "-" + prevEnd + " and " + curr.line + " overlap. Merge them or use disjoint ranges.");
    }
  }
  const result = [...lines];
  for (const op of sorted) {
    const idx = op.line - 1;
    switch (op.kind) {
      case "replace": {
        if (op.endLine !== undefined && op.endLine > op.line) {
          result.splice(idx, op.endLine - idx, op.payload);
        } else { result[idx] = op.payload; }
        break;
      }
      case "insert_after": {
        const pl = op.payload === "" ? [""] : op.payload.split("\n");
        result.splice(idx + 1, 0, ...pl);
        break;
      }
      case "insert_before": {
        const pl = op.payload === "" ? [""] : op.payload.split("\n");
        result.splice(idx, 0, ...pl);
        break;
      }
      case "delete": { result.splice(idx, 1); break; }
    }
  }
  return { newLines: result, warnings };
}

// ── simulate read annotation (what the extension does) ──
function annotateRead(rawPath, content) {
  const lines = content.split("\n");
  const numbered = lines.map((l, i) => `${i + 1}|${l}`).join("\n");
  return `¶${rawPath}\n${numbered}`;
}

// ── simulate hashline_edit (what the extension does) ──
function hashlineEdit(absPath, patch) {
  const rawContent = readFileSync(absPath, "utf-8");
  const bom = rawContent.startsWith("\uFEFF") ? "\uFEFF" : "";
  const content = bom ? rawContent.slice(1) : rawContent;
  const ending = detectLineEnding(content);
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const ops = parseHashlinePatch(patch);
  const { newLines, warnings } = applyHashlinePatch(lines, ops);
  const finalContent = bom + (ending === "\r\n" ? newLines.join("\r\n") : newLines.join("\n"));
  writeFileSync(absPath, finalContent, "utf-8");
  return { ops: ops.length, oldLines: lines.length, newLines: newLines.length, warnings };
}

// ═══════════════════════════════════════════════════════════════════════
// Test scenarios
// ═══════════════════════════════════════════════════════════════════════

const TEST_DIR = join(__dirname, "__hashline_test__");
if (!existsSync(TEST_DIR)) mkdirSync(TEST_DIR, { recursive: true });

function testFile(name, content) {
  const p = join(TEST_DIR, name);
  writeFileSync(p, content, "utf-8");
  return p;
}

function cleanup() {
  // rm -rf test dir
  try {
    const files = require("fs").readdirSync(TEST_DIR);
    for (const f of files) unlinkSync(join(TEST_DIR, f));
    require("fs").rmdirSync(TEST_DIR);
  } catch {}
}

console.log("╔══════════════════════════════════════════╗");
console.log("║   Hashline Extension — Full Test Suite  ║");
console.log("╚══════════════════════════════════════════╝\n");

// ── Test: Simple replace ──
{
  const f = testFile("replace.ts", "line one\nline two\nline three\n");
  hashlineEdit(f, "2:replaced line");
  const result = readFileSync(f, "utf-8");
  if (result === "line one\nreplaced line\nline three\n") OK("Simple line replace");
  else FAIL("Simple line replace", JSON.stringify(result));
}

// ── Test: Range replace ──
{
  const f = testFile("range.ts", "a\nb\nc\nd\ne\n");
  hashlineEdit(f, "2-4:NEW");
  const result = readFileSync(f, "utf-8");
  if (result === "a\nNEW\ne\n") OK("Range replace (2-4 → 1 line)");
  else FAIL("Range replace", JSON.stringify(result));
}

// ── Test: Multi-line payload with continuation ──
{
  const f = testFile("multi.ts", "header\nold body\nfooter\n");
  hashlineEdit(f, "2:new line 1\n+new line 2\n+new line 3");
  const result = readFileSync(f, "utf-8");
  if (result === "header\nnew line 1\nnew line 2\nnew line 3\nfooter\n")
    OK("Multi-line payload with + continuations");
  else FAIL("Multi-line payload", JSON.stringify(result));
}

// ── Test: Insert after ──
{
  const f = testFile("insert_after.ts", "a\nb\nc\n");
  hashlineEdit(f, "2↑inserted here");
  const result = readFileSync(f, "utf-8");
  if (result === "a\nb\ninserted here\nc\n") OK("Insert after line");
  else FAIL("Insert after", JSON.stringify(result));
}

// ── Test: Insert before ──
{
  const f = testFile("insert_before.ts", "a\nb\nc\n");
  hashlineEdit(f, "3↓before c");
  const result = readFileSync(f, "utf-8");
  if (result === "a\nb\nbefore c\nc\n") OK("Insert before line");
  else FAIL("Insert before", JSON.stringify(result));
}

// ── Test: Delete ──
{
  const f = testFile("delete.ts", "keep\nremove me\nkeep too\n");
  hashlineEdit(f, "2!");
  const result = readFileSync(f, "utf-8");
  if (result === "keep\nkeep too\n") OK("Delete line");
  else FAIL("Delete", JSON.stringify(result));
}

// ── Test: Bottom-to-top ordering ──
{
  const f = testFile("order.ts", "1\n2\n3\n4\n5\n");
  hashlineEdit(f, "2!\n4:four");
  const result = readFileSync(f, "utf-8");
  if (result === "1\n3\nfour\n5\n") OK("Bottom-to-top ordering (delete 2 + replace 4)");
  else FAIL("Bottom-to-top ordering", JSON.stringify(result));
}

// ── Test: Multiple operations one file ──
{
  const f = testFile("multiops.ts", "import a\nimport b\nimport c\n\nconst x = 1\nconst y = 2\n");
  const patch = "1-3:import { a, b, c } from 'mod'\n+// also imports\n5↓\n6!";
  hashlineEdit(f, patch);
  const result = readFileSync(f, "utf-8");
  if (result === "import { a, b, c } from 'mod'\n// also imports\n\n\nconst x = 1\n")
    OK("Multiple operations: range replace + insert blank + delete");
  else FAIL("Multiple operations", JSON.stringify(result));
}

// ── Test: CRLF line endings preserved ──
{
  const content = "line1\r\nline2\r\nline3\r\n";
  const f = testFile("crlf.ts", content);
  hashlineEdit(f, "2:replaced");
  const result = readFileSync(f, "utf-8");
  if (result === "line1\r\nreplaced\r\nline3\r\n") OK("CRLF line endings preserved");
  else FAIL("CRLF preservation", JSON.stringify(result).replace(/\r/g, "\\r"));
}

// ── Test: BOM preserved ──
{
  const content = "\uFEFFline1\nline2\nline3\n";
  const f = testFile("bom.ts", content);
  hashlineEdit(f, "2:replaced");
  const result = readFileSync(f, "utf-8");
  if (result.startsWith("\uFEFF") && result.includes("replaced")) OK("BOM preserved");
  else FAIL("BOM preservation", "BOM " + (result.startsWith("\uFEFF") ? "ok" : "MISSING"));
}

// ── Test: Empty file — 1 line (empty string) is valid ──
{
  const f = testFile("empty.ts", "");
  hashlineEdit(f, "1:hello");
  const result = readFileSync(f, "utf-8");
  if (result === "hello") OK("Empty file → replace blank line 1 works");
  else FAIL("Empty file", JSON.stringify(result));
}

// ── Test: No-change detection ──
// Note: the extension does a no-change check; our test harness skips it.
// We verify the output is identical instead.
{
  const content = "hello\nworld\n";
  const f = testFile("nochange.ts", content);
  hashlineEdit(f, "1:hello\n2:world"); // same content — no-op
  const r = readFileSync(f, "utf-8");
  if (r === content) OK("No-change produces identical file");
  else FAIL("No-change", JSON.stringify(r));
}

// ── Test: Overlap detection (ranges that really overlap) ──
{
  const f = testFile("overlap.ts", "1\n2\n3\n4\n5\n");
  try {
    // 2-4 overlaps with 3 (both touch line 3)
    hashlineEdit(f, "2-4:big change\n3:small change");
    FAIL("Overlap detection", "should have thrown");
  } catch (e) {
    if (e.message.includes("overlap")) OK("Overlap detection catches overlapping ranges");
    else FAIL("Overlap", "wrong error: " + e.message);
  }
}

// ── Test: Read annotation format ──
{
  // Content without trailing newline produces N lines
  const a1 = annotateRead("src/foo.ts", "function hello() {\n  return 1;\n}");
  const e1 = "¶src/foo.ts\n1|function hello() {\n2|  return 1;\n3|}";
  if (a1 === e1) OK("Read annotation (no trailing newline)");
  else FAIL("Read annotation (no \\n)", JSON.stringify(a1));

  // Content with trailing newline: the last empty line is kept as a numbered line
  const a2 = annotateRead("src/foo.ts", "function hello() {\n  return 1;\n}\n");
  const e2 = "¶src/foo.ts\n1|function hello() {\n2|  return 1;\n3|}\n4|";
  if (a2 === e2) OK("Read annotation (trailing newline → blank line 4)");
  else FAIL("Read annotation (with \\n)", JSON.stringify(a2));
}

// ── Test: Unrecognized lines as fallback ──
{
  const f = testFile("fallback.ts", "original\ncontent\nhere\n");
  const ops = parseHashlinePatch("2:new\nthis line has no prefix");
  // The "this line has no prefix" should be treated as continuation (graceful fallback)
  if (ops.length === 1 && ops[0].payload === "new\nthis line has no prefix")
    OK("Graceful fallback: unpadded lines treated as continuation");
  else FAIL("Fallback", JSON.stringify(ops));
}

// ── Test: Performance — 1000-line file in < 5ms ──
{
  const bigContent = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
  const f = testFile("perf.ts", bigContent);
  const start = performance.now();
  hashlineEdit(f, "500:replaced");
  const elapsed = performance.now() - start;
  if (elapsed < 5) OK(`Performance: 1000-line edit in ${elapsed.toFixed(1)}ms (<5ms target)`);
  else FAIL("Performance", `${elapsed.toFixed(1)}ms — exceeds 5ms`);
}

// ── Test: Real-world scenario — fix a bug ──
{
  const code = `function greet(name: string): string {
  return "Hello, " + name;
}

function main() {
  const msg = greet("world);
  console.log(msg);
}
`;
  const f = testFile("realworld.ts", code);
  
  // Model reads the file, sees:
  // 1|function greet(name: string): string {
  // 2|  return "Hello, " + name;
  // ...
  // 6|  const msg = greet("world);
  // Missing closing quote on line 6 — model patches:
  hashlineEdit(f, "6:  const msg = greet(\"world\");");
  
  const result = readFileSync(f, "utf-8");
  if (result.includes('greet("world");')) OK("Real-world: fix missing quote");
  else FAIL("Real-world", JSON.stringify(result));
}

cleanup();

// ── Summary ──
console.log(`\n${"─".repeat(44)}`);
console.log(`  Passed: ${passed}  |  Failed: ${failed}`);
console.log(`${"─".repeat(44)}`);
if (failed > 0) process.exit(1);
