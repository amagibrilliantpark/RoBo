const log = require("./logger");

/** HTTP client for the OpenCode serve API. */
class OpenCodeClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
  }

  /** Make an HTTP request to the OpenCode API with timeout and error handling.
   *  timeoutMs bounds each call — callers with tight loops (health polls)
   *  pass a short budget so a hung server can't multiply 30s per attempt. */
  async request(method, endpoint, body = null, timeoutMs = 30000) {
    const url = `${this.baseUrl}${endpoint}`;
    const controller = new AbortController();
    const budget = (typeof timeoutMs === 'number' && timeoutMs > 0) ? timeoutMs : 30000;
    const timeout = setTimeout(() => controller.abort(), budget);
    const t0 = Date.now();

    try {
      const options = {
        method,
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
      };
      if (body) options.body = JSON.stringify(body);

      log.info("HTTP", `[Perf] ${method} ${endpoint} START`);
      const response = await fetch(url, options);
      log.info(
        "HTTP",
        `[Perf] ${method} ${endpoint} responded ${response.status} in ${Date.now() - t0}ms`,
      );
      if (!response.ok) {
        const text = await response.text();
        let errorMessage = `HTTP ${response.status}`;
        try {
          const errorJson = JSON.parse(text);
          errorMessage = errorJson.message || errorJson.error || text;
        } catch {
          // Strip HTML tags and truncate to avoid leaking server stack
          const stripped = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
          errorMessage = stripped || errorMessage;
        }
        if (response.status === 429) {
          throw new Error(`Rate limit exceeded: ${errorMessage}`);
        } else if (response.status === 402 || response.status === 403) {
          throw new Error(`Usage/quota exceeded: ${errorMessage}`);
        } else if (response.status === 401) {
          throw new Error(`Authentication failed: ${errorMessage}`);
        }
        throw new Error(errorMessage);
      }
      const contentType = response.headers.get("content-type");
      if (contentType && contentType.includes("application/json")) {
        return await response.json();
      }
      return await response.text();
    } catch (err) {
      log.error(
        "HTTP",
        `[Perf] ${method} ${endpoint} FAILED in ${Date.now() - t0}ms:`,
        err.message,
      );
      if (err.name === "AbortError") {
        throw new Error(`Request timeout: ${method} ${endpoint}`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  health() {
    // Short budget: waitForHealth runs this up to 30x serially, so a hung
    // server must fail fast per attempt instead of stacking 30s timeouts.
    return this.request("GET", "/global/health", null, 8000);
  }
  listSessions() {
    return this.request("GET", "/session");
  }
  createSession(title) {
    return this.request("POST", "/session", title ? { title } : {});
  }
  getSession(id) {
    return this.request("GET", `/session/${id}`);
  }
  deleteSession(id) {
    return this.request("DELETE", `/session/${id}`);
  }
  updateSession(id, data) {
    return this.request("PATCH", `/session/${id}`, data);
  }
  getSessionTodo(id) {
    return this.request("GET", `/session/${id}/todo`);
  }
  forkSession(id, messageId) {
    return this.request("POST", `/session/${id}/fork`, {
      messageID: messageId,
    });
  }
  abortSession(id) {
    return this.request("POST", `/session/${id}/abort`);
  }
  revertSession(id, messageId) {
    return this.request("POST", `/session/${id}/revert`, {
      messageID: messageId,
    });
  }
  unrevertSession(id) {
    return this.request("POST", `/session/${id}/unrevert`);
  }
  getSessionMessages(id) {
    return this.request("GET", `/session/${id}/message`);
  }
  getSessionDiff(id, messageID) {
    const query = messageID
      ? `?messageID=${encodeURIComponent(messageID)}`
      : "";
    return this.request("GET", `/session/${id}/diff${query}`);
  }

  sendMessage(sessionId, text, model) {
    const body = {
      parts: [{ type: "text", text }],
      ...(model && {
        model: { providerID: model.provider, modelID: model.model },
      }),
    };
    return this.request("POST", `/session/${sessionId}/message`, body);
  }

  sendMessageAsync(sessionId, text, model, agent) {
    const body = {
      parts: [{ type: "text", text }],
      ...(model && {
        model: { providerID: model.provider, modelID: model.model },
      }),
      ...(model && model.variant && { variant: model.variant }),
      ...(agent && { agent }),
    };
    return this.request("POST", `/session/${sessionId}/prompt_async`, body);
  }

  respondPermission(sessionId, permissionId, response, remember) {
    return this.request(
      "POST",
      `/session/${sessionId}/permissions/${permissionId}`,
      {
        response,
        remember,
      },
    );
  }

  respondQuestion(requestID, answers) {
    return this.request("POST", `/question/${requestID}/reply`, {
      answers: Array.isArray(answers) ? answers : [answers],
    });
  }

  rejectQuestion(requestID) {
    return this.request("POST", `/question/${requestID}/reject`);
  }

  listPendingQuestions() {
    return this.request("GET", "/question");
  }

  getConfig() {
    return this.request("GET", "/config");
  }
  patchConfig(patch) {
    return this.request("PATCH", "/config", patch);
  }
  disposeInstance() {
    return this.request("POST", "/instance/dispose");
  }
  listProviders() {
    return this.request("GET", "/provider");
  }
  getProviderAuth() {
    return this.request("GET", "/provider/auth");
  }
  setAuth(id, credentials) {
    return this.request("PUT", `/auth/${encodeURIComponent(id)}`, credentials);
  }
  oauthAuthorize(providerId, method, inputs) {
    return this.request("POST", `/provider/${encodeURIComponent(providerId)}/oauth/authorize`, {
      method,
      ...(inputs && { inputs }),
    });
  }
  oauthCallback(providerId, method, code) {
    return this.request("POST", `/provider/${encodeURIComponent(providerId)}/oauth/callback`, {
      method,
      ...(code && { code }),
    });
  }
  deleteAuth(id) {
    return this.request("DELETE", `/auth/${encodeURIComponent(id)}`);
  }
  listAgents() {
    return this.request("GET", "/agent");
  }
  listTools() {
    return this.request("GET", "/experimental/tool/ids");
  }
  readFile(filePath) {
    return this.request(
      "GET",
      `/file/content?path=${encodeURIComponent(filePath)}`,
    );
  }
  searchFiles(pattern) {
    return this.request("GET", `/find?pattern=${encodeURIComponent(pattern)}`);
  }
  findFiles(query) {
    return this.request("GET", `/find/file?query=${encodeURIComponent(query)}`);
  }
}

module.exports = { OpenCodeClient };
