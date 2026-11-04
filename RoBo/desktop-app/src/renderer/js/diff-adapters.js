// diff-adapters.js
// Backend-specific payload parsing for the diff feature.
//
// Only this module is allowed to know OpenCode's wire format.
// merge / render / core work exclusively with the NormalizedDiff DTO so
// the rest of the diff subsystem stays backend-agnostic.

(function (global) {
  "use strict";

  // NormalizedDiff shape — the contract between this module and DiffMerge:
  //   {
  //     path:       string                         // file path
  //     status:     "added" | "modified" | "removed"
  //     additions:  number                         // +N count
  //     deletions:  number                         // -N count
  //     lines:      Array<[kind, oldNo, newNo, text]>
  //                 kind in {"hunk", "ctx", "add", "del"}
  //     messageID:  string | null                  // turn anchor (user message id)
  //     toolPartID: string | null                  // source tool part id (for cross-source dedup)
  //     sessionID:  string | null                  // owning session (best-effort)
  //     ts:         number                         // ms timestamp (last update)
  //   }

  /**
   * Parse an OpenCode "session.diff"-shaped payload into NormalizedDiff[].
   * Empty input or missing payload returns []. `properties.messageID`, when
   * present (turn replay via message.updated), is stamped onto each entry so
   * rendering can mount cards under the exact turn bubble.
   */
  function parseSessionDiff(properties) {
    if (!properties || typeof properties !== "object") return [];
    const sessionID = properties.sessionID || properties.id || null;
    const turnID = properties.messageID || null;
    const list = properties.diff;
    if (!Array.isArray(list) || list.length === 0) return [];

    const out = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const entry = normalizeFileDiffEntry(list[i], sessionID, turnID);
      if (!entry) continue;
      // Dedupe within one snapshot: same path is collapsed to one entry.
      const key = pathKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
    return out;
  }

  /**
   * Parse an OpenCode tool part into a NormalizedDiff or null when the tool
   * does not carry file-change information.
   */
  function parseToolPart(part) {
    if (!part || typeof part !== "object") return null;
    if (part.type !== "tool") return null;
    const st = part.state || {};
    // opencode emits edit's metadata.filediff mid-run (running) and again at
    // completion — accept both so cards appear while the tool still streams.
    const completed = st.status === "completed";
    const running = st.status === "running";
    if (!completed && !running) return null;
    if (running && !(st.metadata && st.metadata.filediff)) return null;

    const toolName = String(part.tool || "").toLowerCase();
    if (!/^(edit|write|multiedit|patch)$/.test(toolName)) return null;

    const messageID = part.messageID || (part.message && part.message.id) || null;
    const toolPartID = part.id || null;
    const sessionID = part.sessionID || null;
    const meta = st.metadata || {};

    // Preferred source: meta.filediff (OpenCode already computed unified diff).
    const filediff = meta.filediff;
    if (filediff && (filediff.file || filediff.path)) {
      const path = filediff.file || filediff.path;
      const entry = entryFromPatch(path, filediff.patch || "");
      if (entry) {
        entry.messageID = messageID;
        entry.toolPartID = toolPartID;
        entry.sessionID = sessionID;
        entry.ts = Date.now();
        return entry;
      }
    }

    // Fallback: derive from raw tool input (completed parts only — a running
    // part may carry a partial or absent input).
    if (!completed) return null;
    const input = st.input || {};
    const file = input.filePath || input.path || meta.filepath || st.title || "";
    if (!file) return null;

    if (toolName === "write" && typeof input.content === "string") {
      const content = input.content;
      const lines = content.split(/\r?\n/);
      // Drop trailing empty line created by split on a trailing newline so we
      // do not advertise a phantom line for an unchanged file.
      const trimmed = endsWithEmpty(lines) ? lines.slice(0, -1) : lines;
      const headerLine = "@@ -0,0 +1," + trimmed.length + " @@";
      return capLines({
        path: file,
        status: "added",
        additions: trimmed.length,
        deletions: 0,
        lines: [["hunk", null, null, headerLine]].concat(
          trimmed.map(function (t, ix) {
            return ["add", null, ix + 1, "+" + t];
          })
        ),
        messageID: messageID,
        toolPartID: toolPartID,
        sessionID: sessionID,
        ts: Date.now(),
      });
    }

    if (
      (toolName === "edit" || toolName === "patch" || toolName === "multiedit") &&
      typeof input.oldString === "string" &&
      typeof input.newString === "string"
    ) {
      const entry = lineDiff(file, input.oldString, input.newString);
      if (entry) {
        entry.messageID = messageID;
        entry.toolPartID = toolPartID;
        entry.sessionID = sessionID;
        entry.ts = Date.now();
        return entry;
      }
    }

    return null;
  }

  function diffKey(d) {
    return (d.messageID || "_") + "|" + d.path;
  }

  // Line rows renderable in the panel per file. Counts are computed from
  // the FULL row set before truncation, so +N/-N stays truthful.
  const MAX_DISPLAY_LINES = 400;

  function capLines(entry) {
    const rows = Array.isArray(entry.lines) ? entry.lines : [];
    if (rows.length <= MAX_DISPLAY_LINES) return entry;
    const hidden = rows.length - MAX_DISPLAY_LINES;
    const truncated = rows.slice(0, MAX_DISPLAY_LINES);
    truncated.push(["ctx", null, null, "… " + hidden + " more lines not shown"]);
    return Object.assign({}, entry, { lines: truncated });
  }

  // ---- internals ----------------------------------------------------------

  function normalizeFileDiffEntry(raw, sessionID, messageID) {
    if (!raw || typeof raw !== "object") return null;
    const path = raw.file || raw.path || "";
    if (!path) return null;
    const hasCounts =
      Number.isFinite(Number(raw.additions)) || Number.isFinite(Number(raw.deletions));
    let additions = numOr(raw.additions, 0);
    let deletions = numOr(raw.deletions, 0);
    let status = raw.status || null;
    // opencode uses "deleted"; our DTO/cosmetics use "removed".
    if (status === "deleted") status = "removed";

    // Line rows come from the richest available source:
    //   1. raw.patch        — unified diff (info.summary.diffs legacy path)
    //   2. raw.before/after — full file contents (GET /session/:id/diff)
    //   3. none             — counts only
    let lines = parseUnifiedPatch(raw.patch || "");
    if (!lines.length && typeof raw.before === "string" && typeof raw.after === "string") {
      const beforeLines = raw.before.split(/\r?\n/).length;
      const afterLines = raw.after.split(/\r?\n/).length;
      // LCS line diff is O(n*m); guard against pathological full-file diffs
      // and fall back to authoritative counts with a synthetic header row.
      if (beforeLines + afterLines <= 2000) {
        const derived = lineDiff(path, raw.before, raw.after);
        if (derived) {
          lines = derived.lines || [];
          if (!hasCounts) {
            additions = derived.additions;
            deletions = derived.deletions;
          }
        }
      } else if (!lines.length) {
        lines = [["hunk", null, null, "Large change (" + additions + " additions, " + deletions + " deletions)"]];
      }
    }

    if (!status) {
      if (deletions === 0 && additions > 0) status = "added";
      else if (additions === 0 && deletions > 0) status = "removed";
      else status = "modified";
    }
    return capLines({
      path: path,
      status: status,
      additions: additions,
      deletions: deletions,
      lines: lines,
      messageID: messageID || null,
      toolPartID: null,
      sessionID: sessionID || null,
      ts: Date.now(),
    });
  }

  function entryFromPatch(path, patch) {
    const lines = parseUnifiedPatch(patch || "");
    if (!lines.length) return null;
    let adds = 0;
    let dels = 0;
    for (let i = 0; i < lines.length; i++) {
      const k = lines[i][0];
      if (k === "add") adds++;
      else if (k === "del") dels++;
    }
    let status = "modified";
    if (dels === 0 && adds > 0) status = "added";
    else if (adds === 0 && dels > 0) status = "removed";
    return capLines({
      path: path,
      status: status,
      additions: adds,
      deletions: dels,
      lines: lines,
      messageID: null,
      toolPartID: null,
      sessionID: null,
      ts: Date.now(),
    });
  }

  // Returns Array<[kind, oldNo, newNo, text]>. kind ∈ {hunk, ctx, add, del}.
  function parseUnifiedPatch(patch) {
    const out = [];
    if (!patch) return out;
    const lines = String(patch).split(/\r?\n/);
    let inHunk = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith("@@")) {
        out.push(["hunk", null, null, line]);
        inHunk = true;
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith("+")) out.push(["add", null, null, line]);
      else if (line.startsWith("-")) out.push(["del", null, null, line]);
      else if (line.startsWith(" ")) out.push(["ctx", null, null, line]);
      else if (line === "") out.push(["ctx", null, null, " "]);
      // diff --git / index / etc. — silently skip
    }
    return out;
  }

  // Minimal LCS-based line diff for the edit-tool fallback path.
  function lineDiff(path, oldStr, newStr) {
    const oldLines = oldStr.split(/\r?\n/);
    const newLines = newStr.split(/\r?\n/);
    // Trim trailing empty produced by terminating newlines.
    if (oldLines.length > 1 && oldLines[oldLines.length - 1] === "")
      oldLines.pop();
    if (newLines.length > 1 && newLines[newLines.length - 1] === "")
      newLines.pop();

    const ops = lcsOps(oldLines, newLines);

    const rows = [];
    let oldNo = 1;
    let newNo = 1;
    let adds = 0;
    let dels = 0;
    let oldStart = 1;
    let newStart = 1;
    let oldCount = 0;
    let newCount = 0;
    let hunkOpen = false;

    const flushHunk = function () {
      if (!hunkOpen) return;
      // hunk header goes FIRST so renderers and the merge logic can find
      // it at rows[0] without scanning.
      rows.unshift([
        "hunk",
        null,
        null,
        "@@ -" + oldStart + "," + oldCount + " +" + newStart + "," + newCount + " @@",
      ]);
    };
    const openHunk = function () {
      oldStart = oldNo;
      newStart = newNo;
      oldCount = 0;
      newCount = 0;
      hunkOpen = true;
    };

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op[0] === "=") {
        if (!hunkOpen) openHunk();
        rows.push(["ctx", oldNo, newNo, " " + op[1]]);
        oldNo++;
        newNo++;
        oldCount++;
        newCount++;
      } else if (op[0] === "+") {
        if (!hunkOpen) openHunk();
        rows.push(["add", null, newNo, "+" + op[1]]);
        newNo++;
        newCount++;
        adds++;
      } else if (op[0] === "-") {
        if (!hunkOpen) openHunk();
        rows.push(["del", oldNo, null, "-" + op[1]]);
        oldNo++;
        oldCount++;
        dels++;
      }
    }
    if (hunkOpen && (oldCount > 0 || newCount > 0)) flushHunk();

    let status = "modified";
    if (dels === 0 && adds > 0) status = "added";
    else if (adds === 0 && dels > 0) status = "removed";

    return capLines({
      path: path,
      status: status,
      additions: adds,
      deletions: dels,
      lines: rows,
      messageID: null,
      toolPartID: null,
      sessionID: null,
      ts: Date.now(),
    });
  }

  // Returns Array<["=" | "+" | "-", string]>.
  function lcsOps(a, b) {
    const n = a.length;
    const m = b.length;
    // dp[i][j] = LCS length of a[i..] and b[j..]
    const dp = new Array(n + 1);
    for (let i = 0; i <= n; i++) dp[i] = new Uint32Array(m + 1);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push(["=", a[i]]);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push(["-", a[i]]);
        i++;
      } else {
        ops.push(["+", b[j]]);
        j++;
      }
    }
    while (i < n) {
      ops.push(["-", a[i]]);
      i++;
    }
    while (j < m) {
      ops.push(["+", b[j]]);
      j++;
    }
    return ops;
  }

  function endsWithEmpty(arr) {
    return arr.length > 0 && arr[arr.length - 1] === "";
  }

  function numOr(v, d) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  }

  function pathKey(d) {
    return d.path;
  }

  global.DiffAdapters = {
    parseSessionDiff: parseSessionDiff,
    parseToolPart: parseToolPart,
    diffKey: diffKey,
  };
})(typeof window !== "undefined" ? window : globalThis);
