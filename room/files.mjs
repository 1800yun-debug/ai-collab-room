// SPDX-License-Identifier: GPL-3.0-or-later
// 白名单只读文件预览与资源管理器定位模块（F2 第三批 E2，2026-12-01）
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { DEFAULT_ROOM_DIR } from "./config.mjs";

export const ALLOWED_PREVIEW_EXTS = new Set([".md", ".txt", ".json", ".log", ".mjs"]);
export const ALLOWED_OPEN_DEFAULT_EXTS = new Set([".md", ".txt", ".log"]);
export const MAX_PREVIEW_BYTES = 512 * 1024;
const FORBIDDEN_RE = /['"\r\n\0]/;

function realPathSafe(p) {
  const fn = fs.realpathSync.native || fs.realpathSync;
  return fn(p);
}

function normWin(p) {
  return p.replace(/[\\/]+$/, "").toLowerCase();
}

// 收集白名单根目录：应用根目录 + 所有未归档房间的 cwd 和 extraDirs
export function collectWhitelistRoots(cfg, activeRoomNames) {
  const rawRoots = [DEFAULT_ROOM_DIR];
  for (const rn of activeRoomNames || []) {
    const rc = cfg?.rooms?.[rn];
    if (!rc || rc.archived) continue;
    if (typeof rc.cwd === "string" && rc.cwd.trim()) rawRoots.push(rc.cwd.trim());
    if (Array.isArray(rc.extraDirs)) {
      for (const d of rc.extraDirs) if (typeof d === "string" && d.trim()) rawRoots.push(d.trim());
    }
  }
  const realRoots = [];
  const seen = new Set();
  for (const r of rawRoots) {
    try {
      const rp = realPathSafe(path.resolve(r));
      const key = normWin(rp);
      if (!seen.has(key)) { seen.add(key); realRoots.push(rp); }
    } catch {}
  }
  return realRoots;
}

export function resolveWhitelistedPath(rawPath, cfg, activeRoomNames) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    const e = new Error("缺少 path 参数"); e.status = 400; throw e;
  }
  const s = rawPath.trim();
  if (FORBIDDEN_RE.test(s) || !/^[A-Za-z]:[\\/]/.test(s)) {
    const e = new Error("路径格式非法（须为 Windows 绝对路径且不含引号/换行）"); e.status = 400; throw e;
  }
  const resolved = path.resolve(s);
  let real;
  try { real = realPathSafe(resolved); }
  catch { const e = new Error("路径不存在：" + resolved); e.status = 404; throw e; }

  const roots = collectWhitelistRoots(cfg, activeRoomNames);
  const pLow = normWin(real);
  const ok = roots.some(root => {
    const rLow = normWin(root);
    return pLow === rLow || pLow.startsWith(rLow + "\\");
  });
  if (!ok) {
    const e = new Error("路径不在允许的白名单目录内：" + real); e.status = 403; throw e;
  }
  return real;
}

export function readPreviewFile(rawPath, cfg, activeRoomNames) {
  const real = resolveWhitelistedPath(rawPath, cfg, activeRoomNames);
  const st = fs.statSync(real);
  if (!st.isFile()) { const e = new Error("目标不是文件（可使用资源管理器定位）：" + real); e.status = 400; throw e; }
  const ext = path.extname(real).toLowerCase();
  if (!ALLOWED_PREVIEW_EXTS.has(ext)) {
    const e = new Error(`不支持预览 ${ext || "无扩展名"} 文件（仅支持 ${[...ALLOWED_PREVIEW_EXTS].join(" / ")}）`);
    e.status = 400; throw e;
  }
  if (st.size > MAX_PREVIEW_BYTES) {
    const e = new Error(`文件大小 ${Math.round(st.size / 1024)} KB 超过 512 KB 预览上限`);
    e.status = 413; throw e;
  }
  return {
    path: real,
    name: path.basename(real),
    ext,
    canOpenDefault: ALLOWED_OPEN_DEFAULT_EXTS.has(ext),
    size: st.size,
    content: fs.readFileSync(real, "utf8"),
  };
}

export function buildExplorerArgs(realPath) {
  return [`/select,${realPath}`];
}

// 仅在资源管理器中定位目标，绝不执行文件（F3b #41：去掉 windowsHide，避免资源管理器被 SW_HIDE 藏起）
export function locateInExplorer(rawPath, cfg, activeRoomNames, { dryrun = false } = {}) {
  const real = resolveWhitelistedPath(rawPath, cfg, activeRoomNames);
  const args = buildExplorerArgs(real);
  const isDry = Boolean(dryrun || process.env.ROOM_OPEN_DRYRUN === "1");
  if (!isDry) {
    const ch = spawn("explorer.exe", args, { detached: true, stdio: "ignore" });
    ch.unref();
  }
  return { ok: true, path: real, action: "reveal", args, dryrun: isDry };
}

// 用系统默认程序打开纯文本文件（F3b #40：仅开放 .md / .txt / .log，拒绝 .json / .mjs 等）
export function openWithDefaultApp(rawPath, cfg, activeRoomNames, { dryrun = false } = {}) {
  const real = resolveWhitelistedPath(rawPath, cfg, activeRoomNames);
  const st = fs.statSync(real);
  if (!st.isFile()) { const e = new Error("目标不是文件：" + real); e.status = 400; throw e; }
  const ext = path.extname(real).toLowerCase();
  if (!ALLOWED_OPEN_DEFAULT_EXTS.has(ext)) {
    const e = new Error(`不支持用默认程序打开 ${ext || "无扩展名"} 文件（仅开放 .md / .txt / .log）`);
    e.status = 403; throw e;
  }
  const isDry = Boolean(dryrun || process.env.ROOM_OPEN_DRYRUN === "1");
  if (!isDry) {
    const ch = spawn("explorer.exe", [real], { detached: true, stdio: "ignore" });
    ch.unref();
  }
  return { ok: true, path: real, action: "open", ext, dryrun: isDry };
}
