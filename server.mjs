import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VERSION = "0.1.0";
const PORT = Number(process.env.MAGPIE_KEEPALIVE_PORT) || 3495;
const MAGPIE_DIR =
  process.env.MAGPIE_KEEPALIVE_DIR && isAbsolute(process.env.MAGPIE_KEEPALIVE_DIR)
    ? process.env.MAGPIE_KEEPALIVE_DIR
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");

const DATA_DIR = join(MAGPIE_DIR, "keepalive");
const STATE_FILE = join(DATA_DIR, "state.json");
const UI_FILE = join(__dirname, "public", "ui.html");
const MAX_HISTORY = 60;
const FAIL_COOLDOWN_MS = 3 * 3600_000;

const DEFAULT_CONFIG = {
  enabled: false,
  scheduleHour: 9,
  intervalDays: 1,
  jitterMinutes: 20,
  prompt: "直接说出你的模型名，不要思考也不要解释。",
  maxTokens: 256,
  timeoutSec: 25,
  notifyOnFail: true,
  gatewayOverride: "",
  gatewayKey: "",
  targets: {},
};

const runningSet = new Set();
let state = loadState();

function ensureDataDir() {
  mkdirSync(DATA_DIR, { recursive: true });
}

function loadState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    return {
      config: {
        ...DEFAULT_CONFIG,
        ...(raw?.config || {}),
        targets: { ...(raw?.config?.targets || {}) },
      },
      records: { ...(raw?.records || {}) },
      history: Array.isArray(raw?.history) ? raw.history.slice(0, MAX_HISTORY) : [],
    };
  } catch {
    return {
      config: { ...DEFAULT_CONFIG, targets: {} },
      records: {},
      history: [],
    };
  }
}

function saveState() {
  ensureDataDir();
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  renameSync(tmp, STATE_FILE);
}

function readGatewayOrigin() {
  const override = String(state.config.gatewayOverride || "").trim().replace(/\/+$/, "");
  if (override) return override;
  try {
    const gw = JSON.parse(readFileSync(join(MAGPIE_DIR, "gateway.json"), "utf8"));
    if (gw?.addr) {
      const addr = String(gw.addr).replace(/^(0\.0\.0\.0|\[::\]):/, "127.0.0.1:");
      return addr.startsWith("http") ? addr.replace(/\/+$/, "") : `http://${addr}`;
    }
  } catch {
    // fallback
  }
  return "http://127.0.0.1:3425";
}

function readProviders() {
  try {
    const raw = JSON.parse(readFileSync(join(MAGPIE_DIR, "providers.json"), "utf8"));
    const list = Array.isArray(raw?.providers) ? raw.providers : [];
    const order = Array.isArray(raw?.order) ? raw.order : [];
    const orderMap = new Map(order.map((id, idx) => [id, idx]));

    const providers = list.map((p) => {
      const seen = new Set();
      const models = [];
      if (!p.noModels && Array.isArray(p.models)) {
        for (const m of p.models) {
          if (typeof m === "string" && m.trim() && !seen.has(m)) {
            seen.add(m);
            models.push(m);
          }
        }
      }
      const idStr = String(p.id || "");
      let hostLabel = "";
      let hostOnly = "";
      if (p.chat) {
        try {
          const u = new URL(p.chat);
          hostLabel = u.host;
          hostOnly = u.hostname.toLowerCase();
        } catch {
          hostLabel = String(p.chat);
        }
      }
      let sourceType = "official";
      let sourceLabel = "官方 API";
      if (idStr.startsWith("aah-")) {
        sourceType = "manual";
        sourceLabel = "手动添加";
      } else if (hostOnly === "localhost" || hostOnly === "127.0.0.1" || hostOnly === "::1") {
        sourceType = "local";
        sourceLabel = "本地模型";
      } else if (!p.chat && !p.key) {
        sourceType = "plugin";
        sourceLabel = "插件登录";
      }
      return {
        id: idStr,
        displayName: String(p.name || "").trim() || idStr,
        off: Boolean(p.off),
        noModels: Boolean(p.noModels),
        sourceType,
        sourceLabel,
        hostLabel,
        models,
        selectedCount: models.length,
      };
    });

    providers.sort((a, b) => {
      const ia = orderMap.has(a.id) ? orderMap.get(a.id) : 99999;
      const ib = orderMap.has(b.id) ? orderMap.get(b.id) : 99999;
      if (ia !== ib) return ia - ib;
      return a.displayName.localeCompare(b.displayName);
    });
    return providers;
  } catch (err) {
    console.error("[keepalive] failed to read providers.json:", err?.message || err);
    return [];
  }
}

function getBeijingParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    dateKey: `${map.year}-${map.month}-${map.day}`,
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
  };
}

function deterministicJitter(dateKey, providerId, maxMinutes) {
  if (!maxMinutes || maxMinutes <= 0) return 0;
  let hash = 2166136261;
  const s = `${dateKey}:${providerId}`;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % (maxMinutes + 1);
}

function extractReply(json) {
  const choice = json?.choices?.[0];
  const msg = choice?.message;
  const content = msg?.content;
  if (typeof content === "string" && content.trim()) return content.trim().slice(0, 140);
  if (Array.isArray(content)) {
    const joined = content
      .map((c) => (typeof c?.text === "string" ? c.text : ""))
      .join("")
      .trim();
    if (joined) return joined.slice(0, 140);
  }
  const reasoning = msg?.reasoning_content || msg?.reasoning;
  if (typeof reasoning === "string" && reasoning.trim()) {
    return "仅思考未出正文";
  }
  return "";
}

function extractError(status, text) {
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof msg === "string" && msg.trim()) {
      return `HTTP ${status}: ${msg.trim().slice(0, 220)}`;
    }
  } catch {
    // plain text
  }
  const clean = String(text || "").replace(/\s+/g, " ").trim().slice(0, 220);
  return clean ? `HTTP ${status}: ${clean}` : `HTTP ${status}`;
}

function isModelNotFoundError(status, errorText) {
  if (status === 404) return true;
  return /model.{0,24}(not found|does not exist|not exist|unavailable|not supported)|no such model|invalid model|unknown model|模型不存在|不支持该?模型|无可用渠道/i.test(
    String(errorText || "")
  );
}

function sendSystemNotification(title, message) {
  const safeTitle = String(title || "Magpie 供应商保活").replace(/['"`\r\n]/g, " ").slice(0, 80);
  const safeMsg = String(message || "").replace(/['"`\r\n]/g, " ").slice(0, 200);
  if (process.platform === "win32") {
    const ps = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
      "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
      `$t = [System.Security.SecurityElement]::Escape('${safeTitle}')`,
      `$m = [System.Security.SecurityElement]::Escape('${safeMsg}')`,
      "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
      "$xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>$t</text><text id='2'>$m</text></binding></visual></toast>\")",
      "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
      "$aumid = if (Test-Path 'HKCU:\\Software\\Classes\\AppUserModelId\\magpie') { 'magpie' } else { '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe' }",
      "$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid)",
      "$notifier.Show($toast)",
    ].join("; ");
    execFile(ps, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 8000 }, () => {});
  } else if (process.platform === "darwin") {
    execFile("osascript", ["-e", `display notification "${safeMsg}" with title "${safeTitle}"`], { timeout: 5000 }, () => {});
  } else {
    execFile("notify-send", [safeTitle, safeMsg], { timeout: 5000 }, () => {});
  }
}

async function sendChatOnce(url, headers, fullModel, prompt, maxTokens, timeoutMs) {
  let ok = false;
  let status = 0;
  let error = "";
  let replyPreview = "";
  let responseModel = "";
  let systemFingerprint = "";
  let tokens = null;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: fullModel,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = res.status;
    const text = await res.text();
    if (!res.ok) {
      error = extractError(res.status, text);
    } else {
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // non-json 200
      }
      if (json?.error) {
        error = extractError(res.status, text);
      } else {
        ok = true;
        replyPreview = extractReply(json);
        if (typeof json?.model === "string") responseModel = json.model.trim();
        if (typeof json?.system_fingerprint === "string") systemFingerprint = json.system_fingerprint.trim();
        if (json?.usage && typeof json.usage.total_tokens === "number") {
          tokens = json.usage.total_tokens;
        }
      }
    }
  } catch (err) {
    error = err?.name === "TimeoutError" ? `请求超时 (${timeoutMs / 1000}s)` : String(err?.message || err).slice(0, 220);
  }
  return { ok, status, error, replyPreview, responseModel, systemFingerprint, tokens };
}

