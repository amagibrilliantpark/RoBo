/* SSE handlers — session lifecycle & session-list sync.
 * Sibling of sse-parts.js (which handles message parts and the interactive
 * turn flow). All functions stay in the global scope, exactly like the old
 * single sse-handlers.js, so the cross-file calls from sse-core.js keep
 * working: it only routes event types to these handlers at runtime.
 *
 * Session-level responsibilities:
 *   - session.status / session.idle / session.error  (busy state, stop button)
 *   - session.compacted + session.next.compaction.*  (compaction rounds)
 *   - session.next.revert.*                          (revert staging)
 *   - session.updated / message.removed              (session & message sync)
 *   - session.created / session.deleted (legacy, kept for safety)
 *   - session.diff / file.edited                     (pass-through events) */

/** Handle session status changes: busy, compacting, error, or idle. */
function handleSessionStatus(properties) {
  if (!properties) return;

  const eventSession = properties.sessionID || properties.id;
  // Strict filter: an out-of-band session.status (e.g. from another tab
  // or a stale event after a switch) must never mutate our UI.
  if (!eventSession || eventSession !== window.App.currentSession) return;

  const statusObj = properties.status;
  const status =
    typeof statusObj === "string"
      ? statusObj
      : (statusObj && statusObj.type) || "";

  const statusEl = Utils.$("sidebarStatus");
  if (!statusEl) return;

  // Real SessionStatus values are only "idle" | "busy" | "retry" (see opencode's
  // SessionStatus schema). There is no "error" status value â€” actual errors
  // arrive via the dedicated "session.error" event (handleSessionError below).
  // Compaction is signaled separately via the "session.compacted" event,
  // handled in handleSessionCompacted() below.
  if (status === "busy") {
    isCompacting = false;
    window.App.sessionBusy = true;
    // Always overwrite: a new generation supersedes whatever the sidebar
    // showed before, including a stale "Error" stuck from an earlier turn.
    statusEl.textContent = "Processing...";
    statusEl.classList.remove('error');
  } else if (status === "retry") {
    window.App.sessionBusy = true;
    const attempt = (statusObj && statusObj.attempt) || 0;
    const retryMsg = (statusObj && statusObj.message) || "Retrying...";
    statusEl.textContent = `Retry ${attempt} \u2014 ${retryMsg}`;
    statusEl.classList.remove('error');
    window.Chain.addMarker("retry", `Retry ${attempt} \u2014 ${retryMsg}`);
  } else if (status === "idle") {
    // `session.status` with type "idle" is emitted by OpenCode whenever a
    // generation finishes (including abort/error paths). The dedicated
    // `session.idle` event is *also* emitted in the same tick, so to avoid
    // doing the cleanup twice we delegate to handleSessionIdle() which is
    // idempotent — finalizeStreaming, setStopMode, hideAllStatusIndicators
    // and message re-fetch are all safe to run again.
    handleSessionIdle(properties);
  }
}

