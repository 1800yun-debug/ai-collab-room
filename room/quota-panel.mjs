// SPDX-License-Identifier: GPL-3.0-or-later
// F7 / F7.1：额度小面板聚合查询与 Claude 手动按需探测模块（按需刷新、单家故障隔离、密钥不出本机）。
// 由 server.mjs 加载，提供：
//   - queryQuotaPanel(cfg, { force, env, now, overrides })
//   - probeClaudeQuota(cfg, { env, now, overrides })
//   - parseClaudeProbeStream(stdoutText)
//   - buildClaudeStatusLineSnippet()
//   - resetQuotaPanelCache()
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import { execFile, spawn } from "node:child_process";
import { cfgPath, getAllMembers, getQuotaPanelConfig, QUOTA_DRIVERS, ROOM_DIR } from "./config.mjs";
import { readCodexQuota, readLatestCodexQuota } from "./quota.mjs";

const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";
const AGY_PET_STALE_MS = 5 * 60 * 1000;          // 5 分钟
const CLAUDE_CACHE_STALE_MS = 2 * 60 * 60 * 1000; // 2 小时
const CLAUDE_PROBE_TIMEOUT_MS = 60_000;          // 60 秒超时
const CLAUDE_PROBE_COOLDOWN_MS = 60_000;         // 60 秒冷却
const CLAUDE_PROBE_MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const CLAUDE_PROBE_MAX_STDERR_BYTES = 64 * 1024;
const MAX_LOCAL_JSON_BYTES = 4 * 1024 * 1024;    // 4 MB
const MAX_PET_JSON_BYTES = 8 * 1024 * 1024;      // 8 MB
const MAX_CLAUDE_JSON_BYTES = 256 * 1024;        // 256 KB
const MAX_HTTP_BODY_BYTES = 128 * 1024;          // 128 KB

export const CLAUDE_PROBE_ARGS = Object.freeze([
  "-p",
  "--model", "haiku",
  "--output-format", "stream-json",
  "--verbose",
  "--max-turns", "1",
  "--no-session-persistence",
  "--tools", "",
  "--safe-mode",
  "--system-prompt", "Reply only 1.",
  "--effort", "low",
]);

const CACHE_TTL_MS = {
  codex: 5_000,
  dsh: 60_000,
  agy_pet: 5_000,
  agy_rpc: 30_000,
  claude: 5_000,
};
const FORCE_COOLDOWN_MS = {
  codex: 2_000,
  dsh: 10_000,
  agy_pet: 2_000,
  agy_rpc: 10_000,
  claude: 2_000,
};

const DRIVER_FALLBACK_META = Object.freeze({
  codex: { memberId: "GPT", memberName: "Codex", color: "#7b5bb5" },
  dsh: { memberId: "DSH", memberName: "DSH", color: "#2f8a6b" },
  agy: { memberId: "Gemini", memberName: "Antigravity", color: "#3a9fb5" },
  claude: { memberId: "Claude", memberName: "Claude", color: "#c0673b" },
});

const cacheStore = new Map(); // key -> { fetchedAt, data }
const claudeProbeState = {
  running: false,
  startedAt: 0,
  lastFinishedAt: 0,
};

export function resetQuotaPanelCache() {
  cacheStore.clear();
  claudeProbeState.running = false;
  claudeProbeState.startedAt = 0;
  claudeProbeState.lastFinishedAt = 0;
}

export function getClaudeProbeState(now = Date.now(), cooldownMs = CLAUDE_PROBE_COOLDOWN_MS) {
  let retryAfterSec = 0;
  if (!claudeProbeState.running && claudeProbeState.lastFinishedAt > 0) {
    const elapsed = now - claudeProbeState.lastFinishedAt;
    if (elapsed >= 0 && elapsed < cooldownMs) {
      retryAfterSec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
    }
  }
  return {
    running: claudeProbeState.running,
    retryAfterSec,
    lastFinishedAt: claudeProbeState.lastFinishedAt || null,
  };
}

function round1(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function clampPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return round1(Math.max(0, Math.min(100, n)));
}

function parseTsMs(raw) {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  if (typeof raw === "string") {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? Math.round(num) : Math.round(num * 1000);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function localDateStr(now) {
  const d = new Date(now);
  const z = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

function readJsonBounded(filePath, maxBytes) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new Error("not a file");
  if (st.size > maxBytes) throw new Error("file too large");
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return { data: JSON.parse(raw), mtimeMs: st.mtimeMs };
}

function resolveMemberMeta(cfg, driver) {
  const members = getAllMembers(cfg);
  const matched = members.find(m => !m.hidden && m.driver === driver)
    || members.find(m => m.driver === driver);
  if (matched) {
    return { memberId: matched.id, memberName: matched.name || matched.id, color: matched.color || "#7a756b" };
  }
  return DRIVER_FALLBACK_META[driver] || { memberId: driver, memberName: driver, color: "#7a756b" };
}

function getCached(cacheKey, now, force, ttlMs, cooldownMs) {
  const hit = cacheStore.get(cacheKey);
  if (!hit) return null;
  const age = now - hit.fetchedAt;
  if (age < 0) return null;
  const limit = force ? cooldownMs : ttlMs;
  if (age < limit) return { ...hit.data, cached: true };
  return null;
}

function setCached(cacheKey, now, data) {
  cacheStore.set(cacheKey, { fetchedAt: now, data });
}

// 通用低层 JSON 请求（严格支持 IPv4 优先与短超时，不记录任何请求头或密钥）
function httpJsonRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 5000, family = 4, allowLoopbackSelfSigned = false } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { reject(Object.assign(new Error("URL 无效"), { code: "BAD_URL" })); return; }
    const isHttps = u.protocol === "https:";
    const mod = isHttps ? https : http;
    const isLoopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
    const opts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers,
      timeout: timeoutMs,
      family,
      ...(isHttps && allowLoopbackSelfSigned && isLoopback ? { rejectUnauthorized: false } : {}),
    };
    const req = mod.request(opts, res => {
      const chunks = [];
      let total = 0;
      res.on("data", chunk => {
        total += chunk.length;
        if (total <= MAX_HTTP_BODY_BYTES) chunks.push(chunk);
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode || 0, json, text });
      });
    });
    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
    });
    req.on("error", err => {
      reject(Object.assign(new Error("network"), { code: err?.code || "ENET" }));
    });
    if (body != null) req.write(body);
    req.end();
  });
}

