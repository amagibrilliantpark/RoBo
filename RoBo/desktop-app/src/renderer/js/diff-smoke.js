// diff-smoke.js
// Standalone node script that loads the diff modules in a JSDOM-free
// sandbox and exercises every invariant of the turn-scoped diff pipeline:
//
//   adapters:  payload parsing, dedupe, deleted→removed mapping, caps,
//              running-vs-completed gating
//   merge:     turn-scoped upsert/null-turn buckets, toolPartID replace,
//              authoritative snapshot replace, session-union projection
//   core:      the full Diff flow — noteUserMessage → tool deltas →
//              per-turn server snapshots → idle/history replay → clear
//
// Run: node diff-smoke.js

const fs = require("fs");
const path = require("path");
const vm = require("vm");

// Minimal window-like sandbox for the IIFE modules.
const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: (cb) => setTimeout(cb, 0),
  MutationObserver: function () {
    this.observe = () => {};
    this.disconnect = () => {};
  },
  document: {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    readyState: "complete",
    createElement: () => ({
      setAttribute: () => {},
      classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
      appendChild: () => {},
      insertAdjacentElement: () => {},
      addEventListener: () => {},
      dataset: {},
      style: {},
    }),
    createDocumentFragment: () => ({}),
  },
  CSS: { escape: (s) => s.replace(/([^a-zA-Z0-9_-])/g, "\\$1") },
};
vm.createContext(sandbox);

function load(file) {
  const src = fs.readFileSync(path.join(__dirname, file), "utf8");
  vm.runInContext(src, sandbox, { filename: file });
}

load("diff-adapters.js");
load("diff-merge.js");
load("diff-render.js");
load("diff.js");

const { DiffAdapters, DiffMerge, Diff } = sandbox;

// ---- mini DOM ----------------------------------------------------------
// The render layer needs a DOM to exercise mounting/grouping. This is a
// compact element tree that understands exactly the selectors the renderer
// uses: `.a.b`, `#id`, `[data-x="v"]`, `:not([data-x])` and a single
// descendant combinator.
function installFakeDom() {
  function attrToKey(a) {
    return a.replace(/^data-/, "").replace(/-([a-z])/g, (m, c) => c.toUpperCase());
  }

  function matchesCompound(el, sel) {
    const idm = sel.match(/#([\w-]+)/);
    if (idm) {
      if (el.id !== idm[1]) return false;
      sel = sel.replace(/#[\w-]+/, "");
    }
    let nots = [];
    sel = sel.replace(/:not\(\[([\w-]+)\]\)/g, (m, a) => {
      nots.push(a);
      return "";
    });
    for (let i = 0; i < nots.length; i++) {
      const cur = el.dataset[attrToKey(nots[i])];
      if (cur != null && cur !== "") return false;
    }
    const attrs = [];
    sel = sel.replace(/\[([\w-]+)(?:="([^"]*)")?\]/g, (m, a, v) => {
      attrs.push([a, v]);
      return "";
    });
    for (let i = 0; i < attrs.length; i++) {
      const key = attrToKey(attrs[i][0]);
      const want = attrs[i][1];
      const cur = el.dataset[key];
      if (want === undefined) {
        if (cur == null) return false;
      } else if (String(cur) !== want) return false;
    }
    const classes = sel.split(".").filter(Boolean);
    for (let i = 0; i < classes.length; i++) {
      if (!el.classList.contains(classes[i])) return false;
    }
    return true;
  }

  function matches(el, selector) {
    const parts = String(selector).trim().split(/\s+/);
    if (parts.length > 1) {
      if (!matchesCompound(el, parts[parts.length - 1])) return false;
      let anc = el.parentNode;
      while (anc) {
        if (matchesCompound(anc, parts[0])) return true;
        anc = anc.parentNode;
      }
      return false;
    }
    return matchesCompound(el, selector);
  }

  function descendants(root, fn) {
    const stack = root.children.slice();
    while (stack.length) {
      const el = stack.shift();
      fn(el);
      for (let i = 0; i < el.children.length; i++) stack.push(el.children[i]);
    }
  }

  function ClassList() {
    this.set = new Set();
  }
  ClassList.prototype.add = function () {
    for (let i = 0; i < arguments.length; i++) if (arguments[i]) this.set.add(arguments[i]);
  };
  ClassList.prototype.remove = function () {
    for (let i = 0; i < arguments.length; i++) this.set.delete(arguments[i]);
  };
  ClassList.prototype.contains = function (c) {
    return this.set.has(c);
  };
  ClassList.prototype.toggle = function (c) {
    if (this.set.has(c)) this.set.delete(c);
    else this.set.add(c);
    return this.set.has(c);
  };

  function El(tag) {
    this.tagName = String(tag || "div").toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.listeners = {};
    this.id = "";
    this._class = new ClassList();
    this._text = "";
    this._html = "";
  }
  Object.defineProperty(El.prototype, "className", {
    get: function () {
      return Array.from(this._class.set).join(" ");
    },
    set: function (v) {
      this._class.set = new Set(String(v).split(/\s+/).filter(Boolean));
    },
  });
  Object.defineProperty(El.prototype, "classList", {
    get: function () {
      return this._class;
    },
  });
  Object.defineProperty(El.prototype, "textContent", {
    get: function () {
      return this._text;
    },
    set: function (v) {
      this._text = v == null ? "" : String(v);
    },
  });
  Object.defineProperty(El.prototype, "innerHTML", {
    get: function () {
      return this._html;
    },
    set: function (v) {
      this._html = String(v);
      this.children = [];
    },
  });
  Object.defineProperty(El.prototype, "nextElementSibling", {
    get: function () {
      if (!this.parentNode) return null;
      const i = this.parentNode.children.indexOf(this);
      return i === -1 ? null : this.parentNode.children[i + 1] || null;
    },
  });
  El.prototype.setAttribute = function () {};
  El.prototype.appendChild = function (n) {
    n.parentNode = this;
    this.children.push(n);
    return n;
  };
  El.prototype.insertBefore = function (n, ref) {
    n.parentNode = this;
    const i = this.children.indexOf(ref);
    if (i === -1) this.children.push(n);
    else this.children.splice(i, 0, n);
    return n;
  };
  El.prototype.remove = function () {
    if (this.parentNode) {
      const i = this.parentNode.children.indexOf(this);
      if (i !== -1) this.parentNode.children.splice(i, 1);
    }
    this.parentNode = null;
  };
  El.prototype.addEventListener = function (t, fn) {
    (this.listeners[t] = this.listeners[t] || []).push(fn);
  };
  El.prototype.querySelectorAll = function (sel) {
    const out = [];
    descendants(this, function (e) {
      if (matches(e, sel)) out.push(e);
    });
    return out;
  };
  El.prototype.querySelector = function (sel) {
    return this.querySelectorAll(sel)[0] || null;
  };

  const root = new El("html");
  const chat = new El("div");
  chat.id = "chatArea";
  root.appendChild(chat);

  const doc = {
    readyState: "complete",
    createElement: function (t) {
      return new El(t);
    },
    createDocumentFragment: function () {
      return new El("fragment");
    },
    addEventListener: function () {},
    getElementById: function (id) {
      let found = null;
      descendants(root, function (e) {
        if (!found && e.id === id) found = e;
      });
      return found;
    },
    querySelector: function (sel) {
      return doc.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll: function (sel) {
      const out = [];
      descendants(root, function (e) {
        if (matches(e, sel)) out.push(e);
      });
      return out;
    },
  };
  sandbox.document = doc;
  return doc;
}

// ---- S1: snapshot with duplicate path collapses to unique paths ----
{
  const payload = {
    sessionID: "s1",
    diff: [
      { file: "player.lua", status: "modified", additions: 3, deletions: 2, patch: "@@\n+ a\n- b" },
      { file: "player.lua", status: "modified", additions: 3, deletions: 2, patch: "@@\n+ a\n- b" },
      { file: "enemy.lua",  status: "added",    additions: 5, deletions: 0, patch: "@@\n+ x" },
    ],
  };
  const out = DiffAdapters.parseSessionDiff(payload);
  if (out.length !== 2) throw new Error("S1: expected 2 unique paths, got " + out.length);
  if (out[0].path !== "player.lua" || out[1].path !== "enemy.lua") throw new Error("S1: wrong order");
  console.log("[ok] S1 dedup of duplicate path in snapshot");
}

// ---- S2: snapshot then delta inside one turn → counts accumulate once ----
{
  const snap = DiffAdapters.parseSessionDiff({
    sessionID: "s2",
    diff: [{ file: "p.lua", status: "modified", additions: 1, deletions: 1, patch: "@@\n- old\n+ new" }],
  });
  const delta = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "edit",
    id: "t1",
    messageID: "m1",
    sessionID: "s2",
    state: {
      status: "completed",
      input: { filePath: "p.lua", oldString: "x", newString: "y" },
    },
  });
  const turn = DiffMerge.createTurn("user-2", 1);
  DiffMerge.replaceTurn(turn, snap);
  DiffMerge.upsertDelta(turn, delta);
  const flat = DiffMerge.flatDiffs([turn]);
  if (flat.length !== 1) throw new Error("S2: expected 1 entry, got " + flat.length);
  if (flat[0].additions !== 2 || flat[0].deletions !== 2)
    throw new Error("S2: expected +2/-2, got +" + flat[0].additions + " -" + flat[0].deletions);
  if (flat[0].messageID !== "m1") throw new Error("S2: messageID should survive, got " + flat[0].messageID);
  console.log("[ok] S2 snapshot then delta accumulates without duplicate");
}