/** Finalize streaming and reset UI when the session becomes idle. */
function handleSessionIdle(properties) {
  if (isCompacting) return;

  // opencode publishes session.status(idle) AND the dedicated session.idle
  // in the same tick, one pair per session — child sessions (task tool)
  // emit their own idles with their own sessionID. The 250ms dedupe used to
  // run FIRST and wrote lastIdleAt even for a CHILD idle, then swallowed
  // the main session's real idle arriving in the same window: the message
  // re-fetch was skipped and Diff.noteIdle() never ran, so that turn's
  // diff cards stayed hidden until the next idle ("first answers show no
  // cards" race). The session filter must run BEFORE the dedupe and before
  // any state write — a child/foreign idle never touches this state.
  const eventSession = properties && (properties.sessionID || properties.id);
  if (eventSession && eventSession !== window.App.currentSession) return;

  // opencode emits BOTH session.status(idle) and session.idle in the same
  // tick. The second call would re-fetch the whole history and re-run the
  // DOM diff pass again — dedupe anything within a short window.
  if (window.App.lastIdleAt && Date.now() - window.App.lastIdleAt < 250) return;
  window.App.lastIdleAt = Date.now();

  window.App.sessionBusy = false;

  // Release the running turn's held-back diff cards NOW — the turn is over
  // the moment this session goes idle. It must NOT depend on the status UI
  // element existing or on the message fetch below succeeding.
  if (window.Diff && window.Diff.noteIdle) {
    try { window.Diff.noteIdle(); } catch (e) {}
  }

  const statusEl = Utils.$("sidebarStatus");
  if (!statusEl) return;

  const currentText = statusEl.textContent;
  if (!currentText.includes("Ready") && !currentText.startsWith("Error")) {
    statusEl.textContent = "Ready";
  }
  statusEl.classList.remove('error');
  window.Chat.finalizeStreaming();
  window.Chat.setStopMode(false);
  window.Chat.hideAllStatusIndicators();
  if (window.Chain && window.Chain.hidePlaceholder) {
    window.Chain.hidePlaceholder();
  }
  activeTextPartID = null;

  const sessionToRefresh = window.App.currentSession;
  if (sessionToRefresh) {
    window.electronAPI.session
      .messages(sessionToRefresh)
      .then(async (messages) => {
        if (window.App.currentSession !== sessionToRefresh) return;
        const msgList = messages.value || messages;
        // Skip the in-flight streaming bubble (if any) so the API-vs-UI
        // count below isn't thrown off by an unfinished assistant message.
        const existingMsgs = document.querySelectorAll(
          "#chatArea .message:not(.ai-message-streaming)",
        );

        // Update existing user messages with their IDs (they were sent without IDs).
        // This runs BEFORE the diff rebuild on purpose: diff cards anchor on
        // these ids, so tagging first means the freshly rebuilt cards find
        // their turn bubble right away instead of being parked at the thread
        // end for a frame (and looking like they only appear later).
        const uiUserMsgs = Array.from(existingMsgs).filter((m) =>
          m.classList.contains("user-message"),
        );
        const apiUserMsgs = msgList.filter(
          (m) => m.info && m.info.role === "user",
        );
        for (
          let i = 0;
          i < Math.min(uiUserMsgs.length, apiUserMsgs.length);
          i++
        ) {
          const uiMsg = uiUserMsgs[i];
          const apiMsg = apiUserMsgs[i];
          if (!uiMsg.dataset.messageId && apiMsg.info && apiMsg.info.id) {
            uiMsg.dataset.messageId = apiMsg.info.id;
            if (!uiMsg.querySelector(".msg-revert-btn")) {
              // The card already contains .msg-card-text + .msg-edit-textarea
              // (createMessageElement builds both from the same text). Read the
              // visible text from .msg-card-text ONLY — reading the whole card's
              // textContent would include the textarea's copy and duplicate the
              // message on screen. No need to rebuild the card innerHTML.
              const msgCard = uiMsg.querySelector(".msg-card");
              const textDiv = msgCard
                ? msgCard.querySelector(".msg-card-text")
                : null;
              const cardText = textDiv ? textDiv.textContent : "";

              const revertBtn = document.createElement("button");
              revertBtn.className = "msg-revert-btn";
              revertBtn.innerHTML =
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10h10a5 5 0 0 1 0 10H9"/><polyline points="7 14 3 10 7 6"/></svg>';
              revertBtn.title = "Revert to this point";
              revertBtn.addEventListener("click", () =>
                window.Revert.startEditMode(apiMsg.info.id, cardText, uiMsg),
              );
              uiMsg.appendChild(revertBtn);

              const sendBtn = document.createElement("button");
              sendBtn.className = "msg-send-btn";
              sendBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
              sendBtn.title = "Revert and send";
              sendBtn.addEventListener("click", () =>
                window.Revert.executeInlineRevert(apiMsg.info.id, uiMsg),
              );
              uiMsg.appendChild(sendBtn);
            }
          }
        }

        // Only count API messages that have actual text content (create UI divs)
        const textMsgList = msgList.filter(
          (msg) =>
            msg.parts && msg.parts.some((p) => p.type === "text" && p.text),
        );

        // Append any messages the live stream missed BEFORE rebuilding the
        // diff cards: cards mount at the end of their turn, so appending
        // afterwards would place a freshly rebuilt card ABOVE the answer
        // that was just restored.
        if (textMsgList.length > existingMsgs.length) {
          const startIndex = existingMsgs.length;
          const newMsgs = textMsgList.slice(startIndex);
          const chatArea = Utils.$("chatArea");
          const emptyState = Utils.$("emptyState");
          if (emptyState) emptyState.classList.remove("active");
          const frag = document.createDocumentFragment();
          for (const msg of newMsgs) {
            const role = msg.info ? msg.info.role : "assistant";
            const id = msg.info ? msg.info.id : null;
            for (const part of msg.parts) {
              if (part.type === "text" && part.text) {
                frag.appendChild(
                  window.Chat.Messages.createMessageElement(role, part.text, id),
                );
              }
            }
          }
          chatArea.appendChild(frag);
          if (chatArea.scrollHeight - chatArea.scrollTop - chatArea.clientHeight < 80) {
            chatArea.scrollTop = chatArea.scrollHeight;
          }
        }

        // Authoritative rebuild from the diff endpoint — no longer reads the
        // fragile info.summary.diffs. Only the turn that just finished is
        // refreshed (earlier turns are already settled in the live state); a
        // full rebuild here would re-request every past turn on every idle.
        await rebuildDiffForSession(sessionToRefresh, msgList, true);
      })
      .catch((err) => {
        console.error(
          "[RevertDebug] Failed to re-fetch messages after idle:",
          err,
        );
      });
  }

  refreshSessionStats();
}