// ---- 1. Codex（本地 ~/.codex/sessions rollout）----
function collectCodex(cfg, { force, now, overrides }) {
  const hit = getCached("codex", now, force, CACHE_TTL_MS.codex, FORCE_COOLDOWN_MS.codex);
  if (hit) return hit;

  const codexHome = overrides?.codexHome || cfg?.GPT?.codexHome || "";
  const baseOpt = codexHome ? { codexHome } : {};
  const members = getAllMembers(cfg);
  const codexIds = new Set(members.filter(m => m.driver === "codex").map(m => m.id));
  codexIds.add("GPT");

  let best = null;
  let bestAt = -1;
  const consider = q => {
    if (!q || (!q.h5 && !q.wk)) return;
    let ts = parseTsMs(q.at) || q.mtimeMs || 0;
    if (!ts && q.file) {
      try { ts = fs.statSync(q.file).mtimeMs; } catch {}
    }
    if (!best || ts > bestAt) { best = q; bestAt = ts; }
  };

  for (const rc of Object.values(cfg?.rooms || {})) {
    if (!rc || typeof rc !== "object" || rc.archived) continue;
    for (const id of codexIds) {
      const sid = rc[id]?.session;
      if (!sid) continue;
      try { consider(readCodexQuota(sid, { ...baseOpt, ...(rc[id]?.codexHome ? { codexHome: rc[id].codexHome } : {}) }, now)); } catch {}
    }
  }
  try { consider(readLatestCodexQuota(baseOpt, now)); } catch {}

  let out;
  if (!best) {
    out = {
      ok: false,
      stale: false,
      cached: false,
      unofficial: false,
      sourceLabel: "Codex 本地会话记录",
      updatedAt: null,
      checkedAt: now,
      reason: "未找到含额度记录的 Codex 本地会话（~/.codex/sessions）",
      hint: "在 Codex 发出至少一次请求后，会自动落盘额度记录",
      kind: "windows",
      windows: [],
    };
  } else {
    const windows = [];
    if (best.h5) {
      const used = clampPct(best.h5.used);
      windows.push({
        key: "5h",
        label: "5 小时",
        usedPct: used,
        remainingPct: used != null ? round1(100 - used) : null,
        resetsAt: best.h5.resetsAt || null,
        reset: Boolean(best.h5.reset),
      });
    }
    if (best.wk) {
      const used = clampPct(best.wk.used);
      windows.push({
        key: "week",
        label: "周额度",
        usedPct: used,
        remainingPct: used != null ? round1(100 - used) : null,
        resetsAt: best.wk.resetsAt || null,
        reset: Boolean(best.wk.reset),
      });
    }
    out = {
      ok: true,
      stale: false,
      cached: false,
      unofficial: false,
      sourceLabel: "Codex 本地会话记录",
      updatedAt: bestAt > 0 ? bestAt : null,
      checkedAt: now,
      reason: "",
      hint: "",
      kind: "windows",
      windows,
    };
  }
  setCached("codex", now, out);
  return out;
}

// ---- 2. DSH（官方 GET /user/balance；无 DEEPSEEK_API_KEY 时读 ~/.dsh/.dshw-usage.json 兜底）----
function readDshUsageFallback(dshUsagePath, now) {
  if (!fs.existsSync(dshUsagePath)) return null;
  let parsed;
  try { parsed = readJsonBounded(dshUsagePath, MAX_LOCAL_JSON_BYTES); } catch { return null; }
  const obj = parsed.data;
  if (!obj || typeof obj !== "object") return null;
  const bal = Number(obj.lastBalance);
  if (!Number.isFinite(bal)) return null;
  const obsDate = typeof obj.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(obj.date.trim()) ? obj.date.trim() : "";
  const today = localDateStr(now);
  const stale = Boolean(obsDate && obsDate !== today);
  const todayUsage = Number.isFinite(Number(obj.todayUsage)) ? round1(Number(obj.todayUsage)) : null;
  return {
    ok: true,
    stale,
    cached: false,
    unofficial: false,
    sourceLabel: obsDate ? `DSH 本地插件缓存（${obsDate}）` : "DSH 本地插件缓存",
    updatedAt: parsed.mtimeMs || null,
    checkedAt: now,
    reason: stale ? `本地缓存日期为 ${obsDate}（非今日）` : "",
    hint: "未检测到 DEEPSEEK_API_KEY，当前显示 ~/.dsh/.dshw-usage.json 只读缓存余额",
    kind: "balance",
    balance: {
      total: bal.toFixed(2),
      currency: "CNY",
      toppedUp: null,
      granted: null,
      todayUsage,
      observedDate: obsDate || null,
    },
  };
}

async function collectDsh({ force, env, now, overrides }) {
  const hit = getCached("dsh", now, force, CACHE_TTL_MS.dsh, FORCE_COOLDOWN_MS.dsh);
  if (hit) return hit;

  // 密钥只在当前函数局部作用域内存中使用，绝不写入任何对象、日志、错误或返回值
  const apiKey = typeof env?.DEEPSEEK_API_KEY === "string" ? env.DEEPSEEK_API_KEY.trim() : "";
  const dshUsagePath = overrides?.dshUsagePath || path.join(os.homedir(), ".dsh", ".dshw-usage.json");

  if (!apiKey) {
    const fb = readDshUsageFallback(dshUsagePath, now);
    const out = fb || {
      ok: false,
      stale: false,
      cached: false,
      unofficial: false,
      sourceLabel: "DeepSeek 官方余额接口",
      updatedAt: null,
      checkedAt: now,
      reason: "未检测到环境变量 DEEPSEEK_API_KEY，且未找到 ~/.dsh/.dshw-usage.json 本地缓存",
      hint: "配置环境变量 DEEPSEEK_API_KEY 后可直查 DeepSeek 官方余额（密钥不出本机）",
      kind: "balance",
      balance: null,
    };
    setCached("dsh", now, out);
    return out;
  }

  // 生产路径硬编码白名单 https://api.deepseek.com/user/balance；仅单测函数入参允许注入本机 loopback mock
  let targetUrl = DEEPSEEK_BALANCE_URL;
  if (typeof overrides?.dshBalanceUrl === "string" && overrides.dshBalanceUrl) {
    const u = new URL(overrides.dshBalanceUrl);
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
      throw new Error("invalid test override host");
    }
    targetUrl = overrides.dshBalanceUrl;
  }

  let out;
  try {
    const resp = await httpJsonRequest(targetUrl, {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      timeoutMs: 5000,
      family: 4,
    });
    if (resp.status === 401 || resp.status === 403) {
      out = {
        ok: false, stale: false, cached: false, unofficial: false,
        sourceLabel: "DeepSeek 官方余额接口", updatedAt: null, checkedAt: now,
        reason: `DeepSeek API Key 无效或无权限（HTTP ${resp.status}）`,
        hint: "请检查环境变量 DEEPSEEK_API_KEY 是否有效",
        kind: "balance", balance: null,
      };
    } else if (resp.status < 200 || resp.status >= 300) {
      out = {
        ok: false, stale: false, cached: false, unofficial: false,
        sourceLabel: "DeepSeek 官方余额接口", updatedAt: null, checkedAt: now,
        reason: `DeepSeek 官方接口返回异常状态（HTTP ${resp.status || "?"}）`,
        hint: "稍后点「刷新」重试",
        kind: "balance", balance: null,
      };
    } else {
      const infos = Array.isArray(resp.json?.balance_infos) ? resp.json.balance_infos : [];
      const pick = infos.find(x => String(x?.currency || "").toUpperCase() === "CNY") || infos[0] || null;
      if (!pick || pick.total_balance == null) {
        out = {
          ok: false, stale: false, cached: false, unofficial: false,
          sourceLabel: "DeepSeek 官方余额接口", updatedAt: null, checkedAt: now,
          reason: "DeepSeek 官方接口未返回余额明细",
          hint: "",
          kind: "balance", balance: null,
        };
      } else {
        const fmtMoney = v => {
          const n = Number(v);
          return Number.isFinite(n) ? n.toFixed(2) : null;
        };
        out = {
          ok: true,
          stale: false,
          cached: false,
          unofficial: false,
          sourceLabel: "DeepSeek 官方余额接口",
          updatedAt: now,
          checkedAt: now,
          reason: "",
          hint: resp.json?.is_available === false ? "账户当前不可用（余额不足或已停用）" : "",
          kind: "balance",
          balance: {
            total: fmtMoney(pick.total_balance) ?? String(pick.total_balance),
            currency: String(pick.currency || "CNY").toUpperCase(),
            toppedUp: fmtMoney(pick.topped_up_balance),
            granted: fmtMoney(pick.granted_balance),
            todayUsage: null,
            observedDate: null,
          },
        };
      }
    }
  } catch (err) {
    const isTimeout = err?.code === "ETIMEDOUT";
    out = {
      ok: false, stale: false, cached: false, unofficial: false,
      sourceLabel: "DeepSeek 官方余额接口", updatedAt: null, checkedAt: now,
      reason: isTimeout ? "请求 DeepSeek 官方余额接口超时（5 秒）" : "无法连接 DeepSeek 官方余额接口（网络不可达）",
      hint: "请检查网络连接后重试",
      kind: "balance", balance: null,
    };
  }
  setCached("dsh", now, out);
  return out;
}

