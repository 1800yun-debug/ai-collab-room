// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 额度监控。由 notify.mjs 加载。
// 数据来源：codex 会话记录 ~/.codex/sessions/年/月/日/rollout-*-<会话>.jsonl 里的 rate_limits，
//   primary = 五小时窗口，secondary = 周窗口；used_percent 是已用百分比，resets_at 是重置时间（秒）。
// 额度按账号算，同一账号的哪个会话读到的都一样；这里读被唤起的那个会话自己的记录，换账号换会话也不会读错号。
// 配置：notify.json 的 GPT.quota（可被房间覆盖），false = 关闭。
//   pause5h / pauseWeek：唤起前已用到这个百分比就不唤起，在房间里代发一条“额度不足”；
//   warnRun：一帖用掉的五小时额度超过这个数就弹通知（多半是开了子代理或通读了房间）；
//   tightAt：五小时已用超过这个数时，在唤起提示里提醒她逐节落盘、不开子代理。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const QUOTA_DEFAULTS = { pause5h: 90, pauseWeek: 95, warnRun: 15, tightAt: 70 };
export function quotaCfg(c) { return c?.quota === false ? null : { ...QUOTA_DEFAULTS, ...(c?.quota || {}) }; }

const home = c => c?.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const desc = d => { try { return fs.readdirSync(d).sort().reverse(); } catch { return []; } };
const fileCache = new Map();

export function findRollout(session, c) {
  const hit = fileCache.get(session);
  if (hit && fs.existsSync(hit)) return hit;
  const root = path.join(home(c), "sessions");
  for (const y of desc(root)) for (const m of desc(path.join(root, y))) for (const d of desc(path.join(root, y, m))) {
    const dir = path.join(root, y, m, d);
    const f = desc(dir).find(n => n.endsWith(".jsonl") && n.includes(session));
    if (f) { const p = path.join(dir, f); fileCache.set(session, p); return p; }
  }
  return null;
}

function findRL(x) {
  if (!x || typeof x !== "object") return null;
  if (x.rate_limits?.primary) return x.rate_limits;
  for (const v of Object.values(x)) { const r = findRL(v); if (r) return r; }
  return null;
}

// 从文件末尾往前找最后一条 rate_limits；先读最后 1 MB，找不到再读整份
function lastRateLimits(file) {
  const size = fs.statSync(file).size;
  for (const chunk of [1 << 20, Infinity]) {
    const start = Math.max(0, size - chunk);
    const buf = Buffer.alloc(size - start);
    const fd = fs.openSync(file, "r");
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= (start > 0 ? 1 : 0); i--) { // 截断的第一行不要
      if (!lines[i].includes('"rate_limits"')) continue;
      try { const o = JSON.parse(lines[i]); const rl = findRL(o); if (rl) return { rl, at: o.timestamp ?? null }; } catch {}
    }
    if (start === 0) break;
  }
  return null;
}

const win = w => w && typeof w.used_percent === "number"
  ? { used: w.used_percent, resetsAt: w.resets_at ? w.resets_at * 1000 : null } : null;

// 返回 { h5:{used,resetsAt,reset?}, wk:{...}, at, file } 或 null（找不到记录）
export function readCodexQuota(session, c, now = Date.now()) {
  if (!session) return null;
  const file = findRollout(session, c); if (!file) return null;
  const r = lastRateLimits(file); if (!r) return null;
  // 记录里的数是上一次请求时的；重置时间已过，就按 0 算
  const eff = w => w && w.resetsAt && w.resetsAt <= now ? { ...w, used: 0, reset: true } : w;
  return { h5: eff(win(r.rl.primary)), wk: eff(win(r.rl.secondary)), at: r.at, file };
}

// F7：扫描 ~/.codex/sessions/ 下最近修改的 rollout-*.jsonl，返回最新含 rate_limits 的记录
export function readLatestCodexQuota(c, now = Date.now(), maxFiles = 12) {
  const root = path.join(home(c), "sessions");
  const candidates = [];
  for (const y of desc(root)) {
    for (const m of desc(path.join(root, y))) {
      for (const d of desc(path.join(root, y, m))) {
        const dir = path.join(root, y, m, d);
        let names = [];
        try { names = fs.readdirSync(dir); } catch { continue; }
        for (const n of names) {
          if (!n.endsWith(".jsonl") || !n.startsWith("rollout-")) continue;
          const full = path.join(dir, n);
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.size > 0) candidates.push({ full, name: n, mtimeMs: st.mtimeMs });
          } catch {}
        }
        if (candidates.length >= maxFiles * 2) break;
      }
      if (candidates.length >= maxFiles * 2) break;
    }
    if (candidates.length >= maxFiles * 2) break;
  }
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  const eff = w => w && w.resetsAt && w.resetsAt <= now ? { ...w, used: 0, reset: true } : w;
  for (const cand of candidates.slice(0, maxFiles)) {
    try {
      const r = lastRateLimits(cand.full);
      if (r) return { h5: eff(win(r.rl.primary)), wk: eff(win(r.rl.secondary)), at: r.at, file: cand.full, mtimeMs: cand.mtimeMs };
    } catch {}
  }
  return null;
}

// 本轮用量：同一窗口就相减；窗口在这一轮里重置过，就取重置后的已用数
function d1(b, a) {
  if (!a) return null; if (!b) return null;
  const same = b.resetsAt && a.resetsAt && Math.abs(b.resetsAt - a.resetsAt) < 10 * 60000 && !b.reset;
  return Math.round((same ? a.used - b.used : a.used) * 10) / 10;
}
export function quotaDelta(before, after) { return { h5: d1(before?.h5, after?.h5), wk: d1(before?.wk, after?.wk) }; }

const z = n => String(n).padStart(2, "0");
function when(ms, now = Date.now()) {
  if (!ms) return "";
  const d = new Date(ms), t = `${z(d.getHours())}:${z(d.getMinutes())}`;
  return ms - now < 20 * 3600000 ? t : `${z(d.getMonth() + 1)}-${z(d.getDate())} ${t}`;
}
export function fmtQuota(q, now = Date.now()) {
  if (!q) return "额度未知";
  const one = (name, w) => !w ? `${name}未知`
    : w.reset ? `${name}已重置（上次记录之后没再用过）`
    : `${name}已用 ${w.used}%${w.resetsAt ? `（${when(w.resetsAt, now)} 重置）` : ""}`;
  return `${one("五小时", q.h5)}，${one("周", q.wk)}`;
}
export function fmtDelta(d) {
  const s = v => v == null ? "?" : (v >= 0 ? "+" : "") + v + "%";
  return `本轮 五小时 ${s(d.h5)} · 周 ${s(d.wk)}`;
}

// 超过暂停线时返回原因和挡住它的那个窗口，否则 null
export function overLimit(q, qc) {
  if (!q || !qc) return null;
  if (q.wk && q.wk.used >= qc.pauseWeek) return { why: `周额度已用 ${q.wk.used}%（暂停线 ${qc.pauseWeek}%）`, w: q.wk };
  if (q.h5 && q.h5.used >= qc.pause5h) return { why: `五小时额度已用 ${q.h5.used}%（暂停线 ${qc.pause5h}%）`, w: q.h5 };
  return null;
}

export function appendQuotaLog(dir, rec) {
  try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, "quota.jsonl"), JSON.stringify(rec) + "\n"); } catch {}
}