/** Handle dedicated session.error events from the backend. */
function handleSessionError(properties) {
  if (!properties) return;
  const eventSession = properties.sessionID || properties.id;
  if (eventSession && eventSession !== window.App.currentSession) return;

  // If the user pressed Stop, the trailing message.updated(completed=true)
  // will surface "Generation stopped by user" via the abortedByUser flag
  // (Bug #11 fix). Showing the raw AbortedError here would create a
  // duplicate error bubble, so suppress it.
  const errorObj = properties.error || properties.message || properties;
  const errorName =
    typeof errorObj === "object" && errorObj ? errorObj.name : "";
  if (window.App.abortedByUser && errorName === "MessageAbortedError") {
    window.Chat.setStopMode(false);
    isCompacting = false;
    return;
  }

  const statusEl = Utils.$("sidebarStatus");
  if (statusEl) {
    statusEl.textContent = "Error";
    statusEl.classList.add('error');
  }
  window.App.sessionBusy = false;
  window.Chat.setStopMode(false);
  isCompacting = false;

  const errorStr =
    typeof errorObj === "string"
      ? errorObj
      : errorObj.message || JSON.stringify(errorObj);
  if (window.Chain && window.Chain.addMarker) {
    window.Chain.addMarker("error", "Error \u2014 " + errorStr);
  }
  if (window.Chain && window.Chain.hidePlaceholder) {
    window.Chain.hidePlaceholder();
  }

  // A failed turn still produced file changes before the error — release the
  // "busy" hold and rebuild cards authoritatively so partial work shows up
  // instead of leaving the turn's cards stuck hidden.
  if (window.Diff && window.Diff.noteIdle) {
    try { window.Diff.noteIdle(); } catch (e) {}
  }
  const errSession = window.App.currentSession;
  if (errSession) {
    window.electronAPI.session
      .messages(errSession)
      .then((messages) => rebuildDiffForSession(errSession, messages, true))
      .catch(() => {});
  }
}

/** Refresh right-panel stats + todos after structural changes
 *  (compaction, revert, message removal). The stats call is
 *  trailing-throttled inside refreshSessionStats, so bursts collapse. */
