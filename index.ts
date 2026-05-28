/**
 * Hashline — structured patching extension for pi
 *
 * Two parts:
 *   1. Intercepts `read` results to number lines — model sees stable anchors
 *   2. Registers `hashline_edit` tool — model edits by line number, not by
 *      retyping old text.  No more "string not found" errors.
 *
 * Read output format:
 *   2|line two
 *
 * Patch grammar:
 *   N  :replacement       replace line N
 *   N-M:replacement       replace lines N through M
 *   N↑text                insert after line N
 *   N↓text                insert before line N
 *   N!                    delete line N
 *   +continuation         continue multi-line payload (leading + stripped)
 *
 * Lines are 1-based.  Multiple operations are applied bottom-to-top so
 * line numbers stay stable.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFile, writeFile, access, stat } from "fs/promises";
import { constants } from "fs";
import { resolve, relative } from "path";

// ---------------------------------------------------------------------------
// tiny fnv-1a (32-bit) — fast, deterministic, enough to catch accidental drift
// ---------------------------------------------------------------------------
function fnv1a32(data: string): number {
  let hash = 0x811c9dc5 >>> 0;
  for (let i = 0; i < data.length; i++) {
    hash ^= data.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash;
}

function fileHash(content: string): string {
  return fnv1a32(content).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// per-path snapshot cache (read → edit verification)
// ---------------------------------------------------------------------------
const snapshots = new Map<string, { content: string; hash: string }>();

// ---------------------------------------------------------------------------
// usage statistics (persisted to .pi/hashline/stats.json)
// ---------------------------------------------------------------------------
interface Stats {
  sessions: {
    reads: number;
    edits: number;
    editSuccess: number;
    editFailParse: number;
    editFailRange: number;
    editFailOther: number;
    staleWarnings: number;
  };
  totals: {
    reads: number;
    edits: number;
    editSuccess: number;
    editFailParse: number;
    editFailRange: number;
    editFailOther: number;
    staleWarnings: number;
    installDate: string;
  };
}

let statsDir = "";
let statsFile = "";

function freshSession(): Stats["sessions"] {
  return {
    reads: 0,
    edits: 0,
    editSuccess: 0,
    editFailParse: 0,
    editFailRange: 0,
    editFailOther: 0,
    staleWarnings: 0,
  };
}

let session = freshSession();
let totals: Stats["totals"] | null = null;

async function loadStats() {
  try {
    const { readFile, mkdir } = await import("fs/promises");
    statsDir = resolve(cwd, ".pi", "hashline");
    statsFile = resolve(statsDir, "stats.json");
    await mkdir(statsDir, { recursive: true });
    const raw = await readFile(statsFile, "utf-8");
    const data = JSON.parse(raw);
    totals = data.totals || {
      reads: 0, edits: 0, editSuccess: 0, editFailParse: 0,
      editFailRange: 0, editFailOther: 0, staleWarnings: 0,
      installDate: new Date().toISOString().slice(0, 10),
    };
  } catch {
    totals = {
      reads: 0, edits: 0, editSuccess: 0, editFailParse: 0,
      editFailRange: 0, editFailOther: 0, staleWarnings: 0,
      installDate: new Date().toISOString().slice(0, 10),
    };
  }
}

async function saveStats() {
  if (!statsFile) return;
  try {
    const { writeFile } = await import("fs/promises");
    const payload = JSON.stringify({ totals, lastSession: session }, null, 2);
    await writeFile(statsFile, payload, "utf-8");
  } catch { /* best-effort */ }
}

// ---------------------------------------------------------------------------
// line-ending helpers
// ---------------------------------------------------------------------------
function detectLineEnding(txt: string): string {
  const crlf = txt.indexOf("\r\n");
  const lf = txt.indexOf("\n");
  if (lf === -1) return "\n";
  if (crlf === -1) return "\n";
  return crlf < lf ? "\r\n" : "\n";
}

// ---------------------------------------------------------------------------
// Hashline patch parser
// ---------------------------------------------------------------------------
type Op =
  | { kind: "replace"; line: number; endLine?: number; payload: string }
  | { kind: "insert_after"; line: number; payload: string }
  | { kind: "insert_before"; line: number; payload: string }
  | { kind: "delete"; line: number };