async function pingProvider(providerId, modelOverride, trigger = "manual") {
  if (!providerId) throw new Error("providerId is required");
  if (runningSet.has(providerId)) {
    return { skipped: true, reason: "already running", providerId };
  }

  const providers = readProviders();
  const provider = providers.find((p) => p.id === providerId);
  const target = state.config.targets[providerId] || {};
  const allowed = provider?.models || [];
  const candidate = String(modelOverride || target.model || "").trim();
  const primaryModel = candidate && (!allowed.length || allowed.includes(candidate)) ? candidate : allowed[0] || "";
  if (!primaryModel) {
    throw new Error(`供应商 ${providerId} 未在 Magpie 中勾选任何模型`);
  }

  runningSet.add(providerId);
  const startedAt = Date.now();
  const gatewayOrigin = readGatewayOrigin();
  const url = `${gatewayOrigin}/v1/chat/completions`;
  const timeoutMs = Math.max(5, Math.min(120, Number(state.config.timeoutSec) || 25)) * 1000;
  const prompt = state.config.prompt || DEFAULT_CONFIG.prompt;
  const maxTokens = Math.max(1, Math.min(1024, Number(state.config.maxTokens) || DEFAULT_CONFIG.maxTokens));

  const headers = { "Content-Type": "application/json" };
  if (state.config.gatewayKey) {
    headers.Authorization = `Bearer ${state.config.gatewayKey}`;
  }

  let usedModel = primaryModel;
  let fallbackFrom = "";
  let attempt;
  try {
    const fullPrimary = primaryModel.includes("/") ? primaryModel : `${providerId}/${primaryModel}`;
    attempt = await sendChatOnce(url, headers, fullPrimary, prompt, maxTokens, timeoutMs);

    if (!attempt.ok && isModelNotFoundError(attempt.status, attempt.error)) {
      const fallbackModel = allowed.find((m) => m !== primaryModel);
      if (fallbackModel) {
        const fullFallback = fallbackModel.includes("/") ? fallbackModel : `${providerId}/${fallbackModel}`;
        const second = await sendChatOnce(url, headers, fullFallback, prompt, maxTokens, timeoutMs);
        if (second.ok) {
          attempt = second;
          fallbackFrom = primaryModel;
          usedModel = fallbackModel;
        }
      }
    }
  } finally {
    runningSet.delete(providerId);
  }

  const { ok, status, error, replyPreview, responseModel, systemFingerprint, tokens } = attempt;
  const finishedAt = Date.now();
  const latencyMs = finishedAt - startedAt;
  const prev = state.records[providerId] || {};
  const failStreak = ok ? 0 : (Number(prev.failStreak) || 0) + 1;
  const record = {
    providerId,
    displayName: provider?.displayName || providerId,
    model: usedModel,
    fallbackFrom,
    responseModel,
    systemFingerprint,
    ok,
    status,
    latencyMs,
    tokens,
    replyPreview,
    error,
    failStreak,
    trigger,
    lastRunAt: new Date(finishedAt).toISOString(),
    lastOkAt: ok ? new Date(finishedAt).toISOString() : prev.lastOkAt || null,
  };

  state.records[providerId] = record;
  state.history.unshift({
    at: record.lastRunAt,
    providerId,
    displayName: record.displayName,
    model: usedModel,
    fallbackFrom,
    responseModel,
    systemFingerprint,
    ok,
    status,
    latencyMs,
    tokens,
    replyPreview,
    trigger,
    error,
  });
  if (state.history.length > MAX_HISTORY) {
    state.history = state.history.slice(0, MAX_HISTORY);
  }
  saveState();

  if (!ok && trigger === "schedule" && state.config.notifyOnFail) {
    sendSystemNotification(
      `Magpie 保活失败: ${record.displayName}`,
      `${usedModel} · ${error || "请求失败"} (连续 ${failStreak} 次)`
    );
  }
  return record;
}

async function pingBatch(providerIds, trigger = "manual") {
  const results = [];
  for (let i = 0; i < providerIds.length; i++) {
    const id = providerIds[i];
    try {
      const r = await pingProvider(id, undefined, trigger);
      results.push(r);
    } catch (err) {
      results.push({ providerId: id, ok: false, error: String(err?.message || err) });
    }
    if (i < providerIds.length - 1) {
      const gap = 1500 + Math.floor(Math.random() * 2000);
      await delay(gap);
    }
  }
  return results;
}