function refreshPanelAfterRestructure(sessionId) {
  if (!sessionId || window.App.currentSession !== sessionId) return;
  try {
    if (window.SSE && typeof window.SSE.refreshSessionStats === "function") {
      window.SSE.refreshSessionStats();
    }
  } catch {}
  try {
    window.electronAPI.session.todo(sessionId).then(function (todoResponse) {
      if (window.App.currentSession !== sessionId) return;
      const todos = (todoResponse && (todoResponse.value || todoResponse)) || [];
      if (window.RightPanel && window.RightPanel.updateTodoList) {
        window.RightPanel.updateTodoList(todos);
      }
    }).catch(function () {});
  } catch {}
}

/** Rebuild diff cards for a session from the authoritative diff endpoint.
 *  Async; safe to call from any session lifecycle flow. No-ops when the
 *  session is no longer current or Diff.rebuild is unavailable.
 *
 *  `lastOnly` refreshes just the newest turn instead of every turn of the
 *  session — the idle/error flows only ever need the turn that just ran,
 *  and one request per turn beats one request per message of the session. */
async function rebuildDiffForSession(sessionId, messages, lastOnly) {
  if (!sessionId || window.App.currentSession !== sessionId) return;
  if (window.Diff && typeof window.Diff.rebuild === "function") {
    try {
      await window.Diff.rebuild(sessionId, messages, { lastOnly: !!lastOnly });
    } catch (e) {
      console.warn("[Diff] rebuild failed:", e);
    }
  }
}

/** Handle the real "session.compacted" event fired when compaction finishes.
 *  OpenCode 1.18.31 OpenAPI spec: payload is { sessionID } only. */
function handleSessionCompacted(properties) {
  const eventSession = properties && (properties.sessionID || properties.id);
  if (eventSession && eventSession !== window.App.currentSession) return;

  isCompacting = false;
  window.Chain.finishMarker("compaction", "Context compacted \u2014 continuing");

  const sessionToRefresh = window.App.currentSession;
  if (!sessionToRefresh) return;
  // A full rebuild would wipe the in-flight streaming bubble mid-turn —
  // skip it while the model is still replying; deltas continue the bubble.
  if (document.querySelector(".ai-message-streaming")) return;
  setTimeout(() => {
      if (window.App.currentSession !== sessionToRefresh) return;
      window.electronAPI.session
        .messages(sessionToRefresh)
        .then(async (messages) => {
          if (window.App.currentSession !== sessionToRefresh) return;
          window.Chat.renderMessages(messages);
          await rebuildDiffForSession(sessionToRefresh, messages);
          refreshPanelAfterRestructure(sessionToRefresh);
        })
        .catch(() => {});
    }, 100);
}

/** OpenCode 1.17+ new compaction API: a compaction round has started. */
function handleNextCompactionStarted(properties) {
  isCompacting = true;
  window.Chain.addMarker("compaction-active", "Compacting context...");
  // Pause streaming so the in-flight assistant bubble doesn't fight
  // with the compaction summary.
  if (window.SSE && typeof window.SSE.setCompacting === "function") {
    window.SSE.setCompacting(true);
  }
}

/** OpenCode 1.17+ new compaction API: streaming summary text. We just
 *  stash the most recent text on window.App for the .ended event. */
function handleNextCompactionDelta(properties) {
  if (!properties) return;
  if (!window.App.lastCompaction) {
    window.App.lastCompaction = { text: "", startedAt: Date.now() };
  }
  if (typeof properties.text === "string") {
    window.App.lastCompaction.text += properties.text;
  }
}

