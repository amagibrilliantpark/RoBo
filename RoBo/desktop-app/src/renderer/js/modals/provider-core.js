/** Provider modal shared state + helpers. Attached to window.ProviderModal so the
 *  list/connect submodules (loaded as separate scripts) can share them. */
(function () {
  const M = (window.ProviderModal = window.ProviderModal || {});

  M.PM = {
    selectedProvider: null,
    authMethods: {},
    providersList: [],
    connectedProviders: [],
    isConnecting: false,
    customStep: 1,
    customProviderId: "",
    methodType: null,
    methodIndex: -1,
    extraPrompts: [],
    oauthStage: null,
  };

  function el(id) {
    return document.getElementById(id);
  }
  M.el = el;

  /** Provider logos: 2 katman, toplam 324 marka.
   *  Tier-1 Lobe Icons (https://lobehub.com/icons, MIT, 321 AI-markası) +
   *  Tier-2 Simple Icons (CC0: gitlab, digitalocean, databricks).
   *  Generic resolver — OpenCode 75+ provider döndürüyor + kullanıcı custom
   *  ID ekleyebiliyor, o yüzden hardcoded harita yetmez: her ID normalize
   *  edilip slug setlerinde aranır, tutmazsa harf-avatara düşülür. */
  const LOBE_CDN = 'https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@1.94.0/icons';
  M.LOBE_CDN = LOBE_CDN;

  const LOBE_SLUGS = new Set(["ace","adobe","adobefirefly","agentvoice","agnesai","agui","ai2","ai21","ai302","ai360","aihubmix","aimass","aionlabs","airjelly","aistudio","akashchat","alephalpha","alibaba","alibabacloud","amp","anspire","antgroup","anthropic","antigravity","anyscale","apertis","apple","arcee","askverdict","assemblyai","atlascloud","automatic","aws","aya","azure","azureai","baai","baichuan","baidu","baiducloud","bailian","baseten","bedrock","bfl","bilibili","bilibiliindex","bing","bocha","brave","briaai","browserless","burncloud","bytedance","capcut","celestoai","centml","cerebras","chatglm","cherrystudio","civitai","claude","claudecode","cline","clipdrop","cloudflare","codebuddy","codeflicker","codegeex","codex","cogvideo","cogview","cohere","colab","cometapi","comfyui","commanda","copilot","copilotkit","coqui","coze","crewai","crusoe","cursor","cybercut","dalle","dbrx","deepai","deepcogito","deepinfra","deepl","deepmind","deepseek","devin","dify","doc2x","docsearch","dolphin","doubao","dreammachine","elevenlabs","elevenx","essentialai","exa","fal","fastgpt","featherless","figma","firecrawl","fireworks","fishaudio","flora","flowith","flux","friendli","gemini","geminicli","gemma","giteeai","github","githubcopilot","glama","glif","glmv","google","googlecloud","goose","gradio","greptile","grok","groq","hailuo","haiper","happyhorse","hedra","hermesagent","higress","huawei","huaweicloud","huggingface","hunyuan","hyperbolic","ibm","ideogram","iflytekcloud","inception","inference","infermatic","infinigence","inflection","internlm","jimeng","jina","junie","kagi","kilocode","kimi","kiro","kling","kluster","kolors","krea","kwaikat","kwaipilot","lambda","langchain","langfuse","langgraph","langsmith","leptonai","lg","lightricks","liquid","livekit","llamaindex","llava","llmapi","lmstudio","lobehub","longcat","lovable","lovart","luma","magic","make","manus","mastra","mcp","mcpso","menlo","meshy","meta","metaai","metagpt","microsoft","midjourney","minimax","mistral","modelscope","monica","moonshot","morph","moxt","myshell","n8n","nanobanana","nebius","newapi","notebooklm","notion","nousresearch","nova","novelai","novita","nplcloud","nvidia","obsidian","ollama","openai","openchat","openclaw","opencode","openhands","openhuman","openrouter","openwebui","palm","parasail","perplexity","phidata","phind","pi","pika","pixverse","player2","poe","pollinations","poolside","ppio","prunaai","pydanticai","qingyan","qiniu","qoder","qwen","railway","recraft","relace","replicate","replit","reve","roocode","rsshub","runway","rwkv","sambanova","search1api","searchapi","searxng","sensenova","siliconcloud","sillytavern","skywork","slock","smithery","snowflake","sophnet","sora","spark","speedai","stability","statecloud","stepfun","straico","streamlake","submodel","suno","sync","targon","tavily","tencent","tencentcloud","tiangong","tii","together","topazlabs","trae","tripo","turix","udio","unstructured","upstage","v0","vectorizerai","venice","vercel","vertexai","vidu","viggle","vllm","volcengine","voyage","wenxin","windsurf","workersai","worldrouter","xai","xiaomimimo","xinference","xpay","xuanyuan","yandex","yi","youmind","yuanbao","zai","zapier","zeabur","zencoder","zenmux","zeroone","zhipu"]);

  /** OpenCode provider ID -> Lobe slug. Sadece otomatik normalizasyonun
   *  bulamadıkları burada. */
  const PROVIDER_ICON_ALIAS = {
    "google-vertex": "vertexai",
    "google-vertex-anthropic": "vertexai",
    "vertex": "vertexai",
    "amazon-bedrock": "bedrock",
    "togetherai": "together",
    "novitaai": "novita",
    "moonshotai": "moonshot",
    "siliconflow": "siliconcloud",
    "302.ai": "ai302",
    "302ai": "ai302",
    "zhipuai": "zhipu",
    "github": "githubcopilot",
    "openai-compatible": "openai",
  };

  /** Tier-2: Lobe'da olmayan provider-markalar için Simple Icons (CC0).
   *  Sadece CDN'de varlığı doğrulanmış + provider-olabilecek slug'lar
   *  (örn. Lobe'da olmayan gitlab, digitalocean, databricks). */
  const SIMPLE_CDN = 'https://cdn.jsdelivr.net/npm/simple-icons@v16/icons';
  M.SIMPLE_CDN = SIMPLE_CDN;
  const SIMPLE_SLUGS = new Set(["gitlab","digitalocean","databricks"]);
  function resolveSimpleSlug(id) {
    if (!id) return null;
    const lower = String(id).toLowerCase();
    if (SIMPLE_SLUGS.has(lower)) return lower;
    const norm = lower.replace(/[-_.\s]/g, "");
    if (norm !== lower && SIMPLE_SLUGS.has(norm)) return norm;
    return null;
  }
  M.resolveSimpleSlug = resolveSimpleSlug;

  /** Bu session'da 404 veren logo URL'leri — her render'da tekrar deneme. */
  const _icon404 = new Set();

  function resolveLobeSlug(id) {
    if (!id) return null;
    const lower = String(id).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(PROVIDER_ICON_ALIAS, lower)) return PROVIDER_ICON_ALIAS[lower];
    if (LOBE_SLUGS.has(lower)) return lower;
    const norm = lower.replace(/[-_.\s]/g, "");
    if (norm !== lower && LOBE_SLUGS.has(norm)) return norm;
    const tokens = lower.split(/[-_.\s]+/);
    for (const t of tokens) {
      if (t && LOBE_SLUGS.has(t)) return t;
    }
    return null;
  }
  M.resolveLobeSlug = resolveLobeSlug;

  /** Map provider IDs to display names & colors for avatars. */
  const PROVIDER_META = {
    openai: { name: "OpenAI", color: "#19c37d" },
    anthropic: { name: "Anthropic", color: "#d97757" },
    openrouter: { name: "OpenRouter", color: "#ff6b35" },
    opencode: { name: "OpenCode Zen", color: "#6366f1" },
    google: { name: "Google Gemini", color: "#4285f4" },
    groq: { name: "Groq", color: "#f97316" },
    deepseek: { name: "DeepSeek", color: "#4f6cf7" },
    ollama: { name: "Ollama", color: "#7c3aed" },
    github: { name: "GitHub Copilot", color: "#24292e" },
    gitlab: { name: "GitLab Duo", color: "#fc6d26" },
    fireworks: { name: "Fireworks AI", color: "#ff4400" },
    together: { name: "Together AI", color: "#b02df7" },
    cerebras: { name: "Cerebras", color: "#1e3a5f" },
    mistral: { name: "Mistral", color: "#ff6b6b" },
    cohere: { name: "Cohere", color: "#39594d" },
    bedrock: { name: "Amazon Bedrock", color: "#ff9900" },
    vertex: { name: "Google Vertex", color: "#4285f4" },
    azure: { name: "Azure OpenAI", color: "#0078d4" },
    perplexity: { name: "Perplexity", color: "#1b3a5c" },
    xai: { name: "xAI", color: "#1a1a2e" },
    huggingface: { name: "Hugging Face", color: "#ffd21e" },
    deepinfra: { name: "Deep Infra", color: "#0d1117" },
    moonshot: { name: "Moonshot AI", color: "#2b4f8c" },
    minimax: { name: "MiniMax", color: "#3b82f6" },
    nebius: { name: "Nebius", color: "#0066ff" },
    digitalocean: { name: "DigitalOcean", color: "#0080ff" },
  };
  M.PROVIDER_META = PROVIDER_META;

  function getProviderMeta(id) {
    if (PROVIDER_META[id]) return PROVIDER_META[id];
    return { name: id.charAt(0).toUpperCase() + id.slice(1), color: "#666" };
  }
  M.getProviderMeta = getProviderMeta;

  /** Display meta for a server provider object (or plain id string).
   *  Known ids use curated names; unknown (custom) ids use the server's
   *  display name when present so internal suffixes like "-custom" never
   *  leak into the UI. */
  function displayMeta(p) {
    const obj = (p && typeof p === 'object') ? p : null;
    const id = obj ? obj.id : p;
    const m = getProviderMeta(id);
    if (obj && obj.name && !PROVIDER_META[id]) return { name: obj.name, color: m.color };
    return m;
  }
  M.displayMeta = displayMeta;

  /** Well-known ids: never merge into, never auto-touch. */
  const WELL_KNOWN_IDS = new Set(
    Object.keys(PROVIDER_META).concat([
      'amazon-bedrock', 'github-copilot', 'google-vertex',
      'google-vertex-anthropic', 'togetherai', 'openai-compatible',
    ]),
  );
  M.WELL_KNOWN_IDS = WELL_KNOWN_IDS;

  /** Canonical endpoint identity (mirrors main). Same endpoint + same type
   *  added twice must merge, not duplicate. */
  function canonicalEndpoint(npm, baseURL) {
    try {
      const u = new URL(String(baseURL));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      const host = u.hostname.toLowerCase();
      let port = u.port;
      if ((u.protocol === 'https:' && port === '443') || (u.protocol === 'http:' && port === '80')) port = '';
      const p = u.pathname.replace(/\/+$/, '');
      const type = String(npm || '@ai-sdk/openai-compatible').toLowerCase();
      return type + '|' + u.protocol + '//' + host + (port ? ':' + port : '') + (p || '');
    } catch {
      return null;
    }
  }
  M.canonicalEndpoint = canonicalEndpoint;

  /** Find a custom (non-built-in) provider entry with the same endpoint. */
  function findEndpointMatch(providerMap, npm, baseURL) {
    const key = canonicalEndpoint(npm, baseURL);
    if (!key || !providerMap || typeof providerMap !== 'object') return null;
    const ids = Object.keys(providerMap);
    for (let i = 0; i < ids.length; i++) {
      const pid = ids[i];
      if (WELL_KNOWN_IDS.has(String(pid).toLowerCase())) continue;
      const pent = providerMap[pid];
      if (!pent || typeof pent !== 'object') continue;
      const ep = canonicalEndpoint(pent.npm, pent.options && pent.options.baseURL);
      if (ep === key) return pid;
    }
    return null;
  }
  M.findEndpointMatch = findEndpointMatch;

  /** Logo URL'si: önce Lobe (AI-markalar, 321), sonra Simple Icons
   *  (genel markalar). İkisi de yoksa/patlamışsa null → harf-avatar. */
  function getProviderIconUrl(id) {
    const slug = resolveLobeSlug(id);
    if (slug) {
      const u = LOBE_CDN + '/' + slug + '.svg';
      if (!_icon404.has(u)) return u;
    }
    const si = resolveSimpleSlug(id);
    if (si) {
      const u = SIMPLE_CDN + '/' + si + '.svg';
      if (!_icon404.has(u)) return u;
    }
    return null;
  }
  M.getProviderIconUrl = getProviderIconUrl;

  /** Build a logo element: Lobe SVG via CDN, letter avatar on error/offline.
   *  `cls` = existing logo class (model-item-logo, selector-logo, ...). */
  function createProviderLogo(id, meta, cls) {
    const span = document.createElement('span');
    span.className = cls;
    const m = meta || getProviderMeta(id);
    const name = (m && m.name) || id || '?';
    const initial = String(name).charAt(0).toUpperCase();
    const url = getProviderIconUrl(id);
    if (!url) {
      span.style.background = (m && m.color) || '#666';
      span.textContent = initial;
      return span;
    }
    span.classList.add('has-icon');
    const img = document.createElement('img');
    img.src = url;
    img.alt = name;
    img.draggable = false;
    img.addEventListener('error', function () {
      try { if (img.src) _icon404.add(img.src); } catch {}
      span.classList.remove('has-icon');
      span.style.background = (m && m.color) || '#666';
      span.textContent = initial;
    }, { once: true });
    span.appendChild(img);
    return span;
  }
  M.createProviderLogo = createProviderLogo;

  /** A provider is "custom" (user-added) when OpenCode doesn't ship a built-in
   *  auth method for it — i.e. it isn't in the auth-methods list. Built-in
   *  defaults stay in that list, so they can be disconnected but not deleted. */
  function isCustomProvider(id) {
    return !M.PM.authMethods || !M.PM.authMethods[id];
  }
  M.isCustomProvider = isCustomProvider;

  /** Custom/extra provider ids the user added (not in the built-in auth-methods
   *  list). Persisted so they keep showing in the modal after reopening it. */
  function getExtraProviderIds() {
    try {
      const raw = localStorage.getItem('robo_extra_providers');
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }
  function addExtraProvider(id) {
    if (!id || id === '__custom__') return;
    const list = getExtraProviderIds();
    if (!list.includes(id)) {
      list.push(id);
      localStorage.setItem('robo_extra_providers', JSON.stringify(list));
    }
  }
  function removeExtraProvider(id) {
    const list = getExtraProviderIds().filter((x) => x !== id);
    localStorage.setItem('robo_extra_providers', JSON.stringify(list));
  }
  M.getExtraProviderIds = getExtraProviderIds;
  M.addExtraProvider = addExtraProvider;
  M.removeExtraProvider = removeExtraProvider;
})();
