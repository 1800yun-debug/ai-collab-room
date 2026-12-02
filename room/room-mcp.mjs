// SPDX-License-Identifier: GPL-3.0-or-later
// 协作房间 MCP 读写服务（F5，零外部依赖，stdio JSON-RPC 2.0）。
// 用法：node room-mcp.mjs --as=<成员id> [--rooms=房间1,房间2]
// 约定：stdout 仅输出按行分隔的 JSON-RPC 2.0 协议消息；日志与错误一律写 stderr。
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { listRooms, readRoom, post, roomPath } from "./room.mjs";
import {
  APP_ROOT,
  DEFAULT_NODE_EXE,
  loadCfg,
  getUser,
  getMembers,
  getAllMembers,
  getMember,
  resolveMode,
  target,
} from "./config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WAIT_CLI = path.join(HERE, "claude-wait.mjs");
const RULES_FILE = path.join(APP_ROOT, "docs", "房间使用规矩.md");

const SUPPORTED_PROTOCOLS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
const DEFAULT_PROTOCOL = "2025-03-26";
const DEFAULT_READ_LIMIT = 20;
const MAX_READ_LIMIT = 50;
const DEFAULT_TAIL_COUNT = 10;

function errLog(msg) {
  process.stderr.write(`[room-mcp] ${msg}\n`);
}

function parseStartupArgs(argv) {
  let asId = "";
  let roomsArg = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--as=")) {
      asId = a.slice("--as=".length).trim();
    } else if (a === "--as" && i + 1 < argv.length) {
      asId = String(argv[++i] || "").trim();
    } else if (a.startsWith("--rooms=")) {
      roomsArg = a.slice("--rooms=".length);
    } else if (a === "--rooms" && i + 1 < argv.length) {
      roomsArg = String(argv[++i] || "");
    } else {
      throw new Error(`未知启动参数：${a}`);
    }
  }
  if (!asId) throw new Error("缺少必填参数 --as=<成员id>");

  const cfg = loadCfg();
  const mem = getMember(cfg, asId);
  if (!mem) {
    const valid = getAllMembers(cfg).map(m => m.id).join(" / ");
    throw new Error(`--as=${asId} 不在配置成员表中（可选：${valid}）`);
  }

  let roomWhitelist = null;
  if (roomsArg !== null) {
    const list = [...new Set(roomsArg.split(/[,，]/).map(s => s.trim()).filter(Boolean))];
    if (!list.length) throw new Error("--rooms 不能为空");
    for (const rn of list) roomPath(rn);
    roomWhitelist = new Set(list);
  }

  return { selfId: mem.id, roomWhitelist };
}

function formatMessage(m) {
  const atPart = m.to.length ? " · " + m.to.map(t => "@" + t).join(" ") : "";
  return `### #${m.n} · ${m.from} · ${m.time}${atPart}\n${m.text}`;
}

function resolveRecipients(rawList, cfg) {
  if (rawList === undefined || rawList === null) return [];
  if (!Array.isArray(rawList)) throw new Error("参数 to 必须是字符串数组");
  const user = getUser(cfg);
  const allMembers = getAllMembers(cfg);
  const validDesc = [
    `${user.id}${user.name !== user.id ? `(${user.name})` : ""}`,
    ...allMembers.map(m => `${m.id}${m.name !== m.id ? `(${m.name})` : ""}`),
  ].join(" / ");

  const resolved = [];
  for (const item of rawList) {
    if (typeof item !== "string") throw new Error("to 中的每一项必须是字符串");
    const token = item.trim().replace(/^@/, "").trim();
    if (!token) throw new Error("to 中不能包含空字符串");

    // 1. 优先精确匹配 id
    if (token === user.id) {
      resolved.push(user.id);
      continue;
    }
    const byId = allMembers.find(m => m.id === token);
    if (byId) {
      resolved.push(byId.id);
      continue;
    }

    // 2. 按称呼（name）匹配用户或成员
    const nameHits = [];
    if (token === user.name) nameHits.push({ id: user.id, label: user.name, hidden: false });
    for (const m of allMembers) {
      if (m.name === token) nameHits.push({ id: m.id, label: m.name, hidden: !!m.hidden });
    }
    const visibleHits = nameHits.filter(h => !h.hidden);
    const chosen = visibleHits.length === 1 ? visibleHits : nameHits;
    if (chosen.length === 1) {
      resolved.push(chosen[0].id);
      continue;
    }
    if (chosen.length > 1) {
      throw new Error(`@ 对象「${item}」对应多个成员（${chosen.map(h => h.id).join(" / ")}），请改用英文 id`);
    }
    throw new Error(`未知的 @ 对象「${item}」（可选：${validDesc}）`);
  }
  return [...new Set(resolved)];
}

