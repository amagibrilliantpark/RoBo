// diff.js
// Public API + state coordinator for the diff feature.
//
// Consumed by:
//   - sse-parts.js     -> Diff.upsertFromToolPart(part)              (live tool deltas)
//                       -> Diff.setFromSummaryDiffs(list, turnID)    (authoritative per-turn)
//                       -> Diff.noteUserMessage(id)                  (turn creation + bubble tag)
//   - sse-sessions.js  -> Diff.setFromSessionDiff(properties)        (legacy/revert-flow)
//                       -> Diff.replayFromMessages(msgList)          (legacy/history refresh)
//                       -> Diff.rebuild(id, msgs, {lastOnly})         (authoritative endpoint rebuild)
//                       -> Diff.noteIdle()                           (running turn's cards release)
//   - sessions-core.js -> Diff.clear() / Diff.rebuild(sessionId, msgs)
//
// State model: an ordered list of TURNS (one per user message). Tool parts
// stream into the newest turn; each per-step server snapshot (opencode
// stores the turn's unified diff on the user message as info.summary.diffs)
// replaces that turn authoritatively; the idle/history replay rebuilds all
// past turns from the session's message list. The card layer shows only
// SETTLED turns: while a turn runs, its diffs are held back and its cards
// mount at the END of the finished turn (Diff.noteIdle releases them).
// Chain of thoughts, sse-core, chat/* and the rest of the renderer are NOT
// touched by this module.

