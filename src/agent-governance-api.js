import { apiRequest } from "./api.js";

export const GOVERNANCE_RESOURCE_TYPES = Object.freeze([
  "takeout_order",
  "workspace",
  "music_write",
  "mcp_write",
  "auth_session",
  "memory_pref",
]);

export const GOVERNANCE_RESOURCE_LABELS = Object.freeze({
  takeout_order: "外卖点餐任务",
  workspace: "工作区文件写入",
  music_write: "网易云歌单修改",
  mcp_write: "外部 MCP 写操作",
  auth_session: "平台登录态核对",
  memory_pref: "核心偏好记忆",
});

export const TOOL_DISPLAY_LABELS = Object.freeze({
  workspace_write: "写入工作区文件",
  workspace_delete: "删除工作区文件",
  cloud_music_create_playlist: "新建网易云歌单",
  cloud_music_add_to_playlist: "向歌单添加歌曲",
  cloud_music_remove_from_playlist: "从歌单移除歌曲",
  cloud_music_like_song: "收藏/取消红心歌曲",
  takeout_order: "外卖加购操作",
  xhs_like: "小红书点赞",
  xhs_comment: "小红书评论",
  xhs_follow: "小红书关注",
  xhs_publish: "小红书发布笔记",
});

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const GOVERNANCE_ERROR_MESSAGES = Object.freeze({
  SIDE_EFFECT_PENDING_NOT_FOUND:
    "这条待确认操作已过期或已被处理，请刷新核对后再决定是否重新发起。",
  SIDE_EFFECT_SECRET_UNCONFIGURED:
    "服务端尚未配置高危写操作签名密钥，出于安全原因本次操作已拒绝。",
  SIDE_EFFECT_FORBIDDEN_AUTO:
    "支付、最终下单或安全验证类高危动作禁止自动化执行，请手动在对应平台完成。",
  SIDE_EFFECT_TOKEN_EXPIRED:
    "本次确认令牌已超过有效期，请重新发起确认后再执行。",
  SIDE_EFFECT_TOKEN_REPLAYED:
    "该确认令牌已被使用，为防止重复写入已拦截，请先核对结果。",
  AUTH_EXPIRED_HALT:
    "登录态已失效，操作已立即中止（不会自动重试）。请重新登录后再试。",
  TASK_LOCK_CONFLICT:
    "当前已有同类型写任务正在执行，为防重复提交已拦截；若长时间卡住可手动解锁。",
  TASK_LOCK_TYPE_INVALID: "资源锁类型无效，无法解锁。",
  settings_scope_changed: "账号或伴侣已切换，本次操作已自动取消。",
  request_timeout: "等待服务端确认超时，请先刷新核对结果，避免重复提交。",
  governance_receipt_invalid:
    "服务端返回的治理回执不完整，本次结果尚未确认，请刷新核对。",
});

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function invalidReceipt(message = "服务端治理回执不完整。") {
  const err = new Error(message);
  err.code = "governance_receipt_invalid";
  return err;
}

function normalizePendingItem(item) {
  if (
    !isPlainObject(item) ||
    typeof item.pending_id !== "string" ||
    !item.pending_id.trim() ||
    typeof item.tool_name !== "string" ||
    !item.tool_name.trim()
  ) {
    return null;
  }
  return {
    pending_id: item.pending_id.trim(),
    tool_name: item.tool_name.trim(),
    action: String(item.action || "execute").trim(),
    target: String(item.target || "").trim(),
    summary_zh:
      String(item.summary_zh || "").trim() ||
      `确认执行 ${friendlyToolLabel(item.tool_name)}`,
    reversible: Boolean(item.reversible),
    created_at: String(item.created_at || ""),
    expires_at: String(item.expires_at || ""),
  };
}

function normalizePendingMemory(item) {
  if (
    !isPlainObject(item) ||
    typeof item.id !== "string" ||
    !UUID_PATTERN.test(item.id) ||
    typeof item.summary !== "string" ||
    !item.summary.trim()
  ) {
    return null;
  }
  return {
    id: item.id,
    summary: item.summary.trim(),
    confirmation_status: String(item.confirmation_status || "pending"),
    created_at: String(item.created_at || ""),
    updated_at: String(item.updated_at || ""),
  };
}

export function friendlyToolLabel(toolName) {
  const raw = String(toolName || "").trim();
  if (!raw) return "外部写操作";
  if (Object.hasOwn(TOOL_DISPLAY_LABELS, raw)) {
    return TOOL_DISPLAY_LABELS[raw];
  }
  if (/^mcp_[0-9a-f]{8}_/i.test(raw)) {
    const bare = raw.replace(/^mcp_[0-9a-f]{8}_/i, "");
    return `外部插件 · ${bare}`;
  }
  return raw;
}