// ---- S3: delta then server snapshot → snapshot wins ----
{
  const turn = DiffMerge.createTurn("user-3", 1);
  const delta = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "write",
    id: "t3",
    messageID: "mA",
    sessionID: "s3",
    state: { status: "completed", input: { filePath: "new.lua", content: "a\nb\nc\n" } },
  });
  DiffMerge.upsertDelta(turn, delta);
  const snap = DiffAdapters.parseSessionDiff({
    sessionID: "s3",
    diff: [{ file: "new.lua", status: "added", additions: 3, deletions: 0, patch: "@@ -0,0 +1,3 @@\n+ a\n+ b\n+ c" }],
  });
  DiffMerge.replaceTurn(turn, snap);
  const flat = DiffMerge.flatDiffs([turn]);
  if (flat.length !== 1) throw new Error("S3: expected 1 entry, got " + flat.length);
  if (flat[0].path !== "new.lua") throw new Error("S3: wrong path");
  if (flat[0].status !== "added") throw new Error("S3: status should be added");
  if (flat[0].additions !== 3) throw new Error("S3: snapshot should win additions=3, got " + flat[0].additions);
  if (!flat[0].lines.some(r => r[0] === "hunk")) throw new Error("S3: hunk header should be present after merge");
  console.log("[ok] S3 delta then snapshot — authoritative snapshot overrides");
}

// ---- S4: edit fallback lineDiff produces a valid patch ----
{
  const delta = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "edit",
    id: "t4",
    messageID: "m9",
    sessionID: "s4",
    state: {
      status: "completed",
      input: { filePath: "a.lua", oldString: "lineA\nlineB\nlineC", newString: "lineA\nlineBee\nlineC" },
    },
  });
  if (!delta) throw new Error("S4: edit fallback returned null");
  if (delta.additions !== 1 || delta.deletions !== 1) {
    throw new Error("S4: expected +/-=1, got +" + delta.additions + " -" + delta.deletions);
  }
  if (!delta.lines.some(r => r[0] === "hunk")) throw new Error("S4: missing hunk header");
  console.log("[ok] S4 edit fallback lineDiff produces valid patch");
}

// ---- S5: write fallback for a new file ----
{
  const delta = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "write",
    id: "t5",
    messageID: "m10",
    sessionID: "s5",
    state: { status: "completed", input: { filePath: "fresh.lua", content: "x\ny\nz" } },
  });
  if (!delta) throw new Error("S5: write fallback returned null");
  if (delta.status !== "added") throw new Error("S5: status expected added, got " + delta.status);
  if (delta.additions !== 3) throw new Error("S5: expected +3, got " + delta.additions);
  console.log("[ok] S5 write fallback produces added entry with correct count");
}

// ---- S6: non-file tools are ignored ----
{
  const delta = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "bash",
    id: "t6",
    messageID: "m11",
    state: { status: "completed", input: { command: "ls" } },
  });
  if (delta !== null) throw new Error("S6: bash tool should return null");
  console.log("[ok] S6 non-file tools are ignored by adapter");
}

// ---- S7: running tool without filediff is ignored ----
{
  const delta = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "edit",
    id: "t7",
    messageID: "m12",
    state: { status: "running", input: { filePath: "p.lua" } },
  });
  if (delta !== null) throw new Error("S7: running tool without filediff should return null");
  console.log("[ok] S7 running without filediff is ignored");
}

// ---- S7b: running tool WITH filediff streams mid-run ----
{
  const delta = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "edit",
    id: "t7b",
    messageID: "m13",
    sessionID: "s7b",
    state: {
      status: "running",
      input: { filePath: "p.lua" },
      metadata: {
        filediff: { file: "p.lua", patch: "@@\n+ new", additions: 1, deletions: 0 },
      },
    },
  });
  if (!delta) throw new Error("S7b: running with filediff should parse");
  if (delta.additions !== 1) throw new Error("S7b: expected +1, got " + delta.additions);
  console.log("[ok] S7b running with filediff streams mid-run");
}

// ---- S8: two different tool calls on one path → single hunk, counts summed ----
{
  const deltaA = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "edit",
    id: "ta",
    messageID: "mA",
    sessionID: "s8",
    state: { status: "completed", input: { filePath: "x.lua", oldString: "1\n2", newString: "1\n22" } },
  });
  const deltaB = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "edit",
    id: "tb",
    messageID: "mA",
    sessionID: "s8",
    state: { status: "completed", input: { filePath: "x.lua", oldString: "22\n3", newString: "22\n33" } },
  });
  const turn = DiffMerge.createTurn("user-8", 1);
  DiffMerge.upsertDelta(turn, deltaA);
  DiffMerge.upsertDelta(turn, deltaB);
  const flat = DiffMerge.flatDiffs([turn]);
  const hunks = flat[0].lines.filter(r => r[0] === "hunk");
  if (hunks.length !== 1) throw new Error("S8: expected 1 hunk header, got " + hunks.length);
  if (flat[0].additions !== 2 || flat[0].deletions !== 2) {
    throw new Error("S8: expected +/-=2, got +" + flat[0].additions + " -" + flat[0].deletions);
  }
  console.log("[ok] S8 two tool calls accumulate with a single hunk header");
}