// ---- 3. Antigravity（首版方案 A：只读 agy-pet 的 pet_live.json；可选方案 B：本地服务直连，默认关）----
const AGY_FIVE_H_RE = /(?<!\d)5[\s-]*h(?:ours?|rs?)?(?![a-z])|five[-_ ]?hours?|PT5H|\b18000s\b|5\s*小时/i;
const AGY_WEEK_RE = /week|(?<!\d)7[\s-]*d(?:ays?)?(?![a-z])|seven[-_ ]?days?|P7D|P1W|\b604800s\b|周|7\s*天/i;
const AGY_COUNTDOWN_RE = /(?:refresh|reset)s?\s+in\s+[^.,;!?]+/gi;

function matchAgyWindow(text) {
  const s = String(text || "").trim();
  if (!s) return "";
  if (AGY_WEEK_RE.test(s)) return "week";
  if (AGY_FIVE_H_RE.test(s)) return "5h";
  return "";
}

function classifyAgyWindow(b) {
  if (!b || typeof b !== "object") return "";
  // 按结构化优先级逐级匹配：window -> id/bucketId -> name -> description（剥离倒计时文本），
  // 避免周额度 description 中的 "refresh in 5 days, 5 hours" 误命中 5h。
  for (const field of [b.window, b.id, b.bucketId, b.name]) {
    const hit = matchAgyWindow(field);
    if (hit) return hit;
  }
  const desc = String(b.description || "").replace(AGY_COUNTDOWN_RE, " ");
  return matchAgyWindow(desc);
}

function shortGroupName(group) {
  const g = String(group || "").trim();
  if (!g) return "";
  if (/gemini/i.test(g)) return "Gemini";
  if (/claude/i.test(g) && /gpt/i.test(g)) return "Claude / GPT";
  if (/claude/i.test(g)) return "Claude";
  return g;
}

function normalizeAgyBuckets(rawBuckets) {
  const out = [];
  if (!Array.isArray(rawBuckets)) return out;
  for (const b of rawBuckets) {
    if (!b || typeof b !== "object" || b.disabled) continue;
    let rem = null;
    if (typeof b.remainingPct === "number") rem = clampPct(b.remainingPct);
    else if (typeof b.remainingFraction === "number") rem = clampPct(b.remainingFraction * 100);
    if (rem == null) continue;
    const win = classifyAgyWindow(b);
    const grp = shortGroupName(b.group || "");
    const winLabel = win === "5h" ? "5 小时" : (win === "week" ? "周额度" : (String(b.name || b.id || "额度").slice(0, 24)));
    out.push({
      id: String(b.id || b.bucketId || `${grp}-${win || out.length}`),
      group: grp,
      window: win,
      label: grp ? `${grp} · ${winLabel}` : winLabel,
      remainingPct: rem,
      usedPct: round1(100 - rem),
      resetsAt: parseTsMs(b.resetTime),
    });
  }
  // 按模型组与 5h -> week 排序，展示更规整
  const rank = x => (x.group === "Gemini" ? 0 : 10) + (x.window === "5h" ? 0 : x.window === "week" ? 1 : 2);
  out.sort((a, b) => rank(a) - rank(b));
  return out;
}

function findPetLiveFile(overrides) {
  if (typeof overrides?.agyPetLivePath === "string") {
    return fs.existsSync(overrides.agyPetLivePath) ? overrides.agyPetLivePath : null;
  }
  const geminiRoot = overrides?.geminiRoot || path.join(os.homedir(), ".gemini");
  const candidates = [];
  const primary = path.join(geminiRoot, "antigravity", "sidecar_data", "agy-pet", "pet-bridge", "data", "pet_live.json");
  if (fs.existsSync(primary)) candidates.push(primary);
  try {
    for (const ent of fs.readdirSync(geminiRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name === "antigravity") continue;
      const p = path.join(geminiRoot, ent.name, "sidecar_data", "agy-pet", "pet-bridge", "data", "pet_live.json");
      if (fs.existsSync(p)) candidates.push(p);
    }
  } catch {}
  let best = null, bestMtime = -1;
  for (const p of candidates) {
    try {
      const m = fs.statSync(p).mtimeMs;
      if (m > bestMtime) { best = p; bestMtime = m; }
    } catch {}
  }
  return best;
}

function readAgyPetLive(now, overrides) {
  const filePath = findPetLiveFile(overrides);
  if (!filePath) return null;
  let parsed;
  try { parsed = readJsonBounded(filePath, MAX_PET_JSON_BYTES); } catch { return null; }
  const obj = parsed.data;
  if (!obj || typeof obj !== "object") return null;

  const updatedAt = parseTsMs(obj.updatedMs) || parseTsMs(obj.updatedAt) || parsed.mtimeMs || null;
  const ageMs = updatedAt ? Math.max(0, now - updatedAt) : Infinity;
  const stale = ageMs > AGY_PET_STALE_MS;

  let buckets = normalizeAgyBuckets(obj.quotaBuckets);
  if (!buckets.length && typeof obj.selectedQuotaRemainingPct === "number") {
    const rem = clampPct(obj.selectedQuotaRemainingPct);
    if (rem != null) {
      buckets = [{
        id: "selected",
        group: "",
        window: "",
        label: String(obj.selectedModelLabel || "当前模型"),
        remainingPct: rem,
        usedPct: round1(100 - rem),
        resetsAt: parseTsMs(obj.selectedQuotaResetTime),
      }];
    }
  }
  if (!buckets.length) {
    return {
      ok: false,
      stale,
      cached: false,
      unofficial: false,
      sourceLabel: "agy-pet 实时快照",
      updatedAt,
      checkedAt: now,
      reason: "已读到 pet_live.json，但尚未包含额度桶数据（quotaBuckets 为空）",
      hint: "请确认 agy-pet 桥接已正常连上 Antigravity",
      kind: "buckets",
      tier: String(obj.userTierName || ""),
      selectedModel: String(obj.selectedModelLabel || ""),
      buckets: [],
    };
  }
  const staleMins = Math.max(1, Math.round(ageMs / 60000));
  return {
    ok: true,
    stale,
    cached: false,
    unofficial: false,
    sourceLabel: "agy-pet 实时快照",
    updatedAt,
    checkedAt: now,
    reason: stale ? `agy-pet 快照已约 ${staleMins} 分钟未更新（桌宠桥接可能未运行）` : "",
    hint: "",
    kind: "buckets",
    tier: String(obj.userTierName || ""),
    selectedModel: String(obj.selectedModelLabel || ""),
    buckets,
  };
}

