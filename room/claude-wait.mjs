// SPDX-License-Identifier: GPL-3.0-or-later
// 桌面端会话按房间等待 @自己 的新消息（11-21 起；12-01 F2 改读 notify.json 按房间 mode；F2.1 加心跳在线状态；F3d 加 --session）。
// 用法：node claude-wait.mjs --room=<房间名[,房间名2]> [--for=<Claude|Gemini|...>] [--label=<备注>] [--session=<会话id>]
//   - --room 必填，支持逗号分隔多个房间；不带 --room 直接报错退出（退出码 2）。
//   - --for 选填，默认 Claude，须在 SPEAKERS 中。
//   - --label 选填，给网页在线提示显示的备注（如 主会话）。
//   - --session 选填，仅写入 presence 给网页卡片展示与复制，不参与送达。
//   - 所有 AI 一视同仁：每次轮询重读 notify.json，仅当 rooms[R][AI] 解析为 wait 时接收；
//     不是 wait 时照旧把消息视为已读、不退出、不补发（不再读 claude-watch.json）。
//   - 每个房间独立游标：state/wait-<AI>-<房间名>.json（不读也不删旧的 claude-wait.state.json）。
//   - 在线心跳：每 30 秒写 state/presence-<AI>-<房间名>.json（{pid, startedAt, beatAt, label, session}），正常退出时删掉。
//   - 命中新消息时打印并退出（exit 0），退出即唤醒桌面会话。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSpeakers, roomPath, readRoom } from "./room.mjs";
import { loadCfg, effectiveMode, isValidSessionId } from "./config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(HERE, "state");

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = a.match(/^--([\w-]+)(?:=(.*))?$/s);
    if (!m) continue;
    if (m[2] !== undefined) o[m[1]] = m[2];
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) o[m[1]] = argv[++i];
    else o[m[1]] = true;
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
const rawRoom = typeof args.room === "string" ? args.room : "";
const rooms = [...new Set(rawRoom.split(/[,，]/).map(s => s.trim()).filter(Boolean))];
if (!rooms.length) {
  console.error([
    "claude-wait.mjs 必须带 --room=<房间名>（按房间接收，防串线）。",
    `例：& "${process.execPath}" "${fileURLToPath(import.meta.url)}" --room=示例房间`,
  ].join("\n"));
  process.exit(2);
}

const WHO = args.for === undefined ? "Claude" : String(args.for).trim();
const speakers = getSpeakers();
if (!speakers.includes(WHO)) {
  console.error("错误：--for 只能是 " + speakers.join(" / ") + "，收到：" + WHO);
  process.exit(1);
}
const LABEL = typeof args.label === "string" ? args.label.trim() : "";
let SESSION = "";
if (args.session !== undefined) {
  if (typeof args.session !== "string" || !args.session.trim()) {
    console.error("错误：--session 不能为空（仅允许 6-80 位字母/数字/横线）");
    process.exit(1);
  }
  SESSION = args.session.trim();
  if (!isValidSessionId(SESSION)) {
    console.error("错误：--session 格式非法（仅允许 6-80 位字母/数字/横线，不含引号换行）：" + SESSION);
    process.exit(1);
  }
}

for (const r of rooms) {
  try { roomPath(r); }
  catch (e) { console.error("错误：" + e.message); process.exit(1); }
}

fs.mkdirSync(STATE_DIR, { recursive: true });
const stateFile = r => path.join(STATE_DIR, `wait-${WHO}-${r}.json`);
const presenceFile = r => path.join(STATE_DIR, `presence-${WHO}-${r}.json`);
const startedAt = Date.now();
let presenceWritten = false;

function writePresence() {
  const beatAt = Date.now();
  const payload = JSON.stringify({ pid: process.pid, startedAt, beatAt, label: LABEL, session: SESSION }, null, 2);
  for (const r of rooms) {
    const f = presenceFile(r);
    const tmp = `${f}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, "utf8");
      fs.renameSync(tmp, f);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
  presenceWritten = true;
}

function cleanupPresence() {
  if (!presenceWritten) return;
  presenceWritten = false;
  for (const r of rooms) {
    const f = presenceFile(r);
    try {
      const cur = JSON.parse(fs.readFileSync(f, "utf8"));
      if (cur && cur.pid === process.pid) fs.unlinkSync(f);
    } catch {}
  }
}

function exitClean(code = 0) {
  cleanupPresence();
  process.exit(code);
}
process.on("SIGINT", () => exitClean(0));
process.on("SIGTERM", () => exitClean(0));
function loadLatest(r) {
  try {
    const v = JSON.parse(fs.readFileSync(stateFile(r), "utf8")).latest;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  } catch {}
  return null;
}
function saveLatest(r, latest) {
  fs.writeFileSync(stateFile(r), JSON.stringify({ latest }, null, 2));
}

const seen = {};
for (const r of rooms) {
  const saved = loadLatest(r);
  if (saved !== null) {
    seen[r] = saved;
  } else {
    let cur;
    try { cur = readRoom(r).latest; }
    catch (e) { console.error("错误：" + e.message); process.exit(1); }
    seen[r] = cur;
    saveLatest(r, cur);
  }
}

function tick() {
  let cfgErr = null;
  const c = loadCfg(e => { cfgErr = e; });
  if (cfgErr) {
    console.error(`[claude-wait] 读取配置失败，跳过本轮（不推游标）：${cfgErr.message}`);
    return;
  }
  const hits = [];
  for (const r of rooms) {
    let room;
    try { room = readRoom(r, seen[r]); } catch { continue; }
    const on = effectiveMode(c, r, WHO) === "wait";
    if (on) {
      for (const m of room.messages) {
        if (m.to.includes(WHO) && m.from !== WHO) hits.push(`房间 ${r} #${m.n} 来自 ${m.from} @${WHO}`);
      }
    }
    if (room.latest > seen[r]) {
      seen[r] = room.latest;
      saveLatest(r, room.latest);
    }
  }
  if (hits.length) { console.log(hits.join("\n")); exitClean(0); }
}
tick();
writePresence();
setInterval(writePresence, 30000);
setInterval(tick, 3000);