(function (global) {
  "use strict";

  const DiffAdapters = global.DiffAdapters;
  const DiffMerge = global.DiffMerge;
  const DiffRender = global.DiffRender;

  let turns = [];
  let current = 0;
  let currentSessionID = null;
  let panelRafHandle = 0;
  // While a turn is running its cards stay hidden (data still updates, the
  // panel is live) — cards only appear once the session goes idle, at the
  // END of the finished turn, per the agreed UX.
  let busy = false;
  // Monotonic guard for async rebuilds: a newer rebuild (or clear) must win
  // over an older one still awaiting its per-message diff fetches. Without
  // this, a slow rebuild from a just-switched-away session could clobber the
  // freshly rebuilt state of the new session.
  //
  // Two counters, because "a newer rebuild STARTED" and "a newer rebuild
  // COMMITTED" mean different things: a rebuild that starts and then bails
  // out (an empty message list, no diff endpoint) must NOT cancel the
  // rebuild that is already in flight — it has nothing to say.
  let rebuildSeq = 0;     // bumped when a rebuild starts
  let committedSeq = 0;  // seq of the last rebuild that actually committed

  /**
   * A rebuild may commit only while nothing newer has taken over:
   *   - the owned session changed  -> a session switch / clear happened
   *   - a newer rebuild committed    -> its (newer) data is already in place
   */
  function rebuildSuperseded(seq, sessionID) {
    return currentSessionID !== sessionID || committedSeq > seq;
  }

  /**
   * Turn timestamp. opencode sends `info.time.created` as epoch
   * milliseconds (a number), older payloads use an ISO string — Date.parse()
   * on a number yields NaN, which used to collapse every turn onto "now"
   * and scramble the turn order.
   */
  function toTs(value) {
    if (typeof value === "number" && isFinite(value)) return value;
    if (typeof value === "string" && value) {
      const asNum = Number(value);
      if (isFinite(asNum) && asNum > 0) return asNum;
      const parsed = Date.parse(value);
      if (parsed) return parsed;
    }
    return Date.now();
  }

  // ---- public API ---------------------------------------------------------

  /**
   * Called from sse-parts.js (origin "self") and sse-core.js (origin
   * "child") when a tool part arrives (running with a filediff, or
   * completed). Streams into the newest turn.
   *
   * ORIGIN is the routing truth from sse-core (isCurrent / isChild). It
   * replaces the old self-derived logic, which had a fatal hole: when the
   * first tool part of a turn belonged to a task-tool CHILD session and
   * currentSessionID was still null, the child id was adopted as the owned
   * session — every main-session part was then dropped as "foreign", and
   * opencode's intentionally-empty session.diff (published at every turn
   * boundary, sid = main) triggered the clear-on-mismatch path, wiping
   * mounted cards about a second after they appeared.
   *
   * Legacy behavior (no origin) is kept for the smoke tests: derive via
   * Chain.isChildSession like before.
   */
  function upsertFromToolPart(part, origin) {
    if (!part || typeof part !== "object") return;
    const sid = part.sessionID || null;
    if (!origin) {
      if (sid && currentSessionID && sid !== currentSessionID) {
        // Child/subagent sessions (task tool) carry their own sessionID; their
        // edits still belong to the visible chat as long as the Chain knows
        // about that session.
        const chain = global.Chain;
        const isChild =
          !!(chain && typeof chain.isChildSession === "function" && chain.isChildSession(sid));
        if (!isChild) return;
      } else if (sid) {
        currentSessionID = sid;
      }
    } else if (origin === "child") {
      // sse-core already routed this as a chained child session. Child ids
      // must never perturb the owned session id.
    } else {
      // sse-core routed this as the CURRENT (visible) session —
      // authoritative ownership; never dropped, never guessed.
      if (sid) currentSessionID = sid;
    }

    const delta = DiffAdapters.parseToolPart(part);
    if (!delta) return;

    const turn = turns.length ? turns[turns.length - 1] : ensureTurn(null, Date.now());
    if (turn && turn.id) delta.messageID = turn.id;
    DiffMerge.upsertDelta(turn, delta);

    const flat = flatList();
    if (current >= flat.length) current = Math.max(0, flat.length - 1);
    scheduleRenderAll();
  }

  /**
   * Authoritative per-turn snapshot, delivered via the user message's
   * message.updated event (opencode v1.18 uses that channel, the
   * session.diff SSE event is intentionally always empty). messageID is the
   * user message id, i.e. the turn anchor.
   */
  function setFromSummaryDiffs(list, messageID) {
    if (!Array.isArray(list) || !list.length) return;
    applyTurnSnapshot(list, messageID || null, Date.now());
    scheduleRenderAll();
  }

  /**
   * Turn lifecycle: a user message got its id (either right after creation
   * via SSE, or via the idle re-fetch). Creates the turn and tags the
   * matching live user bubble with data-message-id so diff cards can mount
   * directly under it instead of falling to the placeholder section.
   *
   * ONLY the event that CREATES the turn marks it in flight. opencode keeps
   * emitting message.updated for the same user message after the turn ends
   * (the trailing summary.diffs update arrives AFTER session.idle — verified
   * against the persisted event stream). Re-entering busy on that late event
   * hid the cards noteIdle had just released, so they only reappeared when
   * the next prompt demoted the old turn to "settled": the classic
   * "card shows for a second then vanishes / appears one prompt late" bug.
   */
  function noteUserMessage(id, sessionID) {
    if (!id) return;
    // The user message event is authoritative turn ownership: it pins the
    // owned session id so a first tool part (possibly a child session's)
    // can never hijack it.
    if (sessionID) currentSessionID = sessionID;
    let known = false;
    for (let i = 0; i < turns.length; i++) {
      if (turns[i] && turns[i].id === id) { known = true; break; }
    }
    ensureOrConsolidateTurn(id);
    // A new turn is in flight — hold its cards until idle. But never re-arm
    // the hold for a known turn (the trailing summary update after idle),
    // and never arm it when the app has already reported the session idle:
    // that combination is what used to keep cards hidden until the next
    // prompt. App.sessionBusy is undefined before the first turn; treat
    // that as busy so the normal hold behavior is unchanged.
    const appBusy = !global.App || global.App.sessionBusy !== false;
    if (!known && appBusy) busy = true;
    tagUserBubble(id);
    scheduleRenderAll();
  }

  /**
   * Session went idle (called from sse-sessions.js). The running turn's
   * work is done — its cards now join the settled set and mount at the
   * end of that turn.
   */
  function noteIdle() {
    if (!busy) return;
    busy = false;
    scheduleRenderAll();
  }

  /**
   * Rebuild all past turns from a session's message list. Called after the
   * chat history is loaded (session switch) and at idle re-fetch. Turns
   * whose user message carries summary.diffs are replaced authoritatively;
   * turns without server-side diffs (snapshot/git unavailable) keep the
   * state built from live tool events.
   */
  function replayFromMessages(msgList) {
    const list = (msgList && (msgList.value || msgList)) || [];
    if (!Array.isArray(list)) return;
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      const msg = list[i];
      const info = msg && (msg.info || msg);
      if (!info || info.role !== "user" || !info.id) continue;
      const dl = info.summary && Array.isArray(info.summary.diffs) ? info.summary.diffs : null;
      if (!dl || !dl.length) continue;
      const ts = toTs(info.time && info.time.created);
      applyTurnSnapshot(dl, info.id, ts);
      changed = true;
    }
    // Past turns must render oldest-first even though replay arrives in
    // message order (which is already oldest-first, but bubble ids backfill
    // can race and produce out-of-order timestamps).
    if (changed) scheduleRenderAll();
  }

  /**
   * Authoritative rebuild from the OpenCode diff endpoint. This is the
   * source of truth the old flow was missing: instead of trusting the
   * fragile info.summary.diffs (and losing everything on app restart
   * because state was never persisted), we reconstruct every turn by
   * calling GET /session/:id/diff?messageID=<user message id> once per
   * user message and replacing that turn's map with the returned FileDiff[].
   *
   * `messages` may be passed in by the caller (it already fetched them); if
   * omitted, the message list is fetched here. Both the message list and the
   * per-message diffs come from the same backend, removing the ordering /
   * race dependence on SSE event arrival order.
   *
   * The rebuild is ATOMIC. The new turns are collected in local maps and are
   * swapped into the live state only after EVERY request has finished. The
   * previous implementation cleared the live state up front and filled it
   * turn by turn, so any interruption (a session switch or an idle landing
   * in the middle of another rebuild) left the UI with a half-built turn
   * list — that is exactly the "only one card shows" symptom. A superseded
   * rebuild now discards its work without touching the live state at all.
   *
   * `options.lastOnly` refreshes just the newest user message and merges it
   * into the live state. The idle/error flows use it: one request per turn
   * instead of one request per message of the whole session.
   */
  async function rebuild(sessionID, messages, options) {
    if (!sessionID) return;
    const opts = options || {};
    const lastOnly = !!opts.lastOnly;
    const seq = ++rebuildSeq;
    // The turn ids the live state already knew about when this rebuild
    // started. A live turn that is NOT in this set was created while the
    // rebuild was running — the message list it used did not know about it
    // yet, so it must not be dropped as "stale".
    const knownTurnIds = new Set();
    for (let i = 0; i < turns.length; i++) {
      if (turns[i]) knownTurnIds.add(turns[i].id);
    }
    currentSessionID = sessionID;

    let list = Array.isArray(messages) ? messages : null;
    if (!list) {
      const api = global.electronAPI && global.electronAPI.session;
      if (!api || typeof api.messages !== "function") return;
      try {
        const resp = await api.messages(sessionID);
        list = resp && (resp.value || resp);
      } catch (e) {
        list = [];
      }
    }
    // An empty message list carries no information — a transient empty
    // answer must never wipe the diff state.
    if (!Array.isArray(list) || !list.length) return;

    // The user messages are the turn anchors.
    const targets = [];
    for (let i = 0; i < list.length; i++) {
      const msg = list[i];
      const info = msg && (msg.info || msg);
      if (!info || info.role !== "user" || !info.id) continue;
      const ts = toTs(info.time && info.time.created);
      targets.push({ id: info.id, ts: ts });
    }
    if (!targets.length) return;
    const scope = lastOnly ? [targets[targets.length - 1]] : targets;

    const api = global.electronAPI && global.electronAPI.session;
    // Without the diff endpoint there is no authority to rebuild from —
    // keep whatever the live feed produced.
    if (!api || typeof api.diff !== "function") return;

    const built = new Map(); // messageID -> turn filled from the endpoint
    const state = new Map(); // messageID -> "data" | "empty" | "failed"

    for (let i = 0; i < scope.length; i++) {
      if (rebuildSuperseded(seq, sessionID)) return; // discard the partial build
      const target = scope[i];
      let payload = null;
      try {
        const resp = await api.diff(sessionID, target.id);
        payload = resp && (resp.value || resp);
        if (!Array.isArray(payload)) payload = [];
      } catch (e) {
        state.set(target.id, "failed");
        continue;
      }
      if (rebuildSuperseded(seq, sessionID)) return;
      if (!payload.length) {
        state.set(target.id, "empty");
        continue;
      }
      const snap = DiffAdapters.parseSessionDiff({
        diff: payload,
        sessionID: sessionID,
        messageID: target.id,
      });
      if (!snap.length) {
        state.set(target.id, "empty");
        continue;
      }
      const turn = DiffMerge.createTurn(target.id, target.ts);
      DiffMerge.replaceTurn(turn, snap);
      built.set(target.id, turn);
      state.set(target.id, "data");
    }

    if (rebuildSuperseded(seq, sessionID)) return;
    commitRebuild(scope, built, state, lastOnly, knownTurnIds);
    committedSeq = seq;
    scheduleRenderAll();
  }

  /**
   * Merge a finished rebuild into the live state.
   *
   * Per turn:
   *   "data"   — the endpoint answered with diffs: the server view wins and
   *              replaces whatever the live feed collected for that turn.
   *   "empty"  — the endpoint answered, but that turn has no changes. The
   *              live entries are dropped ONLY when the endpoint proved it
   *              has snapshot data for this session (some other turn came
   *              back with diffs). When EVERY turn comes back empty the
   *              session simply has no snapshot data (opencode cannot diff
   *              it) — wiping the live feed then would destroy cards the
   *              live tool events produced correctly.
   *   "failed" — the request itself failed: keep the live entries.
   *
   * Turns the server no longer lists (a reverted or trimmed turn) are
   * dropped, but a turn that was created WHILE the rebuild was running is
   * kept — the message list the rebuild used did not know about it yet.
   */
  function commitRebuild(scope, built, state, lastOnly, knownTurnIds) {
    const live = turns.slice();
    let anyData = false;
    state.forEach(function (v) {
      if (v === "data") anyData = true;
    });
    const runningId = busy && live.length ? live[live.length - 1].id : undefined;

    const next = [];
    const consumed = new Set();

    // The live turns the rebuild did not replace. A rebuilt turn takes the
    // place of its live counterpart so the turn order stays intact.
    for (let i = 0; i < live.length; i++) {
      const lt = live[i];
      if (!lt) continue;
      const rebuilt = built.get(lt.id);
      if (rebuilt) {
        next.push(rebuilt);
        consumed.add(lt.id);
        continue;
      }
      // The turn that is currently running keeps its live entries.
      if (runningId !== undefined && lt.id === runningId) {
        next.push(lt);
        continue;
      }
      const st = lt.id === null ? "unknown" : state.get(lt.id);
      if (st === "data") continue; // replaced above (safety net)
      if (st === "empty") {
        // No snapshot data for this session -> the live feed is the truth.
        if (!anyData) next.push(lt);
        continue;
      }
      if (st === "failed") {
        next.push(lt);
        continue;
      }
      if (lastOnly) {
        next.push(lt);
        continue;
      }
      // A full rebuild: the server's message list does not contain this
      // turn anymore (reverted / trimmed) -> its cards are stale. Drop it,
      // unless it was created while this rebuild was running.
      if (!knownTurnIds.has(lt.id)) next.push(lt);
    }

    // Turns the server knows about but the live state never saw (the state
    // was cleared, or the app started fresh) — they belong at the end.
    for (let i = 0; i < scope.length; i++) {
      const id = scope[i].id;
      if (consumed.has(id)) continue;
      const turn = built.get(id);
      if (!turn) continue;
      next.push(turn);
      consumed.add(id);
    }

    next.sort(function (a, b) {
      return (a.ts || 0) - (b.ts || 0);
    });
    turns = next;
    if (current >= flatList().length) current = Math.max(0, flatList().length - 1);
  }

  /**
   * Called from sse-sessions.js on the OpenCode "session.diff" event. It is
   * always empty on the normal path (idle publishes); a non-empty list only
   * arrives from the revert flow and replaces the matching-or-latest turn.
   */
  function setFromSessionDiff(properties) {
    const sid = properties && (properties.sessionID || properties.id);
    // Legacy event. opencode publishes session.diff EMPTY at every turn
    // boundary (summary.ts) with sid = the session that summarized. A
    // mismatched sid is another session's event and must be a no-op — the
    // old clear-on-mismatch used to wipe the mounted cards a second after
    // they appeared whenever a child session had polluted ownership.
    if (sid && currentSessionID && sid !== currentSessionID) return;
    if (sid) currentSessionID = sid;

    const snapList = DiffAdapters.parseSessionDiff(properties);
    if (!snapList.length) return;

    const turnID = (properties && properties.messageID) || null;
    const turn = ensureTurn(turnID, Date.now());
    DiffMerge.replaceTurn(turn, snapList);
    if (current >= flatList().length) current = 0;
    scheduleRenderAll();
  }

  /**
   * Called from sessions-core.js on session switch. Also wired to the
   * auto-clear event that DiffRender fires when chatArea is fully wiped
   * (e.g. "New Chat" without an explicit Diff.clear() call).
   */
  function clear() {
    rebuildSeq++;              // cancel any in-flight rebuild
    committedSeq = rebuildSeq; // ...and mark that as the latest committed state
    turns = [];
    current = 0;
    currentSessionID = null;
    busy = false;
    DiffRender.clearDOM();
    scheduleRenderAll();
    schedulePanelRender();
  }

  function setActive(path) {
    const flat = flatList();
    const idx = flat.findIndex(function (d) { return d && d.path === path; });
    if (idx === -1) return;
    current = idx;
    // Do NOT feed the card layer here: `flat` is the path-deduped union for
    // the panel. Re-rendering the cards with it dropped every earlier turn's
    // block (same file edited in several turns) — the "close the modal and
    // the cards are gone" bug. Highlighting is all the card layer needs.
    DiffRender.applyActiveHighlight(path);
    schedulePanelRender();
  }

  function open(path) {
    if (path) setActive(path);
    const panel = document.getElementById("diffPanel");
    const backdrop = document.getElementById("diffBackdrop");
    if (panel) panel.setAttribute("aria-hidden", "false");
    if (backdrop) backdrop.classList.add("active");
    schedulePanelRender();
  }

  function close() {
    const panel = document.getElementById("diffPanel");
    const backdrop = document.getElementById("diffBackdrop");
    if (panel) panel.setAttribute("aria-hidden", "true");
    if (backdrop) backdrop.classList.remove("active");
    DiffRender.applyActiveHighlight(null);
  }

  function getDiffs() {
    return flatList();
  }

  function getTurns() {
    return turns.slice();
  }

  // ---- internal: turn bookkeeping ------------------------------------------

  function applyTurnSnapshot(list, messageID, ts) {
    const snap = DiffAdapters.parseSessionDiff({
      diff: list,
      sessionID: currentSessionID,
      messageID: messageID,
    });
    if (!snap.length) return;
    const turn = ensureTurn(messageID, ts);
    DiffMerge.replaceTurn(turn, snap);
    if (current >= flatList().length) current = 0;
  }

  function ensureTurn(id, ts) {
    if (id) {
      for (let i = 0; i < turns.length; i++) {
        if (turns[i] && turns[i].id === id) return turns[i];
      }
    } else {
      // Null-turn bucket: tool deltas that arrived before any user message
      // event was seen. They mount into the placeholder section.
      for (let i = 0; i < turns.length; i++) {
        if (turns[i] && turns[i].id === null) return turns[i];
      }
    }
    const turn = DiffMerge.createTurn(id, ts);
    turns.push(turn);
    turns.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    return turn;
  }

  /**
   * Turn creation for a live user message. Deltas that streamed into the
   * null-turn bucket before the user-message event (SSE order is not
   * guaranteed) are consolidated into this turn, so their messageID becomes
   * the turn id and their cards mount at the turn end instead of the bottom
   * placeholder.
   */
  function ensureOrConsolidateTurn(id) {
    let turn = null;
    for (let i = 0; i < turns.length; i++) {
      if (turns[i] && turns[i].id === id) { turn = turns[i]; break; }
    }
    if (!turn) {
      let bucketIdx = -1;
      for (let i = 0; i < turns.length; i++) {
        if (turns[i] && turns[i].id === null) { bucketIdx = i; break; }
      }
      turn = DiffMerge.createTurn(id, Date.now());
      if (bucketIdx !== -1) {
        const bucket = turns[bucketIdx];
        bucket.byPath.forEach(function (entry) {
          entry.messageID = id;
          DiffMerge.upsertDelta(turn, entry);
        });
        turns.splice(bucketIdx, 1);
      }
      turns.push(turn);
      turns.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    }
    return turn;
  }

  function tagUserBubble(id) {
    if (!document || !document.querySelectorAll) return;
    const bare = document.querySelectorAll(
      '#chatArea .message.user-message:not([data-message-id])'
    );
    if (!bare.length) return;
    // Tag the NEWEST untagged bubble. The old code tagged bare[0] (the first
    // in document order), which mis-attributed the id to a stale previous
    // turn's bubble when more than one was still untagged — cards then
    // mounted under the wrong user message. The live turn's bubble is always
    // the last appended one.
    const target = bare[bare.length - 1];
    try { target.dataset.messageId = id; } catch (e) {}
  }

  function flatList() {
    return DiffMerge.flatDiffs(turns);
  }

  function turnFlatList() {
    return DiffMerge.turnDiffs(turns);
  }

  // ---- internal: render scheduling ---------------------------------------

  /**
   * The card layer only shows SETTLED turns. While the newest turn is
   * running (busy), its diffs stay out of the card list — the panel still
   * updates live from flatList(). noteIdle() releases them.
   *
   * The card input is turn-scoped (turnDiffs), NOT the path-deduped union:
   * re-editing the same file in a later turn must keep the earlier turn's
   * card, or each answer silently erases the previous turn's diff UI.
   */
  function settledTurnList(diffs) {
    if (!busy || !turns.length) return diffs;
    const liveId = turns[turns.length - 1].id;
    return diffs.filter(function (d) {
      return !d || d.messageID !== liveId;
    });
  }

  function scheduleRenderAll() {
    const flat = flatList();
    if (current >= flat.length) current = Math.max(0, flat.length - 1);
    const settled = settledTurnList(turnFlatList());
    // Map the panel's active file into the turn-scoped card list. The same
    // path may exist in several turns; highlight the newest card.
    const activePath = flat[current] ? flat[current].path : null;
    let idx = -1;
    for (let i = settled.length - 1; i >= 0; i--) {
      if (settled[i] && settled[i].path === activePath) { idx = i; break; }
    }
    if (idx === -1) idx = Math.max(0, settled.length - 1);
    // The .active accent marks the file open in the side panel — while the
    // panel is closed it just makes the newest card look different from its
    // siblings for no reason, so only highlight when the panel is open.
    const panelEl = document.getElementById("diffPanel");
    const panelOpen = panelEl && panelEl.getAttribute("aria-hidden") === "false";
    DiffRender.scheduleRender(settled, panelOpen ? idx : -1);
    schedulePanelRender();
  }

  function schedulePanelRender() {
    if (panelRafHandle) return;
    panelRafHandle = requestAnimationFrame(function () {
      panelRafHandle = 0;
      renderPanel();
    });
  }

  // ---- internal: panel (right-side slide-out) ----------------------------

  function renderPanel() {
    const tabs = document.getElementById("diffTabs");
    const code = document.getElementById("diffCode");
    const pathEl = document.getElementById("diffFilePath");
    const statsEl = document.getElementById("diffFileStats");
    const countEl = document.getElementById("diffPanelCount");
    if (!tabs || !code) return;

    const flat = flatList();

    tabs.innerHTML = "";
    if (!flat.length) {
      code.innerHTML = '<div class="diff-empty">No changes yet.</div>';
      if (countEl) countEl.textContent = "0 files";
      if (pathEl) pathEl.textContent = "";
      if (statsEl) statsEl.textContent = "";
      return;
    }

    if (countEl) {
      countEl.textContent = flat.length + " file" + (flat.length === 1 ? "" : "s");
    }

    for (let i = 0; i < flat.length; i++) {
      const d = flat[i];
      tabs.appendChild(buildTab(d, i === current));
    }

    const active = flat[current] || flat[0];
    if (pathEl) pathEl.textContent = active.path || "";
    if (statsEl) {
      const a = active.additions || 0;
      const dd = active.deletions || 0;
      statsEl.textContent =
        (a ? "+" + a : "") + (a && dd ? "  " : "") + (dd ? "-" + dd : "");
    }

    code.innerHTML = "";
    const rows = Array.isArray(active.lines) ? active.lines : [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const div = document.createElement("div");
      div.className = "diff-line diff-" + row[0];
      div.textContent = row[3] == null ? "" : String(row[3]);
      code.appendChild(div);
    }
  }

  function buildTab(d, isActive) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "diff-tab" + (isActive ? " active" : "");
    tab.dataset.path = d.path;
    const dot = document.createElement("span");
    dot.className = "diff-tab-dot diff-status-" + d.status;
    tab.appendChild(dot);
    const name = document.createElement("span");
    name.className = "diff-tab-name";
    name.textContent = baseName(d.path);
    tab.appendChild(name);
    tab.addEventListener("click", function () { setActive(d.path); });
    return tab;
  }

  function baseName(p) {
    if (!p) return "";
    const norm = String(p).replace(/\\/g, "/");
    const idx = norm.lastIndexOf("/");
    return idx === -1 ? norm : norm.slice(idx + 1);
  }

  // ---- internal: lifecycle / event wiring --------------------------------

  function init() {
    // Panel close interactions.
    const closeBtn = document.getElementById("diffClose");
    if (closeBtn) closeBtn.addEventListener("click", close);
    const backdrop = document.getElementById("diffBackdrop");
    if (backdrop) backdrop.addEventListener("click", close);

    // Inline card click → open panel focused on that file.
    document.addEventListener("click", function (e) {
      const t = e.target;
      if (!t || !t.closest) return;
      const head = t.closest(".diff-card-head");
      if (!head) return;
      const card = head.closest(".diff-card");
      if (!card) return;
      e.preventDefault();
      open(card.dataset.path);
    });

    // MutationObserver: auto-clear when chatArea is wiped (New Chat without
    // explicit clear). Card mounting is direct at render time.
    DiffRender.startObserver(function onAutoClear() {
      // Drop state when the chat is empty — the chain of thoughts is
      // also reset by its own layer; we just keep our state in sync.
      if (!turns.length && pendingIsEmpty()) return;
      clear();
    });
  }

  function pendingIsEmpty() {
    // Read pending count from the render module via DOM (cheaper than
    // exposing a counter — we just check whether any cards are in DOM).
    return document.querySelectorAll(".diff-card").length === 0;
  }

  function boot() {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init);
    } else {
      init();
    }
  }

  boot();

  global.Diff = {
    upsertFromToolPart: upsertFromToolPart,
    setFromSessionDiff: setFromSessionDiff,
    setFromSummaryDiffs: setFromSummaryDiffs,
    noteUserMessage: noteUserMessage,
    noteIdle: noteIdle,
    replayFromMessages: replayFromMessages,
    rebuild: rebuild,
    clear: clear,
    setActive: setActive,
    open: open,
    close: close,
    getDiffs: getDiffs,
    getTurns: getTurns,
  };
})(typeof window !== "undefined" ? window : globalThis);