export function formatGovernanceError(error) {
  const code = String(error?.code || error?.error_code || "").trim();
  if (code && Object.hasOwn(GOVERNANCE_ERROR_MESSAGES, code)) {
    return GOVERNANCE_ERROR_MESSAGES[code];
  }
  const status = Number(error?.status);
  if (status === 401) {
    return GOVERNANCE_ERROR_MESSAGES.AUTH_EXPIRED_HALT;
  }
  if (status === 403) {
    return "当前账号或伴侣没有此操作的权限，请核对空间后再试。";
  }
  if (status === 503) {
    return "后端治理服务暂时不可用，请稍后刷新核对，切勿盲目重复提交。";
  }
  const rawMessage = String(error?.message || "").trim();
  if (rawMessage && rawMessage.length <= 160 && !/[{}[\]<>]|stack|sql/i.test(rawMessage)) {
    return rawMessage;
  }
  return "操作未完成确认，请先刷新核对当前状态后再决定是否重试。";
}

export async function listPendingConfirmations({
  client = apiRequest,
  signal,
  authSession,
  timeoutMs = 12_000,
} = {}) {
  try {
    const data = await client("/api/v2/agent-governance/pending", {
      method: "GET",
      retry: false,
      timeoutMs,
      signal,
      ...(authSession ? { authSession } : {}),
    });
    if (!isPlainObject(data) || data.ok !== true || !Array.isArray(data.pending)) {
      throw invalidReceipt("待确认写操作列表格式不完整。");
    }
    return data.pending.map(normalizePendingItem).filter(Boolean);
  } catch (error) {
    // Graceful degradation when talking to an older backend without governance routes.
    if (error?.status === 404) return [];
    throw error;
  }
}

export async function approvePendingConfirmation(
  pendingId,
  { client = apiRequest, signal, authSession, timeoutMs = 15_000 } = {},
) {
  const id = String(pendingId || "").trim();
  if (!id) throw invalidReceipt("缺少待确认操作编号。");
  const data = await client("/api/v2/agent-governance/confirm-preview", {
    method: "POST",
    retry: false,
    timeoutMs,
    signal,
    ...(authSession ? { authSession } : {}),
    body: JSON.stringify({ pending_id: id }),
  });
  if (
    !isPlainObject(data) ||
    data.ok !== true ||
    typeof data.confirmation_token !== "string" ||
    !data.confirmation_token.includes(".") ||
    !isPlainObject(data.preview)
  ) {
    throw invalidReceipt("服务端未返回有效的一次性确认令牌。");
  }
  return data;
}

export async function dismissPendingConfirmation(
  pendingId,
  { client = apiRequest, signal, authSession, timeoutMs = 12_000 } = {},
) {
  const id = String(pendingId || "").trim();
  if (!id) throw invalidReceipt("缺少待确认操作编号。");
  const data = await client("/api/v2/agent-governance/dismiss-pending", {
    method: "POST",
    retry: false,
    timeoutMs,
    signal,
    ...(authSession ? { authSession } : {}),
    body: JSON.stringify({ pending_id: id }),
  });
  if (!isPlainObject(data) || data.ok !== true) {
    throw invalidReceipt("取消待确认操作回执不完整。");
  }
  return data;
}

export async function unlockAgentTaskLock(
  resourceType,
  targetId = "active",
  { client = apiRequest, signal, authSession, timeoutMs = 12_000 } = {},
) {
  const type = String(resourceType || "").trim();
  if (!GOVERNANCE_RESOURCE_TYPES.includes(type)) {
    const err = new Error("不支持的资源锁类型。");
    err.code = "TASK_LOCK_TYPE_INVALID";
    throw err;
  }
  const data = await client("/api/v2/agent-governance/unlock", {
    method: "POST",
    retry: false,
    timeoutMs,
    signal,
    ...(authSession ? { authSession } : {}),
    body: JSON.stringify({
      resource_type: type,
      target_id: String(targetId || "active").trim() || "active",
    }),
  });
  if (!isPlainObject(data) || data.ok !== true) {
    throw invalidReceipt("解除任务锁回执不完整。");
  }
  return data;
}

export async function listPendingMemoryConflicts({
  client = apiRequest,
  signal,
  authSession,
  timeoutMs = 12_000,
} = {}) {
  try {
    const data = await client("/api/v2/memories/pending", {
      method: "GET",
      retry: false,
      timeoutMs,
      signal,
      ...(authSession ? { authSession } : {}),
    });
    if (!isPlainObject(data) || data.ok !== true || !Array.isArray(data.pending)) {
      throw invalidReceipt("待确认记忆列表格式不完整。");
    }
    return data.pending.map(normalizePendingMemory).filter(Boolean);
  } catch (error) {
    if (error?.status === 404) return [];
    throw error;
  }
}

export async function confirmPendingMemoryConflict(
  memory,
  { client = apiRequest, signal, authSession, timeoutMs = 15_000 } = {},
) {
  const id = String(memory?.id || "").trim();
  const summary = String(memory?.summary || "").trim();
  if (!UUID_PATTERN.test(id) || !summary) {
    throw invalidReceipt("待确认记忆标识或内容无效。");
  }
  const data = await client(`/api/v2/memories/${encodeURIComponent(id)}`, {
    method: "PATCH",
    retry: false,
    timeoutMs,
    signal,
    ...(authSession ? { authSession } : {}),
    body: JSON.stringify({ summary }),
  });
  if (
    !isPlainObject(data) ||
    (!data.deleted &&
      (!isPlainObject(data.memory) ||
        data.memory.id !== id ||
        data.memory.confirmation_status !== "confirmed"))
  ) {
    throw invalidReceipt("确认记忆切换回执不完整。");
  }
  return data;
}

