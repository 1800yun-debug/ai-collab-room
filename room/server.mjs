// SPDX-License-Identifier: GPL-3.0-or-later
// 协作房间的本地服务端。只监听 127.0.0.1。
// 启动：node server.mjs   然后打开 http://127.0.0.1:47810
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, listRooms, listArchived, readRoom, post, createRoom, archiveRoom, unarchiveRoom } from "./room.mjs";
import { initNotify, scan, recentEvents, runStatus, quotaStatus, markSeen, killRun, bootstrapAgent } from "./notify.mjs";
import { ensureConfigInitialized, hasAnyConfiguredMember, loadCfg, resolveMode, isPaused, setPaused, roomModesSummary, readRoomPresence, setRoomAgentMode, getRoomConfigView, validateAndSaveRoomConfig, markRoomArchived, markRoomUnarchived, getUser, getAllMembers, getMember, saveMembersConfig, getModelPresets, saveModelPresets, getQuotaPanelConfig, saveQuotaPanelConfig, readCodexModelsCache, DRIVER_MODEL_RULES, DRIVER_EFFORTS, BOOTSTRAP_DRIVERS, ROOM_DIR } from "./config.mjs";
import { queryQuotaPanel, probeClaudeQuota, buildClaudeStatusLineSnippet } from "./quota-panel.mjs";
import { buildOnboarding } from "./onboarding.mjs";
import { readPreviewFile, locateInExplorer, openWithDefaultApp } from "./files.mjs";

const PORT = +(process.env.ROOM_PORT || 47810);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOOT_ID = `${Date.now()}-${process.pid}`;
const OK_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
fs.mkdirSync(ROOT, { recursive: true });
const INIT_STATE = ensureConfigInitialized();
if (INIT_STATE.created) console.log(`首次运行，已自动初始化配置：${INIT_STATE.path}`);

const clients = new Set();
let timer = null;
const changedRooms = new Set();
let listChanged = false;
function broadcast(payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const c of clients) c.write(line);
}
initNotify();
fs.watch(ROOT, (_ev, filename) => {
  if (typeof filename === "string") {
    if (filename.endsWith(".lock")) return;
    if (filename.endsWith(".md")) changedRooms.add(filename.slice(0, -3));
    else listChanged = true;
  } else {
    listChanged = true;
  }
  clearTimeout(timer);
  timer = setTimeout(() => {
    try { scan(); } catch (e) { console.error("提醒扫描出错：", e.message); }
    const rs = [...changedRooms];
    const hasList = listChanged;
    changedRooms.clear();
    listChanged = false;
    if (rs.length) {
      for (const rn of rs) broadcast({ room: rn });
      if (hasList) broadcast({ list: true });
    } else {
      broadcast({ list: true });
    }
  }, 150);
});

function send(res, code, obj) { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise((ok, bad) => {
    let s = ""; req.setEncoding("utf8");
    req.on("data", d => { s += d; if (s.length > 64000) { bad(new Error("太长")); req.destroy(); } });
    req.on("end", () => { try { ok(JSON.parse(s || "{}")); } catch { bad(new Error("不是 JSON")); } });
  });
}