// 方案 B（仅设置里手动开启 agyUseRpc 时调用）：只读本地 daemon/hub_*.json，发只读 RPC 到 127.0.0.1
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

const RPC_WINDOW_KEY = /window|period|duration|interval|cadence|reset|refresh|type|name|title|description|label/i;
function describeRpcVal(v) {
  if (v == null) return "";
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (typeof v === "object" && ("seconds" in v || "nanos" in v)) return `${Number(v.seconds || 0)}s`;
  return "";
}
function collectRpcBuckets(value, groupName, out, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectRpcBuckets(item, groupName, out, depth + 1);
    return out;
  }
  if ("remainingFraction" in value || "remainingPct" in value) {
    const hints = [];
    for (const [k, v] of Object.entries(value)) {
      if (k === "remainingFraction" || k === "remainingPct" || k === "resetTime") continue;
      if (RPC_WINDOW_KEY.test(k)) {
        const s = describeRpcVal(v);
        if (s && s.length <= 120) hints.push(s);
      }
    }
    out.push({
      id: String(value.bucketId || value.id || value.quotaBucketKey || ""),
      name: String(value.displayName || value.name || value.title || ""),
      description: hints.join(" "),
      group: groupName || "",
      window: describeRpcVal(value.window ?? value.windowDuration ?? value.period ?? value.resetPeriod ?? ""),
      remainingFraction: typeof value.remainingFraction === "number" ? value.remainingFraction : undefined,
      remainingPct: typeof value.remainingPct === "number" ? value.remainingPct : undefined,
      resetTime: value.resetTime || null,
      disabled: Boolean(value.disabled),
    });
  }
  const nextGroup = String(value.displayName || value.name || groupName || "");
  for (const [k, field] of Object.entries(value)) {
    if (field && typeof field === "object") {
      collectRpcBuckets(field, k === "quotaSubBuckets" ? groupName : nextGroup, out, depth + 1);
    }
  }
  return out;
}

async function queryAgyViaDaemonRpc(now, overrides) {
  const daemonDir = overrides?.agyDaemonDir || path.join(overrides?.geminiRoot || path.join(os.homedir(), ".gemini"), "antigravity", "daemon");
  if (!fs.existsSync(daemonDir)) return null;

  const files = [];
  try {
    for (const n of fs.readdirSync(daemonDir)) {
      if (!n.startsWith("hub_") || !n.endsWith(".json")) continue;
      const full = path.join(daemonDir, n);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.size > 0 && st.size <= 65536) files.push({ full, mtimeMs: st.mtimeMs });
      } catch {}
    }
  } catch { return null; }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const deadline = Date.now() + 4500;
  for (const f of files.slice(0, 8)) {
    if (Date.now() >= deadline) break;
    let info;
    try { info = readJsonBounded(f.full, 65536).data; } catch { continue; }
    if (!info || typeof info !== "object") continue;
    const pid = Number(info.pid);
    if (!overrides?.skipPidCheck && Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) continue;

    // 令牌仅在当前循环内纯内存持有，绝不记日志或传出
    const csrfToken = String(info.csrfToken || info.csrf_token || "").trim();
    const endpoints = [];
    const httpPort = Number(info.httpPort ?? info.http_port ?? info.port);
    const httpsPort = Number(info.httpsPort ?? info.https_port);
    if (Number.isInteger(httpPort) && httpPort >= 1 && httpPort <= 65535) endpoints.push({ proto: "http", port: httpPort });
    if (Number.isInteger(httpsPort) && httpsPort >= 1 && httpsPort <= 65535 && httpsPort !== httpPort) endpoints.push({ proto: "https", port: httpsPort });
    if (!endpoints.length) continue;

    for (const ep of endpoints) {
      if (Date.now() >= deadline) break;
      const remainMs = Math.max(600, Math.min(2500, deadline - Date.now()));
      const headers = {
        "content-type": "application/json",
        ...(csrfToken ? { "x-codeium-csrf-token": csrfToken, "x-antigravity-csrf-token": csrfToken } : {}),
      };
      const base = `${ep.proto}://127.0.0.1:${ep.port}/exa.language_server_pb.LanguageServerService`;

      let rawBuckets = [];
      let rpcHit = false;
      for (const method of ["RetrieveUserQuotaSummary", "GetUserQuotaSummary"]) {
        try {
          const r = await httpJsonRequest(`${base}/${method}`, {
            method: "POST",
            headers,
            body: "{}",
            timeoutMs: remainMs,
            family: 4,
            allowLoopbackSelfSigned: true,
          });
          if (r.status >= 200 && r.status < 300 && r.json) {
            rpcHit = true;
            rawBuckets = collectRpcBuckets(r.json, "", []);
            if (rawBuckets.length) break;
          }
        } catch {}
      }

      let tier = "";
      let selectedModel = "";
      if (Date.now() < deadline && (rpcHit || !rawBuckets.length)) {
        try {
          const r = await httpJsonRequest(`${base}/GetUserStatus`, {
            method: "POST",
            headers,
            body: "{}",
            timeoutMs: Math.max(600, Math.min(2000, deadline - Date.now())),
            family: 4,
            allowLoopbackSelfSigned: true,
          });
          if (r.status >= 200 && r.status < 300 && r.json?.userStatus) {
            rpcHit = true;
            const us = r.json.userStatus;
            tier = String(us.userTier?.name || us.planStatus?.planInfo?.planName || "").trim();
            const cfgData = us.cascadeModelConfigData || {};
            const selId = cfgData.defaultOverrideModelConfig?.modelOrAlias?.model || cfgData.defaultOverrideModelConfig?.modelOrAlias?.alias || "";
            const configs = Array.isArray(cfgData.clientModelConfigs) ? cfgData.clientModelConfigs : [];
            const selCfg = configs.find(c => (c?.modelOrAlias?.model || c?.modelOrAlias?.alias) === selId);
            selectedModel = String(selCfg?.label || selCfg?.displayName || "").trim();
            if (!rawBuckets.length && configs.length) {
              for (const c of configs) {
                if (!c?.quotaInfo || typeof c.quotaInfo.remainingFraction !== "number") continue;
                rawBuckets.push({
                  id: String(c?.modelOrAlias?.model || c?.label || ""),
                  name: String(c?.label || c?.displayName || "模型"),
                  group: /claude|gpt/i.test(String(c?.label || "")) ? "Claude and GPT models" : "Gemini Models",
                  window: "",
                  remainingFraction: c.quotaInfo.remainingFraction,
                  resetTime: c.quotaInfo.resetTime || null,
                  disabled: false,
                });
              }
            }
          }
        } catch {}
      }

      if (rpcHit) {
        const buckets = normalizeAgyBuckets(rawBuckets);
        if (buckets.length) {
          return {
            ok: true,
            stale: false,
            cached: false,
            unofficial: true,
            sourceLabel: "Antigravity 本地服务（非官方接口）",
            updatedAt: now,
            checkedAt: now,
            reason: "",
            hint: "当前使用非官方本地服务接口，可能随 Antigravity 版本更新失效",
            kind: "buckets",
            tier,
            selectedModel,
            buckets,
          };
        }
      }
    }
  }
  return null;
}

