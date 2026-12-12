// diff-render.js
// DOM-side rendering for the diff feature. Knows nothing about backend
// payloads or merge rules — it only consumes the final NormalizedDiff[].
//
// What this module guarantees:
//   * Every diff card is mounted directly under its turn's message
//     (.message[data-message-id]), normally the user message that started
//     the turn. It never silently disappears: turn bubbles created live get
//     their id tagged by the diff core, and anything still unmountable
//     lands in a bottom placeholder section instead of being lost.
//   * When chatArea is wiped (e.g. "New Chat" clicked) and we have nothing
//     pending, an auto-clear event is emitted so the core can drop its
//     state without being told.
//   * All DOM writes are scheduled through requestAnimationFrame so the
//     diff render never blocks the event loop — that is what stops the
//     send button from getting stuck behind a heavy appendChild burst.

(function (global) {
  "use strict";

  const CHAT_AREA_ID = "chatArea";
  const SECTION_ID = "diffCardsSection";
  const CARD_CLASS = "diff-card";
  const BLOCK_CLASS = "diff-changes";
  const LIST_CLASS = "diff-changes-list";
  const HEAD_CLASS = "diff-card-head";
  // Files shown inline per turn; the rest fold behind a small "+N more" row.
  const MAX_VISIBLE = 5;

  let observer = null;
  let rafHandle = 0;
  let pendingArgs = null; // latest { diffs, currentIdx } awaiting the frame
  let pendingMounts = []; // [{ diff, card, isActive }]
  let lastRendered = [];  // normalized signatures for fast idempotency

  /**
   * Schedule a render pass on the next animation frame.
   * Multiple calls within the same frame coalesce into one.
   *
   * The LATEST arguments always win. The old version dropped any call that
   * arrived while a frame was already pending, so the frame fired with stale
   * data. That is the root of the "cards show up one prompt late" bug: at
   * session idle, noteIdle() schedules a render synchronously — BEFORE the
   * async message fetch tags the user bubbles with data-message-id. The card
   * could not find its anchor and was parked in the bottom placeholder; the
   * follow-up render (the one that runs after the tagging, with anchors
   * available) was discarded, so the card stayed parked. Adding the next
   * user bubble below it made it look like it finally "appeared".
   */
  function scheduleRender(diffs, currentIdx) {
    pendingArgs = { diffs: diffs, currentIdx: currentIdx };
    if (rafHandle) return;
    rafHandle = requestAnimationFrame(function () {
      rafHandle = 0;
      const args = pendingArgs;
      pendingArgs = null;
      if (args) renderNow(args.diffs, args.currentIdx);
    });
  }

  /**
   * Render synchronously. Safe to call from tests / panel re-renders.
   */
  function renderNow(diffs, currentIdx) {
    const chat = getChatArea();
    if (!chat) return;

    if (!diffs || !diffs.length) {
      dropAllCards();
      pendingMounts = [];
      lastRendered = [];
      return;
    }

    // Idempotency: if the input signature did not change AND nothing in the
    // DOM was disturbed, skip the rebuild entirely.
    const sig = signatureOf(diffs, currentIdx);
    if (sig === lastRendered.join("|") && pendingMounts.length === 0 && cardsInDom(diffs)) {
      return;
    }
    lastRendered = sig.split("|");

    // Detach everything we still own so we can re-mount it in the right
    // slot. Blocks must go too: removing only their cards left empty
    // .diff-changes shells in the thread, and a stale shell made the
    // auto-clear observer believe cards were still mounted.
    dropAllCards();

    pendingMounts = [];

    const activePath = diffs[currentIdx] ? diffs[currentIdx].path : null;

    // Group the flat diff list by turn (messageID) so every file of one turn
    // lives in ONE lean block. The previous per-card mount placed each file
    // independently, so a file whose anchor was momentarily missing was
    // parked far away from its siblings in the bottom placeholder — that is
    // the "two cards sit far apart" report.
    const order = [];
    const groups = new Map();
    for (let i = 0; i < diffs.length; i++) {
      const d = diffs[i];
      const key = d.messageID || "";
      let g = groups.get(key);
      if (!g) {
        g = [];
        groups.set(key, g);
        order.push(key);
      }
      g.push(d);
    }

    const orphanBlocks = [];
    for (let i = 0; i < order.length; i++) {
      const key = order[i];
      const block = buildTurnBlock(groups.get(key), activePath);
      if (key) block.dataset.messageId = key;
      const mounted = mountCardUnderMessage(chat, block, key);
      if (!mounted) orphanBlocks.push(block);
    }

    if (orphanBlocks.length) {
      const sec = document.createElement("div");
      sec.id = SECTION_ID;
      sec.className = "diff-cards-section";
      sec.dataset.role = "diff-placeholder";
      sec.dataset.orphanCount = String(orphanBlocks.length);
      for (let i = 0; i < orphanBlocks.length; i++) sec.appendChild(orphanBlocks[i]);
      chat.appendChild(sec);
    }
  }

  /**
   * Build the per-turn group: a header row ("N files changed" + totals +
   * fold chevron) over a tight list of file rows, plus a "+N more" row when
   * the turn touched more than MAX_VISIBLE files. One file renders the same
   * shell as many — no special single-card shape.
   */
  function buildTurnBlock(list, activePath) {
    const block = document.createElement("div");
    block.className = BLOCK_CLASS;

    // Group header: "N files changed · +X −Y" with a fold chevron. The whole
    // turn's files live in ONE container — a single file renders the same
    // shell as a dozen, so one-card turns never look like a stray chip.
    const head = document.createElement("button");
    head.type = "button";
    head.className = "diff-changes-head";

    const title = document.createElement("span");
    title.className = "diff-changes-title";
    title.textContent =
      list.length + " file" + (list.length === 1 ? "" : "s") + " changed";
    head.appendChild(title);

    let totalAdd = 0;
    let totalDel = 0;
    for (let i = 0; i < list.length; i++) {
      totalAdd += list[i].additions || 0;
      totalDel += list[i].deletions || 0;
    }
    if (totalAdd || totalDel) {
      const stats = document.createElement("span");
      stats.className = "diff-changes-stats";
      if (totalAdd) stats.appendChild(makeBadge("+", totalAdd, "add"));
      if (totalDel) stats.appendChild(makeBadge("-", totalDel, "del"));
      head.appendChild(stats);
    }

    const chev = document.createElement("span");
    chev.className = "diff-changes-chev";
    head.appendChild(chev);

    head.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      block.classList.toggle("folded");
    });
    block.appendChild(head);

    const listEl = document.createElement("div");
    listEl.className = LIST_CLASS;
    for (let i = 0; i < list.length; i++) {
      listEl.appendChild(buildCard(list[i], list[i].path === activePath));
    }
    block.appendChild(listEl);

    if (list.length > MAX_VISIBLE) {
      const hidden = list.length - MAX_VISIBLE;
      listEl.classList.add("collapsed");
      const more = document.createElement("button");
      more.type = "button";
      more.className = "diff-more";
      more.textContent = moreLabel(hidden);
      more.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        listEl.classList.toggle("collapsed");
        more.textContent = listEl.classList.contains("collapsed")
          ? moreLabel(hidden)
          : "Show less";
      });
      block.appendChild(more);
    }
    return block;
  }

  function moreLabel(hidden) {
    return "+" + hidden + " more file" + (hidden === 1 ? "" : "s");
  }

  /**
   * Mount one card at the END of its turn: from the turn bubble (user
   * message with data-message-id) walk forward to the turn's last element;
   * the card inserts there (before the next user message, after the final
   * answer). Returns true if mounted, false when the turn bubble is not in
   * the DOM (caller parks the card in the placeholder section).
   */
  function mountCardUnderMessage(chat, card, messageID) {
    if (!messageID) return false;
    const sel = '.message[data-message-id="' + cssEscape(messageID) + '"]';
    const msgEl = chat.querySelector(sel);
    if (!msgEl) return false;

    // Turn boundary = the next user message (or the placeholder section, or
    // the end of the thread for the last turn).
    let boundary = null;
    let node = msgEl.nextElementSibling;
    while (node) {
      if (node.classList && node.classList.contains("user-message")) { boundary = node; break; }
      if (node.id === SECTION_ID) { boundary = node; break; }
      node = node.nextElementSibling;
    }
    // Insert after the LAST element of the turn: insertBefore the boundary,
    // or append to the thread end when there is no following user message.
    if (boundary) chat.insertBefore(card, boundary);
    else chat.appendChild(card);
    return true;
  }

  /**
   * Build a card element from a NormalizedDiff.
   */
  function buildCard(diff, isActive) {
    const card = document.createElement("div");
    card.className = CARD_CLASS + (isActive ? " active" : "");
    card.dataset.path = diff.path;
    card.dataset.status = diff.status;
    if (diff.messageID) card.dataset.messageId = diff.messageID;

    const head = document.createElement("button");
    head.type = "button";
    head.className = HEAD_CLASS;

    const dot = document.createElement("span");
    // One single blue accent for every inline card, regardless of status —
    // the card must always read as the same blue chip (the +/- badges carry
    // the add/remove meaning). The per-status colouring stays on the panel
    // tabs only.
    dot.className = "diff-card-dot";
    head.appendChild(dot);

    const name = document.createElement("span");
    name.className = "diff-card-name";
    name.textContent = baseName(diff.path);
    name.title = diff.path;
    head.appendChild(name);

    const sub = document.createElement("span");
    sub.className = "diff-card-sub";
    const adds = diff.additions || 0;
    const dels = diff.deletions || 0;
    if (adds) sub.appendChild(makeBadge("+", adds, "add"));
    if (dels) sub.appendChild(makeBadge("-", dels, "del"));
    if (!adds && !dels) {
      const txt = document.createElement("span");
      txt.textContent = "no change";
      sub.appendChild(txt);
    }
    head.appendChild(sub);

    card.appendChild(head);
    return card;
  }

  /**
   * Re-evaluate the .active class on each card without rebuilding.
   * Cheap operation; can run on every render call.
   */
  function applyActiveHighlight(path) {
    const cards = document.querySelectorAll("." + CARD_CLASS);
    for (let i = 0; i < cards.length; i++) {
      cards[i].classList.toggle("active", cards[i].dataset.path === path);
    }
  }

  /**
   * Start the chatArea MutationObserver. The observer exists only to drive
   * the auto-clear hook when chatArea is wiped (New Chat without an
   * explicit Diff.clear()); card mounting is direct at render time.
   */
  function startObserver(onAutoClear) {
    stopObserver();
    const chat = getChatArea();
    if (!chat || !global.MutationObserver) return;
    observer = new MutationObserver(function () {
      flushPending(chat);
      maybeAutoClear(chat, onAutoClear);
    });
    observer.observe(chat, { childList: true, subtree: false });
  }

  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function flushPending(chat) {
    // Kept for observer compatibility: unmountable cards are placed into
    // the placeholder section directly by renderNow, so the queue stays
    // empty and any remount work is handled by the next full render.
    if (!pendingMounts.length) return;
  }

  function maybeAutoClear(chat, onAutoClear) {
    if (typeof onAutoClear !== "function") return;
    const msgCount = chat.querySelectorAll(".message").length;
    const cardCount = chat.querySelectorAll("." + CARD_CLASS).length;
    const hasPlaceholder = !!document.getElementById(SECTION_ID);
    if (msgCount === 0 && cardCount === 0 && !hasPlaceholder) {
      onAutoClear();
    }
  }

  /**
   * Remove every diff card from the DOM and the pending queue. Called by
   * explicit Diff.clear() and the auto-clear event from the observer.
   */
  function clearDOM() {
    dropAllCards();
    pendingMounts = [];
    lastRendered = [];
  }

  function dropAllCards() {
    const cards = document.querySelectorAll("." + CARD_CLASS);
    for (let i = 0; i < cards.length; i++) cards[i].remove();
    // The per-turn blocks are plain siblings of the messages (they are not
    // inside .message), so a chat wipe that only removes messages leaves
    // them behind — including in a fresh "New Chat" view. Remove the shells
    // as well so no stale diff UI can survive its owner.
    const blocks = document.querySelectorAll("." + BLOCK_CLASS);
    for (let i = 0; i < blocks.length; i++) blocks[i].remove();
    const sec = document.getElementById(SECTION_ID);
    if (sec) sec.remove();
  }

  // ---- helpers -----------------------------------------------------------

  function getChatArea() {
    return document.getElementById(CHAT_AREA_ID);
  }

  function cardsInDom(diffs) {
    const mounted = document.querySelectorAll("." + CARD_CLASS);
    if (mounted.length !== diffs.length) return false;
    // Cards mount under their turn bubbles, so DOM order is NOT the flat
    // union order of `diffs`. Compare as a multiset of paths first...
    const expected = new Map();
    for (let i = 0; i < diffs.length; i++) {
      const k = diffs[i].path;
      expected.set(k, (expected.get(k) || 0) + 1);
    }
    for (let i = 0; i < mounted.length; i++) {
      const k = mounted[i].dataset.path;
      const n = expected.get(k);
      if (!n) return false;
      if (n === 1) expected.delete(k);
      else expected.set(k, n - 1);
    }
    if (expected.size) return false;
    // ...then verify every card actually sits in its turn's slot. Presence
    // alone is not enough: a card parked in the bottom placeholder (or under
    // the wrong bubble) used to satisfy this check, so the idempotency guard
    // skipped the very render that would have moved it home — the card was
    // locked into the wrong place until the diff content happened to change.
    for (let i = 0; i < diffs.length; i++) {
      if (!cardInSlot(diffs[i])) return false;
    }
    return true;
  }

  /** True when the diff's card is mounted inside its own turn's block. */
  function cardInSlot(diff) {
    if (!diff || !diff.path || !diff.messageID) return false;
    const chat = getChatArea();
    if (!chat) return false;
    const sel = '.message[data-message-id="' + cssEscape(diff.messageID) + '"]';
    const msgEl = chat.querySelector(sel);
    if (!msgEl) return false;
    let node = msgEl.nextElementSibling;
    while (node) {
      if (node.id === SECTION_ID) return false; // parked in the placeholder
      if (node.classList && node.classList.contains(BLOCK_CLASS)) {
        const rows = node.querySelectorAll("." + CARD_CLASS);
        for (let i = 0; i < rows.length; i++) {
          if (rows[i].dataset.path === diff.path) return true;
        }
      }
      if (node.classList && node.classList.contains("user-message")) return false;
      node = node.nextElementSibling;
    }
    return false;
  }

  function signatureOf(diffs, currentIdx) {
    const parts = [String(currentIdx)];
    for (let i = 0; i < diffs.length; i++) {
      const d = diffs[i];
      parts.push(
        d.path + ":" + (d.additions || 0) + ":" + (d.deletions || 0) + ":" + (d.messageID || "_") + ":" + (d.status || "_")
      );
    }
    return parts.join("|");
  }

  function baseName(p) {
    if (!p) return "";
    const norm = String(p).replace(/\\/g, "/");
    const idx = norm.lastIndexOf("/");
    return idx === -1 ? norm : norm.slice(idx + 1);
  }

  function makeBadge(sign, n, kind) {
    const b = document.createElement("span");
    b.className = "diff-card-badge diff-card-" + kind;
    b.textContent = sign + n;
    return b;
  }

  function cssEscape(s) {
    if (typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function") {
      return CSS.escape(s);
    }
    return String(s).replace(/([^a-zA-Z0-9_-])/g, "\\$1");
  }

  global.DiffRender = {
    scheduleRender: scheduleRender,
    renderNow: renderNow,
    startObserver: startObserver,
    stopObserver: stopObserver,
    clearDOM: clearDOM,
    applyActiveHighlight: applyActiveHighlight,
    mountCardUnderMessage: mountCardUnderMessage,
  };
})(typeof window !== "undefined" ? window : globalThis);