http.createServer(async (req, res) => {
  // 只认本机地址，挡掉别的网页借浏览器往这里发请求
  if (!OK_HOSTS.has(req.headers.host)) return send(res, 403, { error: "host" });
  if (req.method === "POST" && req.headers.origin && !OK_HOSTS.has(req.headers.origin.replace(/^https?:\/\//, ""))) return send(res, 403, { error: "origin" });
  const u = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && u.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "frame-ancestors 'self' http://127.0.0.1:47812",
      });
      return res.end(fs.readFileSync(path.join(HERE, "index.html")));
    }
    if (req.method === "GET" && u.pathname === "/api/notify") return send(res, 200, recentEvents());
    if (req.method === "GET" && u.pathname === "/api/status") {
      const c = loadCfg();
      const names = listRooms().map(r => r.name);
      const qRoom = u.searchParams.get("room");
      const validRoom = qRoom && names.includes(qRoom) ? qRoom : null;
      return send(res, 200, {
        bootId: BOOT_ID,
        firstRun: INIT_STATE.created,
        needsSetup: !hasAnyConfiguredMember(c),
        paused: isPaused(c),
        user: getUser(c),
        members: getAllMembers(c),
        modelPresets: getModelPresets(c),
        modelRules: DRIVER_MODEL_RULES,
        driverEfforts: DRIVER_EFFORTS,
        codexCache: readCodexModelsCache(c),
        quotaPanel: getQuotaPanelConfig(c),
        runs: runStatus(),
        quota: quotaStatus(),
        modes: roomModesSummary(c, names),
        presence: validRoom ? readRoomPresence(validRoom, c) : {},
        ...(validRoom ? { claudeMode: resolveMode(c.rooms?.[validRoom], "Claude") } : {}),
      });
    }
    if (req.method === "GET" && u.pathname === "/api/members") {
      const c = loadCfg();
      return send(res, 200, { user: getUser(c), members: getAllMembers(c) });
    }
    if (req.method === "POST" && u.pathname === "/api/members") {
      const b = await body(req);
      const saved = saveMembersConfig(b);
      broadcast({ list: true, membersChanged: true });
      return send(res, 200, saved);
    }
    if (req.method === "GET" && u.pathname === "/api/model-presets") {
      const c = loadCfg();
      return send(res, 200, { modelPresets: getModelPresets(c), modelRules: DRIVER_MODEL_RULES, codexCache: readCodexModelsCache(c) });
    }
    if (req.method === "GET" && u.pathname === "/api/codex-cache") {
      return send(res, 200, readCodexModelsCache(loadCfg()));
    }
    if (req.method === "POST" && u.pathname === "/api/model-presets") {
      const b = await body(req);
      const saved = saveModelPresets(b);
      broadcast({ list: true, presetsChanged: true });
      return send(res, 200, saved);
    }
    if (req.method === "GET" && u.pathname === "/api/quota-panel") {
      const force = u.searchParams.get("force") === "1" || u.searchParams.get("force") === "true";
      const data = await queryQuotaPanel(loadCfg(), { force });
      return send(res, 200, data);
    }
    if (req.method === "POST" && u.pathname === "/api/quota-claude-probe") {
      const result = await probeClaudeQuota(loadCfg());
      const { status, ...payload } = result;
      return send(res, status || 200, payload);
    }
    if (req.method === "GET" && u.pathname === "/api/quota-settings") {
      const c = loadCfg();
      const nodeExe = typeof c.nodeExe === "string" && c.nodeExe.trim() ? c.nodeExe.trim() : process.execPath;
      return send(res, 200, {
        quotaPanel: getQuotaPanelConfig(c),
        claudeStatusLine: buildClaudeStatusLineSnippet(ROOM_DIR, nodeExe),
      });
    }
    if (req.method === "POST" && u.pathname === "/api/quota-settings") {
      const b = await body(req);
      const saved = saveQuotaPanelConfig(b);
      broadcast({ list: true, quotaConfigChanged: true });
      return send(res, 200, saved);
    }
    if (req.method === "POST" && u.pathname === "/api/pause") {
      const b = await body(req);
      if (typeof b.paused !== "boolean") return send(res, 400, { error: "paused 必须是布尔值" });
      const next = setPaused(b.paused);
      broadcast({ list: true });
      return send(res, 200, { ok: true, paused: next });
    }
    if (req.method === "POST" && u.pathname === "/api/claude-watch") {
      const b = await body(req);
      if (!b.room) return send(res, 400, { error: "缺少 room 参数" });
      readRoom(b.room); // 校验房间存在
      const curMode = resolveMode(loadCfg().rooms?.[b.room], "Claude");
      if (curMode === "headless") return send(res, 400, { error: "本房间 Claude 当前为后台唤起（headless），不能用桌面等待开关覆盖" });
      const nextMode = b.enabled ? "wait" : "off";
      setRoomAgentMode(b.room, "Claude", nextMode);
      return send(res, 200, { room: b.room, mode: nextMode, enabled: nextMode === "wait" });
    }
    if (req.method === "GET" && u.pathname === "/api/onboarding") {
      const room = u.searchParams.get("room");
      const ai = u.searchParams.get("ai");
      const kind = u.searchParams.get("kind");
      const roomData = readRoom(room);
      return send(res, 200, buildOnboarding({ room, ai, kind, cfg: loadCfg(), roomData }));
    }
    if (req.method === "GET" && u.pathname === "/api/room-config") {
      const room = u.searchParams.get("room");
      readRoom(room);
      const activeNames = listRooms().map(r => r.name);
      return send(res, 200, getRoomConfigView(loadCfg(), room, activeNames));
    }
    if (req.method === "POST" && u.pathname === "/api/room-config") {
      const b = await body(req);
      if (!b.room) return send(res, 400, { error: "缺少 room 参数" });
      readRoom(b.room);
      const activeNames = listRooms().map(r => r.name);
      const view = validateAndSaveRoomConfig(b.room, b.cfg, { activeRoomNames: activeNames, force: !!b.force });
      return send(res, 200, view);
    }
    if (req.method === "POST" && u.pathname === "/api/room/archive") {
      const b = await body(req);
      if (!b.room) return send(res, 400, { error: "缺少 room 参数" });
      if (runStatus().some(r => r.room === b.room)) {
        return send(res, 409, { error: `房间「${b.room}」有任务正在运行，请等任务结束后再归档` });
      }
      archiveRoom(b.room);
      markRoomArchived(b.room);
      broadcast({ list: true });
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && u.pathname === "/api/room/unarchive") {
      const b = await body(req);
      if (!b.room) return send(res, 400, { error: "缺少 room 参数" });
      unarchiveRoom(b.room);
      markSeen(b.room, readRoom(b.room).latest);
      markRoomUnarchived(b.room);
      broadcast({ list: true });
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && u.pathname === "/api/run/kill") {
      const b = await body(req);
      if (!b.key) return send(res, 400, { error: "缺少 key 参数" });
      return send(res, 200, killRun(b.key));
    }
    if (req.method === "POST" && u.pathname === "/api/session/bootstrap") {
      const b = await body(req);
      if (!b.room) return send(res, 400, { error: "缺少 room 参数" });
      const ai = typeof b.ai === "string" && b.ai.trim() ? b.ai.trim() : "GPT";
      const mem = getMember(loadCfg(), ai);
      if (!mem) return send(res, 400, { error: "未知成员：" + ai });
      if (!BOOTSTRAP_DRIVERS.has(mem.driver)) return send(res, 400, { error: `${mem.name} (${ai}) 的驱动为 ${mem.driver}，不支持新建专用会话` });
      const ret = bootstrapAgent(b.room, ai, {
        onBound: info => broadcast({ list: true, bootstrap: { ...info, bound: true, done: false } }),
        onDone: info => broadcast({ list: true, bootstrap: { ...info, done: true } }),
      });
      return send(res, 200, ret);
    }
    if (req.method === "GET" && u.pathname === "/api/file") {
      const activeNames = listRooms().map(r => r.name);
      return send(res, 200, readPreviewFile(u.searchParams.get("path"), loadCfg(), activeNames));
    }
    if (req.method === "POST" && u.pathname === "/api/open") {
      const b = await body(req);
      const activeNames = listRooms().map(r => r.name);
      const dryrun = u.searchParams.has("dryrun") && u.searchParams.get("dryrun") !== "0" || b.dryrun === true;
      const action = b.action === "open" ? "open" : "reveal";
      if (action === "open") return send(res, 200, openWithDefaultApp(b.path, loadCfg(), activeNames, { dryrun }));
      return send(res, 200, locateInExplorer(b.path, loadCfg(), activeNames, { dryrun }));
    }
    if (req.method === "GET" && u.pathname === "/api/rooms") {
      return send(res, 200, u.searchParams.get("archived") === "1" ? listArchived() : listRooms());
    }
    if (req.method === "GET" && u.pathname === "/api/room") {
      return send(res, 200, readRoom(u.searchParams.get("name"), +(u.searchParams.get("since") || 0), { archived: u.searchParams.get("archived") === "1" }));
    }
    if (req.method === "GET" && u.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ hello: true, bootId: BOOT_ID })}\n\n`);
      clients.add(res); req.on("close", () => clients.delete(res)); return;
    }
    if (req.method === "POST" && u.pathname === "/api/post") {
      const b = await body(req);
      const userId = getUser(loadCfg()).id;
      return send(res, 200, { n: post(b.room, { from: userId, to: Array.isArray(b.to) ? b.to : [], text: b.text }) });
    }
    if (req.method === "POST" && u.pathname === "/api/new") {
      const b = await body(req);
      createRoom(b.room, b.title);
      markSeen(b.room, 0);
      broadcast({ list: true });
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: "not found" });
  } catch (e) { send(res, e.status || 400, { error: e.message, ...(e.conflicts ? { conflicts: e.conflicts } : {}) }); }
}).listen(PORT, "127.0.0.1", () => console.log(`房间小窗口：http://127.0.0.1:${PORT}`));