async function collectAgy(quotaCfg, { force, now, overrides }) {
  const allowRpc = Boolean(quotaCfg?.agyUseRpc);
  const petHit = getCached("agy_pet", now, force, CACHE_TTL_MS.agy_pet, FORCE_COOLDOWN_MS.agy_pet);
  const pet = petHit || readAgyPetLive(now, overrides);
  if (!petHit && pet) setCached("agy_pet", now, pet);

  // 首版优先使用方案 A（pet_live.json，零令牌、零网络探测）
  if (pet && pet.ok && !pet.stale) {
    return pet;
  }

  // 仅当用户在设置中手动勾选了「非官方接口直连」时，才尝试方案 B
  if (allowRpc) {
    const rpcHit = getCached("agy_rpc", now, force, CACHE_TTL_MS.agy_rpc, FORCE_COOLDOWN_MS.agy_rpc);
    if (rpcHit) return rpcHit;
    const rpcRes = await queryAgyViaDaemonRpc(now, overrides);
    if (rpcRes) {
      setCached("agy_rpc", now, rpcRes);
      return rpcRes;
    }
    if (pet && pet.ok) {
      const merged = {
        ...pet,
        reason: `${pet.reason}；本地服务直连（非官方接口）也未连上`,
      };
      setCached("agy_rpc", now, merged);
      return merged;
    }
    const fail = {
      ok: false,
      stale: false,
      cached: false,
      unofficial: true,
      sourceLabel: "Antigravity 本地服务（非官方接口）",
      updatedAt: null,
      checkedAt: now,
      reason: "未读到 agy-pet 快照，且未检测到可用的 Antigravity 本地服务（非官方接口，可能未启动或随版本变动）",
      hint: "请确认 Antigravity 或 agy-pet 正在运行",
      kind: "buckets",
      tier: "",
      selectedModel: "",
      buckets: [],
    };
    setCached("agy_rpc", now, fail);
    return fail;
  }

  if (pet) return pet;
  return {
    ok: false,
    stale: false,
    cached: false,
    unofficial: false,
    sourceLabel: "agy-pet 实时快照",
    updatedAt: null,
    checkedAt: now,
    reason: "未找到 agy-pet 实时快照（pet_live.json），请确认已安装并运行 agy-pet",
    hint: "未安装 agy-pet 时，可在设置里按需勾选「本地服务直连（非官方接口）」",
    kind: "buckets",
    tier: "",
    selectedModel: "",
    buckets: [],
  };
}

// ---- 4. Claude Code（只读 state/claude-quota.json；支持手动按钮按需探测，永不自动探测）----
function resolveClaudeQuotaPath(overrides) {
  if (typeof overrides?.claudeQuotaPath === "string" && overrides.claudeQuotaPath) {
    return overrides.claudeQuotaPath;
  }
  return path.join(path.dirname(cfgPath()), "state", "claude-quota.json");
}

function claudeSourceMeta(rawSource) {
  const s = String(rawSource || "").trim().toLowerCase();
  if (s === "probe") return { sourceKind: "probe", sourceTag: "探测", sourceLabel: "Claude 手动探测" };
  if (s === "statusline") return { sourceKind: "statusLine", sourceTag: "状态栏", sourceLabel: "Claude 状态栏" };
  return { sourceKind: "", sourceTag: "", sourceLabel: "Claude 本地缓存" };
}

function buildClaudeWindows(rec, now) {
  const buildWin = (raw, key, label) => {
    if (!raw || typeof raw !== "object") return null;
    const rawPct = clampPct(raw.used_percentage ?? raw.usedPct);
    if (rawPct == null) return null;
    const resetsAt = parseTsMs(raw.resets_at ?? raw.resetsAt);
    const reset = Boolean(resetsAt && resetsAt <= now);
    const usedPct = reset ? 0 : rawPct;
    return {
      key,
      label,
      usedPct,
      remainingPct: round1(100 - usedPct),
      resetsAt,
      reset,
    };
  };
  const w5 = buildWin(rec?.five_hour, "5h", "5 小时");
  const w7 = buildWin(rec?.seven_day, "week", "周额度");
  return [w5, w7].filter(Boolean);
}

