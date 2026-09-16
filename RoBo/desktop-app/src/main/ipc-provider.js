const { ipcMain } = require("electron");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const log = require("./logger");

/** Serialize opencode.json edits (read-modify-write). */
let _providerFileChain = Promise.resolve();
function _queueProviderFileEdit(fn) {
  const run = _providerFileChain.then(fn, fn);
  _providerFileChain = run.catch(() => {});
  return run;
}

/** Canonical endpoint identity: type + normalized baseURL. Same endpoint
 *  added twice (other name, other model subset) must merge, not duplicate. */
function _canonicalEndpoint(npm, baseURL) {
  try {
    const u = new URL(String(baseURL));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    let port = u.port;
    if ((u.protocol === 'https:' && port === '443') || (u.protocol === 'http:' && port === '80')) port = '';
    const p = u.pathname.replace(/\/+$/, '');
    const type = String(npm || '@ai-sdk/openai-compatible').toLowerCase();
    return type + '|' + u.protocol + '//' + host + (port ? ':' + port : '') + (p || '');
  } catch { return null; }
}

/** Built-in/well-known ids: never merge into, never auto-touch. */
const _WELL_KNOWN_IDS = new Set([
  'opencode', 'openai', 'anthropic', 'google', 'groq', 'deepseek', 'ollama',
  'github', 'gitlab', 'fireworks', 'together', 'cerebras', 'mistral', 'cohere',
  'bedrock', 'vertex', 'azure', 'perplexity', 'xai', 'huggingface', 'deepinfra',
  'moonshot', 'minimax', 'nebius', 'digitalocean', 'openrouter',
  'amazon-bedrock', 'github-copilot', 'google-vertex', 'google-vertex-anthropic',
  'togetherai', 'openai-compatible',
]);

function _projectConfigFile(project) {
  return path.join(project.path, "opencode.json");
}

async function _readProjectConfig(project) {
  const raw = (await fs.readFile(_projectConfigFile(project), "utf8")).replace(/^\uFEFF/, "");
  const json = JSON.parse(raw);
  if (!json.provider || typeof json.provider !== "object" || Array.isArray(json.provider)) json.provider = {};
  return json;
}

/** Stored API key for a provider id (Windows-only RoBo: server data dir). */
async function _storedAuthKey(providerId) {
  try {
    const file = path.join(os.homedir(), ".local", "share", "opencode", "auth.json");
    const raw = (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    const rec = data && data[providerId];
    if (rec && rec.type === 'api' && typeof rec.key === 'string') return rec.key;
  } catch {}
  return null;
}

async function _probeModels(baseURL, apiKey) {
  let url;
  try {
    url = new URL(String(baseURL).replace(/\/+$/, '') + '/models');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
  } catch { throw new Error('Invalid baseURL: ' + baseURL); }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const headers = {};
    if (apiKey) {
      headers['Authorization'] = 'Bearer ' + apiKey;
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    }
    const res = await fetch(url.toString(), { headers, signal: controller.signal });
    if (!res.ok) throw new Error('Models request failed: HTTP ' + res.status);
    const json = await res.json();
    const data = Array.isArray(json) ? json : json.data;
    if (!Array.isArray(data) || !data.length) throw new Error('No models returned by endpoint');
    const ids = [];
    for (const m of data) {
      const mid = typeof m === 'string' ? m : m && (m.id || m.name);
      if (typeof mid === 'string' && mid && !ids.includes(mid)) ids.push(mid);
      if (ids.length >= 200) break;
    }
    if (!ids.length) throw new Error('No models returned by endpoint');
    log.info('OPENCODE', 'Fetched ' + ids.length + ' models from ' + url.host);
    return ids;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('Models request timed out (15s): ' + baseURL);
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

/** Validate a provider entry the same way config:set did. */
function _validateProviderEntry(pid, pval) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(pid)) throw new Error('Invalid provider id: ' + pid);
  if (pval === null) return; // deletion
  if (typeof pval !== 'object' || Array.isArray(pval)) throw new Error('Invalid provider value for ' + pid);
  if (pval.npm !== undefined && (typeof pval.npm !== 'string' || !pval.npm.startsWith('@ai-sdk/'))) throw new Error('Invalid npm for ' + pid);
  if (pval.options !== undefined) {
    if (typeof pval.options !== 'object' || Array.isArray(pval.options)) throw new Error('Invalid options for ' + pid);
    if (pval.options.baseURL !== undefined) {
      try {
        const u = new URL(pval.options.baseURL);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
      } catch { throw new Error('Invalid baseURL for ' + pid); }
    }
  }
}