/** OpenCode 1.17+ new compaction API: compaction round finished. */
function handleNextCompactionEnded(properties) {
  isCompacting = false;
  if (window.SSE && typeof window.SSE.setCompacting === "function") {
    window.SSE.setCompacting(false);
  }
  window.Chain.finishMarker("compaction", "Context compacted \u2014 continuing");

  const sessionToRefresh = window.App.currentSession;
  if (!sessionToRefresh) return;
  // Same live-stream guard as handleSessionCompacted.
  if (document.querySelector(".ai-message-streaming")) return;
  setTimeout(() => {
    if (window.App.currentSession !== sessionToRefresh) return;
    window.electronAPI.session
      .messages(sessionToRefresh)
      .then(async (messages) => {
        if (window.App.currentSession !== sessionToRefresh) return;
        window.Chat.renderMessages(messages);
        await rebuildDiffForSession(sessionToRefresh, messages);
        refreshPanelAfterRestructure(sessionToRefresh);
      })
      .catch(() => {});
  }, 100);
}

/** OpenCode 1.17+ new revert API. The .staged / .cleared / .committed
 *  events let the UI reflect the new ephemeral "revert" state without
 *  having to poll /session/{id}. The renderer simply re-fetches the
 *  session list so the chat shows the correct snapshot. */
function handleNextRevertEvent(data) {
  const t = data && data.type;
  if (!t) return;
  if (t === "session.next.revert.staged") {
    window.App.lastRevert = data.properties && data.properties.revert;
  } else if (t === "session.next.revert.cleared") {
    window.App.lastRevert = null;
  } else if (t === "session.next.revert.committed") {
    window.App.lastRevert = null;
  }
  // staged -> cleared -> committed arrive back-to-back; collapse the three
  // full-history rebuilds into a single trailing refresh.
  if (window.App.revertRefreshTimer) clearTimeout(window.App.revertRefreshTimer);
  window.App.revertRefreshTimer = setTimeout(() => {
    window.App.revertRefreshTimer = null;
    // Trigger a re-fetch of the session so any revert-bound messages
    // appear/disappear from the chat.
    const sessionToRefresh = window.App.currentSession;
    if (!sessionToRefresh) return;
    window.electronAPI.session
      .messages(sessionToRefresh)
      .then(async (messages) => {
        if (window.App.currentSession !== sessionToRefresh) return;
        window.Chat.renderMessages(messages);
        await rebuildDiffForSession(sessionToRefresh, messages);
        refreshPanelAfterRestructure(sessionToRefresh);
      })
      .catch(() => {});
  }, 150);
}

/** Update session title in the sidebar and right panel when renamed by the backend. */
function handleSessionUpdated(properties) {
  if (!properties) return;
  const sessionId =
    properties.id || properties.sessionID || properties.session_id;
  const title =
    properties.title ||
    (properties.info && properties.info.title) ||
    (properties.session && properties.session.title);

  if (!title || !sessionId) return;
  if (title.startsWith("New Session-")) return;

  if (window.App.currentSession === sessionId) {
    window.RightPanel.updateSessionName(title);
  }
  const session = window.App.sessions.find((s) => s.id === sessionId);
  if (session) {
    session.title = title;
    // In-place title patch: a full renderSessionList here would kill open
    // menus, rename inputs and list scroll on every streamed title chunk.
    let patched = false;
    try {
      const cards = document.querySelectorAll('.session-card[data-id="' + sessionId + '"]');
      cards.forEach(function (card) {
        if (card.querySelector('.sc-title-input')) return; // mid-rename: don't clobber
        const t = card.querySelector('.sc-title');
        if (t) {
          t.textContent = title;
          patched = true;
        }
        card.dataset.name = title;
      });
    } catch {}
    if (!patched && window.Sessions.renderSessionList) {
      window.Sessions.renderSessionList();
    }
  }
}

/**
 * A message was removed server-side (e.g. the trailing message after a revert
 * gets dropped, or the CLI trimmed history). Re-render the chat so the local
 * list stays in sync with what the server actually has.
 */