// 比较顶层记录与 sources 中各来源的 updatedAt，谁最新且有效就显示谁
function selectLatestClaudeRecord(obj, fileMtimeMs, now) {
  const candidates = [];
  const pushRec = (rec, fallbackSource = "") => {
    if (!rec || typeof rec !== "object") return;
    const windows = buildClaudeWindows(rec, now);
    if (!windows.length) return;
    const updatedAt = parseTsMs(rec.updatedAt) || fileMtimeMs || 0;
    candidates.push({
      updatedAt,
      source: String(rec.source || fallbackSource || ""),
      model: String(rec.model || ""),
      windows,
    });
  };
  pushRec(obj, obj?.source);
  if (obj?.sources && typeof obj.sources === "object" && !Array.isArray(obj.sources)) {
    for (const [k, v] of Object.entries(obj.sources)) {
      pushRec(v, k);
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates[0];
}

function attachClaudeProbeMeta(out, quotaCfg, now) {
  const st = getClaudeProbeState(now);
  const probeAllowed = Boolean(quotaCfg?.claudeProbe);
  const res = {
    ...out,
    probeAllowed,
    probeRunning: st.running,
    probeCooldownSec: st.retryAfterSec,
  };
  if (!res.ok && res._noFile) {
    res.reason = probeAllowed
      ? "尚未获取到 Claude 额度数据"
      : "尚未收到 Claude 额度数据（桌面端不会触发 statusLine）";
    res.hint = probeAllowed
      ? "桌面端 Code 标签页不会触发 statusLine；点右上角「🔍 探测」可手动探测一次（仅消耗极少额度）"
      : "可在「⚙ 开关设置」开启「允许探测 Claude 额度」后点「🔍 探测」，或在终端 CLI 手动配置 statusLine";
  }
  delete res._noFile;
  return res;
}

function collectClaude(quotaCfg, { force, now, overrides }) {
  const hit = getCached("claude", now, force, CACHE_TTL_MS.claude, FORCE_COOLDOWN_MS.claude);
  if (hit) return attachClaudeProbeMeta(hit, quotaCfg, now);

  const filePath = resolveClaudeQuotaPath(overrides);
  let out;
  if (!fs.existsSync(filePath)) {
    out = {
      ok: false,
      stale: false,
      cached: false,
      unofficial: false,
      sourceKind: "",
      sourceTag: "",
      sourceLabel: "Claude 本地缓存",
      updatedAt: null,
      checkedAt: now,
      reason: "尚未收到 Claude 额度数据",
      hint: "",
      kind: "windows",
      windows: [],
      _noFile: true,
    };
  } else {
    try {
      const parsed = readJsonBounded(filePath, MAX_CLAUDE_JSON_BYTES);
      const obj = parsed.data;
      const picked = selectLatestClaudeRecord(obj, parsed.mtimeMs, now);

      if (!picked) {
        const sm = claudeSourceMeta(obj?.source);
        const updatedAt = parseTsMs(obj?.updatedAt) || parsed.mtimeMs || null;
        out = {
          ok: false,
          stale: false,
          cached: false,
          unofficial: false,
          ...sm,
          updatedAt,
          checkedAt: now,
          reason: "已收到记录，但尚无 rate_limits 窗口数据",
          hint: "订阅账号可点右上角「🔍 探测」手动获取，或在终端 CLI 回复后由 statusLine 写入",
          kind: "windows",
          windows: [],
        };
      } else {
        const updatedAt = picked.updatedAt || null;
        const ageMs = updatedAt ? Math.max(0, now - updatedAt) : 0;
        const stale = ageMs > CLAUDE_CACHE_STALE_MS;
        const sm = claudeSourceMeta(picked.source);
        const hrs = Math.max(1, Math.round(ageMs / 3600000));
        out = {
          ok: true,
          stale,
          cached: false,
          unofficial: false,
          ...sm,
          updatedAt,
          checkedAt: now,
          reason: stale ? `数据更新于约 ${hrs} 小时前，可按需点「🔍 探测」刷新` : "",
          hint: "",
          kind: "windows",
          model: picked.model || "",
          windows: picked.windows,
        };
      }
    } catch {
      out = {
        ok: false,
        stale: false,
        cached: false,
        unofficial: false,
        sourceKind: "",
        sourceTag: "",
        sourceLabel: "Claude 本地缓存",
        updatedAt: null,
        checkedAt: now,
        reason: "无法解析 state/claude-quota.json（文件格式异常）",
        hint: "可点「🔍 探测」重新写入，或在终端 Claude 回复后自动覆盖",
        kind: "windows",
        windows: [],
      };
    }
  }
  setCached("claude", now, out);
  return attachClaudeProbeMeta(out, quotaCfg, now);
}

// ---- F7.1：Claude 手动按需探测（仅在用户主动点击「🔍 探测」时执行）----
function findClaudeForProbe(cfg, overrides) {
  if (typeof overrides?.claudeExe === "string") {
    return overrides.claudeExe && fs.existsSync(overrides.claudeExe) ? overrides.claudeExe : null;
  }
  if (typeof cfg?.Claude?.exe === "string" && cfg.Claude.exe.trim() && fs.existsSync(cfg.Claude.exe.trim())) {
    return cfg.Claude.exe.trim();
  }
  for (const m of getAllMembers(cfg)) {
    if (m.driver !== "claude") continue;
    const exe = cfg?.[m.id]?.exe;
    if (typeof exe === "string" && exe.trim() && fs.existsSync(exe.trim())) return exe.trim();
  }
  const base = path.join(os.homedir(), "AppData", "Local", "Claude-Data");
  const hits = [];
  try {
    for (const pkg of fs.readdirSync(base)) {
      const cc = path.join(base, pkg, "claude-code");
      if (!fs.existsSync(cc)) continue;
      for (const v of fs.readdirSync(cc)) {
        for (const h of fs.readdirSync(path.join(cc, v))) {
          const f = path.join(cc, v, h, "claude.exe");
          if (fs.existsSync(f)) hits.push(f);
        }
      }
    }
  } catch {}
  if (hits.length) {
    hits.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return hits[0];
  }
  const nativeWin = path.join(os.homedir(), ".local", "bin", "claude.exe");
  if (fs.existsSync(nativeWin)) return nativeWin;
  const pathVal = process.env.PATH || process.env.Path || "";
  const binNames = process.platform === "win32" ? ["claude.exe"] : ["claude"];
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    for (const bn of binNames) {
      const cand = path.join(dir, bn);
      try { if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand; } catch {}
    }
  }
  return null;
}

// 沿用 notify.mjs claudeSpawnEnv()：剥离所有 CLAUDE* / ANTHROPIC* 变量，使用本机登录态
function buildClaudeProbeEnv(cfg, baseEnv = process.env) {
  const env = Object.fromEntries(
    Object.entries(baseEnv || {}).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k))
  );
  const nodeDirs = [];
  if (process.execPath) nodeDirs.push(path.dirname(process.execPath));
  const cfgNode = cfg?.nodeExe;
  if (typeof cfgNode === "string" && path.isAbsolute(cfgNode)) {
    const d = path.dirname(cfgNode);
    if (!nodeDirs.includes(d)) nodeDirs.push(d);
  }
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === "path") || "PATH";
  const curPath = env[pathKey] || "";
  const curLower = curPath.toLowerCase().split(path.delimiter);
  const prepend = nodeDirs.filter(d => d && !curLower.includes(d.toLowerCase()));
  if (prepend.length) env[pathKey] = prepend.join(path.delimiter) + (curPath ? path.delimiter + curPath : "");
  return env;
}

function normalizeProbeWindow(raw) {
  if (!raw || typeof raw !== "object") return null;
  let usedPct = null;
  if (typeof raw.used_percentage === "number" && Number.isFinite(raw.used_percentage)) {
    usedPct = clampPct(raw.used_percentage);
  } else if (typeof raw.usedPct === "number" && Number.isFinite(raw.usedPct)) {
    usedPct = clampPct(raw.usedPct);
  } else if (typeof raw.utilization === "number" && Number.isFinite(raw.utilization)) {
    const u = raw.utilization;
    usedPct = clampPct(u <= 1 ? u * 100 : u);
  }
  if (usedPct == null) return null;
  const resetRaw = Number(raw.resets_at ?? raw.resetsAt);
  let resetsAtSec = null;
  if (Number.isFinite(resetRaw) && resetRaw > 0) {
    resetsAtSec = resetRaw > 1e12 ? Math.round(resetRaw / 1000) : Math.round(resetRaw);
  }
  return {
    used_percentage: usedPct,
    resets_at: resetsAtSec,
  };
}