export function createMcpRuntime({ selfId, roomWhitelist = null }) {
  function assertRoomAllowed(room) {
    if (typeof room !== "string" || !room.trim()) throw new Error("参数 room 不能为空");
    const name = room.trim();
    roomPath(name);
    if (roomWhitelist && !roomWhitelist.has(name)) {
      throw new Error(`房间「${name}」不在允许白名单内（允许：${[...roomWhitelist].join("、")}）`);
    }
    return name;
  }

  const tools = [
    {
      name: "room_list",
      description: "列出可访问的活跃房间与最新消息编号（不含已归档）。",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "room_read",
      description: "读取房间消息（严格大于 since）。只读需要的那几条，不要通读整个房间；不传 since 时只返回最近 10 条。",
      inputSchema: {
        type: "object",
        properties: {
          room: { type: "string", description: "房间名" },
          since: { type: "integer", minimum: 0, description: "只读编号大于此值的消息；不传时只返回最近 10 条" },
          limit: { type: "integer", minimum: 1, maximum: MAX_READ_LIMIT, description: `最多返回条数（默认 ${DEFAULT_READ_LIMIT}，上限 ${MAX_READ_LIMIT}）` },
        },
        required: ["room"],
        additionalProperties: false,
      },
    },
    {
      name: "room_post",
      description: "以固定身份向房间发帖（上限 8000 字，长内容写文件贴路径）。只 @ 需要回应的人；对致谢和收尾只回一两句。",
      inputSchema: {
        type: "object",
        properties: {
          room: { type: "string", description: "房间名" },
          to: {
            type: "array",
            items: { type: "string" },
            description: "要 @ 的对象列表（成员 id、称呼或用户，可为空数组）",
          },
          text: { type: "string", description: "发言正文（纯文本或 Markdown，上限 8000 字）" },
        },
        required: ["room", "text"],
        additionalProperties: false,
      },
    },
    {
      name: "room_onboarding",
      description: "查看房间入场须知：规矩文件路径、各成员接入方式与称呼、以及本身份的等待命令。",
      inputSchema: {
        type: "object",
        properties: {
          room: { type: "string", description: "房间名" },
        },
        required: ["room"],
        additionalProperties: false,
      },
    },
  ];

  function callTool(name, args = {}) {
    if (args !== null && typeof args !== "object") {
      return { content: [{ type: "text", text: "错误：arguments 必须是对象" }], isError: true };
    }
    const a = args || {};
    try {
      if (name === "room_list") {
        const cfg = loadCfg();
        const me = getMember(cfg, selfId);
        const meLabel = me && me.name !== selfId ? `${me.name} (${selfId})` : selfId;
        const rows = listRooms().filter(r => !roomWhitelist || roomWhitelist.has(r.name));
        if (!rows.length) {
          return {
            content: [{ type: "text", text: `当前身份：${meLabel}\n当前没有可访问的活跃房间。` }],
            isError: false,
          };
        }
        const lines = [
          `当前身份：${meLabel}（共 ${rows.length} 个活跃房间）`,
          ...rows.map(r => `- ${r.name} | 最新 #${r.latest}（共 ${r.count} 条）| 最后：${r.lastFrom ?? "-"} ${r.last ?? "-"}`),
        ];
        return { content: [{ type: "text", text: lines.join("\n") }], isError: false };
      }

      if (name === "room_read") {
        const room = assertRoomAllowed(a.room);
        let effLimit = DEFAULT_READ_LIMIT;
        let limitClamped = false;
        if (a.limit !== undefined && a.limit !== null) {
          if (typeof a.limit !== "number" || !Number.isInteger(a.limit) || a.limit < 1) {
            throw new Error("参数 limit 必须是正整数");
          }
          if (a.limit > MAX_READ_LIMIT) {
            effLimit = MAX_READ_LIMIT;
            limitClamped = true;
          } else {
            effLimit = a.limit;
          }
        }

        const hasSince = a.since !== undefined && a.since !== null;
        if (hasSince) {
          if (typeof a.since !== "number" || !Number.isInteger(a.since) || a.since < 0) {
            throw new Error("参数 since 必须是非负整数");
          }
          const r = readRoom(room, a.since);
          const total = r.messages.length;
          const shown = total > effLimit ? r.messages.slice(0, effLimit) : r.messages;
          const lines = [
            `# ${r.title || room}（最新 #${r.latest}，显示 #${a.since} 之后的 ${shown.length}/${total} 条）`,
          ];
          if (shown.length) {
            lines.push("", ...shown.map(formatMessage));
          } else {
            lines.push("", "（暂无新消息）");
          }
          if (total > effLimit) {
            const lastN = shown.at(-1).n;
            const more = total - shown.length;
            lines.push("", `提示：超出单次上限（${effLimit} 条${limitClamped ? `，已按最大 ${MAX_READ_LIMIT} 截断` : ""}），还有 ${more} 条未显示；请用 since=${lastN} 往后翻，不要通读整个房间。`);
          } else if (limitClamped) {
            lines.push("", `提示：单次 limit 上限为 ${MAX_READ_LIMIT}，如需更多请用 since 分页读取。`);
          }
          return { content: [{ type: "text", text: lines.join("\n") }], isError: false };
        } else {
          const r = readRoom(room, 0);
          const count = Math.min(DEFAULT_TAIL_COUNT, effLimit);
          const shown = r.messages.slice(-count);
          const lines = [
            `# ${r.title || room}（最新 #${r.latest}，未传 since，返回最近 ${shown.length} 条）`,
          ];
          if (shown.length) {
            lines.push("", ...shown.map(formatMessage));
          } else {
            lines.push("", "（房间暂无消息）");
          }
          if (r.messages.length > shown.length) {
            lines.push("", "提示：如需更早上下文，请传 since=<编号> 按需读取，不要通读整个房间。");
          }
          return { content: [{ type: "text", text: lines.join("\n") }], isError: false };
        }
      }

      if (name === "room_post") {
        const room = assertRoomAllowed(a.room);
        if (typeof a.text !== "string") throw new Error("参数 text 必须是字符串");
        const cfg = loadCfg();
        const resolvedTo = resolveRecipients(a.to, cfg);
        const n = post(room, { from: selfId, to: resolvedTo, text: a.text });
        const atStr = resolvedTo.length ? `，@${resolvedTo.join(" @")}` : "";
        return {
          content: [{ type: "text", text: `已发 #${n}（房间「${room}」，身份 ${selfId}${atStr}）` }],
          isError: false,
        };
      }

      if (name === "room_onboarding") {
        const room = assertRoomAllowed(a.room);
        const rd = readRoom(room, 0);
        const cfg = loadCfg();
        const user = getUser(cfg);
        const me = getMember(cfg, selfId);
        const roomCfg = cfg?.rooms?.[room] || {};
        const tg = target(cfg, selfId, room);
        const myMode = resolveMode(roomCfg, selfId);
        const nodeExe = cfg?.nodeExe || DEFAULT_NODE_EXE;
        const cwd = tg.cwd || roomCfg.cwd || APP_ROOT;
        const autonomy = roomCfg.autonomy
          ? `${user.name}已授权：${roomCfg.autonomy}`
          : `只有${user.name}的话算指令，动手等${user.name}点头。`;

        const files = [RULES_FILE];
        if (Array.isArray(roomCfg.onboardingFiles)) {
          for (const f of roomCfg.onboardingFiles) {
            const s = String(f || "").trim();
            if (s && !files.includes(s)) files.push(s);
          }
        }

        const memberLines = getMembers(cfg).map(m => {
          const mode = resolveMode(roomCfg, m.id);
          const label = m.name !== m.id ? `${m.name} (${m.id})` : m.id;
          return `- ${label}：${mode}（驱动 ${m.driver}）`;
        });

        let waitSection;
        if (myMode === "wait") {
          waitSection = [
            `你的接入方式：wait（桌面等待，需在后台挂起等待脚本，被叫醒处理完后重新挂上）`,
            `等待命令：& "${nodeExe}" "${WAIT_CLI}" --for=${selfId} --room="${room}"`,
            `提示：如知道自己当前会话 id，可附加 --session=<id> 方便在面板查看。`,
          ].join("\n");
        } else if (myMode === "headless" && me?.driver !== "none") {
          waitSection = "你的接入方式：headless（房间服务在后台自动唤起，无需挂等待脚本）。";
        } else {
          waitSection = `你的接入方式：off（未开启自动送达，由${user.name}手动提醒）。`;
        }

        const meLabel = me && me.name !== selfId ? `${me.name} (${selfId})` : selfId;
        const lines = [
          `# 房间入场须知：${room}（最新 #${rd.latest}）`,
          `身份：${meLabel}（发帖身份已固定为 ${selfId}）`,
          `用户：${user.name}${user.name !== user.id ? ` (${user.id})` : ""}`,
          `规矩文件：${RULES_FILE}`,
          ...(files.length > 1 ? [`附加必读：\n${files.slice(1).map(f => `- ${f}`).join("\n")}`] : []),
          `工作目录：${cwd}`,
          `授权口径：${autonomy}`,
          `成员接入方式：`,
          ...memberLines,
          waitSection,
          `规矩要点：只读需要的那几条，不要通读整个房间；只 @ 需要回应的人；对${user.name}的致谢和收尾只回一两句；长内容写文件在房间贴路径。`,
        ];
        return { content: [{ type: "text", text: lines.join("\n") }], isError: false };
      }

      return null; // 未知工具，由上层返回 -32602
    } catch (e) {
      return { content: [{ type: "text", text: "错误：" + (e?.message || String(e)) }], isError: true };
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const id = hasId ? msg.id : undefined;
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      if (!hasId) return null;
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
    }

    const method = msg.method;
    const params = msg.params ?? {};

    // Notifications（无 id）不返回响应
    if (method === "notifications/initialized" || method === "initialized") {
      return hasId ? { jsonrpc: "2.0", id, result: {} } : null;
    }
    if (method === "notifications/cancelled") {
      return null;
    }

    if (method === "initialize") {
      const clientVer = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOLS.has(clientVer) ? clientVer : DEFAULT_PROTOCOL;
      const result = {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "collab-room", version: "1.1.0" },
        instructions: "协作房间读写工具。只读需要的那几条，不要通读整个房间；只 @ 需要回应的人；对致谢和收尾只回一两句。",
      };
      return hasId ? { jsonrpc: "2.0", id, result } : null;
    }

    if (method === "ping") {
      return hasId ? { jsonrpc: "2.0", id, result: {} } : null;
    }

    if (method === "tools/list") {
      return hasId ? { jsonrpc: "2.0", id, result: { tools } } : null;
    }

    if (method === "tools/call") {
      if (!hasId) return null;
      const toolName = typeof params?.name === "string" ? params.name : "";
      const ret = callTool(toolName, params?.arguments);
      if (ret === null) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
      }
      return { jsonrpc: "2.0", id, result: ret };
    }

    if (!hasId) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return { tools, callTool, handleMessage };
}

function main() {
  let opts;
  try {
    opts = parseStartupArgs(process.argv.slice(2));
  } catch (e) {
    errLog("启动失败：" + (e?.message || String(e)));
    process.exit(1);
  }

  const runtime = createMcpRuntime(opts);
  const writeResp = obj => {
    if (obj !== null && obj !== undefined) {
      process.stdout.write(JSON.stringify(obj) + "\n");
    }
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResp({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    try {
      const resp = runtime.handleMessage(parsed);
      writeResp(resp);
    } catch (e) {
      errLog("处理请求异常：" + (e?.stack || e?.message || String(e)));
      if (parsed && Object.prototype.hasOwnProperty.call(parsed, "id")) {
        writeResp({ jsonrpc: "2.0", id: parsed.id, error: { code: -32603, message: "Internal error" } });
      }
    }
  });

  rl.on("close", () => process.exit(0));
  process.stdin.on("error", e => {
    errLog("stdin 异常：" + (e?.message || String(e)));
    process.exit(1);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