/** Register config, provider, agent, and tools IPC handlers. */
function registerProviderHandlers(instanceManager, sessionManager, project) {
  ipcMain.handle("config:get", async () => {
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    return await client.getConfig();
  });

  ipcMain.handle("config:set", async (event, patch) => {
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    // NOTE: PATCH /config only touches the in-memory instance and writes a
    // <project>/config.json that the server never loads on bootstrap — it
    // must NOT be used for provider add/remove (see config:save-provider).
    // I1: allowlist — only provider.* keys, validate npm and baseURL
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid config patch');
    const allowedTop = new Set(['provider']);
    for (const k of Object.keys(patch)) {
      if (!allowedTop.has(k)) throw new Error('Config patch top-level key not allowed: ' + k);
    }
    if (patch.disabled_providers !== undefined) {
      throw new Error('disabled_providers is not supported via PATCH; use config:save-provider');
    }
    if (patch.provider !== undefined) {
      if (patch.provider === null || typeof patch.provider !== 'object' || Array.isArray(patch.provider)) throw new Error('Invalid provider patch');
      for (const [pid, pval] of Object.entries(patch.provider)) {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(pid)) throw new Error('Invalid provider id: ' + pid);
        if (pval === null) continue; // deletion
        if (typeof pval !== 'object' || Array.isArray(pval)) throw new Error('Invalid provider value for ' + pid);
        if (pval.npm !== undefined && (typeof pval.npm !== 'string' || !pval.npm.startsWith('@ai-sdk/'))) throw new Error('Invalid npm for ' + pid);
        if (pval.options !== undefined) {
          if (typeof pval.options !== 'object' || Array.isArray(pval.options)) throw new Error('Invalid options for ' + pid);
          if (pval.options.baseURL !== undefined) {
            try {
              const u = new URL(pval.options.baseURL);
              if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
            } catch { throw new Error('Invalid baseURL for ' + pid); }
          }
        }
      }
    }
    return await client.patchConfig(patch);
  });

  ipcMain.handle("config:save-provider", async (event, providerId, entry) => {
    // Custom providers must be written to <project>/opencode.json directly:
    // PATCH /config only affects the live instance (and a config.json file
    // the server never reloads), so PATCH-added providers stay invisible.
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    _validateProviderEntry(providerId, entry === undefined ? null : entry);
    await _queueProviderFileEdit(async () => {
      const json = await _readProjectConfig(project);
      if (entry === null || entry === undefined) delete json.provider[providerId];
      else json.provider[providerId] = entry;
      await fs.writeFile(_projectConfigFile(project), JSON.stringify(json, null, 2) + "\n", "utf8");
      // Dispose INSIDE the chain: strict write→dispose ordering, disposes can
      // never run in parallel and kill each other's fresh instance.
      log.info("OPENCODE", "Saved provider '" + providerId + "' to opencode.json, disposing instance");
      try {
        await client.disposeInstance();
      } catch (e) {
        log.warn("OPENCODE", "Instance dispose after provider save failed: " + (e && e.message ? e.message : e));
      }
    });
    return true;
  });

  ipcMain.handle("config:save-providers", async (event, entries) => {
    // Batch variant: one file write + one dispose for background sync runs.
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Invalid entries');
    for (const [pid, pval] of Object.entries(entries)) _validateProviderEntry(pid, pval === undefined ? null : pval);
    const ids = Object.keys(entries);
    if (!ids.length) return true;
    await _queueProviderFileEdit(async () => {
      const json = await _readProjectConfig(project);
      for (const [pid, pval] of Object.entries(entries)) {
        if (pval === null || pval === undefined) delete json.provider[pid];
        else json.provider[pid] = pval;
      }
      await fs.writeFile(_projectConfigFile(project), JSON.stringify(json, null, 2) + "\n", "utf8");
      log.info("OPENCODE", "Saved " + ids.length + " providers to opencode.json, disposing instance");
      try {
        await client.disposeInstance();
      } catch (e) {
        log.warn("OPENCODE", "Instance dispose after provider batch save failed: " + (e && e.message ? e.message : e));
      }
    });
    return true;
  });

  ipcMain.handle("provider:merge-dupes", async () => {
    // Auto-hygiene (startup): same-endpoint custom entries merged into one.
    // Only merges groups whose stored keys are all equal-or-missing (never
    // drop a possibly-different credential silently). Returns a report.
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    const report = { merged: [], skipped: [] };
    const writes = {};
    const authDeletes = [];
    await _queueProviderFileEdit(async () => {
      const json = await _readProjectConfig(project);
      const groups = {};
      for (const [pid, pent] of Object.entries(json.provider || {})) {
        if (_WELL_KNOWN_IDS.has(String(pid).toLowerCase())) continue;
        const ep = pent && _canonicalEndpoint(pent.npm, pent.options && pent.options.baseURL);
        if (!ep) continue;
        (groups[ep] = groups[ep] || []).push(pid);
      }
      for (const [ep, ids] of Object.entries(groups)) {
        if (ids.length < 2) continue;
        const keys = {};
        for (const pid of ids) keys[pid] = await _storedAuthKey(pid);
        const present = ids.map((pid) => keys[pid]).filter(Boolean);
        if (new Set(present).size > 1) { report.skipped.push({ endpoint: ep, ids }); continue; }
        const primary = ids.slice().sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0];
        const mergedModels = {};
        for (const pid of ids) Object.assign(mergedModels, (json.provider[pid] && json.provider[pid].models) || {});
        const prim = json.provider[primary];
        writes[primary] = Object.assign({}, prim, { models: mergedModels });
        for (const pid of ids) {
          if (pid === primary) continue;
          writes[pid] = null;
          if (keys[pid]) authDeletes.push(pid);
        }
        report.merged.push({ into: primary, from: ids.filter((x) => x !== primary), models: Object.keys(mergedModels).length });
      }
      if (!Object.keys(writes).length) return;
      for (const [pid, pval] of Object.entries(writes)) {
        if (pval === null) delete json.provider[pid];
        else json.provider[pid] = pval;
      }
      await fs.writeFile(_projectConfigFile(project), JSON.stringify(json, null, 2) + "\n", "utf8");
    });
    for (const pid of authDeletes) {
      try { await client.deleteAuth(pid); } catch (e) {
        log.warn("OPENCODE", "merge-dupes auth delete failed for " + pid + ": " + (e && e.message ? e.message : e));
      }
    }
    if (Object.keys(writes).length) {
      log.info("OPENCODE", "merge-dupes: " + JSON.stringify(report.merged));
      try { await client.disposeInstance(); } catch {}
    }
    return report;
  });

  ipcMain.handle("provider:list", async () => {
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    return await client.listProviders();
  });

  ipcMain.handle("provider:auth-methods", async () => {
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    return await client.getProviderAuth();
  });

  ipcMain.handle("provider:connect", async (event, providerId, credentials) => {
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    // OpenCode Auth.Info shape is {type:'api', key} — normalize legacy {apiKey}
    // (server 400s "Expected Auth" otherwise, provider can never be added).
    let creds = credentials;
    if (creds && typeof creds === 'object' && !Array.isArray(creds) && creds.type === undefined && typeof creds.apiKey === 'string') {
      creds = { type: 'api', key: creds.apiKey };
    }
    return await client.setAuth(providerId, creds);
  });

  ipcMain.handle(
    "provider:oauth-authorize",
    async (event, providerId, method, inputs) => {
      const client = instanceManager.getClient(project.id);
      if (!client) throw new Error("Instance not running");
      return await client.oauthAuthorize(providerId, method, inputs);
    },
  );

  ipcMain.handle(
    "provider:oauth-callback",
    async (event, providerId, method, code) => {
      const client = instanceManager.getClient(project.id);
      if (!client) throw new Error("Instance not running");
      return await client.oauthCallback(providerId, method, code);
    },
  );

  ipcMain.handle("provider:delete", async (event, providerId) => {
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    return await client.deleteAuth(providerId);
  });

  ipcMain.handle("provider:fetch-models", async (event, baseURL, apiKey, providerId) => {
    // Probe an OpenAI-compatible /models endpoint so custom providers are
    // added WITH a models map (model-less providers are invisible in UI).
    // Key precedence: explicit arg, else stored auth for providerId, else none.
    if (typeof baseURL !== 'string' || !baseURL) throw new Error('baseURL required');
    let key = (typeof apiKey === 'string' && apiKey) ? apiKey : null;
    if (!key && typeof providerId === 'string' && providerId) key = await _storedAuthKey(providerId);
    return await _probeModels(baseURL, key);
  });

  ipcMain.handle("agent:list", async () => {
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    return await client.listAgents();
  });

  ipcMain.handle("tools:list", async () => {
    const client = instanceManager.getClient(project.id);
    if (!client) throw new Error("Instance not running");
    return await client.listTools();
  });
}

module.exports = { registerProviderHandlers };