// ---- S9: same toolPartID re-emission REPLACES the entry (no dup rows) ----
{
  const turn = DiffMerge.createTurn("user-9", 1);
  DiffMerge.upsertDelta(turn, {
    path: "y.lua", status: "modified", additions: 5, deletions: 0,
    lines: [["hunk", null, null, "@@ -1,0 +1,5 @@"]].concat(
      [1,2,3,4,5].map(n => ["add", null, n, "+" + n])
    ),
    messageID: "user-9", toolPartID: "tp1", sessionID: "s9", ts: 1,
  });
  DiffMerge.upsertDelta(turn, {
    path: "y.lua", status: "modified", additions: 7, deletions: 0,
    lines: [["hunk", null, null, "@@ -1,0 +1,7 @@"], ["add", null, 1, "+a"]],
    messageID: "user-9", toolPartID: "tp1", sessionID: "s9", ts: 2,
  });
  const flat = DiffMerge.flatDiffs([turn]);
  if (flat.length !== 1) throw new Error("S9: expected 1 entry, got " + flat.length);
  if (flat[0].additions !== 7) throw new Error("S9: re-emit must replace, got +" + flat[0].additions);
  const body = flat[0].lines.filter(r => r[0] !== "hunk");
  if (body.length !== 1) throw new Error("S9: expected 1 body row, got " + body.length);
  console.log("[ok] S9 toolPartID re-emission replaces without duplication");
}

// ---- S10: session union — newest turn wins per path ----
{
  const t1 = DiffMerge.createTurn("user-10a", 1);
  DiffMerge.replaceTurn(t1, DiffAdapters.parseSessionDiff({
    sessionID: "s10",
    diff: [{ file: "p.lua", status: "modified", additions: 1, deletions: 0, patch: "@@\n+ one" }],
  }));
  const t2 = DiffMerge.createTurn("user-10b", 2);
  DiffMerge.replaceTurn(t2, DiffAdapters.parseSessionDiff({
    sessionID: "s10",
    diff: [
      { file: "p.lua", status: "modified", additions: 5, deletions: 0, patch: "@@\n+ five" },
      { file: "q.lua", status: "added", additions: 2, deletions: 0, patch: "@@\n+ a\n+ b" },
    ],
  }));
  const flat = DiffMerge.flatDiffs([t1, t2]);
  if (flat.length !== 2) throw new Error("S10: expected 2 union paths, got " + flat.length);
  const p = flat.find(e => e.path === "p.lua");
  if (!p) throw new Error("S10: p.lua missing");
  if (p.additions !== 5 || p.messageID !== "user-10b") throw new Error("S10: newest turn must win for p.lua, got +" + p.additions + " turn=" + p.messageID);
  const q = flat.find(e => e.path === "q.lua");
  if (!q || q.messageID !== "user-10b") throw new Error("S10: q.lua missing from union");
  const t = DiffMerge.totals(flat);
  if (t.files !== 2 || t.additions !== 7) throw new Error("S10: totals wrong " + JSON.stringify(t));
  console.log("[ok] S10 flat projection keeps the newest turn per path");
}

// ---- S11: replay parçaları messageID stamping ----
{
  const snap = DiffAdapters.parseSessionDiff({
    sessionID: "s11",
    messageID: "um11",
    diff: [{ file: "r.lua", status: "modified", additions: 2, deletions: 1, patch: "@@\n- a\n+ b\n+ c" }],
  });
  if (snap[0].messageID !== "um11") throw new Error("S11: turn ID not stamped, got " + snap[0].messageID);
  console.log("[ok] S11 replay snapshot stamps the turn messageID");
}

// ---- S12: upstream "deleted" status maps to "removed" ----
{
  const snap = DiffAdapters.parseSessionDiff({
    sessionID: "s12",
    diff: [{ file: "gone.lua", status: "deleted", additions: 0, deletions: 4, patch: "@@\n- a\n- b\n- c\n- d" }],
  });
  if (snap[0].status !== "removed") throw new Error("S12: expected removed, got " + snap[0].status);
  console.log("[ok] S12 deleted status maps to removed");
}

// ---- S13: display cap — counts stay truthful, rows truncated ----
{
  const bigContent = Array.from({ length: 500 }, (_, i) => "line" + i).join("\n");
  const delta = DiffAdapters.parseToolPart({
    type: "tool",
    tool: "write",
    id: "t13",
    messageID: "m13",
    sessionID: "s13",
    state: { status: "completed", input: { filePath: "big.lua", content: bigContent } },
  });
  if (delta.additions !== 500) throw new Error("S13: additions should stay 500, got " + delta.additions);
  if (delta.lines.length !== 401) throw new Error("S13: expected 401 rows (400 cap + marker), got " + delta.lines.length);
  const marker = delta.lines[delta.lines.length - 1];
  if (marker[0] !== "ctx" || marker[3].indexOf("more lines") === -1) throw new Error("S13: truncation marker missing: " + marker[3]);
  console.log("[ok] S13 huge diffs are capped with truthful counts");
}

// ---- S14: authoritative replace drops paths the snapshot omits ----
{
  const turn = DiffMerge.createTurn("user-14", 1);
  DiffMerge.upsertDelta(turn, {
    path: "a.lua", status: "modified", additions: 1, deletions: 0,
    lines: [], messageID: "user-14", toolPartID: "tpA", sessionID: "s14", ts: 1,
  });
  DiffMerge.upsertDelta(turn, {
    path: "b.lua", status: "modified", additions: 2, deletions: 0,
    lines: [], messageID: "user-14", toolPartID: "tpB", sessionID: "s14", ts: 1,
  });
  DiffMerge.replaceTurn(turn, DiffAdapters.parseSessionDiff({
    sessionID: "s14",
    diff: [{ file: "a.lua", status: "modified", additions: 3, deletions: 1, patch: "@@\n- x\n+ y\n+ z" }],
  }));
  const flat = DiffMerge.flatDiffs([turn]);
  if (flat.length !== 1) throw new Error("S14: server snapshot should define the whole turn, got " + flat.length);
  if (flat[0].path !== "a.lua" || flat[0].additions !== 3) throw new Error("S14: wrong snapshot application");
  console.log("[ok] S14 turn replace is authoritative (omitted paths dropped)");
}

// ---- S15: full Diff core flow — turn creation → live deltas → server replace ----
{
  Diff.clear();
  sandbox.Chain = { isChildSession: (sid) => sid === "ses-child" };

  // 1) user message lands via SSE → turn created and bubble tagged target.
  Diff.noteUserMessage("um15");
  // 2) edit start streaming: running part with filediff.
  Diff.upsertFromToolPart({
    type: "tool", tool: "edit", id: "tp15", messageID: "assist-15",
    sessionID: "ses-main",
    state: {
      status: "running",
      input: { filePath: "c:/p/15.lua" },
      metadata: { filediff: { file: "c:/p/15.lua", patch: "@@\n+ hello", additions: 1, deletions: 0 } },
    },
  });
  let flat = Diff.getDiffs();
  if (flat.length !== 1) throw new Error("S15: delta should register immediately, got " + flat.length);
  if (flat[0].messageID !== "um15") throw new Error("S15: delta should be attributed to the turn, got " + flat[0].messageID);
  // 3) same part completes with its cumulative filediff → replace, not append.
  Diff.upsertFromToolPart({
    type: "tool", tool: "edit", id: "tp15", messageID: "assist-15",
    sessionID: "ses-main",
    state: {
      status: "completed",
      input: { filePath: "c:/p/15.lua", oldString: "hello", newString: "hello world" },
      metadata: { filediff: { file: "c:/p/15.lua", patch: "@@ -1 +1 @@\n-hello\n+hello world", additions: 1, deletions: 1 } },
    },
  });
  flat = Diff.getDiffs();
  if (flat.length !== 1 || flat[0].additions !== 1 || flat[0].deletions !== 1) {
    throw new Error("S15: completed re-emit must replace, got " + JSON.stringify(flat));
  }
  // 4) server snapshot for the same turn replaces authoritatively.
  Diff.setFromSummaryDiffs([
    { file: "c:/p/15.lua", status: "modified", additions: 9, deletions: 2, patch: "@@\n- a\n- b\n+ 1\n+ 2\n+ 3" },
  ], "um15");
  flat = Diff.getDiffs();
  if (flat[0].additions !== 9 || flat[0].deletions !== 2) throw new Error("S15: server snapshot must win");
  // 5) child-session tool part routed through the Chain registry.
  Diff.upsertFromToolPart({
    type: "tool", tool: "write", id: "tp15b", messageID: "assist-15",
    sessionID: "ses-child",
    state: { status: "completed", input: { filePath: "c:/p/child.lua", content: "c1\nc2" } },
  });
  flat = Diff.getDiffs();
  if (flat.length !== 2) throw new Error("S15: child part should register, got " + flat.length);
  // 6) unrelated session part must be dropped.
  Diff.upsertFromToolPart({
    type: "tool", tool: "write", id: "tp15c", messageID: "x",
    sessionID: "ses-other",
    state: { status: "completed", input: { filePath: "c:/p/other.lua", content: "zz" } },
  });
  flat = Diff.getDiffs();
  if (flat.length !== 2) throw new Error("S15: foreign-session part must be dropped");
  console.log("[ok] S15 noteUserMessage → live deltas → server replace → child routing");
}