export async function rejectPendingMemoryConflict(
  memoryId,
  { client = apiRequest, signal, authSession, timeoutMs = 15_000 } = {},
) {
  const id = String(memoryId || "").trim();
  if (!UUID_PATTERN.test(id)) {
    throw invalidReceipt("待删除记忆编号无效。");
  }
  await client(`/api/v2/memories/${encodeURIComponent(id)}`, {
    method: "DELETE",
    retry: false,
    timeoutMs,
    signal,
    ...(authSession ? { authSession } : {}),
  });
  return { ok: true, id };
}

/**
 * Builds an ephemeral, bounded turn_context instruction for the single approved tool execution.
 * Places confirmation_token FIRST so backend turnContext caps (3000/4000 chars) can NEVER truncate it.
 * Never persisted to DB or rendered in visible user chat bubbles.
 */
export function buildApprovedConfirmationTurnContext(receipt) {
  const token = String(receipt?.confirmation_token || "").trim();
  if (!token || !token.includes(".")) return "";
  const preview = receipt?.preview || {};
  const approved = receipt?.approved_record || {};
  const toolName = String(approved.toolName || preview.tool_name || "").trim();
  const action = String(approved.action || preview.action || "execute").trim();
  const target = String(approved.target || preview.target || "").trim();
  const summaryZh = String(preview.summary_zh || "").trim().slice(0, 160);

  const headerLines = [
    "[DengTa 人工确认一次性写操作授权 · 仅本轮有效 · 切勿在回复正文中输出令牌]",
    `confirmation_token: ${token}`,
    `tool_name: ${toolName}`,
    `action: ${action}`,
    target ? `target: ${target}` : "",
    summaryZh ? `summary: ${summaryZh}` : "",
    "执行规则：用户已在前端确认卡片中明确点击同意。请严格使用与上次被拦截时完全一致的工具参数，并把上述 confirmation_token 作为参数 confirmation_token 传入该工具执行一次；切勿修改目标或内容。",
  ].filter(Boolean);

  const header = headerLines.join("\n");
  const maxTotal = 2800;
  let payloadBlock = "";
  if (isPlainObject(approved.payload) && Object.keys(approved.payload).length > 0) {
    try {
      const serialized = JSON.stringify(approved.payload);
      const remaining = maxTotal - header.length - 24;
      if (remaining > 40 && serialized.length <= remaining) {
        payloadBlock = `\napproved_payload: ${serialized}`;
      } else {
        payloadBlock =
          "\napproved_payload_note: 参数较长，请原样复用上一轮被拦截工具调用的完全相同参数（不要改动内容）并附带 confirmation_token。";
      }
    } catch {
      payloadBlock = "";
    }
  }
  return `${header}${payloadBlock}`.slice(0, maxTotal);
}

export function extractLockConflictHint(source) {
  const code = String(source?.code || source?.error_code || "").trim();
  const rawText =
    typeof source === "string"
      ? source
      : source?.content || source?.message || source?.error || "";
  const text = String(rawText).trim();
  if (
    code !== "TASK_LOCK_CONFLICT" &&
    !/TASK_LOCK_CONFLICT|正在进行中的.*任务|正在执行写入|正在同步修改|防重.*拦截/.test(text)
  ) {
    return null;
  }
  let resourceType = String(source?.resource_type || "").trim();
  if (!GOVERNANCE_RESOURCE_TYPES.includes(resourceType)) {
    if (/外卖|加购|点餐/.test(text)) resourceType = "takeout_order";
    else if (/歌单|曲目|网易云/.test(text)) resourceType = "music_write";
    else if (/工作区|文件/.test(text)) resourceType = "workspace";
    else if (/外部插件|MCP/i.test(text)) resourceType = "mcp_write";
    else if (/登录/.test(text)) resourceType = "auth_session";
    else if (/偏好|记忆/.test(text)) resourceType = "memory_pref";
    else resourceType = "workspace";
  }
  return {
    resourceType,
    targetId: String(source?.target_id || "*").trim() || "*",
    label: GOVERNANCE_RESOURCE_LABELS[resourceType] || "当前任务",
    message:
      text && text.length <= 160
        ? text
        : `${GOVERNANCE_RESOURCE_LABELS[resourceType] || "当前任务"}存在未释放的任务锁，为防重复提交已拦截。`,
  };
}

export function remainingTtlLabel(expiresAtIso, nowMs = Date.now()) {
  const expMs = Date.parse(String(expiresAtIso || ""));
  if (!Number.isFinite(expMs)) return { expired: false, text: "限时有效" };
  const diffSec = Math.floor((expMs - nowMs) / 1000);
  if (diffSec <= 0) return { expired: true, text: "已过期" };
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins <= 0) return { expired: false, text: `剩余 ${secs} 秒` };
  return { expired: false, text: `剩余 ${mins} 分 ${secs} 秒` };
}