export function parseClaudeProbeStream(stdoutText) {
  let fiveHour = null;
  let sevenDay = null;
  let sawRateLimitEvent = false;
  let model = "";
  let usage = null;
  let isErrorResult = false;
  let authError = false;

  const lines = String(stdoutText || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== "object") continue;

    if (obj.type === "system" && obj.subtype === "init" && typeof obj.model === "string" && obj.model.trim()) {
      model = obj.model.trim().slice(0, 80);
    } else if (obj.type === "rate_limit_event") {
      sawRateLimitEvent = true;
      const info = (obj.rate_limit_info && typeof obj.rate_limit_info === "object") ? obj.rate_limit_info : obj;
      const uw = (info.unifiedWindows && typeof info.unifiedWindows === "object") ? info.unifiedWindows : null;
      const cand5 = normalizeProbeWindow(uw?.five_hour) || normalizeProbeWindow(info.five_hour) || normalizeProbeWindow(obj.five_hour);
      const cand7 = normalizeProbeWindow(uw?.seven_day) || normalizeProbeWindow(info.seven_day) || normalizeProbeWindow(obj.seven_day);
      if (cand5) fiveHour = cand5;
      if (cand7) sevenDay = cand7;

      const rType = String(info.rateLimitType || info.rate_limit_type || "").toLowerCase();
      if (!cand5 && (rType === "five_hour" || rType === "5h")) {
        const flat5 = normalizeProbeWindow(info);
        if (flat5) fiveHour = flat5;
      }
      if (!cand7 && (rType === "seven_day" || rType === "7d" || rType === "week")) {
        const flat7 = normalizeProbeWindow(info);
        if (flat7) sevenDay = flat7;
      }
    } else if (obj.type === "result") {
      if (obj.is_error) isErrorResult = true;
      const resTxt = typeof obj.result === "string" ? obj.result : "";
      if (/not logged in|please run \/login|authentication_error|oauth token has expired|invalid api key/i.test(resTxt)) {
        authError = true;
      }
      if (!model && obj.modelUsage && typeof obj.modelUsage === "object") {
        const firstKey = Object.keys(obj.modelUsage)[0];
        if (firstKey) model = firstKey.slice(0, 80);
      }
      if (obj.usage && typeof obj.usage === "object") {
        const u = obj.usage;
        const inputTokens = Number(u.input_tokens) || 0;
        const cacheCreationInputTokens = Number(u.cache_creation_input_tokens) || 0;
        const cacheReadInputTokens = Number(u.cache_read_input_tokens) || 0;
        const outputTokens = Number(u.output_tokens) || 0;
        usage = {
          inputTokens,
          cacheCreationInputTokens,
          cacheReadInputTokens,
          outputTokens,
          totalTokens: inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens,
        };
      }
    }
  }

  return {
    sawRateLimitEvent,
    fiveHour,
    sevenDay,
    model,
    usage,
    isErrorResult,
    authError,
  };
}

function writeClaudeProbeFile(filePath, parsed, updatedAt) {
  let prev = null;
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object") prev = obj;
    }
  } catch {}
  const prevHasValid = Boolean(prev && (prev.five_hour || prev.seven_day));
  const prevUpdatedAt = Number(prev?.updatedAt) || 0;

  const entry = {
    updatedAt,
    source: "probe",
    hasRateLimits: true,
    ...(parsed.model ? { model: parsed.model } : {}),
    five_hour: parsed.fiveHour,
    seven_day: parsed.sevenDay,
  };
  const nextSources = {
    ...(prev?.sources && typeof prev.sources === "object" ? prev.sources : {}),
    ...(prevHasValid && prev.source && !prev?.sources?.[prev.source] ? {
      [prev.source]: {
        updatedAt: prevUpdatedAt,
        source: prev.source,
        ...(prev.model ? { model: prev.model } : {}),
        five_hour: prev.five_hour || null,
        seven_day: prev.seven_day || null,
      },
    } : {}),
    probe: entry,
  };
  const top = (prevHasValid && prevUpdatedAt > updatedAt)
    ? {
        updatedAt: prevUpdatedAt,
        source: prev.source || "probe",
        hasRateLimits: true,
        ...(prev.model ? { model: prev.model } : {}),
        five_hour: prev.five_hour || null,
        seven_day: prev.seven_day || null,
        sources: nextSources,
      }
    : { ...entry, sources: nextSources };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(top, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
  return top;
}