let schedulerBusy = false;
async function schedulerTick() {
  if (schedulerBusy || !state.config.enabled) return;
  schedulerBusy = true;
  try {
    const bjt = getBeijingParts();
    const now = Date.now();
    const providers = readProviders();
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const dueIds = [];

    for (const [providerId, target] of Object.entries(state.config.targets || {})) {
      if (!target?.enabled) continue;
      const p = providerMap.get(providerId);
      if (!p || p.off) continue;

      const candidate = String(target.model || "").trim();
      const model = (candidate && p.models.includes(candidate)) ? candidate : (p.models[0] || "");
      if (!model) continue;

      const jitter = deterministicJitter(bjt.dateKey, providerId, Number(state.config.jitterMinutes) || 0);
      const scheduledMinuteOfDay = (Number(state.config.scheduleHour) || 9) * 60 + jitter;
      const currentMinuteOfDay = bjt.hour * 60 + bjt.minute;
      if (currentMinuteOfDay < scheduledMinuteOfDay) continue;

      const rec = state.records[providerId];
      const intervalDays = Math.max(1, Number(target.intervalDays || state.config.intervalDays) || 1);
      const intervalMs = intervalDays * 86400_000 - 3600_000;

      if (rec?.lastOkAt && now - Date.parse(rec.lastOkAt) < intervalMs) continue;
      if (rec?.lastRunAt && !rec.ok && now - Date.parse(rec.lastRunAt) < FAIL_COOLDOWN_MS) continue;

      dueIds.push(providerId);
    }

    if (dueIds.length > 0) {
      await pingBatch(dueIds, "schedule");
    }
  } catch (err) {
    console.error("[keepalive] scheduler error:", err?.message || err);
  } finally {
    schedulerBusy = false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Magpie-Keepalive",
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function computeNextRuns(providers) {
  const map = {};
  const bjt = getBeijingParts();
  const now = Date.now();
  const baseHour = Number(state.config.scheduleHour) || 9;
  const maxJitter = Number(state.config.jitterMinutes) || 0;
  const globalInterval = Math.max(1, Number(state.config.intervalDays) || 1);

  for (const p of providers) {
    const t = state.config.targets?.[p.id];
    if (!t?.enabled || p.off || !p.models.length) continue;
    if (!state.config.enabled) {
      map[p.id] = "总定时未开启";
      continue;
    }
    const intervalDays = Math.max(1, Number(t.intervalDays) || globalInterval);
    const rec = state.records?.[p.id];
    const intervalMs = intervalDays * 86400_000 - 3600_000;

    let targetDate;
    if (rec?.lastOkAt && now - Date.parse(rec.lastOkAt) < intervalMs) {
      targetDate = new Date(Date.parse(rec.lastOkAt) + intervalDays * 86400_000);
    } else {
      targetDate = new Date(now);
    }

    const targetBjt = getBeijingParts(targetDate);
    const jitter = deterministicJitter(targetBjt.dateKey, p.id, maxJitter);
    const totalMin = baseHour * 60 + jitter;
    const hh = String(Math.floor(totalMin / 60) % 24).padStart(2, "0");
    const mm = String(totalMin % 60).padStart(2, "0");

    if (targetBjt.dateKey === bjt.dateKey) {
      const nowMin = bjt.hour * 60 + bjt.minute;
      if (nowMin >= totalMin) {
        map[p.id] = rec?.lastRunAt && !rec.ok && now - Date.parse(rec.lastRunAt) < FAIL_COOLDOWN_MS ? "冷却重试中" : "即将执行";
      } else {
        map[p.id] = `今日 ${hh}:${mm}`;
      }
    } else {
      const tomorrowBjt = getBeijingParts(new Date(now + 86400_000));
      if (targetBjt.dateKey === tomorrowBjt.dateKey) {
        map[p.id] = `明天 ${hh}:${mm}`;
      } else {
        map[p.id] = `${targetBjt.dateKey.slice(5).replace("-", "/")} ${hh}:${mm}`;
      }
    }
  }
  return map;
}

function buildPublicState() {
  const providers = readProviders();
  return {
    plugin: "magpie-provider-keepalive",
    version: VERSION,
    port: PORT,
    magpieDir: MAGPIE_DIR,
    gatewayOrigin: readGatewayOrigin(),
    bjt: getBeijingParts(),
    config: {
      ...state.config,
      gatewayKey: state.config.gatewayKey ? "********" : "",
      hasGatewayKey: Boolean(state.config.gatewayKey),
    },
    providers,
    records: state.records,
    nextRuns: computeNextRuns(providers),
    history: state.history,
    running: Array.from(runningSet),
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  try {
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = readFileSync(UI_FILE, "utf8");
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, { ok: true, plugin: "magpie-provider-keepalive", version: VERSION, port: PORT });
      return;
    }

    if (req.method === "GET" && pathname === "/api/state") {
      sendJson(res, 200, buildPublicState());
      return;
    }

    if (req.method === "POST" && pathname === "/api/config") {
      const body = await readJsonBody(req);
      const next = { ...state.config };
      if (typeof body.enabled === "boolean") next.enabled = body.enabled;
      if (body.scheduleHour !== undefined) {
        const h = Number(body.scheduleHour);
        if (Number.isInteger(h) && h >= 0 && h <= 23) next.scheduleHour = h;
      }
      if (body.intervalDays !== undefined) {
        const d = Number(body.intervalDays);
        if (Number.isInteger(d) && d >= 1 && d <= 30) next.intervalDays = d;
      }
      if (body.jitterMinutes !== undefined) {
        const j = Number(body.jitterMinutes);
        if (Number.isInteger(j) && j >= 0 && j <= 180) next.jitterMinutes = j;
      }
      if (typeof body.prompt === "string" && body.prompt.trim()) {
        next.prompt = body.prompt.trim().slice(0, 120);
      }
      if (body.maxTokens !== undefined) {
        const mt = Number(body.maxTokens);
        if (Number.isInteger(mt) && mt >= 1 && mt <= 1024) next.maxTokens = mt;
      }
      if (body.timeoutSec !== undefined) {
        const ts = Number(body.timeoutSec);
        if (Number.isInteger(ts) && ts >= 5 && ts <= 120) next.timeoutSec = ts;
      }
      if (typeof body.notifyOnFail === "boolean") {
        next.notifyOnFail = body.notifyOnFail;
      }
      if (typeof body.gatewayOverride === "string") {
        next.gatewayOverride = body.gatewayOverride.trim();
      }
      if (typeof body.gatewayKey === "string" && body.gatewayKey !== "********") {
        next.gatewayKey = body.gatewayKey.trim();
      }
      if (body.targets && typeof body.targets === "object") {
        const cleaned = {};
        for (const [id, t] of Object.entries(body.targets)) {
          if (!t || typeof t !== "object") continue;
          const prevTags = Array.isArray(state.config.targets?.[id]?.tags) ? state.config.targets[id].tags : [];
          const rawTags = Array.isArray(t.tags) ? t.tags : prevTags;
          const tags = Array.from(
            new Set(rawTags.map((x) => String(x || "").trim().slice(0, 20)).filter(Boolean))
          ).slice(0, 10);
          cleaned[id] = {
            enabled: Boolean(t.enabled),
            model: typeof t.model === "string" ? t.model.trim() : "",
            intervalDays:
              t.intervalDays !== undefined && t.intervalDays !== "" && Number(t.intervalDays) >= 1
                ? Math.min(30, Math.floor(Number(t.intervalDays)))
                : 0,
            tags,
          };
        }
        next.targets = cleaned;
      }
      state.config = next;
      saveState();
      sendJson(res, 200, buildPublicState());
      return;
    }

    if (req.method === "POST" && pathname === "/api/tags") {
      const body = await readJsonBody(req);
      const providerId = String(body.providerId || "").trim();
      if (!providerId) {
        sendJson(res, 400, { error: "缺少 providerId" });
        return;
      }
      const rawTags = Array.isArray(body.tags) ? body.tags : [];
      const tags = Array.from(
        new Set(rawTags.map((x) => String(x || "").trim().slice(0, 20)).filter(Boolean))
      ).slice(0, 10);
      const cur = state.config.targets[providerId] || { enabled: false, model: "", intervalDays: 0 };
      state.config.targets[providerId] = { ...cur, tags };
      saveState();
      sendJson(res, 200, buildPublicState());
      return;
    }

    if (req.method === "POST" && pathname === "/api/ping") {
      const body = await readJsonBody(req);
      if (Array.isArray(body.providerIds) && body.providerIds.length > 0) {
        const providers = readProviders();
        const validSet = new Set(providers.filter((p) => !p.off && p.models.length > 0).map((p) => p.id));
        const ids = body.providerIds
          .map((x) => String(x || "").trim())
          .filter((id, idx, arr) => id && validSet.has(id) && arr.indexOf(id) === idx);
        if (!ids.length) {
          sendJson(res, 400, { error: "所选供应商均已关闭或未勾选可用模型" });
          return;
        }
        const results = await pingBatch(ids, "manual-selected");
        sendJson(res, 200, { results, state: buildPublicState() });
        return;
      }
      if (body.all) {
        const providers = readProviders();
        const enabledIds = providers
          .filter((p) => !p.off && state.config.targets?.[p.id]?.enabled)
          .map((p) => p.id);
        if (enabledIds.length === 0) {
          sendJson(res, 400, { error: "尚未开启任何供应商的定时保活开关" });
          return;
        }
        const results = await pingBatch(enabledIds, "manual-all");
        sendJson(res, 200, { results, state: buildPublicState() });
        return;
      }
      const providerId = String(body.providerId || "").trim();
      if (!providerId) {
        sendJson(res, 400, { error: "缺少 providerId" });
        return;
      }
      const result = await pingProvider(providerId, body.model, "manual");
      sendJson(res, 200, { result, state: buildPublicState() });
      return;
    }

    if (req.method === "GET" && pathname === "/api/export") {
      const exportCfg = { ...state.config, gatewayKey: "" };
      sendJson(res, 200, {
        plugin: "magpie-provider-keepalive",
        version: VERSION,
        exportedAt: new Date().toISOString(),
        config: exportCfg,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/import") {
      const body = await readJsonBody(req);
      const src = body?.config && typeof body.config === "object" ? body.config : body;
      if (!src || typeof src !== "object") {
        sendJson(res, 400, { error: "无效的配置 JSON" });
        return;
      }
      const next = { ...state.config };
      if (typeof src.enabled === "boolean") next.enabled = src.enabled;
      if (Number.isInteger(Number(src.scheduleHour)) && Number(src.scheduleHour) >= 0 && Number(src.scheduleHour) <= 23) {
        next.scheduleHour = Number(src.scheduleHour);
      }
      if (Number.isInteger(Number(src.intervalDays)) && Number(src.intervalDays) >= 1 && Number(src.intervalDays) <= 30) {
        next.intervalDays = Number(src.intervalDays);
      }
      if (Number.isInteger(Number(src.jitterMinutes)) && Number(src.jitterMinutes) >= 0 && Number(src.jitterMinutes) <= 180) {
        next.jitterMinutes = Number(src.jitterMinutes);
      }
      if (typeof src.prompt === "string" && src.prompt.trim()) next.prompt = src.prompt.trim().slice(0, 120);
      if (Number.isInteger(Number(src.maxTokens)) && Number(src.maxTokens) >= 1 && Number(src.maxTokens) <= 1024) {
        next.maxTokens = Number(src.maxTokens);
      }
      if (Number.isInteger(Number(src.timeoutSec)) && Number(src.timeoutSec) >= 5 && Number(src.timeoutSec) <= 120) {
        next.timeoutSec = Number(src.timeoutSec);
      }
      if (typeof src.notifyOnFail === "boolean") next.notifyOnFail = src.notifyOnFail;
      if (typeof src.gatewayOverride === "string") next.gatewayOverride = src.gatewayOverride.trim();
      if (src.targets && typeof src.targets === "object") {
        const cleaned = {};
        for (const [id, t] of Object.entries(src.targets)) {
          if (!t || typeof t !== "object") continue;
          const tags = Array.isArray(t.tags)
            ? Array.from(new Set(t.tags.map((x) => String(x || "").trim().slice(0, 20)).filter(Boolean))).slice(0, 10)
            : [];
          cleaned[id] = {
            enabled: Boolean(t.enabled),
            model: typeof t.model === "string" ? t.model.trim() : "",
            intervalDays:
              t.intervalDays !== undefined && t.intervalDays !== "" && Number(t.intervalDays) >= 1
                ? Math.min(30, Math.floor(Number(t.intervalDays)))
                : 0,
            tags,
          };
        }
        next.targets = cleaned;
      }
      state.config = next;
      saveState();
      sendJson(res, 200, buildPublicState());
      return;
    }

    if (req.method === "POST" && pathname === "/api/notify/test") {
      sendSystemNotification("Magpie 供应商保活", "系统通知测试成功，定时保活失败时将在此提醒。");
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && pathname === "/api/history/clear") {
      state.history = [];
      saveState();
      sendJson(res, 200, buildPublicState());
      return;
    }

    if (req.method === "POST" && pathname === "/api/handoff") {
      sendJson(res, 202, { ok: true, stopping: true });
      setTimeout(() => process.exit(0), 150);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    sendJson(res, 500, { error: String(err?.message || err) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[magpie-provider-keepalive] v${VERSION} listening on http://127.0.0.1:${PORT} (magpieDir=${MAGPIE_DIR})`);
  setInterval(schedulerTick, 60_000).unref?.();
  setTimeout(schedulerTick, 10_000).unref?.();
});
