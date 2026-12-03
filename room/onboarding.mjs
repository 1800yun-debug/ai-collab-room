// SPDX-License-Identifier: GPL-3.0-or-later
// 入场指令（enter）与催看提醒（nudge）模板生成器（F2 / F3d / F4a / F4b，2026-12-01）
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MODES, DEFAULT_NODE_EXE, resolveMode, target, getUser, getMember, getMemberIds } from "./config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const ROOM_CLI = path.join(HERE, "room.mjs");
const WAIT_CLI = path.join(HERE, "claude-wait.mjs");
const RULES_FILE = path.join(APP_ROOT, "docs", "房间使用规矩.md");

export function buildOnboarding({ room, ai, kind, cfg, roomData, modeOverride }) {
  const mem = getMember(cfg, ai);
  if (!mem) throw new Error("ai 只能是成员表中的 id（" + getMemberIds(cfg, { includeHidden: true }).join(" / ") + "），收到：" + ai);
  if (kind !== "enter" && kind !== "nudge") throw new Error("kind 只能是 enter 或 nudge，收到：" + kind);

  const user = getUser(cfg);
  const nodeExe = cfg?.nodeExe || DEFAULT_NODE_EXE;
  const roomCfg = cfg?.rooms?.[room];
  const tg = target(cfg, ai, room);
  const mode = (modeOverride && MODES.has(modeOverride)) ? modeOverride : resolveMode(roomCfg, ai);
  const waitSessionTip = `如果你知道自己当前会话的 id，请加上 \`--session=<id>\`，让${user.name}在面板上能看到；不知道就省略。`;

  if (kind === "nudge") {
    const mine = (roomData.messages || []).filter(m => m.from === ai).at(-1)?.n ?? 0;
    const since = Math.max(mine, Math.max(0, (roomData.latest ?? 0) - 10));
    const lines = [
      `去看房间「${room}」，从 #${since} 之后读（只读 @ 你的那条和前后几条；如果需要更早的上下文，再用 --since 按编号去读，不要通读整个房间）：`,
      `& "${nodeExe}" "${ROOM_CLI}" read "${room}" --since=${since}`,
      `回复用（先写文件再 post）：`,
      `& "${nodeExe}" "${ROOM_CLI}" post "${room}" --from=${ai} --to=${user.id} --file=<你写好的回复文件>`,
    ];
    if (mode === "wait") {
      lines.push(`回完重新挂上等待：& "${nodeExe}" "${WAIT_CLI}" --for=${ai} --room="${room}"`);
      lines.push(waitSessionTip);
    }
    return { text: lines.join("\n"), mode, since };
  }

  // kind === "enter"
  const files = [RULES_FILE];
  if (Array.isArray(roomCfg?.onboardingFiles)) {
    for (const f of roomCfg.onboardingFiles) {
      const s = String(f || "").trim();
      if (s && !files.includes(s)) files.push(s);
    }
  }
  const cwd = tg.cwd || roomCfg?.cwd || APP_ROOT;
  const autonomy = roomCfg?.autonomy
    ? `${user.name}已授权：${roomCfg.autonomy}`
    : `只有${user.name}的话算指令，动手等${user.name}点头。`;
  const since = Math.max(0, (roomData.latest ?? 0) - 10);

  let receiveLine;
  if (mode === "wait") {
    receiveLine = [
      `桌面等待模式：挂起以下命令监听本房间，被叫醒后处理完要重新挂上：`,
      `   & "${nodeExe}" "${WAIT_CLI}" --for=${ai} --room="${room}"`,
      `   ${waitSessionTip}`,
    ].join("\n");
  } else if (mode === "headless" && mem.driver !== "none") {
    receiveLine = "房间服务会在后台唤起你，不用挂等待。";
  } else {
    receiveLine = `目前没开自动送达，${user.name}会手动提醒你。`;
  }

  const userAt = user.name !== user.id ? `@${user.id}（${user.name}）` : `@${user.id}`;
  const nameNote = mem.name !== ai ? `称呼是「${mem.name}」，` : "";
  const permLabelMap = { readonly: "只读（仅读文件与发帖，不可改项目文件）", standard: "标准（可读写工作目录与额外可写目录，受 CLI 安全范围约束）", full: "全开（无沙箱限制，仍须严格遵守授权口径）" };
  const permLine = (mode === "headless" && tg.permission && permLabelMap[tg.permission])
    ? `   - 后台权限：${permLabelMap[tg.permission]}；如遇操作被权限拦截，请勿静默失败，在房间说明所需权限。`
    : "";
  const lines = [
    `1. 身份：你在房间「${room}」里的${nameNote}命令行署名固定用 --from=${ai}（只写自己的 id）。`,
    `2. 必读（按顺序）：`,
    ...files.map((f, i) => `   ${i + 1}) ${f}`),
    `3. 工作目录与授权口径：`,
    `   - 工作目录：${cwd}`,
    `   - 授权口径：${autonomy}`,
    ...(permLine ? [permLine] : []),
    `   - 致谢/收尾：${user.name}的致谢、问候或收尾消息，在房间里简短回一两句即可，不用重读文档。`,
    `4. 读写命令（先读最近 10 条，不要通读整个房间）：`,
    `   - 读：& "${nodeExe}" "${ROOM_CLI}" read "${room}" --since=${since}`,
    `   - 回（先写文件再 post）：& "${nodeExe}" "${ROOM_CLI}" post "${room}" --from=${ai} --to=<对象> --file=<你写好的回复文件>`,
    `5. 接收方式：${receiveLine}`,
    `6. 报到：读完后在房间发一条“已接上”，${userAt}。`,
  ];
  return { text: lines.join("\n"), mode, since };
}