export async function probeClaudeQuota(cfg, { env = process.env, now, overrides = {} } = {}) {
  const startNow = typeof now === "number" ? now : Date.now();
  const quotaCfg = getQuotaPanelConfig(cfg);
  const meta = resolveMemberMeta(cfg, "claude");
  const cooldownMs = typeof overrides?.cooldownMs === "number" ? overrides.cooldownMs : CLAUDE_PROBE_COOLDOWN_MS;
  const timeoutMs = typeof overrides?.timeoutMs === "number" ? overrides.timeoutMs : CLAUDE_PROBE_TIMEOUT_MS;

  const buildCurrentItem = at => ({
    driver: "claude",
    ...meta,
    enabled: Boolean(quotaCfg.claude),
    ...collectClaude(quotaCfg, { force: true, now: at, overrides }),
  });

  if (!quotaCfg.claude) {
    return {
      ok: false,
      status: 403,
      disabled: true,
      reason: "尚未开启 Claude Code 额度显示，请先在「⚙ 开关设置」启用",
      hint: "",
      item: buildCurrentItem(startNow),
    };
  }
  if (!quotaCfg.claudeProbe) {
    return {
      ok: false,
      status: 403,
      probeDisabled: true,
      reason: "尚未开启「允许探测 Claude 额度」，请在「⚙ 开关设置」勾选后再探测",
      hint: "手动探测每次会发送一次极小的 Haiku 请求（约数百 token）",
      item: buildCurrentItem(startNow),
    };
  }
  if (claudeProbeState.running) {
    return {
      ok: false,
      status: 409,
      running: true,
      reason: "已有一次 Claude 额度探测正在进行中，请稍候",
      hint: "",
      item: buildCurrentItem(startNow),
    };
  }
  const st = getClaudeProbeState(startNow, cooldownMs);
  if (st.retryAfterSec > 0) {
    return {
      ok: false,
      status: 429,
      cooldown: true,
      retryAfterSec: st.retryAfterSec,
      reason: `探测冷却中，请 ${st.retryAfterSec} 秒后再试（两次探测间隔需满 60 秒）`,
      hint: "",
      item: buildCurrentItem(startNow),
    };
  }

  const exe = findClaudeForProbe(cfg, overrides);
  if (!exe) {
    return {
      ok: false,
      status: 200,
      reason: "未找到本机 claude.exe，无法执行探测",
      hint: "请确认已安装 Claude Code，或在 notify.json 的 Claude.exe 指定路径",
      item: buildCurrentItem(startNow),
    };
  }

  const stateDir = path.join(path.dirname(cfgPath()), "state");
  const cwd = overrides?.cwd || stateDir;
  fs.mkdirSync(cwd, { recursive: true });
  const spawnEnv = buildClaudeProbeEnv(cfg, env);
  const args = Array.isArray(overrides?.args) ? overrides.args : [...CLAUDE_PROBE_ARGS];

  claudeProbeState.running = true;
  claudeProbeState.startedAt = startNow;

  let stdout = "";
  let stderr = "";
  let exitCode = null;
  let timedOut = false;
  let spawnErr = null;

  try {
    await new Promise(resolve => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const ch = spawn(exe, args, { cwd, env: spawnEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const killer = setTimeout(() => {
        timedOut = true;
        try { ch.kill(); } catch {}
        if (ch.pid && process.platform === "win32") {
          execFile("taskkill.exe", ["/PID", String(ch.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => {});
        }
      }, timeoutMs);

      ch.stdin.on("error", () => {});
      ch.stdin.end("1\n");

      let outBytes = 0;
      let errBytes = 0;
      ch.stdout.on("data", chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        const remain = CLAUDE_PROBE_MAX_STDOUT_BYTES - outBytes;
        if (remain > 0) {
          stdout += (buf.length > remain ? buf.subarray(0, remain) : buf).toString("utf8");
          outBytes += Math.min(buf.length, remain);
        }
      });
      ch.stderr.on("data", chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        const remain = CLAUDE_PROBE_MAX_STDERR_BYTES - errBytes;
        if (remain > 0) {
          stderr += (buf.length > remain ? buf.subarray(0, remain) : buf).toString("utf8");
          errBytes += Math.min(buf.length, remain);
        }
      });
      ch.on("error", err => {
        clearTimeout(killer);
        spawnErr = err;
        done();
      });
      ch.on("close", code => {
        clearTimeout(killer);
        exitCode = code;
        done();
      });
    });
  } finally {
    claudeProbeState.running = false;
    const finishNow = typeof overrides?.nowAfter === "number"
      ? overrides.nowAfter
      : (typeof now === "number" ? now : Date.now());
    claudeProbeState.lastFinishedAt = finishNow;
  }

  const endNow = claudeProbeState.lastFinishedAt;
  if (spawnErr) {
    return {
      ok: false,
      status: 200,
      reason: "启动 claude.exe 探测进程失败",
      hint: "请检查 Claude Code 安装是否正常",
      item: buildCurrentItem(endNow),
    };
  }
  if (timedOut) {
    return {
      ok: false,
      status: 200,
      timedOut: true,
      reason: `探测超时（${Math.round(timeoutMs / 1000)} 秒），已中止后台进程`,
      hint: "请检查网络连接或稍后重试",
      item: buildCurrentItem(endNow),
    };
  }

  const parsed = parseClaudeProbeStream(stdout);
  if (parsed.fiveHour || parsed.sevenDay) {
    const filePath = resolveClaudeQuotaPath(overrides);
    writeClaudeProbeFile(filePath, parsed, endNow);
    cacheStore.delete("claude");
    const item = buildCurrentItem(endNow);
    return {
      ok: true,
      status: 200,
      source: "probe",
      updatedAt: endNow,
      usage: parsed.usage,
      item,
    };
  }

  const combinedErr = `${stderr}\n${stdout}`;
  const isAuthFail = parsed.authError || /not logged in|please run \/login|authentication_error|oauth token has expired/i.test(combinedErr);
  if (isAuthFail) {
    return {
      ok: false,
      status: 200,
      noRateLimitEvent: true,
      reason: "本机 Claude CLI 未登录或登录已失效，未获取到订阅额度",
      hint: "请先在本机登录 Claude 订阅账号后再探测",
      item: buildCurrentItem(endNow),
    };
  }
  if (exitCode !== 0 && !parsed.sawRateLimitEvent) {
    return {
      ok: false,
      status: 200,
      noRateLimitEvent: true,
      reason: `探测进程异常退出（代码 ${exitCode ?? "?"}），未收到额度事件`,
      hint: "请确认本机 Claude CLI 可正常执行 -p 无头调用",
      item: buildCurrentItem(endNow),
    };
  }
  return {
    ok: false,
    status: 200,
    noRateLimitEvent: true,
    reason: parsed.sawRateLimitEvent
      ? "收到了 rate_limit_event，但未包含 5 小时或周额度百分比"
      : "本次探测已完成，但未收到 rate_limit_event（通常为 API Key 账号，或服务端未下发订阅窗口额度）",
    hint: "仅 Claude 订阅账号（Pro / Max）会返回 5 小时与周额度窗口",
    usage: parsed.usage,
    item: buildCurrentItem(endNow),
  };
}

// 生成供用户手动复制进 ~/.claude/settings.json 的 statusLine 配置片段
export function buildClaudeStatusLineSnippet(roomDir = ROOM_DIR, nodeExe = process.execPath) {
  const scriptPath = path.join(roomDir, "claude-statusline.mjs");
  const cmd = `"${nodeExe}" "${scriptPath}"`;
  return {
    scriptPath,
    statePath: path.join(path.dirname(cfgPath()), "state", "claude-quota.json"),
    snippet: JSON.stringify({
      statusLine: {
        type: "command",
        command: cmd,
      },
    }, null, 2),
  };
}

// ---- 聚合入口（单家严格隔离，永不抛 500）----
export async function queryQuotaPanel(cfg, { force = false, env = process.env, now = Date.now(), overrides = {} } = {}) {
  const quotaCfg = getQuotaPanelConfig(cfg);
  const tasks = QUOTA_DRIVERS.map(async driver => {
    const meta = resolveMemberMeta(cfg, driver);
    const enabled = Boolean(quotaCfg[driver]);
    if (!enabled) {
      return {
        driver,
        ...meta,
        enabled: false,
        ok: false,
        stale: false,
        cached: false,
        unofficial: false,
        sourceLabel: "",
        updatedAt: null,
        checkedAt: now,
        reason: "已在设置中关闭",
        hint: "",
        kind: driver === "dsh" ? "balance" : driver === "agy" ? "buckets" : "windows",
      };
    }
    try {
      let res;
      if (driver === "codex") res = collectCodex(cfg, { force, now, overrides });
      else if (driver === "dsh") res = await collectDsh({ force, env, now, overrides });
      else if (driver === "agy") res = await collectAgy(quotaCfg, { force, now, overrides });
      else if (driver === "claude") res = collectClaude(quotaCfg, { force, now, overrides });
      else throw new Error("未知驱动");
      return { driver, ...meta, enabled: true, ...res };
    } catch {
      return {
        driver,
        ...meta,
        enabled: true,
        ok: false,
        stale: false,
        cached: false,
        unofficial: false,
        sourceLabel: "",
        updatedAt: null,
        checkedAt: now,
        reason: "查询时发生内部异常（已隔离，不影响其他成员）",
        hint: "",
        kind: driver === "dsh" ? "balance" : driver === "agy" ? "buckets" : "windows",
      };
    }
  });

  const settled = await Promise.allSettled(tasks);
  const items = settled.map((s, idx) => {
    if (s.status === "fulfilled") return s.value;
    const driver = QUOTA_DRIVERS[idx];
    const meta = resolveMemberMeta(cfg, driver);
    return {
      driver,
      ...meta,
      enabled: Boolean(quotaCfg[driver]),
      ok: false,
      stale: false,
      cached: false,
      unofficial: false,
      sourceLabel: "",
      updatedAt: null,
      checkedAt: now,
      reason: "查询异常",
      hint: "",
      kind: driver === "dsh" ? "balance" : driver === "agy" ? "buckets" : "windows",
    };
  });

  return {
    checkedAt: now,
    config: quotaCfg,
    items,
  };
}