function parseHashlinePatch(input: string): Op[] {
  const rawLines = input.replace(/\r\n/g, "\n").split("\n");
  const ops: Op[] = [];

  let i = 0;
  while (i < rawLines.length) {
    const raw = rawLines[i];

    // Skip blank / comment lines
    if (raw.trim() === "" || raw.startsWith("#")) {
      i++;
      continue;
    }

    // Continuation line — always appended to last op's payload
    if (raw.startsWith("+")) {
      if (ops.length === 0) {
        i++;
        continue; // orphan + → ignore
      }
      const prev = ops[ops.length - 1];
      const text = raw.slice(1).replace(/^\+/, "+"); // ++ → +
      if ("payload" in prev) {
        prev.payload = prev.payload ? prev.payload + "\n" + text : text;
      }
      i++;
      continue;
    }

    // Must be an operation line: try each pattern
    // N-M:payload
    const rangeMatch = raw.match(/^(\d+)-(\d+):(.*)/);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      ops.push({
        kind: "replace",
        line: start,
        endLine: end,
        payload: rangeMatch[3],
      });
      i++;
      continue;
    }

    // N:payload
    const singleMatch = raw.match(/^(\d+):(.*)/);
    if (singleMatch) {
      ops.push({
        kind: "replace",
        line: parseInt(singleMatch[1], 10),
        payload: singleMatch[2],
      });
      i++;
      continue;
    }

    // N↑payload
    const afterMatch = raw.match(/^(\d+)↑(.*)/);
    if (afterMatch) {
      ops.push({
        kind: "insert_after",
        line: parseInt(afterMatch[1], 10),
        payload: afterMatch[2],
      });
      i++;
      continue;
    }

    // N↓payload
    const beforeMatch = raw.match(/^(\d+)↓(.*)/);
    if (beforeMatch) {
      ops.push({
        kind: "insert_before",
        line: parseInt(beforeMatch[1], 10),
        payload: beforeMatch[2],
      });
      i++;
      continue;
    }

    // N!
    const deleteMatch = raw.match(/^(\d+)!$/);
    if (deleteMatch) {
      ops.push({ kind: "delete", line: parseInt(deleteMatch[1], 10) });
      i++;
      continue;
    }

    // Unrecognised line → treat as opaque payload continuation
    // (graceful fallback for models that forget the + prefix)
    if (ops.length > 0 && ops[ops.length - 1].kind === "replace" && raw.trim() !== "") {
      const prev = ops[ops.length - 1];
      prev.payload = prev.payload ? prev.payload + "\n" + raw : raw;
    }
    i++;
  }

  return ops;
}

// ---------------------------------------------------------------------------
// apply hashline patch to file
// ---------------------------------------------------------------------------
function applyHashlinePatch(
  lines: string[],
  ops: Op[],
): { newLines: string[]; warnings: string[] } {
  const warnings: string[] = [];

  // Validate line numbers
  for (const op of ops) {
    const maxLine = op.kind === "replace" && op.endLine ? op.endLine : op.line;
    if (op.line < 1 || op.line > lines.length) {
      throw new Error(
        `Line ${op.line} is out of range (file has ${lines.length} lines). ` +
          `File may have changed since last read. Try re-reading the file.`,
      );
    }
    if (op.kind === "replace" && op.endLine && op.endLine > lines.length) {
      throw new Error(
        `Range ${op.line}-${op.endLine} exceeds file length (${lines.length} lines).`,
      );
    }
  }

  // Sort bottom-to-top so line numbers stay stable
  const sorted = [...ops].sort((a, b) => {
    const aLine = a.kind === "replace" && a.endLine ? a.endLine : a.line;
    const bLine = b.kind === "replace" && b.endLine ? b.endLine : b.line;
    return bLine - aLine;
  });

  // Check overlap: a multi-line range op that spans another op's anchor
  // line is a conflict.  Single-line ops (insert, delete, point replace)
  // anchor at one line and don't shadow ops above them.
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    const prevIsRange =
      prev.kind === "replace" &&
      prev.endLine !== undefined &&
      prev.endLine > prev.line;
    const prevEnd = prevIsRange ? prev.endLine! : -1;
    if (prevEnd >= curr.line) {
      throw new Error(
        "Operations on lines " + prev.line + "-" + prevEnd +
        " and " + curr.line + " overlap. Merge them or use disjoint ranges."
      );
    }
  }

  // Apply (bottom-to-top)
  const result = [...lines];
  for (const op of sorted) {
    const idx = op.line - 1; // 0-based

    switch (op.kind) {
      case "replace": {
        if (op.endLine !== undefined && op.endLine > op.line) {
          const endIdx = op.endLine - 1;
          const keep = op.payload === "" ? [] : [op.payload];
          result.splice(idx, endIdx - idx + 1, ...keep);
        } else {
          result[idx] = op.payload;
        }
        break;
      }
      case "insert_after": {
        const payloadLines = op.payload === "" ? [""] : op.payload.split("\n");
        result.splice(idx + 1, 0, ...payloadLines);
        break;
      }
      case "insert_before": {
        const payloadLines = op.payload === "" ? [""] : op.payload.split("\n");
        result.splice(idx, 0, ...payloadLines);
        break;
      }
      case "delete": {
        result.splice(idx, 1);
        break;
      }
    }
  }

  return { newLines: result, warnings };
}

