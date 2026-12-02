// SPDX-License-Identifier: GPL-3.0-or-later
// F7：Claude Code statusLine 额度接收脚本（只读 stdin，原子写入 state/claude-quota.json）。
// 本脚本绝不修改 ~/.claude/settings.json，仅在用户手动配置 statusLine 后由 Claude Code 调用。
// 只提取非敏感的 rate_limits（5 小时 / 7 天窗口百分比与重置时间）与模型名，不保存对话内容或凭据。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_STDIN_BYTES = 256 * 1024;
const READ_TIMEOUT_MS = 1500;

function parseOutPath(argv) {
  for (const arg of argv) {
    if (arg.startsWith("--out=")) {
      const v = arg.slice("--out=".length).trim();
      if (v) return path.resolve(v);
    }
  }
  return path.join(HERE, "state", "claude-quota.json");
}

function readStdinSafe() {
  return new Promise(resolve => {
    if (process.stdin.isTTY) { resolve(""); return; }
    let done = false;
    const chunks = [];
    let total = 0;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch {}
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, READ_TIMEOUT_MS);
    process.stdin.on("data", chunk => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remain = MAX_STDIN_BYTES - total;
      if (remain <= 0) { finish(); return; }
      chunks.push(buf.length > remain ? buf.subarray(0, remain) : buf);
      total += Math.min(buf.length, remain);
      if (total >= MAX_STDIN_BYTES) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

function pickWindow(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pct = Number(raw.used_percentage ?? raw.usedPct);
  if (!Number.isFinite(pct)) return null;
  const resetRaw = Number(raw.resets_at ?? raw.resetsAt);
  return {
    used_percentage: Math.max(0, Math.min(100, Math.round(pct * 10) / 10)),
    resets_at: Number.isFinite(resetRaw) && resetRaw > 0 ? resetRaw : null,
  };
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

async function main() {
  const outPath = parseOutPath(process.argv.slice(2));
  const rawText = (await readStdinSafe()).trim();
  if (!rawText) return;

  let payload;
  try { payload = JSON.parse(rawText); } catch { return; }
  if (!payload || typeof payload !== "object") return;

  const rl = payload.rate_limits && typeof payload.rate_limits === "object" ? payload.rate_limits : null;
  const fiveHour = pickWindow(rl?.five_hour);
  const sevenDay = pickWindow(rl?.seven_day);
  const modelName = String(payload.model?.display_name || payload.model?.id || "").trim().slice(0, 80);

  let prev = null;
  try {
    if (fs.existsSync(outPath)) {
      const parsed = JSON.parse(fs.readFileSync(outPath, "utf8").replace(/^\uFEFF/, ""));
      if (parsed && typeof parsed === "object") prev = parsed;
    }
  } catch {}
  const prevHasValid = Boolean(prev && (prev.five_hour || prev.seven_day));
  const prevUpdatedAt = Number(prev?.updatedAt) || 0;
  const now = Date.now();

  if (fiveHour || sevenDay) {
    const entry = {
      updatedAt: now,
      source: "statusLine",
      hasRateLimits: true,
      model: modelName || undefined,
      five_hour: fiveHour,
      seven_day: sevenDay,
    };
    const nextSources = {
      ...(prev?.sources && typeof prev.sources === "object" ? prev.sources : {}),
      ...(prevHasValid && prev.source && !prev?.sources?.[prev.source] ? {
        [prev.source]: {
          updatedAt: prevUpdatedAt,
          source: prev.source,
          model: prev.model || undefined,
          five_hour: prev.five_hour || null,
          seven_day: prev.seven_day || null,
        },
      } : {}),
      statusLine: entry,
    };
    // 比较 updatedAt，谁新就在顶层展示谁（防止旧时间戳覆写更新的数据）
    const top = (prevHasValid && prevUpdatedAt > now)
      ? {
          updatedAt: prevUpdatedAt,
          source: prev.source || "statusLine",
          hasRateLimits: true,
          model: prev.model || undefined,
          five_hour: prev.five_hour || null,
          seven_day: prev.seven_day || null,
          sources: nextSources,
        }
      : { ...entry, sources: nextSources };
    atomicWriteJson(outPath, top);
    const parts = [];
    if (fiveHour) parts.push(`5h ${Math.round(fiveHour.used_percentage)}%`);
    if (sevenDay) parts.push(`7d ${Math.round(sevenDay.used_percentage)}%`);
    process.stdout.write(`Claude ${parts.join(" · ")}\n`);
    return;
  }

  // 尚无 rate_limits 时不覆盖已有有效缓存；若尚无缓存则落盘标记，便于界面提示原因
  if (!prevHasValid) {
    atomicWriteJson(outPath, {
      updatedAt: now,
      source: "statusLine",
      hasRateLimits: false,
      model: modelName || undefined,
      five_hour: null,
      seven_day: null,
    });
  }
}

main().catch(() => {});
