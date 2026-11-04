// diff-merge.js
// Turn-scoped diff state for the diff feature.
//
// The store is an ordered array of TURNS (one per user message). Within a
// turn each file path maps to exactly one NormalizedDiff entry:
//
//   * Tool deltas (edit/write parts) UPSERT into the turn: a re-emission of
//     the same toolPartID REPLACES the entry (the part carries its own
//     cumulative filediff — appending would duplicate lines), while a
//     different toolPartID accumulates counts and appends line bodies so
//     the live feed keeps growing between server snapshots.
//   * Server snapshots (opencode stores the authoritative per-turn unified
//     diff on the user message as info.summary.diffs) REPLACE the whole
//     turn map — the server view always wins.
//   * flatDiffs() projects turns (oldest → newest) into a flat list where
//     the newest version of each path wins: that is the "Changes" panel
//     session-union view.
//   * turnDiffs() projects the same turns WITHOUT path dedupe: the inline
//     card layer is turn-scoped, so re-editing a file in a later turn adds
//     a card under that turn instead of erasing the earlier turn's card.

(function (global) {
  "use strict";

  function createTurn(id, ts) {
    return { id: id || null, ts: ts || Date.now(), byPath: new Map() };
  }

  /** Insert or merge one delta (tool-part entry) into a turn. */
  function upsertDelta(turn, delta) {
    if (!turn || !delta || !delta.path) return;
    const existing = turn.byPath.get(delta.path);
    if (!existing) {
      turn.byPath.set(delta.path, delta);
      return;
    }
    if (
      existing.toolPartID && delta.toolPartID &&
      existing.toolPartID === delta.toolPartID
    ) {
      turn.byPath.set(delta.path, delta);
      return;
    }
    turn.byPath.set(delta.path, mergeOntoExisting(existing, delta));
  }

  /** Replace a turn's map with an authoritative snapshot list. Callers pass
   *  non-empty lists; an empty list clears the turn (explicit reset). */
  function replaceTurn(turn, snapList) {
    if (!turn) return;
    const next = new Map();
    if (Array.isArray(snapList)) {
      for (let i = 0; i < snapList.length; i++) {
        let e = snapList[i];
        if (e && e.path && !next.has(e.path)) {
          // Server snapshots may omit a messageID; a turn-owned entry
          // reaches the flat projection without its turn context otherwise.
          if (!e.messageID && turn.id) e = Object.assign({}, e, { messageID: turn.id });
          next.set(e.path, e);
        }
      }
    }
    turn.byPath = next;
  }

  /** Project turns (ordered oldest→newest) into a flat list; the newest
   *  entry per path wins (session union for the "Changes" panel). */
  function flatDiffs(turns) {
    const out = [];
    const index = new Map();
    if (!Array.isArray(turns)) return out;
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      if (!turn) continue;
      turn.byPath.forEach(function (entry, path) {
        if (!entry || !path) return;
        const copy = Object.assign({}, entry);
        if (index.has(path)) out[index.get(path)] = copy;
        else {
          index.set(path, out.length);
          out.push(copy);
        }
      });
    }
    return out;
  }

  /** Project every turn's entries WITHOUT path dedupe (oldest→newest).
   *  The card layer is turn-scoped: editing the same file again in a later
   *  turn must add a card under that turn, not erase the earlier card. The
   *  session-union view above is only for the "Changes" panel. */
  function turnDiffs(turns) {
    const out = [];
    if (!Array.isArray(turns)) return out;
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      if (!turn) continue;
      turn.byPath.forEach(function (entry) {
        if (entry) out.push(Object.assign({}, entry));
      });
    }
    return out;
  }

  /** Aggregate totals over a flat diffs list (counts are already cumulative
   *  per path, so summing them is the session-wide truth). */
  function totals(diffs) {
    let adds = 0;
    let dels = 0;
    let files = 0;
    if (Array.isArray(diffs)) {
      for (let i = 0; i < diffs.length; i++) {
        const d = diffs[i];
        if (!d) continue;
        files++;
        adds += Number(d.additions) || 0;
        dels += Number(d.deletions) || 0;
      }
    }
    return { additions: adds, deletions: dels, files: files };
  }

  // ---- internals ----------------------------------------------------------

  function mergeOntoExisting(existing, incoming) {
    const lines = combineLines(existing.lines, incoming.lines);
    const additions =
      (Number(existing.additions) || 0) + (Number(incoming.additions) || 0);
    const deletions =
      (Number(existing.deletions) || 0) + (Number(incoming.deletions) || 0);

    return {
      path: existing.path,
      status: incoming.status || existing.status,
      additions: additions,
      deletions: deletions,
      lines: lines,
      messageID: incoming.messageID || existing.messageID || null,
      toolPartID: incoming.toolPartID || existing.toolPartID || null,
      sessionID: existing.sessionID || incoming.sessionID || null,
      ts: Math.max(existing.ts || 0, incoming.ts || 0),
    };
  }

  function combineLines(existing, incoming) {
    const ex = Array.isArray(existing) ? existing : [];
    const inc = Array.isArray(incoming) ? incoming : [];
    if (!inc.length) return stripExtraHunkHeaders(ex);
    if (!ex.length) return stripExtraHunkHeaders(inc);

    // Keep the FIRST hunk header from the existing list (it already covers
    // the historical range), then concatenate the line bodies. Strip any
    // hunk header that arrived inside `incoming`.
    const exHeader = ex[0][0] === "hunk" ? ex[0] : null;
    const incBody = inc.filter(function (r) { return r[0] !== "hunk"; });
    const exBody = ex.slice(exHeader ? 1 : 0);

    const combined = exBody.concat(incBody);

    let adds = 0;
    let dels = 0;
    for (let i = 0; i < combined.length; i++) {
      const k = combined[i][0];
      if (k === "add") adds++;
      else if (k === "del") dels++;
    }

    const header = exHeader || [
      "hunk",
      null,
      null,
      "@@ -1," + dels + " +1," + adds + " @@",
    ];
    return [header].concat(combined);
  }

  function stripExtraHunkHeaders(lines) {
    let kept = false;
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const row = lines[i];
      if (row && row[0] === "hunk") {
        if (!kept) {
          out.push(row);
          kept = true;
        }
      } else {
        out.push(row);
      }
    }
    return out;
  }

  global.DiffMerge = {
    createTurn: createTurn,
    upsertDelta: upsertDelta,
    replaceTurn: replaceTurn,
    flatDiffs: flatDiffs,
    turnDiffs: turnDiffs,
    totals: totals,
  };
})(typeof window !== "undefined" ? window : globalThis);
