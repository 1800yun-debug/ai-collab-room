// SPDX-License-Identifier: GPL-3.0-or-later
// 协作房间 Neutralino 托盘壳（F3 / F4a / F4b：可移植路径、服务托管、iframe 嵌入、托盘、面板设置与成员管理）
(() => {
  "use strict";

  const DRIVER_OPTS = [
    { v: "none", t: "none（桌面等待）" },
    { v: "claude", t: "claude" },
    { v: "codex", t: "codex" },
    { v: "agy", t: "agy" },
    { v: "dsh", t: "dsh" },
  ];
  const PRESET_DRIVERS = ["codex", "claude", "agy", "dsh"];
  const MODEL_NAME_RE = /^[\w.-]{1,60}$/;
  // 写法规则与例子由服务端 config.mjs 的 DRIVER_MODEL_RULES 下发（单一真源）
  let spModelRules = {};
  function getShellModelRule(driver) {
    return spModelRules[driver] || { example: "", hint: "原样传给你的框架", usualDesc: "", pattern: "" };
  }
  function checkShellModelSoft(driver, model) {
    const s = String(model ?? "").trim();
    if (!s) return "";
    const rule = getShellModelRule(driver);
    if (!rule.pattern) return "";
    try {
      if (new RegExp(rule.pattern, "i").test(s)) return "";
    } catch { return ""; }
    return `${driver} CLI 通常写作 ${rule.usualDesc}，当前填写的「${s}」不太像常见写法，确定要用吗？`;
  }
  let userName = "我";
  let memberNames = { Claude: "Claude", GPT: "GPT", Gemini: "Gemini", DSH: "DSH" };
  const dispName = id => memberNames[id] || String(id || "");
  const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const DEFAULT_SETTINGS = {
    closeAction: "tray",      // "tray" | "exit"
    autoStart: false,         // 默认关，仅用户手动勾选才写注册表
    startMinimized: false,
    notifyMention: true,
    rememberBounds: true,
    theme: "auto",            // "auto" | "light" | "dark"
  };

  function parseCliArgs(argv) {
    const out = {};
    for (const raw of argv || []) {
      const m = String(raw).match(/^--([\w-]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
    return out;
  }

  const cli = parseCliArgs(window.NL_ARGS);
  const parsedPort = Number(cli["room-port"] || 47810);
  const ROOM_PORT = Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535 ? parsedPort : 47810;
  const ROOM_ORIGIN = `http://127.0.0.1:${ROOM_PORT}`;
  // Windows 下 Neutralino 注入的 NL_PATH / NL_ARGS 会把中文路径按 ANSI 弄乱，
  // 因此 baseDir 与 nodeExe 由启动脚本写入 UTF-8 的 panel/panel.json，壳通过相对路径读取（F4b）。
  const rawSub = String(cli["room-sub"] || "room").trim();
  const ROOM_SUB = /^[A-Za-z0-9._-]+$/.test(rawSub) && rawSub !== "." && rawSub !== ".." ? rawSub : "room";
  let baseDir = "";
  let roomDir = "";
  let panelNodeExe = "";
  const START_HIDDEN = cli["start-hidden"] === "1";

  const $ = id => document.getElementById(id);
  const frame = $("room-frame");
  const overlay = $("overlay");
  const ovTitle = $("ov-title");
  const ovDesc = $("ov-desc");
  const ovActions = $("ov-actions");
  const ovRestart = $("ov-restart");
  const settingsDlg = $("settings-modal");
  const sCloseAction = $("s-close-action");
  const sTheme = $("s-theme");
  const sAutoStart = $("s-auto-start");
  const sStartMin = $("s-start-min");
  const sNotify = $("s-notify");
  const sBounds = $("s-bounds");
  const sMsg = $("s-msg");
  const tabGeneral = $("tab-general");
  const tabMembers = $("tab-members");
  const tabModels = $("tab-models");
  const tabQuota = $("tab-quota");
  const smUId = $("sm-u-id");
  const smUName = $("sm-u-name");
  const smUColor = $("sm-u-color");
  const smList = $("sm-list");
  const smNewId = $("sm-new-id");
  const smNewName = $("sm-new-name");
  const smNewColor = $("sm-new-color");
  const smNewDriver = $("sm-new-driver");
  const smAddBtn = $("sm-add-btn");
  const smSaveBtn = $("sm-save");
  const smMsg = $("sm-msg");
  const spList = $("sp-list");
  const spSaveBtn = $("sp-save");
  const spMsg = $("sp-msg");
  const sqCodex = $("sq-codex");
  const sqDsh = $("sq-dsh");
  const sqAgy = $("sq-agy");
  const sqAgyRpc = $("sq-agy-rpc");
  const sqAgyRpcWrap = $("sq-agy-rpc-wrap");
  const sqClaude = $("sq-claude");
  const sqClaudeProbe = $("sq-claude-probe");
  const sqClaudeProbeWrap = $("sq-claude-probe-wrap");
  const sqClaudeCode = $("sq-claude-code");
  const sqCopyClaude = $("sq-copy-claude");
  const sqSaveBtn = $("sq-save");
  const sqMsg = $("sq-msg");
  const shellConfirmDlg = $("shell-confirm-dlg");
  const scTitle = $("sc-title");
  const scBody = $("sc-body");
  const scCancel = $("sc-cancel");
  const scOk = $("sc-ok");

  let settings = { ...DEFAULT_SETTINGS };
  let ownedProc = null;      // { id, pid }，仅记录由本壳拉起的 server.mjs
  let exiting = false;
  let starting = false;
  let atYunTotal = 0;
  let lastMentionRoom = "";
  let isPaused = false;
  let activeRuns = [];
  let lastTraySig = "";
  let boundsTimer = null;

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function showOverlay(title, desc, canRestart = false) {
    ovTitle.textContent = title;
    ovDesc.textContent = desc || "";
    ovActions.style.display = canRestart ? "flex" : "none";
    overlay.classList.add("show");
  }

  function hideOverlay() {
    overlay.classList.remove("show");
  }

  function applyTheme(val) {
    const v = (val === "light" || val === "dark") ? val : "auto";
    if (v === "light" || v === "dark") document.documentElement.dataset.theme = v;
    else delete document.documentElement.dataset.theme;
    postToRoom({ type: "theme", value: v });
  }

  // ---- 设置持久化（全 ASCII JSON 存 Neutralino.storage）----
  async function loadSettings() {
    try {
      const raw = await Neutralino.storage.getData("panelSettings");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        settings = {
          closeAction: parsed.closeAction === "exit" ? "exit" : "tray",
          autoStart: Boolean(parsed.autoStart),
          startMinimized: Boolean(parsed.startMinimized),
          notifyMention: parsed.notifyMention !== false,
          rememberBounds: parsed.rememberBounds !== false,
          theme: (parsed.theme === "light" || parsed.theme === "dark") ? parsed.theme : "auto",
        };
      }
    } catch {
      settings = { ...DEFAULT_SETTINGS };
    }
  }

  async function saveSettings() {
    try {
      await Neutralino.storage.setData("panelSettings", JSON.stringify(settings));
    } catch (e) {
      console.error("保存 panelSettings 失败：", e);
    }
  }

  // ---- 开机自启（通过纯 ASCII 命令调 autostart.ps1，避免 cmd.exe 中文乱码；仅用户手动操作才写注册表）----
  async function queryAutoStart() {
    try {
      const r = await Neutralino.os.execCommand("powershell.exe -NoProfile -ExecutionPolicy Bypass -File autostart.ps1 status");
      return Boolean(r && r.exitCode === 0 && /\bON\b/.test(r.stdOut || ""));
    } catch {
      return false;
    }
  }

  async function setAutoStartRegistry(enable) {
    const act = enable ? "on" : "off";
    const r = await Neutralino.os.execCommand(`powershell.exe -NoProfile -ExecutionPolicy Bypass -File autostart.ps1 ${act}`);
    if (!r || r.exitCode !== 0) {
      throw new Error((r?.stdErr || "修改开机启动项失败").trim());
    }
  }

  // ---- 窗口位置与尺寸记忆（严格过滤最小化/离屏假坐标）----
  function isValidBounds(b) {
    return b &&
      Number.isFinite(b.x) && Number.isFinite(b.y) &&
      Number.isFinite(b.width) && Number.isFinite(b.height) &&
      b.x > -5000 && b.x < 10000 &&
      b.y > -3000 && b.y < 6000 &&
      b.width >= 720 && b.width <= 4000 &&
      b.height >= 500 && b.height <= 3000;
  }

  async function restoreWindowBounds() {
    if (!settings.rememberBounds) return;
    try {
      const raw = await Neutralino.storage.getData("windowBounds");
      const b = JSON.parse(raw);
      if (!isValidBounds(b)) return;
      await Neutralino.window.setSize({ width: Math.round(b.width), height: Math.round(b.height) });
      await Neutralino.window.move(Math.round(b.x), Math.round(b.y));
    } catch {}
  }

  async function saveWindowBounds() {
    if (!settings.rememberBounds) return;
    try {
      const vis = await Neutralino.window.isVisible();
      if (!vis) return;
      let min = false;
      try { min = await Neutralino.window.isMinimized(); } catch {}
      if (min) return;
      const pos = await Neutralino.window.getPosition();
      const sz = await Neutralino.window.getSize();
      const b = { x: pos.x, y: pos.y, width: sz.width, height: sz.height };
      if (!isValidBounds(b)) return;
      await Neutralino.storage.setData("windowBounds", JSON.stringify(b));
    } catch {}
  }

  function scheduleSaveBounds() {
    if (!settings.rememberBounds) return;
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => { saveWindowBounds(); }, 800);
  }

  // ---- 服务托管 ----
  async function probeServer(timeoutMs = 1500) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      await fetch(`${ROOM_ORIGIN}/api/status`, { mode: "no-cors", cache: "no-store", signal: ac.signal });
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadPanelConfig() {
    try {
      const txt = await Neutralino.filesystem.readFile("panel.json");
      const cfg = JSON.parse(txt);
      if (cfg && typeof cfg === "object") {
        if (typeof cfg.baseDir === "string" && cfg.baseDir.trim()) {
          baseDir = cfg.baseDir.trim().replace(/[\\/]+$/, "");
          roomDir = `${baseDir}\\${ROOM_SUB}`;
        }
        if (typeof cfg.nodeExe === "string" && cfg.nodeExe.trim()) {
          panelNodeExe = cfg.nodeExe.trim();
        }
      }
    } catch (e) {
      console.error("读取 panel.json 失败：", e);
    }
  }

  async function readNodeExe() {
    if (roomDir) {
      try {
        const txt = await Neutralino.filesystem.readFile(`${roomDir}\\notify.json`);
        const cfg = JSON.parse(txt);
        if (cfg && typeof cfg.nodeExe === "string" && cfg.nodeExe.trim()) {
          return cfg.nodeExe.trim();
        }
      } catch {}
    }
    if (panelNodeExe) return panelNodeExe;
    return "node";
  }

  async function stopOwnedServer() {
    if (!ownedProc) return;
    const proc = ownedProc;
    ownedProc = null;
    try { await Neutralino.os.updateSpawnedProcess(proc.id, "exit"); } catch {}
    if (proc.pid) {
      try { await Neutralino.os.execCommand(`taskkill.exe /PID ${proc.pid} /T /F`); } catch {}
    }
  }

  async function startOwnedServer() {
    if (!roomDir) await loadPanelConfig();
    if (!roomDir) {
      throw new Error("未找到 panel.json（请通过“启动面板.vbs”或“房间面板.cmd”启动面板）");
    }
    const nodeExe = await readNodeExe();
    const serverScript = `${roomDir}\\server.mjs`;
    const cmd = ROOM_PORT === 47810
      ? `"${nodeExe}" "${serverScript}"`
      : `cmd.exe /c "set ROOM_PORT=${ROOM_PORT}&& "${nodeExe}" "${serverScript}""`;
    const proc = await Neutralino.os.spawnProcess(cmd, { cwd: roomDir });
    ownedProc = { id: proc.id, pid: proc.pid };
    for (let i = 0; i < 40; i++) {
      if (exiting || !ownedProc) return false;
      if (await probeServer(800)) return true;
      await sleep(250);
    }
    return false;
  }

  function loadIframe() {
    const target = `${ROOM_ORIGIN}/`;
    if (frame.src === target) {
      frame.src = `${ROOM_ORIGIN}/?t=${Date.now()}`;
    } else {
      frame.src = target;
    }
  }

  async function ensureServer() {
    if (starting || exiting) return;
    starting = true;
    try {
      showOverlay("正在连接房间服务…", `检查 ${ROOM_ORIGIN}`, false);
      if (await probeServer()) {
        loadIframe();
        return;
      }
      showOverlay("正在启动房间服务…", roomDir ? `${roomDir}\\server.mjs` : "server.mjs", false);
      const ok = await startOwnedServer();
      if (ok) {
        loadIframe();
      } else {
        await stopOwnedServer();
        showOverlay("房间服务启动失败", `等待 ${ROOM_ORIGIN} 超时，请检查 node 路径或端口占用。`, true);
      }
    } catch (e) {
      await stopOwnedServer();
      showOverlay("房间服务启动失败", String(e?.message || e || "未知错误"), true);
    } finally {
      starting = false;
    }
  }

  // ---- 托盘 ----
  async function refreshTray(force = false) {
    const icon = atYunTotal > 0 ? "/resources/icons/tray-dot.png" : "/resources/icons/tray.png";
    const openText = atYunTotal > 0 ? `打开面板（${atYunTotal} 条 @${userName}）` : "打开面板";
    const menuItems = [{ id: "open", text: openText }];
    if (lastMentionRoom && atYunTotal > 0) {
      menuItems.push({ id: "goto-mention", text: `查看最新 @${userName}：${lastMentionRoom}` });
    }
    menuItems.push(
      { id: "pause", text: "暂停全部自动唤起", isChecked: isPaused },
      { id: "settings", text: "面板设置" },
      { id: "sep1", text: "-" },
      { id: "quit", text: "退出" }
    );
    const sig = JSON.stringify({ icon, menuItems });
    if (!force && sig === lastTraySig) return;
    lastTraySig = sig;
    try {
      await Neutralino.os.setTray({ icon, menuItems });
    } catch (e) {
      console.error("setTray 失败：", e);
    }
  }

  async function showAndFocus() {
    try { await Neutralino.window.unminimize(); } catch {}
    try { await Neutralino.window.show(); } catch {}
    // F3 上线时修（12-01）：Neutralino 以 hidden 启动时，窗口可能被放到屏幕外（实测 26214,-26214），显示后检查并拉回
    try {
      const pos = await Neutralino.window.getPosition();
      if (!pos || Math.abs(pos.x) > 8000 || Math.abs(pos.y) > 8000) {
        await Neutralino.window.setSize({ width: 1180, height: 780 });
        await Neutralino.window.move(120, 60);
      }
    } catch {}
    try { await Neutralino.window.focus(); } catch {}
  }

  async function hideToTray() {
    await saveWindowBounds();
    try { await Neutralino.window.hide(); } catch {}
    try {
      let shown = false;
      try { shown = (await Neutralino.storage.getData("minimizedNoticeShown")) === "1"; } catch {}
      if (!shown) {
        await Neutralino.storage.setData("minimizedNoticeShown", "1");
        await Neutralino.os.showNotification("协作房间", "面板还在托盘里运行");
      }
    } catch {}
  }

  async function quitApp() {
    if (exiting) return;
    if (ownedProc && activeRuns.length > 0) {
      const desc = activeRuns.map(r => r.label ? `${dispName(r.ai)} ${r.label}` : `${dispName(r.ai)} #${r.n}`).join("、");
      try {
        const ans = await Neutralino.os.showMessageBox(
          "确认退出",
          `${desc} 还在运行，退出会中止它，确定吗？`,
          "YES_NO",
          "WARNING"
        );
        if (ans !== "YES") return;
      } catch {
        return;
      }
    }
    exiting = true;
    await saveWindowBounds();
    await stopOwnedServer();
    try { await Neutralino.app.exit(0); } catch {}
  }

  // ---- @云 通知（优先 Web Notification 支持点击跳转，不行回退 os.showNotification + 托盘直达项）----
  async function notifyMention(room, n, from) {
    lastMentionRoom = room;
    refreshTray();
    if (!settings.notifyMention) return;
    let focusedVisible = false;
    try { focusedVisible = (await Neutralino.window.isVisible()) && document.hasFocus(); } catch {}
    if (focusedVisible) return;

    const title = `协作房间 · ${room}`;
    const who = dispName(from) || "有人";
    const body = `${who} 在 #${n} @了你`;

    if (typeof Notification !== "undefined") {
      try {
        let perm = Notification.permission;
        if (perm === "default") perm = await Notification.requestPermission();
        if (perm === "granted") {
          const notif = new Notification(title, { body, icon: "/icons/app.png" });
          notif.onclick = async () => {
            await showAndFocus();
            postToRoom({ type: "focus-room", room });
            try { notif.close(); } catch {}
          };
          return;
        }
      } catch {}
    }
    try { await Neutralino.os.showNotification(title, body); } catch {}
  }

  // ---- 面板设置弹窗（含「常规设置」与「成员与称呼」两页 Tab）----
  function setSettingsMsg(text, isErr = false) {
    sMsg.textContent = text || "";
    sMsg.className = isErr ? "s-msg err" : "s-msg";
  }
  function setMembersMsg(text, isErr = false) {
    smMsg.textContent = text || "";
    smMsg.className = isErr ? "s-msg err" : "s-msg";
  }
  function setModelsMsg(text, kind = "ok") {
    spMsg.textContent = text || "";
    spMsg.className = kind === "err" || kind === true ? "s-msg err" : (kind === "warn" ? "s-msg warn" : "s-msg");
  }
  function setQuotaMsg(text, isErr = false) {
    sqMsg.textContent = text || "";
    sqMsg.className = isErr ? "s-msg err" : "s-msg";
  }

  let rpcSeq = 0;
  const rpcPending = new Map();
  function roomRpc(type, payload) {
    return new Promise((resolve, reject) => {
      const id = ++rpcSeq;
      const timer = setTimeout(() => { rpcPending.delete(id); reject(new Error("房间页未响应，请稍后重试")); }, 5000);
      rpcPending.set(id, r => {
        clearTimeout(timer);
        if (r.ok) resolve(r.data);
        else reject(new Error(r.error || "操作失败"));
      });
      postToRoom({ type, id, ...(payload !== undefined ? { payload } : {}) });
    });
  }

  let smUser = { id: "我", name: "我", color: "#3f6fb5" };
  let smMembers = [];

  function renderShellMembersList() {
    smList.innerHTML = smMembers.map((m, i) => `
      <div class="m-row ${m.hidden ? "is-hidden" : ""}" data-idx="${i}">
        <span class="m-id" title="成员 id（不可改）">${esc(m.id)}</span>
        <input type="text" data-mf="name" value="${esc(m.name)}" placeholder="称呼">
        <input type="color" data-mf="color" value="${esc(m.color)}" title="代表色">
        <select data-mf="driver">
          ${DRIVER_OPTS.map(o => `<option value="${o.v}" ${m.driver === o.v ? "selected" : ""}>${o.t}</option>`).join("")}
        </select>
        <button type="button" class="btn-sub" data-toggle-hide="${i}">${m.hidden ? "恢复显示" : "隐藏"}</button>
      </div>
    `).join("");
  }

  function syncShellMembersFromDom() {
    smList.querySelectorAll(".m-row").forEach(row => {
      const idx = Number(row.dataset.idx);
      if (!Number.isInteger(idx) || !smMembers[idx]) return;
      smMembers[idx].name = row.querySelector('[data-mf="name"]').value.trim();
      smMembers[idx].color = row.querySelector('[data-mf="color"]').value;
      smMembers[idx].driver = row.querySelector('[data-mf="driver"]').value;
    });
  }

  async function loadShellMembersTab() {
    setMembersMsg("正在读取成员表…");
    try {
      const data = await roomRpc("members-get");
      smUser = { ...(data.user || { id: "我", name: "我", color: "#3f6fb5" }) };
      smMembers = (data.members || []).map(m => ({ ...m }));
      smUId.textContent = smUser.id;
      smUName.value = smUser.name;
      smUColor.value = smUser.color || "#3f6fb5";
      smNewId.value = "";
      smNewName.value = "";
      smNewDriver.value = "none";
      renderShellMembersList();
      setMembersMsg("");
    } catch (e) {
      setMembersMsg(String(e?.message || e), true);
    }
  }

  let spPresets = { codex: [], claude: [], agy: [], dsh: [] };
  let spWarnConfirmedSig = "";

  function resetShellModelsSaveConfirm() {
    spWarnConfirmedSig = "";
    spSaveBtn.textContent = "保存模型列表";
  }

  function renderShellModelsList() {
    spList.innerHTML = PRESET_DRIVERS.map(d => {
      const list = spPresets[d] || [];
      const rule = getShellModelRule(d);
      const title = rule.example ? `${d}（如 ${rule.example}）` : d;
      const itemsHtml = list.length
        ? list.map((m, i) => {
            const sw = checkShellModelSoft(d, m);
            return `
          <div class="p-item">
            <span class="p-name">${esc(m)}</span>
            <button type="button" class="btn-xs" data-sp-up="${d}" data-idx="${i}" ${i === 0 ? "disabled" : ""} title="上移">↑</button>
            <button type="button" class="btn-xs" data-sp-down="${d}" data-idx="${i}" ${i === list.length - 1 ? "disabled" : ""} title="下移">↓</button>
            <button type="button" class="btn-xs" data-sp-del="${d}" data-idx="${i}" title="删除">删除</button>
          </div>${sw ? `<div class="p-warn">⚠ ${esc(sw)}</div>` : ""}
        `;
          }).join("")
        : `<div class="p-empty">暂无预设</div>`;
      const codexImportBtn = d === "codex"
        ? `<button type="button" class="btn-xs" data-sp-codex-import="1" title="读取本机 ~/.codex/models_cache.json 中的可见模型并合并到列表末尾">↻ 从本机 Codex 读取</button>`
        : "";
      return `
        <div class="p-sec" data-sp-driver="${d}">
          <div class="p-sec-t"><span>${esc(title)}</span><span style="display:inline-flex;align-items:center;gap:6px">${codexImportBtn}<span>${list.length} 项</span></span></div>
          ${itemsHtml}
          <div class="p-add">
            <input type="text" data-sp-input="${d}" placeholder="${esc(rule.example ? `输入完整模型名（如 ${rule.example}）` : "输入模型名（原样传给框架）")}">
            <button type="button" class="btn-sub" data-sp-add="${d}">添加</button>
          </div>
          <div class="p-warn" data-sp-live-warn="${d}" style="display:none"></div>
          <div class="p-fmt">${esc(rule.hint)} · 1～60 位字母/数字/下划线/点/横线</div>
        </div>
      `;
    }).join("");
  }

  async function loadShellModelsTab() {
    resetShellModelsSaveConfirm();
    setModelsMsg("正在读取模型列表…");
    try {
      const data = await roomRpc("models-get");
      if (data?.modelRules && typeof data.modelRules === "object") spModelRules = data.modelRules;
      const raw = data?.modelPresets || {};
      spPresets = {};
      for (const d of PRESET_DRIVERS) {
        spPresets[d] = Array.isArray(raw[d]) ? raw[d].map(x => String(x || "").trim()).filter(Boolean) : [];
      }
      renderShellModelsList();
      setModelsMsg("");
    } catch (e) {
      setModelsMsg(String(e?.message || e), "err");
    }
  }

  function addShellModelItem(driver) {
    setModelsMsg("");
    const inp = spList.querySelector(`input[data-sp-input="${driver}"]`);
    const val = (inp?.value || "").trim();
    if (!val) return;
    if (!MODEL_NAME_RE.test(val)) {
      setModelsMsg(`模型名「${val}」格式非法（仅允许 1～60 位字母、数字、下划线、点、横线）`, "err");
      return;
    }
    if ((spPresets[driver] || []).includes(val)) {
      setModelsMsg(`驱动 ${driver} 里已存在模型「${val}」`, "err");
      return;
    }
    spPresets[driver] = [...(spPresets[driver] || []), val];
    resetShellModelsSaveConfirm();
    renderShellModelsList();
    const sw = checkShellModelSoft(driver, val);
    if (sw) setModelsMsg(`⚠ ${sw}（只提醒不拦截，点右下角保存仍可写入）`, "warn");
    else setModelsMsg("已添加到列表，点右下角「保存模型列表」生效");
    const nextInp = spList.querySelector(`input[data-sp-input="${driver}"]`);
    if (nextInp) nextInp.focus();
  }

  spList.oninput = e => {
    if (!e.target.matches("input[data-sp-input]")) return;
    const d = e.target.dataset.spInput;
    const warnEl = spList.querySelector(`[data-sp-live-warn="${d}"]`);
    if (!warnEl) return;
    const val = e.target.value.trim();
    const sw = val && MODEL_NAME_RE.test(val) ? checkShellModelSoft(d, val) : "";
    warnEl.style.display = sw ? "" : "none";
    warnEl.textContent = sw ? `⚠ ${sw}` : "";
  };

  spList.onclick = async e => {
    const importBtn = e.target.closest("button[data-sp-codex-import]");
    if (importBtn) {
      setModelsMsg("正在读取本机 Codex 模型缓存…");
      importBtn.disabled = true;
      importBtn.textContent = "读取中…";
      try {
        const cache = await roomRpc("codex-cache-get");
        const vis = Array.isArray(cache?.visibleModels) ? cache.visibleModels : [];
        if (!cache?.ok || !vis.length) {
          setModelsMsg("未读到本机 Codex 模型缓存（~/.codex/models_cache.json）或列表为空", "err");
        } else {
          const curList = Array.isArray(spPresets.codex) ? [...spPresets.codex] : [];
          let added = 0;
          for (const item of vis) {
            if (item?.slug && !curList.includes(item.slug)) {
              curList.push(item.slug);
              added += 1;
            }
          }
          spPresets.codex = curList;
          resetShellModelsSaveConfirm();
          renderShellModelsList();
          setModelsMsg(added > 0
            ? `已从本机 Codex 合并 ${added} 个可见模型（原有顺序保留），点右下角「保存模型列表」生效`
            : `当前列表已包含本机 Codex 全部 ${vis.length} 个可见模型`);
        }
      } catch (err) {
        setModelsMsg("读取本机 Codex 缓存失败：" + String(err?.message || err), "err");
      } finally {
        if (importBtn.isConnected) {
          importBtn.disabled = false;
          importBtn.textContent = "↻ 从本机 Codex 读取";
        }
      }
      return;
    }
    const addBtn = e.target.closest("button[data-sp-add]");
    if (addBtn) { addShellModelItem(addBtn.dataset.spAdd); return; }
    const delBtn = e.target.closest("button[data-sp-del]");
    if (delBtn) {
      const d = delBtn.dataset.spDel, idx = Number(delBtn.dataset.idx);
      if (spPresets[d] && idx >= 0 && idx < spPresets[d].length) {
        spPresets[d].splice(idx, 1);
        resetShellModelsSaveConfirm();
        renderShellModelsList();
        setModelsMsg("已修改列表，点右下角「保存模型列表」生效");
      }
      return;
    }
    const upBtn = e.target.closest("button[data-sp-up]");
    if (upBtn) {
      const d = upBtn.dataset.spUp, idx = Number(upBtn.dataset.idx);
      if (spPresets[d] && idx > 0) {
        [spPresets[d][idx - 1], spPresets[d][idx]] = [spPresets[d][idx], spPresets[d][idx - 1]];
        resetShellModelsSaveConfirm();
        renderShellModelsList();
        setModelsMsg("已调整顺序，点右下角「保存模型列表」生效");
      }
      return;
    }
    const dnBtn = e.target.closest("button[data-sp-down]");
    if (dnBtn) {
      const d = dnBtn.dataset.spDown, idx = Number(dnBtn.dataset.idx);
      if (spPresets[d] && idx >= 0 && idx + 1 < spPresets[d].length) {
        [spPresets[d][idx + 1], spPresets[d][idx]] = [spPresets[d][idx], spPresets[d][idx + 1]];
        resetShellModelsSaveConfirm();
        renderShellModelsList();
        setModelsMsg("已调整顺序，点右下角「保存模型列表」生效");
      }
    }
  };
  spList.onkeydown = e => {
    if (e.key === "Enter" && e.target.matches("input[data-sp-input]")) {
      e.preventDefault();
      addShellModelItem(e.target.dataset.spInput);
    }
  };

  spSaveBtn.onclick = async () => {
    const warns = [];
    for (const d of PRESET_DRIVERS) {
      for (const m of spPresets[d] || []) {
        const sw = checkShellModelSoft(d, m);
        if (sw) warns.push(sw);
      }
    }
    const sig = JSON.stringify(spPresets);
    if (warns.length && spWarnConfirmedSig !== sig) {
      spWarnConfirmedSig = sig;
      spSaveBtn.textContent = "确认仍要保存";
      setModelsMsg(`⚠ ${warns[0]}${warns.length > 1 ? `（另有 ${warns.length - 1} 项）` : ""}（只提醒不拦截，再点一次「确认仍要保存」即可写入）`, "warn");
      return;
    }
    setModelsMsg("正在保存…");
    try {
      const saved = await roomRpc("models-save", { modelPresets: spPresets });
      if (saved?.modelRules && typeof saved.modelRules === "object") spModelRules = saved.modelRules;
      const raw = saved?.modelPresets || {};
      spPresets = {};
      for (const d of PRESET_DRIVERS) {
        spPresets[d] = Array.isArray(raw[d]) ? [...raw[d]] : [];
      }
      resetShellModelsSaveConfirm();
      renderShellModelsList();
      setModelsMsg("已保存模型列表，房间卡片下拉已即时更新");
    } catch (e) {
      setModelsMsg(String(e?.message || e), "err");
    }
  };

  let sqClaudeSnippet = "";
  let sqClaudeProbeWasOn = false;
  const SHELL_CLAUDE_PROBE_CONFIRM_TEXT = [
    "开启后，在额度小窗点击「🔍 探测」时，会在后台用 Haiku 跑一次极短的无头问答来读取 5 小时 / 周额度：",
    "",
    "1. 每次消耗少量 Claude 额度（实测约 640 token；禁工具、不保存探测会话，60 秒冷却，绝不会在打开小窗、点整体刷新或后台定时触发）。",
    "2. 需要探测是因为 Claude Code 不会在本地保存额度，且 Claude 桌面应用的 Code 标签页不会调用 statusLine。",
    "3. 如果你在终端使用 claude，可改用零消耗的 statusLine 配置（需手动写入 ~/.claude/settings.json，本插件不会自动修改该文件）。",
    "",
    "确认开启「允许探测 Claude 额度」并保存吗？",
  ].join("\n");

  function shellConfirm(title, bodyText) {
    return new Promise(resolve => {
      scTitle.textContent = title || "确认";
      scBody.textContent = bodyText || "";
      let done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        scOk.onclick = null;
        scCancel.onclick = null;
        shellConfirmDlg.oncancel = null;
        if (shellConfirmDlg.open) shellConfirmDlg.close();
        resolve(ok);
      };
      scOk.onclick = () => finish(true);
      scCancel.onclick = () => finish(false);
      shellConfirmDlg.oncancel = e => { e.preventDefault(); finish(false); };
      if (!shellConfirmDlg.open) shellConfirmDlg.showModal();
    });
  }

  function syncShellQuotaAgyRpc() {
    const on = sqAgy.checked;
    sqAgyRpc.disabled = !on;
    sqAgyRpcWrap.classList.toggle("disabled", !on);
  }
  function syncShellQuotaClaudeProbe() {
    const on = sqClaude.checked;
    sqClaudeProbe.disabled = !on;
    sqClaudeProbeWrap.classList.toggle("disabled", !on);
  }
  async function loadShellQuotaTab() {
    setQuotaMsg("正在读取额度设置…");
    try {
      const data = await roomRpc("quota-settings-get");
      const q = data?.quotaPanel || {};
      sqCodex.checked = q.codex !== false;
      sqDsh.checked = Boolean(q.dsh);
      sqAgy.checked = Boolean(q.agy);
      sqAgyRpc.checked = Boolean(q.agyUseRpc);
      sqClaude.checked = Boolean(q.claude);
      sqClaudeProbe.checked = Boolean(q.claudeProbe);
      sqClaudeProbeWasOn = Boolean(q.claudeProbe);
      sqClaudeSnippet = data?.claudeStatusLine?.snippet || "";
      sqClaudeCode.textContent = sqClaudeSnippet;
      syncShellQuotaAgyRpc();
      syncShellQuotaClaudeProbe();
      setQuotaMsg("");
    } catch (e) {
      setQuotaMsg(String(e?.message || e), true);
    }
  }
  sqAgy.onchange = syncShellQuotaAgyRpc;
  sqClaude.onchange = syncShellQuotaClaudeProbe;
  sqCopyClaude.onclick = async () => {
    if (!sqClaudeSnippet) return;
    try {
      await Neutralino.clipboard.writeText(sqClaudeSnippet);
      setQuotaMsg("已复制 Claude statusLine 配置片段");
    } catch {
      setQuotaMsg("复制失败，请手动选中上方代码复制", true);
    }
  };
  sqSaveBtn.onclick = async () => {
    const nextClaudeProbe = sqClaude.checked && sqClaudeProbe.checked;
    if (!sqClaudeProbeWasOn && nextClaudeProbe) {
      const confirmed = await shellConfirm("确认开启 Claude 额度探测", SHELL_CLAUDE_PROBE_CONFIRM_TEXT);
      if (!confirmed) return;
    }
    setQuotaMsg("正在保存…");
    try {
      await roomRpc("quota-settings-save", {
        quotaPanel: {
          codex: sqCodex.checked,
          dsh: sqDsh.checked,
          agy: sqAgy.checked,
          agyUseRpc: sqAgyRpc.checked,
          claude: sqClaude.checked,
          claudeProbe: sqClaudeProbe.checked,
        },
      });
      sqClaudeProbeWasOn = Boolean(sqClaudeProbe.checked);
      setQuotaMsg("已保存额度设置");
    } catch (e) {
      setQuotaMsg(String(e?.message || e), true);
    }
  };

  function switchSettingsTab(tab) {
    const activeTab = (tab === "members" || tab === "models" || tab === "quota") ? tab : "general";
    tabGeneral.style.display = activeTab === "general" ? "flex" : "none";
    tabMembers.style.display = activeTab === "members" ? "flex" : "none";
    tabModels.style.display = activeTab === "models" ? "flex" : "none";
    tabQuota.style.display = activeTab === "quota" ? "flex" : "none";
    smSaveBtn.style.display = activeTab === "members" ? "" : "none";
    spSaveBtn.style.display = activeTab === "models" ? "" : "none";
    sqSaveBtn.style.display = activeTab === "quota" ? "" : "none";
    settingsDlg.querySelectorAll(".dlg-tab").forEach(btn => {
      const on = btn.dataset.tab === activeTab;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (activeTab === "members") loadShellMembersTab();
    else if (activeTab === "models") loadShellModelsTab();
    else if (activeTab === "quota") loadShellQuotaTab();
  }

  settingsDlg.querySelectorAll(".dlg-tab").forEach(btn => {
    btn.onclick = () => switchSettingsTab(btn.dataset.tab);
  });

  smList.onclick = e => {
    const btn = e.target.closest("button[data-toggle-hide]");
    if (!btn) return;
    syncShellMembersFromDom();
    const idx = Number(btn.dataset.toggleHide);
    if (!Number.isInteger(idx) || !smMembers[idx]) return;
    smMembers[idx].hidden = !smMembers[idx].hidden;
    renderShellMembersList();
  };

  smAddBtn.onclick = () => {
    setMembersMsg("");
    syncShellMembersFromDom();
    const id = smNewId.value.trim();
    const name = smNewName.value.trim() || id;
    const color = smNewColor.value || "#c87d2e";
    const driver = smNewDriver.value || "none";
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/.test(id)) {
      setMembersMsg("成员 id 仅允许 ASCII 字母、数字和横线（1-32 位，字母或数字开头）", true);
      return;
    }
    if (id.toLowerCase() === (smUser?.id || "").toLowerCase()) {
      setMembersMsg("成员 id 不能与用户 id 重名", true);
      return;
    }
    if (smMembers.some(m => m.id.toLowerCase() === id.toLowerCase())) {
      setMembersMsg(`成员 id「${id}」已存在`, true);
      return;
    }
    smMembers.push({ id, name, color, driver, hidden: false });
    smNewId.value = "";
    smNewName.value = "";
    renderShellMembersList();
    setMembersMsg("已添加到列表，点右下角「保存成员与称呼」生效");
  };

  smSaveBtn.onclick = async () => {
    setMembersMsg("正在保存…");
    syncShellMembersFromDom();
    try {
      const saved = await roomRpc("members-save", {
        user: { id: smUser.id, name: smUName.value.trim(), color: smUColor.value },
        members: smMembers,
      });
      smUser = { ...saved.user };
      smMembers = (saved.members || []).map(m => ({ ...m }));
      userName = smUser.name || smUser.id;
      memberNames = Object.fromEntries(smMembers.map(m => [m.id, m.name]));
      renderShellMembersList();
      refreshTray();
      setMembersMsg("已保存成员与称呼");
    } catch (e) {
      setMembersMsg(String(e?.message || e), true);
    }
  };

  async function openSettingsModal(initialTab = "general") {
    await showAndFocus();
    setSettingsMsg("");
    setMembersMsg("");
    setModelsMsg("");
    setQuotaMsg("");
    sCloseAction.value = settings.closeAction;
    sTheme.value = settings.theme;
    sStartMin.checked = settings.startMinimized;
    sNotify.checked = settings.notifyMention;
    sBounds.checked = settings.rememberBounds;
    // 打开时查询真实注册表状态，保证复选框与系统一致
    const regOn = await queryAutoStart();
    settings.autoStart = regOn;
    sAutoStart.checked = regOn;
    switchSettingsTab(initialTab);
    if (!settingsDlg.open) settingsDlg.showModal();
  }

  sCloseAction.onchange = async () => {
    settings.closeAction = sCloseAction.value === "exit" ? "exit" : "tray";
    await saveSettings();
    setSettingsMsg("已保存关闭行为");
  };
  sTheme.onchange = async () => {
    settings.theme = (sTheme.value === "light" || sTheme.value === "dark") ? sTheme.value : "auto";
    applyTheme(settings.theme);
    await saveSettings();
    setSettingsMsg("已切换主题");
  };
  sStartMin.onchange = async () => {
    settings.startMinimized = sStartMin.checked;
    await saveSettings();
    setSettingsMsg("已保存启动方式");
  };
  sNotify.onchange = async () => {
    settings.notifyMention = sNotify.checked;
    await saveSettings();
    setSettingsMsg("已保存通知设置");
  };
  sBounds.onchange = async () => {
    settings.rememberBounds = sBounds.checked;
    await saveSettings();
    if (settings.rememberBounds) await saveWindowBounds();
    setSettingsMsg("已保存窗口记忆设置");
  };
  sAutoStart.onchange = async () => {
    const want = sAutoStart.checked;
    sAutoStart.disabled = true;
    setSettingsMsg(want ? "正在写入开机启动项…" : "正在移除开机启动项…");
    try {
      await setAutoStartRegistry(want);
      settings.autoStart = want;
      await saveSettings();
      setSettingsMsg(want ? "已开启开机自动启动" : "已关闭开机自动启动");
    } catch (e) {
      sAutoStart.checked = !want;
      setSettingsMsg("操作失败：" + String(e?.message || e), true);
    } finally {
      sAutoStart.disabled = false;
    }
  };
  $("s-close").onclick = () => { if (settingsDlg.open) settingsDlg.close(); };
  $("s-close-top").onclick = () => { if (settingsDlg.open) settingsDlg.close(); };

  function postToRoom(msg) {
    if (!frame.contentWindow) return;
    frame.contentWindow.postMessage(msg, ROOM_ORIGIN);
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  async function execFileAction(action, filePath) {
    if (typeof filePath !== "string" || !/^[A-Za-z]:\\/.test(filePath) || /["'\r\n\0]/.test(filePath)) {
      throw new Error("路径格式非法");
    }
    if (action === "open" && !/\.(md|txt|log)$/i.test(filePath)) {
      throw new Error("仅支持用默认程序打开 .md / .txt / .log 文件");
    }
    const b64 = utf8ToBase64(filePath);
    const act = action === "open" ? "open" : "reveal";
    const r = await Neutralino.os.execCommand(`powershell.exe -NoProfile -ExecutionPolicy Bypass -File open-file.ps1 ${act} ${b64}`);
    if (!r || r.exitCode !== 0) {
      throw new Error((r?.stdErr || "调用资源管理器失败").trim());
    }
  }

  // 严格校验 event.origin，只接收来自房间服务的消息
  window.addEventListener("message", async ev => {
    if (ev.origin !== ROOM_ORIGIN) return;
    const d = ev.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "ready") {
      hideOverlay();
      postToRoom({ type: "theme", value: settings.theme });
      return;
    }
    if (d.type === "status-sync") {
      const nextPaused = Boolean(d.paused);
      activeRuns = Array.isArray(d.runs) ? d.runs : [];
      let trayDirty = nextPaused !== isPaused;
      if (d.user && typeof d.user.name === "string" && d.user.name && d.user.name !== userName) {
        userName = d.user.name;
        trayDirty = true;
      }
      if (d.memberNames && typeof d.memberNames === "object") {
        memberNames = { ...memberNames, ...d.memberNames };
      }
      if (trayDirty) {
        isPaused = nextPaused;
        refreshTray();
      }
      return;
    }
    if ((d.type === "members-get-result" || d.type === "members-save-result" || d.type === "models-get-result" || d.type === "models-save-result" || d.type === "codex-cache-get-result" || d.type === "quota-settings-get-result" || d.type === "quota-settings-save-result") && rpcPending.has(d.id)) {
      const fn = rpcPending.get(d.id); rpcPending.delete(d.id); fn(d); return;
    }
    if (d.type === "copy" && typeof d.text === "string") {
      let ok = false;
      try { await Neutralino.clipboard.writeText(d.text); ok = true; } catch {}
      postToRoom({ type: "copy-result", id: d.id, ok });
      return;
    }
    if (d.type === "unread") {
      const nextAt = Number(d.atYunTotal ?? d.total ?? 0) || 0;
      if (nextAt !== atYunTotal) {
        atYunTotal = nextAt;
        if (atYunTotal === 0) lastMentionRoom = "";
        refreshTray();
      }
      return;
    }
    if (d.type === "mention" && typeof d.room === "string" && d.room) {
      await notifyMention(d.room, d.n, d.from);
      return;
    }
    if (d.type === "open-settings") {
      await openSettingsModal();
      return;
    }
    if ((d.type === "reveal" || d.type === "open-file") && typeof d.path === "string") {
      const action = d.type === "open-file" ? "open" : "reveal";
      try {
        await execFileAction(action, d.path);
        postToRoom({ type: "file-action-result", id: d.id, ok: true });
      } catch (e) {
        postToRoom({ type: "file-action-result", id: d.id, ok: false, error: String(e?.message || e) });
      }
      return;
    }
    if (d.type === "server-down") {
      if (exiting || starting) return;
      if (!(await probeServer(1000))) {
        showOverlay("房间服务已停止", `无法连接到 ${ROOM_ORIGIN}`, true);
      }
    }
  });

  ovRestart.addEventListener("click", () => { ensureServer(); });
  window.addEventListener("resize", scheduleSaveBounds);
  frame.addEventListener("load", () => {
    setTimeout(async () => {
      if (!exiting && !starting && overlay.classList.contains("show")) {
        if (await probeServer(800)) hideOverlay();
      }
    }, 400);
  });

  Neutralino.init();

  Neutralino.events.on("ready", async () => {
    await loadPanelConfig();
    await loadSettings();
    applyTheme(settings.theme);
    await restoreWindowBounds();
    await refreshTray(true);
    if (!START_HIDDEN && !settings.startMinimized) {
      await showAndFocus();
    }
    await ensureServer();
  });

  Neutralino.events.on("windowClose", async () => {
    if (settings.closeAction === "exit") {
      await quitApp();
    } else {
      await hideToTray();
    }
  });

  Neutralino.events.on("trayMenuItemClicked", async evt => {
    const id = evt?.detail?.id;
    if (id === "open") {
      await showAndFocus();
    } else if (id === "goto-mention" && lastMentionRoom) {
      await showAndFocus();
      postToRoom({ type: "focus-room", room: lastMentionRoom });
    } else if (id === "pause") {
      postToRoom({ type: "set-paused", paused: !isPaused });
    } else if (id === "settings") {
      await openSettingsModal();
    } else if (id === "quit") {
      await quitApp();
    }
  });

  Neutralino.events.on("spawnedProcess", evt => {
    const det = evt?.detail;
    if (!det || !ownedProc || det.id !== ownedProc.id) return;
    if (det.action === "exit") {
      ownedProc = null;
      if (!exiting) {
        showOverlay("房间服务已停止", `进程已退出（代码 ${det.data ?? "?"}）。`, true);
      }
    }
  });
})();