function handleMessageRemoved(properties) {
  if (!properties) return;
  const sid = properties.sessionID || properties.id;
  if (sid && sid !== window.App.currentSession) return;
  const sessionId = window.App.currentSession;
  if (!sessionId) return;
  window.electronAPI.session
    .messages(sessionId)
    .then(async (messages) => {
      if (window.App.currentSession !== sessionId) return;
      if (window.Chat && window.Chat.renderMessages) {
        window.Chat.renderMessages(messages);
      }
      await rebuildDiffForSession(sessionId, messages);
      refreshPanelAfterRestructure(sessionId);
    })
    .catch((err) => {
      console.error("[SSE] message.removed reload failed:", err);
    });
}

/**
 * A new session was created externally (e.g. via the `opencode` CLI or by
 * the SyncRo plugin). Refresh the sidebar so the new card appears without
 * requiring a manual reload.
 * NOTE: opencode v1.18.31 does NOT emit session.created as a standalone
 * event per its OpenAPI spec — this handler is kept as a safety net.
 */
function handleSessionCreated(properties) {
  if (!properties) return;
  const info = properties.info || properties;
  const id = info.id || properties.sessionID || properties.id;
  const title = info.title || properties.title || "New Session";
  if (!id) return;
  if (window.App.sessions.some((s) => s.id === id)) return;
  window.App.sessions.unshift({
    id,
    title,
    parentID: info.parentID,
    time: info.time,
    attached: false,
  });
  if (window.Sessions && window.Sessions.renderSessionList) {
    window.Sessions.renderSessionList();
  }
}

/**
 * A session was deleted externally. Remove it from the local list and
 * clear the chat if the active session is the one that got removed.
 * NOTE: same as handleSessionCreated — kept as a safety net for v1.18.31.
 */
function handleSessionDeleted(properties) {
  if (!properties) return;
  const id = properties.sessionID || properties.id || (properties.info && properties.info.id);
  if (!id) return;
  window.App.sessions = window.App.sessions.filter((s) => s.id !== id);
  if (window.Sessions && window.Sessions.renderSessionList) {
    window.Sessions.renderSessionList();
  }
  if (window.App.currentSession === id) {
    window.App.currentSession = null;
    if (window.Chat && window.Chat.resetStreamingAccum) {
      window.Chat.resetStreamingAccum();
    }
    if (window.Chat && window.Chat.hideAllStatusIndicators) {
      window.Chat.hideAllStatusIndicators();
    }
    const chatArea = document.getElementById("chatArea");
    const emptyState = document.getElementById("emptyState");
    if (chatArea) {
      if (window.Chain && typeof window.Chain.reset === "function") {
        window.Chain.reset();
      }
      try {
        if (window.Diff && typeof window.Diff.clear === "function") window.Diff.clear();
      } catch (e) {}
      chatArea
        .querySelectorAll(".message, .streaming-cursor")
        .forEach((m) => m.remove());
    }
    if (emptyState) emptyState.classList.add("active");
    if (window.RightPanel) {
      window.RightPanel.updateSessionName("New Chat");
      window.RightPanel.clearTodoList();
      window.RightPanel.updateContextStats(null);
    }
  }
}

/**
 * Session diff info pushed by the backend. Currently we just log it —
 * diff visualization is left to a future right-panel feature.
 */
function handleSessionDiff(properties) {
  if (!properties) return;
  const sid = properties.sessionID || properties.id;
  if (sid && sid !== window.App.currentSession) return;
  // Expose on App for any panel that wants to show it.
  window.App.lastSessionDiff = properties;
  try {
    if (window.Diff && window.Diff.setFromSessionDiff) window.Diff.setFromSessionDiff(properties);
  } catch (e) { console.warn("[Diff] render failed", e); }
}

/**
 * A file was edited on disk by the SyncRo plugin or another process.
 * We don't render chat content for it, but the right panel may want to
 * refresh the file list. For now we just log and let consumers subscribe.
 */
function handleFileEdited(properties) {
  if (!properties) return;
  // Push a custom DOM event so any panel can listen without coupling here.
  document.dispatchEvent(
    new CustomEvent("robo:file-edited", { detail: properties }),
  );
}