// ---- S16: replayFromMessages rebuilds past turns; missing turn data ignored ----
{
  Diff.clear();
  const msgList = [
    { info: { id: "um16a", role: "user", time: { created: "2026-01-01T10:00:00Z" }, summary: { diffs: [
      { file: "g1.lua", status: "modified", additions: 4, deletions: 0, patch: "@@\n+ a\n+ b\n+ c\n+ d" },
    ] } } },
    { info: { id: "um16b", role: "user", time: { created: "2026-01-01T11:00:00Z" } } },
    { info: { id: "um16c", role: "user", time: { created: "2026-01-01T12:00:00Z" }, summary: { diffs: [
      { file: "g1.lua", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+z" },
      { file: "g2.lua", status: "added", additions: 2, deletions: 0, patch: "@@\n+ x\n+ y" },
    ] } } },
  ];
  Diff.replayFromMessages(msgList);
  const turns = Diff.getTurns();
  if (turns.length !== 2) throw new Error("S16: expected 2 turns, got " + turns.length);
  if (turns.map(t => t.id).join(",") !== "um16a,um16c") throw new Error("S16: turn order wrong: " + turns.map(t => t.id));
  const flat = Diff.getDiffs();
  if (flat.length !== 2) throw new Error("S16: expected 2 union paths, got " + flat.length);
  const g1 = flat.find(e => e.path === "g1.lua");
  if (g1.additions !== 1 || g1.messageID !== "um16c") throw new Error("S16: g1 should use newest turn");
  const g2 = flat.find(e => e.path === "g2.lua");
  if (!g2) throw new Error("S16: g2 missing");
  console.log("[ok] S16 history replay rebuilds past turns in order");
}

// ---- S17: clear resets everything ----
{
  Diff.clear();
  if (Diff.getDiffs().length !== 0) throw new Error("S17: getDiffs should be empty");
  if (Diff.getTurns().length !== 0) throw new Error("S17: getTurns should be empty");
  console.log("[ok] S17 clear resets turns and diffs");
}

// ---- S18: busy holds the running turn's cards; noteIdle releases them ---
{
  Diff.clear();
  const seen = [];
  const origSchedule = sandbox.DiffRender.scheduleRender;
  sandbox.DiffRender.scheduleRender = function (list) {
    seen.push(list.map(d => d && d.path));
  };
  try {
    Diff.noteUserMessage("t18"); // turn in flight
    Diff.upsertFromToolPart({
      type: "tool", tool: "edit", id: "tp18", messageID: "assist-x",
      sessionID: "ses-main",
      state: {
        status: "running",
        input: { filePath: "c:/p/18.lua" },
        metadata: { filediff: { file: "c:/p/18.lua", patch: "@@\n+ live", additions: 1, deletions: 0 } },
      },
    });
    // Panel stays live even while the card layer holds back.
    if (Diff.getDiffs().length !== 1) throw new Error("S18: panel data must be live during busy");
    const during = seen[seen.length - 1] || [];
    if (during.indexOf("c:/p/18.lua") !== -1) {
      throw new Error("S18: running turn's card must be held until idle");
    }
    Diff.noteIdle();
    const after = seen[seen.length - 1] || [];
    if (after.indexOf("c:/p/18.lua") === -1) {
      throw new Error("S18: card must appear once the turn goes idle");
    }
  } finally {
    sandbox.DiffRender.scheduleRender = origSchedule;
  }
  console.log("[ok] S18 running turn's cards hold until idle, then release");
}

// ---- S31: a late user-message update for an ALREADY settled turn must not
//      re-enter busy. opencode emits a final message.updated for the user
//      message (summary.diffs) AFTER session.idle; noteUserMessage used to
//      set busy again and hide the cards noteIdle had just released, so they
//      only reappeared when the next prompt demoted the old turn to
//      "settled" — the "card shows for a second then vanishes / appears one
//      prompt late" bug. ----
{
  Diff.clear();
  const seen = [];
  const origSchedule = sandbox.DiffRender.scheduleRender;
  sandbox.DiffRender.scheduleRender = function (list) {
    seen.push(list.map((d) => d && d.path));
  };
  const toolPart = function (file, id) {
    return {
      type: "tool", tool: "write", id: id, messageID: "assist-" + id,
      sessionID: "ses-main",
      state: { status: "completed", input: { filePath: file, content: "x\n" } },
    };
  };
  try {
    Diff.noteUserMessage("t31", "ses-main");
    Diff.upsertFromToolPart(toolPart("late31.lua", "tp31"));
    Diff.noteIdle();
    const afterIdle = seen[seen.length - 1] || [];
    if (afterIdle.indexOf("late31.lua") === -1) {
      throw new Error("S31: precondition — the card should be released at idle");
    }

    // The trailing summary update for the SAME turn arrives after idle.
    Diff.noteUserMessage("t31", "ses-main");
    const afterLate = seen[seen.length - 1] || [];
    if (afterLate.indexOf("late31.lua") === -1) {
      throw new Error(
        "S31: a late update for a settled turn must not hide its cards again",
      );
    }

    // A genuinely NEW turn still holds its own cards until it goes idle.
    Diff.noteUserMessage("t31b", "ses-main");
    Diff.upsertFromToolPart(toolPart("next31.lua", "tp31b"));
    const duringNew = seen[seen.length - 1] || [];
    if (duringNew.indexOf("next31.lua") !== -1) {
      throw new Error("S31: a new turn's cards must still be held while busy");
    }
    Diff.noteIdle();
    const afterNewIdle = seen[seen.length - 1] || [];
    if (afterNewIdle.indexOf("next31.lua") === -1) {
      throw new Error("S31: the new turn's cards must release at idle");
    }
  } finally {
    sandbox.DiffRender.scheduleRender = origSchedule;
  }
  console.log("[ok] S31 late summary updates never re-hide a settled turn");
}

// ---- S19: pre-turn deltas (null bucket) consolidate into the user turn --
{
  Diff.clear();
  // Tool work streaming BEFORE the user-message SSE event arrives.
  Diff.upsertFromToolPart({
    type: "tool", tool: "write", id: "tp19", messageID: "assist-y",
    sessionID: "ses-main",
    state: { status: "completed", input: { filePath: "early.lua", content: "e1\ne2" } },
  });
  let turns = Diff.getTurns();
  if (turns.length !== 1 || turns[0].id !== null) {
    throw new Error("S19: pre-turn delta expected in null bucket, got " + JSON.stringify(turns));
  }
  let flat = Diff.getDiffs();
  if (flat.length !== 1) throw new Error("S19: bucket delta missing, got " + flat.length);
  Diff.noteUserMessage("t19");
  turns = Diff.getTurns();
  if (turns.length !== 1 || turns[0].id !== "t19") {
    throw new Error("S19: null bucket must be consumed, turns=" + JSON.stringify(turns.map(t => t.id)));
  }
  flat = Diff.getDiffs();
  if (flat.length !== 1) throw new Error("S19: consolidation must not duplicate, got " + flat.length);
  if (flat[0].messageID !== "t19" || flat[0].path !== "early.lua") {
    throw new Error("S19: bucket entry must adopt the turn id, got " + JSON.stringify(flat[0]));
  }
  console.log("[ok] S19 pre-turn deltas adopt the turn id on noteUserMessage");
}

// ---- S21: child first-part must not hijack session ownership (regression
//      for the "card appears for a second then vanishes" bug: the first
//      task-tool child part used to be adopted as currentSessionID while it
//      was null, main parts were then dropped as foreign, and the empty
//      session.diff opencode publishes at every turn boundary triggered the
//      clear-on-mismatch path, wiping the freshly mounted cards) ----
{
  Diff.clear();
  // Turn starts: ownership pinned by the user message event.
  Diff.noteUserMessage("t21", "ses-main");
  if (Diff.getTurns()[0].id !== "t21") throw new Error("S21: turn creation failed");

  // FIRST tool part is a CHILD session's (origin "child" from sse-core).
  Diff.upsertFromToolPart({
    type: "tool", tool: "write", id: "tp21c", messageID: "assist-21",
    sessionID: "ses-child-21",
    state: { status: "completed", input: { filePath: "child21.lua", content: "c1\nc2" } },
  }, "child");

  // Main part right after (origin "self") — must NOT be dropped.
  Diff.upsertFromToolPart({
    type: "tool", tool: "edit", id: "tp21m", messageID: "assist-21",
    sessionID: "ses-main",
    state: {
      status: "completed",
      input: { filePath: "main21.lua", oldString: "a", newString: "b" },
    },
  }, "self");

  let flat = Diff.getDiffs();
  if (flat.length !== 2) throw new Error("S21: child+main parts must both register, got " + JSON.stringify(flat.map(d => d.path)));

  // Empty legacy session.diff from the MAIN session (every turn boundary).
  Diff.setFromSessionDiff({ sessionID: "ses-main", diff: [] });
  // Empty legacy session.diff from the CHILD session.
  Diff.setFromSessionDiff({ sessionID: "ses-child-21", diff: [] });
  if (Diff.getDiffs().length !== 2) throw new Error("S21: empty session.diff must never clear live state");
  const turns = Diff.getTurns();
  if (turns.length !== 1 || turns[0].id !== "t21") {
    throw new Error("S21: turns must survive the legacy empty events");
  }
  console.log("[ok] S21 child-first ownership + empty session.diff are no-ops");
}

// ---- S20: idle gate is session-scoped (regression for the swallowed-idle
//      bug: child-session idles used to poison lastIdleAt via the 250ms
//      dedupe, which then swallowed the main session's real idle — so the
//      first turn's diff cards never released) ----
{
  // sse-sessions.js is an old-style global script; give it the renderer
  // globals handleSessionIdle touches.
  sandbox.window = sandbox;
  sandbox.isCompacting = false;
  sandbox.activeTextPartID = null;
  sandbox.Utils = { $: (id) => ({ textContent: "Processing...", classList: { remove() {} } }) };
  sandbox.Chat = { finalizeStreaming() {}, setStopMode() {}, hideAllStatusIndicators() {} };
  sandbox.Chain = {
    isChildSession: (sid) => sid === "ses-child",
    hidePlaceholder() {},
  };
  sandbox.electronAPI = { session: { messages() { return Promise.resolve({ value: [] }); } } };
  load("sse-sessions.js");
  sandbox.refreshSessionStats = () => {};

  let noteIdleCalls = 0;
  const origNoteIdle = sandbox.Diff.noteIdle;
  sandbox.Diff.noteIdle = function () { noteIdleCalls++; };

  try {
    sandbox.window.App = { currentSession: "ses-main", lastIdleAt: 0, sessionBusy: true, debug: false };
    const App = sandbox.window.App;
    App.currentSession = "ses-main";
    App.lastIdleAt = 0;
    App.sessionBusy = true;

    // 1) CHILD idle: must have zero effect — no dedupe poison, no release.
    sandbox.handleSessionIdle({ sessionID: "ses-child" });
    if (App.lastIdleAt !== 0) throw new Error("S20: child idle must not touch lastIdleAt (poison)");
    if (noteIdleCalls !== 0) throw new Error("S20: child idle must not release cards");
    if (App.sessionBusy !== true) throw new Error("S20: child idle must not clear sessionBusy");

    // 2) MAIN idle: dedupe armed, busy cleared, cards released.
    sandbox.handleSessionIdle({ sessionID: "ses-main" });
    if (!(App.lastIdleAt > 0)) throw new Error("S20: main idle must arm the dedupe");
    if (App.sessionBusy !== false) throw new Error("S20: main idle must clear sessionBusy");
    if (noteIdleCalls !== 1) throw new Error("S20: main idle must release cards, calls=" + noteIdleCalls);

    // 3) Same-tick double emission (status-idle + session.idle): deduped.
    sandbox.handleSessionIdle({ sessionID: "ses-main" });
    if (noteIdleCalls !== 1) throw new Error("S20: same-tick second idle must be deduped");

    // 4) Later idle (>250ms): processed again.
    App.lastIdleAt = Date.now() - 1000;
    sandbox.handleSessionIdle({ sessionID: "ses-main" });
    if (noteIdleCalls !== 2) throw new Error("S20: later idle must process again");

    // 5) Child idle AFTER the dedupe window: still zero effect.
    App.lastIdleAt = Date.now() - 1000;
    sandbox.handleSessionIdle({ sessionID: "ses-child" });
    if (noteIdleCalls !== 2) throw new Error("S20: late child idle must stay a no-op");
  } finally {
    sandbox.Diff.noteIdle = origNoteIdle;
  }
  console.log("[ok] S20 idle handling is session-scoped (swallowed-idle regression)");
}

// ---- S22: endpoint FileDiff shape ({ file, before, after, additions,
//      deletions } — no patch, no status) parses into line rows ----
{
  const snap = DiffAdapters.parseSessionDiff({
    sessionID: "s22",
    messageID: "um22",
    diff: [
      { file: "a.lua", before: "1\n2\n3", after: "1\nX\n3", additions: 1, deletions: 1 },
      { file: "b.lua", before: "", after: "x\n", additions: 1, deletions: 0 },
    ],
  });
  if (snap.length !== 2) throw new Error("S22: expected 2 entries, got " + snap.length);
  const a = snap.find((e) => e.path === "a.lua");
  if (!a || a.status !== "modified") throw new Error("S22: a.lua should be modified, got " + (a && a.status));
  if (a.additions !== 1 || a.deletions !== 1) throw new Error("S22: a.lua counts wrong");
  if (!a.lines.some((r) => r[0] === "hunk")) throw new Error("S22: a.lua missing hunk header");
  const b = snap.find((e) => e.path === "b.lua");
  if (!b || b.status !== "added") throw new Error("S22: b.lua should be added, got " + (b && b.status));
  console.log("[ok] S22 endpoint FileDiff shape parses via before/after");
}

// ---- S23: rebuild reconstructs turns from the authoritative diff endpoint
//      (regression for "cards lost on restart" / "wrong data source") ----
(async () => {
  try {
    Diff.clear();
    const messageList = [
      { info: { id: "um23a", role: "user", time: { created: "2026-01-01T10:00:00Z" } } },
      { info: { id: "um23b", role: "assistant" } },
      { info: { id: "um23c", role: "user", time: { created: "2026-01-01T11:00:00Z" } } },
    ];
    const diffsByMessage = {
      um23a: { value: [{ file: "p.lua", before: "a", after: "a\nb", additions: 1, deletions: 0 }] },
      um23c: { value: [{ file: "q.lua", before: "", after: "x\n", additions: 1, deletions: 0 }] },
    };
    sandbox.electronAPI = {
      session: {
        messages: () => Promise.resolve({ value: messageList }),
        diff: (sid, mid) => Promise.resolve(diffsByMessage[mid] || { value: [] }),
      },
    };
    await Diff.rebuild("ses-main", messageList);

    const turns = Diff.getTurns();
    if (turns.length !== 2) throw new Error("S23: expected 2 turns, got " + turns.length);
    if (turns.map((t) => t.id).join(",") !== "um23a,um23c") {
      throw new Error("S23: turn order wrong: " + turns.map((t) => t.id));
    }
    const flat = Diff.getDiffs();
    if (flat.length !== 2) throw new Error("S23: expected 2 union paths, got " + flat.length);
    if (!flat.find((e) => e.path === "p.lua")) throw new Error("S23: p.lua missing");
    if (!flat.find((e) => e.path === "q.lua")) throw new Error("S23: q.lua missing");

    console.log("[ok] S23 rebuild reconstructs turns from authoritative endpoint");

    // ---- S24: a rebuild that is superseded must never commit --------------
    //      (regression for the half-built state: the old implementation
    //      cleared the live state up front, so an interrupted rebuild left
    //      the UI with only the turns it had reached — "one card shows")
    {
      Diff.clear();
      let releaseA = null;
      sandbox.electronAPI = {
        session: {
          messages: () => Promise.resolve({ value: [] }),
          diff: (sid, mid) => {
            if (sid === "ses-A") {
              return new Promise((resolve) => {
                releaseA = () =>
                  resolve({
                    value: [{ file: "a.lua", before: "", after: "x\n", additions: 1, deletions: 0 }],
                  });
              });
            }
            return Promise.resolve({
              value: [{ file: "b.lua", before: "", after: "y\n", additions: 1, deletions: 0 }],
            });
          },
        },
      };
      const pA = Diff.rebuild("ses-A", [
        { info: { id: "umA", role: "user", time: { created: 1700000000000 } } },
      ]);
      const pB = Diff.rebuild("ses-B", [
        { info: { id: "umB", role: "user", time: { created: 1700000060000 } } },
      ]);
      await pB;
      releaseA();
      await pA;
      const flat = Diff.getDiffs();
      if (flat.length !== 1 || flat[0].path !== "b.lua") {
        throw new Error(
          "S24: the superseded rebuild must not commit, got " +
            JSON.stringify(flat.map((e) => e.path)),
        );
      }
      console.log("[ok] S24 a superseded rebuild never commits (no half-built state)");
    }

    // ---- S25: lastOnly refreshes ONE turn and merges into the live state --
    {
      Diff.clear();
      Diff.noteUserMessage("um25a", "ses-main");
      Diff.upsertFromToolPart({
        type: "tool",
        tool: "write",
        id: "t25",
        messageID: "um25a",
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: "live.lua", content: "a\n" } },
      });
      Diff.noteIdle();
      const calls = [];
      sandbox.electronAPI = {
        session: {
          diff: (sid, mid) => {
            calls.push(mid);
            return Promise.resolve({
              value:
                mid === "um25b"
                  ? [{ file: "srv.lua", before: "", after: "y\n", additions: 1, deletions: 0 }]
                  : [],
            });
          },
        },
      };
      await Diff.rebuild(
        "ses-main",
        [
          { info: { id: "um25a", role: "user", time: { created: 1700000000000 } } },
          { info: { id: "um25b", role: "user", time: { created: 1700000060000 } } },
        ],
        { lastOnly: true },
      );
      if (calls.length !== 1 || calls[0] !== "um25b") {
        throw new Error("S25: lastOnly must request only the newest turn, calls=" + calls.join(","));
      }
      const flat = Diff.getDiffs();
      if (flat.length !== 2) {
        throw new Error("S25: expected 2 paths, got " + JSON.stringify(flat.map((e) => e.path)));
      }
      if (!flat.find((e) => e.path === "live.lua")) throw new Error("S25: the live turn must survive");
      if (!flat.find((e) => e.path === "srv.lua")) throw new Error("S25: the server turn must be added");
      console.log("[ok] S25 lastOnly refreshes one turn and keeps the live state");
    }

    // ---- S26: numeric epoch timestamps keep the turn order ---------------
    //      (Date.parse(1700000000000) is NaN — it used to collapse every
    //      turn onto "now" and scramble the card order)
    {
      Diff.clear();
      sandbox.electronAPI = {
        session: {
          diff: (sid, mid) =>
            Promise.resolve({
              value: [{ file: mid + ".lua", before: "", after: "x\n", additions: 1, deletions: 0 }],
            }),
        },
      };
      await Diff.rebuild("ses-main", [
        { info: { id: "old", role: "user", time: { created: 1700000000000 } } },
        { info: { id: "new", role: "user", time: { created: 1700000060000 } } },
      ]);
      const ids = Diff.getTurns().map((t) => t.id).join(",");
      if (ids !== "old,new") {
        throw new Error("S26: epoch timestamps must keep the turn order, got " + ids);
      }
      console.log("[ok] S26 numeric epoch timestamps keep the turn order");
    }

    // ---- S27: an empty endpoint answer must NOT wipe the live feed -------
    //      (a session opencode cannot snapshot has no diff data at all —
    //       dropping the live cards then would hide every change)
    {
      Diff.clear();
      Diff.noteUserMessage("um27", "ses-main");
      Diff.upsertFromToolPart({
        type: "tool",
        tool: "write",
        id: "t27",
        messageID: "um27",
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: "live.lua", content: "a\n" } },
      });
      Diff.noteIdle();
      sandbox.electronAPI = { session: { diff: () => Promise.resolve({ value: [] }) } };
      await Diff.rebuild("ses-main", [
        { info: { id: "um27", role: "user", time: { created: 1700000000000 } } },
      ]);
      const flat = Diff.getDiffs();
      if (flat.length !== 1 || flat[0].path !== "live.lua") {
        throw new Error("S27: an empty endpoint must not wipe the live feed");
      }
      console.log("[ok] S27 an empty endpoint answer never wipes the live feed");
    }

    // ---- S28: a failed request must NOT wipe the live feed ---------------
    {
      Diff.clear();
      Diff.noteUserMessage("um28", "ses-main");
      Diff.upsertFromToolPart({
        type: "tool",
        tool: "write",
        id: "t28",
        messageID: "um28",
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: "live.lua", content: "a\n" } },
      });
      Diff.noteIdle();
      sandbox.electronAPI = {
        session: { diff: () => Promise.reject(new Error("network down")) },
      };
      await Diff.rebuild("ses-main", [
        { info: { id: "um28", role: "user", time: { created: 1700000000000 } } },
      ]);
      const flat = Diff.getDiffs();
      if (flat.length !== 1 || flat[0].path !== "live.lua") {
        throw new Error("S28: a failed request must not wipe the live feed");
      }
      console.log("[ok] S28 a failed endpoint request never wipes the live feed");
    }

    // ---- S29: a turn the server no longer lists is dropped (revert) ------
    {
      Diff.clear();
      Diff.noteUserMessage("um29a", "ses-main");
      Diff.upsertFromToolPart({
        type: "tool",
        tool: "write",
        id: "t29a",
        messageID: "um29a",
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: "a.lua", content: "a\n" } },
      });
      Diff.noteIdle();
      Diff.noteUserMessage("um29b", "ses-main");
      Diff.upsertFromToolPart({
        type: "tool",
        tool: "write",
        id: "t29b",
        messageID: "um29b",
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: "b.lua", content: "b\n" } },
      });
      Diff.noteIdle();
      sandbox.electronAPI = {
        session: {
          diff: () =>
            Promise.resolve({
              value: [{ file: "a.lua", before: "", after: "a\n", additions: 1, deletions: 0 }],
            }),
        },
      };
      // The server only lists um29a any more — um29b was reverted.
      await Diff.rebuild("ses-main", [
        { info: { id: "um29a", role: "user", time: { created: 1700000000000 } } },
      ]);
      const flat = Diff.getDiffs();
      if (flat.length !== 1 || flat[0].path !== "a.lua") {
        throw new Error(
          "S29: a reverted turn must be dropped, got " + JSON.stringify(flat.map((e) => e.path)),
        );
      }
      console.log("[ok] S29 a reverted turn is dropped from the diff state");
    }

    // ---- S30: an empty message list must not wipe the diff state --------
    {
      Diff.clear();
      Diff.noteUserMessage("um30", "ses-main");
      Diff.upsertFromToolPart({
        type: "tool",
        tool: "write",
        id: "t30",
        messageID: "um30",
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: "live.lua", content: "a\n" } },
      });
      Diff.noteIdle();
      sandbox.electronAPI = { session: { diff: () => Promise.resolve({ value: [] }) } };
      await Diff.rebuild("ses-main", []);
      const flat = Diff.getDiffs();
      if (flat.length !== 1 || flat[0].path !== "live.lua") {
        throw new Error("S30: an empty message list must not wipe the diff state");
      }
      console.log("[ok] S30 an empty message list never wipes the diff state");
    }

    // ---- Render layer (mini DOM) ----------------------------------------
    const dom = installFakeDom();
    const chatEl = dom.getElementById("chatArea");

    function resetChat() {
      chatEl.children.length = 0;
      sandbox.DiffRender.clearDOM();
    }
    function addBubble(cls, id) {
      const b = dom.createElement("div");
      b.className = "message " + cls;
      if (id) b.dataset.messageId = id;
      chatEl.appendChild(b);
      return b;
    }
    function row(path, messageID) {
      return { path: path, status: "modified", additions: 1, deletions: 1, lines: [], messageID: messageID };
    }
    function blockAfter(el, stopAt) {
      let node = el.nextElementSibling;
      while (node) {
        if (node.classList.contains("diff-changes")) return node;
        if (stopAt && node === stopAt) return null;
        node = node.nextElementSibling;
      }
      return null;
    }

    // ---- R1: one turn's files render as ONE tight block under its bubble --
    {
      resetChat();
      const u1 = addBubble("user-message", "u1");
      addBubble("ai-message");
      const u2 = addBubble("user-message", "u2");
      addBubble("ai-message");

      sandbox.DiffRender.renderNow(
        [row("a.lua", "u1"), row("b.lua", "u1"), row("c.lua", "u2")],
        0,
      );

      const blocks = chatEl.querySelectorAll(".diff-changes");
      if (blocks.length !== 2) throw new Error("R1: expected 2 turn blocks, got " + blocks.length);
      if (!blockAfter(u1, u2)) throw new Error("R1: turn 1 block is not between u1 and u2");
      if (!blockAfter(u2, null)) throw new Error("R1: turn 2 block is not under u2");

      const firstList = blocks[0].querySelectorAll(".diff-changes-list")[0];
      if (!firstList) throw new Error("R1: no list inside the block");
      if (firstList.children.length !== 2) {
        throw new Error("R1: turn 1 rows must be siblings of one list, got " + firstList.children.length);
      }
      console.log("[ok] R1 a turn's files render in one tight block under its bubble");
    }

    // ---- R2: >5 files fold behind a "+N more files" row that expands -----
    {
      resetChat();
      addBubble("user-message", "m1");
      const many = [];
      for (let i = 0; i < 7; i++) many.push(row("f" + i + ".lua", "m1"));
      sandbox.DiffRender.renderNow(many, 0);

      const list = chatEl.querySelectorAll(".diff-changes-list")[0];
      if (!list) throw new Error("R2: no list rendered");
      if (list.children.length !== 7) throw new Error("R2: expected 7 rows, got " + list.children.length);
      if (!list.classList.contains("collapsed")) throw new Error("R2: the list must start folded");

      const more = chatEl.querySelectorAll(".diff-more")[0];
      if (!more) throw new Error("R2: no +N more row");
      if (more.textContent !== "+2 more files") throw new Error("R2: wrong label: " + more.textContent);

      more.listeners.click[0]({ preventDefault() {}, stopPropagation() {} });
      if (list.classList.contains("collapsed")) throw new Error("R2: clicking must unfold the list");
      if (more.textContent !== "Show less") throw new Error("R2: label must flip to Show less");
      console.log("[ok] R2 more than 5 files fold behind a +N more row that unfolds");
    }

    // ---- R3: a block parked without an anchor is re-homed on the next
    //          render with the SAME data (the "one prompt late" lock-in) ----
    {
      resetChat();
      const u = addBubble("user-message", null); // bubble exists, id not tagged yet
      const diffs = [row("late.lua", "u1")];
      sandbox.DiffRender.renderNow(diffs, 0);
      if (!dom.getElementById("diffCardsSection")) {
        throw new Error("R3: precondition — the block should be parked while the anchor is missing");
      }
      // The bubble gets its id (idle backfill / message.updated).
      u.dataset.messageId = "u1";
      sandbox.DiffRender.renderNow(diffs, 0); // identical signature
      if (dom.getElementById("diffCardsSection")) {
        throw new Error("R3: the parked block must be re-homed, not left in the placeholder");
      }
      if (!blockAfter(u, null)) throw new Error("R3: the block is still not under its bubble");
      console.log("[ok] R3 a parked block is re-homed as soon as its bubble is tagged");
    }

    // ---- R4: scheduleRender keeps the LATEST request of a frame ----------
    {
      resetChat();
      addBubble("user-message", "s1");
      sandbox.DiffRender.scheduleRender([row("one.lua", "s1")], 0);
      sandbox.DiffRender.scheduleRender([row("one.lua", "s1"), row("two.lua", "s1")], 0);
      await new Promise((r) => setTimeout(r, 25));
      const rows = chatEl.querySelectorAll(".diff-card");
      if (rows.length !== 2) {
        throw new Error("R4: the newest request must win, expected 2 rows, got " + rows.length);
      }
      console.log("[ok] R4 scheduleRender never drops the newest request of a frame");
    }

    // ---- R5: clearing drops the empty per-turn shells as well -----------
    //      (blocks are siblings of .message, so a New Chat wipe that only
    //      removed messages left stale diff UI on screen)
    {
      resetChat();
      addBubble("user-message", "c1");
      sandbox.DiffRender.renderNow([row("clear.lua", "c1")], 0);
      if (!chatEl.querySelectorAll(".diff-changes").length) {
        throw new Error("R5: precondition — no block rendered");
      }
      sandbox.DiffRender.clearDOM();
      if (chatEl.querySelectorAll(".diff-card").length) {
        throw new Error("R5: cards must be removed");
      }
      if (chatEl.querySelectorAll(".diff-changes").length) {
        throw new Error("R5: turn blocks must be removed too");
      }
      console.log("[ok] R5 clear removes turn blocks, not just cards");
    }

    // ---- S32: end-to-end wiring — the REAL message.updated handler must
    //      not hide the settled turn when opencode sends the trailing user
    //      summary update after idle (the production sequence) ----
    {
      load("sse-parts.js");
      resetChat();
      const u32 = addBubble("user-message", null);
      const App32 = sandbox.window.App;
      App32.currentSession = "ses-main";
      App32.questionPending = false;

      const tool32 = (file, id) => ({
        type: "tool", tool: "write", id, messageID: "assist-" + id,
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: file, content: "x\n" } },
      });

      Diff.clear();
      App32.sessionBusy = true;
      sandbox.handleMessageUpdated({
        sessionID: "ses-main",
        info: { id: "t32", role: "user", sessionID: "ses-main" },
      });
      Diff.upsertFromToolPart(tool32("wired32.lua", "tp32"), "self");
      Diff.noteIdle();
      App32.sessionBusy = false;
      await new Promise((r) => setTimeout(r, 25));

      if (!chatEl.querySelectorAll(".diff-card").length) {
        throw new Error("S32: precondition — the card must render after idle");
      }
      if (u32.dataset.messageId !== "t32") {
        throw new Error("S32: the user bubble must be tagged with its turn id");
      }

      // Exact trailing payload opencode sends AFTER session.idle.
      sandbox.handleMessageUpdated({
        sessionID: "ses-main",
        info: {
          id: "t32", role: "user", sessionID: "ses-main",
          summary: { diffs: [] },
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      if (!chatEl.querySelectorAll(".diff-card").length) {
        throw new Error("S32: the late summary update hid the settled card again");
      }

      // The next prompt must still hold its own cards until idle.
      App32.sessionBusy = true;
      sandbox.handleMessageUpdated({
        sessionID: "ses-main",
        info: { id: "t32b", role: "user", sessionID: "ses-main" },
      });
      Diff.upsertFromToolPart(tool32("wired32b.lua", "tp32b"), "self");
      await new Promise((r) => setTimeout(r, 25));
      if (chatEl.querySelectorAll(".diff-card").length !== 1) {
        throw new Error("S32: the new turn's card must stay held while running");
      }
      Diff.noteIdle();
      App32.sessionBusy = false;
      await new Promise((r) => setTimeout(r, 25));
      if (chatEl.querySelectorAll(".diff-card").length !== 2) {
        throw new Error("S32: both turns' cards must be on screen after idle");
      }
      console.log("[ok] S32 message.updated wiring keeps settled cards after the trailing summary");
    }

    // ---- S33: re-editing the SAME file in a later turn must not erase the
    //      earlier turn's card. flatDiffs() is the session-union view for the
    //      panel (newest path wins); the card layer must use per-turn entries.
    {
      resetChat();
      Diff.clear();
      const App33 = sandbox.window.App;
      App33.currentSession = "ses-main";
      const tool33 = (file, id) => ({
        type: "tool", tool: "write", id, messageID: "assist-" + id,
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: file, content: "x\n" } },
      });

      const u1 = addBubble("user-message", null);
      App33.sessionBusy = true;
      Diff.noteUserMessage("t33a", "ses-main");
      Diff.upsertFromToolPart(tool33("same33.lua", "tp33a"), "self");
      Diff.noteIdle();
      App33.sessionBusy = false;
      await new Promise((r) => setTimeout(r, 25));
      if (chatEl.querySelectorAll(".diff-card").length !== 1) {
        throw new Error("S33: precondition — turn 1's card was not rendered");
      }

      const u2 = addBubble("user-message", null);
      App33.sessionBusy = true;
      Diff.noteUserMessage("t33b", "ses-main");
      Diff.upsertFromToolPart(tool33("same33.lua", "tp33b"), "self");
      await new Promise((r) => setTimeout(r, 25));
      if (chatEl.querySelectorAll(".diff-card").length !== 1) {
        throw new Error("S33: turn 1's card vanished while turn 2 was running");
      }
      Diff.noteIdle();
      App33.sessionBusy = false;
      await new Promise((r) => setTimeout(r, 25));

      const cards = chatEl.querySelectorAll(".diff-card");
      if (cards.length !== 2) {
        throw new Error(
          "S33: each turn must keep its own card for the same path, got " + cards.length,
        );
      }
      if (!blockAfter(u1, u2) || !blockAfter(u2, null)) {
        throw new Error("S33: the two cards must sit under their own turn bubbles");
      }
      console.log("[ok] S33 re-editing the same file keeps every turn's card");
    }

    // ---- S34: focusing a card from the panel (the click/modal path) must
    //      not re-render the card layer from the path-deduped union. That
    //      render dropped every earlier turn's block, so closing the modal
    //      left the chat without its cards. ----
    {
      resetChat();
      Diff.clear();
      const App34 = sandbox.window.App;
      App34.currentSession = "ses-main";
      const tool34 = (file, id) => ({
        type: "tool", tool: "write", id, messageID: "assist-" + id,
        sessionID: "ses-main",
        state: { status: "completed", input: { filePath: file, content: "x\n" } },
      });

      addBubble("user-message", null);
      App34.sessionBusy = true;
      Diff.noteUserMessage("t34a", "ses-main");
      Diff.upsertFromToolPart(tool34("open34.lua", "tp34a"), "self");
      Diff.noteIdle();
      App34.sessionBusy = false;
      await new Promise((r) => setTimeout(r, 25));

      addBubble("user-message", null);
      App34.sessionBusy = true;
      Diff.noteUserMessage("t34b", "ses-main");
      Diff.upsertFromToolPart(tool34("open34.lua", "tp34b"), "self");
      Diff.noteIdle();
      App34.sessionBusy = false;
      await new Promise((r) => setTimeout(r, 25));
      if (chatEl.querySelectorAll(".diff-card").length !== 2) {
        throw new Error("S34: precondition — both turn cards must be rendered");
      }

      Diff.open("open34.lua");
      await new Promise((r) => setTimeout(r, 25));
      const afterOpen = chatEl.querySelectorAll(".diff-card").length;
      if (afterOpen !== 2) {
        throw new Error("S34: opening a card dropped the per-turn cards, got " + afterOpen);
      }
      Diff.close();
      if (chatEl.querySelectorAll(".diff-card").length !== 2) {
        throw new Error("S34: closing the panel must leave the cards untouched");
      }
      console.log("[ok] S34 opening/closing a card keeps every turn's card mounted");
    }

    // ---- S35: mounting cards must request the chat follow-scroll. The
    //      chain scrolls the moment the answer/chain lands; cards mount after
    //      that, so without a post-mount scroll they stay below the fold. ----
    {
      resetChat();
      addBubble("user-message", "s35");
      const chainStub = sandbox.Chain || (sandbox.Chain = {});
      const origScroll = chainStub.scheduleScroll;
      let scrollCalls = 0;
      chainStub.scheduleScroll = function () { scrollCalls++; };
      try {
        sandbox.DiffRender.renderNow([row("scroll35.lua", "s35")], 0);
        if (scrollCalls !== 1) {
          throw new Error("S35: mounting cards must request the follow-scroll, got " + scrollCalls);
        }
        sandbox.DiffRender.renderNow([row("scroll35.lua", "s35")], 0);
        if (scrollCalls !== 1) {
          throw new Error("S35: an unchanged render must not scroll again");
        }
      } finally {
        if (origScroll) chainStub.scheduleScroll = origScroll;
        else delete chainStub.scheduleScroll;
      }
      console.log("[ok] S35 card mounts request the chat follow-scroll");
    }

    console.log("\nALL DIFF SMOKE TESTS PASSED");
  } catch (e) {
    console.error("\nSMOKE TEST FAILED:", e.message);
    process.exit(1);
  }
})();