// ---------------------------------------------------------------------------
// generate unified diff for display
// ---------------------------------------------------------------------------
function generateDiff(oldLines: string[], newLines: string[]): string {
  const output: string[] = [];
  const maxLen = Math.max(oldLines.length, newLines.length);
  const width = String(maxLen).length;

  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      i++;
      j++;
      continue;
    }

    // Show a window of changes: up to 3 context lines before
    const ctxStart = Math.max(0, i - 1);
    for (let c = ctxStart; c < i; c++) {
      const num = String(c + 1).padStart(width);
      output.push(` ${num} ${oldLines[c]}`);
    }

    // Show removed lines
    while (i < oldLines.length && (j >= newLines.length || oldLines[i] !== newLines[j])) {
      const num = String(i + 1).padStart(width);
      output.push(`-${num} ${oldLines[i]}`);
      i++;
    }

    // Show added lines
    while (j < newLines.length && (i >= oldLines.length || oldLines[i] !== newLines[j])) {
      const num = String(j + 1).padStart(width);
      output.push(`+${num} ${newLines[j]}`);
      j++;
    }

    // Context after change
    let ctxCount = 0;
    while (
      i < oldLines.length &&
      j < newLines.length &&
      oldLines[i] === newLines[j] &&
      ctxCount < 2
    ) {
      const num = String(i + 1).padStart(width);
      output.push(` ${num} ${oldLines[i]}`);
      i++;
      j++;
      ctxCount++;
    }
    if (ctxCount > 0 && (i < oldLines.length || j < newLines.length)) {
      output.push(` ${"".padStart(width)} ...`);
    }
  }

  return output.join("\n");
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------
export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();

  // Load persisted stats
  loadStats();

  // ── Part 1: Intercept read results, add line numbers ─────────────────
  //
  // Strategy: number lines from the tool result text itself.  This is zero
  // extra I/O (pi already read the file) and handles URL reads / truncated
  // output naturally.  We only re-read the file on disk for the snapshot
  // (hash verification), and only when the file is reasonably small.
  //
  const MAX_SNAPSHOT_BYTES = 512 * 1024; // 512 KB — skip snapshot for larger files

  pi.on("tool_result", async (event, _ctx) => {
    if (event.toolName !== "read") return;

    const textBlocks = event.content.filter((c) => c.type === "text");
    if (textBlocks.length === 0) return;

    const input = event.input as { path?: string };
    const rawPath = input?.path;
    if (!rawPath) return;

    try {
      // ── Step 1: number lines from the content pi already returned ──
      session.reads++;
      if (totals) totals.reads++;
      // This is instant — we just split the text and prepend line numbers.
      const newContent = event.content.map((c) => {
        if (c.type !== "text") return c;
        const originalText = c.text || "";
        const lines = originalText.split("\n");
        const numbered = lines
          .map((line, i) => `${i + 1}|${line}`)
          .join("\n");
        return { ...c, text: `¶${rawPath}\n${numbered}` };
      });

      // Mutate in place
      try {
        event.content.length = 0;
        for (const c of newContent) event.content.push(c);
      } catch {
        return; // immutable — skip
      }

      // ── Step 2: async snapshot for stale-edit detection (fire-and-forget) ──
      // Only for local files, only when small enough.  Runs after the result
      // is already sent, so zero impact on perceived latency.
      const absPath = resolve(cwd, rawPath);
      setImmediate(async () => {
        try {
          const s = await stat(absPath);
          if (s.size > MAX_SNAPSHOT_BYTES) return;
          const buffer = await readFile(absPath);
          const content = buffer.toString("utf-8");
          const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          snapshots.set(absPath, { content: normalized, hash: fileHash(normalized) });
        } catch {
          // gone / unreadable — ignore
        }
      });
    } catch {
      // skip on any error
    }
  });

  // ── Part 2: Register hashline_edit tool ──────────────────────────────
  pi.registerTool({
    name: "hashline_edit",
    label: "Hashline Edit",
    description:
      "Edit a file using line-number anchors instead of exact text matching. " +
      "No more 'string not found' errors — reference lines by number and the " +
      "harness applies the change directly.\n\n" +
      "Read output shows `N|content` line numbers. Use these numbers in your patch.\n\n" +
      "Patch grammar (lines are 1-based):\n" +
      "  N:text        — replace line N with text\n" +
      "  N-M:text      — replace lines N through M with text\n" +
      "  N↑text        — insert text after line N\n" +
      "  N↓text        — insert text before line N\n" +
      "  N!            — delete line N\n" +
      "  +continuation  — add more lines to the previous op's payload\n\n" +
      "Multiple operations are applied bottom-to-top. One patch per file.",
    promptSnippet:
      "Edit a file using line-number anchors — reference lines from read output",
    promptGuidelines: [
      "Use hashline_edit for precise edits by line number. Reference the `N|content` line numbers from read output.",
      "When changing multiple lines in one file, combine operations into one hashline_edit call.",
      "Apply operations bottom-to-top so earlier line numbers stay valid.",
      "For multi-line replacements, use + prefixed continuation lines.",
    ],
    parameters: Type.Object({
      path: Type.String({
        description: "Path to the file to edit (relative or absolute)",
      }),
      patch: Type.String({
        description:
          "Hashline patch string. One operation per line.\n" +
          "Operations: N:text (replace line N), N-M:text (replace range), N↑text (insert after), N↓text (insert before), N! (delete), +text (continuation).",
      }),
    }),
    async execute(_toolCallId, params, signal) {
      const { path, patch } = params;
      const absPath = resolve(cwd, path);

      session.edits++;
      if (totals) totals.edits++;

      const throwIfAborted = () => {
        if (signal?.aborted) throw new Error("Operation aborted");
      };

      // Check file exists
      try {
        await access(absPath, constants.R_OK | constants.W_OK);
      } catch (err: any) {
        const code = err?.code ? ` Error code: ${err.code}.` : "";
        throw new Error(`Cannot edit file: ${path}.${code}`);
      }
      throwIfAborted();

      // Read file
      const buffer = await readFile(absPath);
      const rawContent = buffer.toString("utf-8");
      throwIfAborted();

      // Strip BOM
      const bom = rawContent.startsWith("\uFEFF") ? "\uFEFF" : "";
      const content = bom ? rawContent.slice(1) : rawContent;
      const ending = detectLineEnding(content);
      const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const lines = normalized.split("\n");

      // Check file hash if we have a snapshot
      const snap = snapshots.get(absPath);
      if (snap && snap.hash !== fileHash(normalized)) {
        // File changed since last read — warn but don't block
        session.staleWarnings++;
        if (totals) totals.staleWarnings++;
        const staleWarn =
          "⚠ File has changed since the most recent read. " +
          "Line numbers may be stale. Consider re-reading the file first.";
        // We'll still try — model may have correct line numbers
        // but we note it in the response
      }

      // Parse patch
      let ops: Op[];
      try {
        ops = parseHashlinePatch(patch);
      } catch (err: any) {
        session.editFailParse++;
        if (totals) totals.editFailParse++;
        throw new Error(`Failed to parse hashline patch: ${err.message}`);
      }

      if (ops.length === 0) {
        session.editFailParse++;
        if (totals) totals.editFailParse++;
        throw new Error(
          "No valid operations found in patch. " +
            "Use N:text, N-M:text, N↑text, N↓text, or N! format.",
        );
      }

      // Apply
      let newLines: string[];
      let warnings: string[];
      try {
        const r = applyHashlinePatch(lines, ops);
        newLines = r.newLines;
        warnings = r.warnings;
      } catch (err: any) {
        const msg: string = err.message || "";
        if (msg.includes("out of range") || msg.includes("exceeds file length")) {
          session.editFailRange++;
          if (totals) totals.editFailRange++;
        } else if (msg.includes("overlap")) {
          session.editFailOther++;
          if (totals) totals.editFailOther++;
        } else {
          session.editFailOther++;
          if (totals) totals.editFailOther++;
        }
        throw err;
      }

      // Generate diff for preview
      const diff = generateDiff(lines, newLines);

      // Check no-change
      if (lines.join("\n") === newLines.join("\n")) {
        session.editFailOther++;
        if (totals) totals.editFailOther++;
        throw new Error(
          "No changes made. The patch produced identical content." +
            (warnings.length > 0 ? ` Warnings: ${warnings.join("; ")}` : ""),
        );
      }

      // Write back (restore BOM + line endings)
      const finalContent =
        bom +
        (ending === "\r\n"
          ? newLines.join("\r\n")
          : newLines.join("\n"));

      throwIfAborted();
      await writeFile(absPath, finalContent, "utf-8");
      throwIfAborted();

      // Update snapshot
      snapshots.set(absPath, {
        content: newLines.join("\n"),
        hash: fileHash(newLines.join("\n")),
      });

      const staleMsg = snap && snap.hash !== fileHash(normalized)
        ? " ⚠ File had changed since last read; verify the result is correct."
        : "";

      const warningMsg =
        warnings.length > 0
          ? `\nWarnings:\n${warnings.map((w) => `  - ${w}`).join("\n")}`
          : "";

      session.editSuccess++;
      if (totals) totals.editSuccess++;

      return {
        content: [
          {
            type: "text",
            text:
              `Applied ${ops.length} operation(s) to ${path} (${lines.length} → ${newLines.length} lines).${staleMsg}${warningMsg}\n\nDiff:\n${diff}`,
          },
        ],
        details: {
          ops: ops.length,
          oldLines: lines.length,
          newLines: newLines.length,
          diff,
          stale: snap ? snap.hash !== fileHash(normalized) : undefined,
        },
      };
    },
  });

  // ── Part 3: Tell model about hashline (once per prompt) ─────────────
  pi.on("before_agent_start", async (event, _ctx) => {
    return {
      systemPrompt:
        event.systemPrompt +
        "\n\n" +
        "## Hashline Extension\n" +
        "Every `read` result is prefixed with `¶path` and every line is numbered like `N|content`. " +
        "Use the `hashline_edit` tool instead of `edit` when you want to modify files — " +
        "reference lines by number, not by retyping old text. This avoids whitespace-battle and " +
        "string-not-found errors.\n" +
        "Hashline patch operations (lines are 1-based):\n" +
        "- `N:text` — replace line N\n" +
        "- `N-M:text` — replace lines N through M\n" +
        "- `N↑text` — insert after line N\n" +
        "- `N↓text` — insert before line N\n" +
        "- `N!` — delete line N\n" +
        "- `+continuation` — add more lines to the previous operation's payload\n" +
        "Apply multiple operations bottom-to-top so earlier line numbers stay valid. " +
        "Combine changes to the same file into one hashline_edit call.",
    };
  });

  // ── Part 4: Register /hashline command ───────────────────────────────
  pi.registerCommand("hashline", {
    description: "Show hashline extension stats",
    handler: async (_args, ctx) => {
      const s = snapshots.size;
      const t = totals;
      const se = session;

      const lines = [
        `Hashline · ${s} snapshot(s) cached`,
        ``,
        `This session:`,
        `  reads numbered:  ${se.reads}`,
        `  hashline edits:  ${se.edits}  (${se.edits > 0 ? Math.round(se.editSuccess / se.edits * 100) : 0}% success)`,
        `    success:       ${se.editSuccess}`,
        `    parse errors:  ${se.editFailParse}`,
        `    range errors:  ${se.editFailRange}`,
        `    other errors:  ${se.editFailOther}`,
        `    stale warns:   ${se.staleWarnings}`,
      ];
      if (t) {
        const date = t.installDate || "?" ;
        const total = t.edits > 0 ? Math.round(t.editSuccess / t.edits * 100) : 0;
        lines.push(``);
        lines.push(`Totals (since ${date}):`);
        lines.push(`  reads:  ${t.reads}`);
        lines.push(`  edits:  ${t.edits}  (${total}% success)`);
        lines.push(`  stale:  ${t.staleWarnings}`);
      }

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // ── Persist stats on shutdown ───────────────────────────────────────
  pi.on("session_shutdown", async () => {
    await saveStats();
  });
}
