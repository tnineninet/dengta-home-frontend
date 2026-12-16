import { useEffect, useMemo, useRef, useState } from "react";
import { apiRequest } from "./api";
import { settingsServiceErrorMessage } from "./settings-service-errors";
import {
  DEFAULT_VOICE_MCP_PROFILE,
  deleteVoiceMcpConfig,
  discoverVoiceMcpEndpoint,
  getVoiceMcpConfig,
  saveVoiceMcpConfig,
  testVoiceMcpConfig,
} from "./voice-mcp-api";

const EMPTY_DRAFT = {
  name: "",
  endpoint: "",
  auth_type: "none",
  auth_header: "X-API-Key",
  credential: "",
  protocol_version: "auto",
  provider_profile: "auto",
};


const FALLBACK_MCP_APPS = Object.freeze([
  {
    id: "netease-music",
    name: "网易云音乐 · 自托管播放器",
    summary: "Anko3o/Music-Mcp-Netease：搜歌、歌词、歌曲卡、插队、批注与共享歌单。",
    transport: "HTTP MCP",
    auth: "自行反代鉴权",
    repo: "https://github.com/Anko3o/Music-Mcp-Netease",
    steps: [
      { title: "部署播放器", detail: "clone 仓库，把 MUSIC_U Cookie 写入 server/.netease_cred，运行 server/music.py（:9090）和 mcp/music_mcp.py（:18012，端点 /mcp）。" },
      { title: "公网 HTTPS", detail: "用 Caddy/Nginx 或 Cloudflare Tunnel 把 /mcp 暴露为公网 HTTPS，并加随机路径或 Bearer；不要把 18012 裸暴露。" },
      { title: "连接 DengTa", detail: "点“使用此应用”填入你的 https 地址，测试并读取工具；默认全部工具禁止，确认后再逐项授权。" },
    ],
    security_notes: ["MUSIC_U 只留在播放器服务器，绝不填写到 DengTa。", "播放器页面需要开着才能接走点歌队列。"],
  },
  {
    id: "x-twitter",
    name: "X / Twitter · twikit MCP",
    summary: "yxiy171866-boop/x-twikit-mcp：发推、回复、搜索、私信、点赞、转推等 12 个工具。",
    transport: "stdio → HTTP 包装",
    auth: "Bearer / 随机路径",
    repo: "https://github.com/yxiy171866-boop/x-twikit-mcp",
    steps: [
      { title: "准备 Cookie", detail: "登录 x.com，复制 auth_token 与 ct0，只保存在你自己的机器。" },
      { title: "包装成 HTTP", detail: "用 supergateway 或 mcp-proxy 把 stdio 包装成 HTTP/SSE（例如 :8765），再加 HTTPS 反代/Bearer。" },
      { title: "连接 DengTa", detail: "点“使用此应用”填入包装后的 /mcp 或 /sse，测试并读取工具；先只授权只读工具。" },
    ],
    security_notes: ["X Cookie 等同账号密码，不要上传。", "发推/私信/删推不可逆，建议先禁用写工具。"],
  },
  {
    id: "bilibili-creator-mcp",
    name: "B 站视界与创作者 MCP (bilibili-mcp + biliup)",
    summary: "刷热门/搜索视频、读字幕与评论区、看本人稿件与粉丝数据，并配合 biliup 生成投稿草稿。",
    transport: "stdio → HTTP 包装",
    auth: "Bearer / 随机路径",
    repo: "https://github.com/sandraschi/bilibili-mcp",
    steps: [
      { title: "部署只读 MCP", detail: "部署 sandraschi/bilibili-mcp 或 222wcnm/BiliStalkerMCP，支持热门/搜索/字幕/创作者数据。" },
      { title: "包装 HTTPS 端点", detail: "用 supergateway/mcp-proxy 转为 Streamable HTTP 并加 Bearer 鉴权，SESSDATA 绝不填进 DengTa。" },
      { title: "按需授权", detail: "先仅开启只读工具；评论与投稿走 DengTa「AI 视界 · 创作者」人工审批队列。" },
    ],
    security_notes: ["SESSDATA 仅留在自托管主机，绝不上传。", "控制请求频率，AI 视频请标注「AI辅助创作」。"],
  },
  {
    id: "douyin-creator-mcp",
    name: "抖音创作者开放接口 & MCP",
    summary: "对接抖音开放平台 Open API 或 flyerhzm/douyin-mcp-server：热点解析、看本人作品数据、上传视频草稿。",
    transport: "Open API / MCP",
    auth: "OAuth2 / Bearer",
    repo: "https://github.com/flyerhzm/douyin-mcp-server",
    steps: [
      { title: "优先开放平台", detail: "优先在 developer.open-douyin.com 申请官方视频发布与数据接口。" },
      { title: "或自托管 MCP", detail: "个人本地运行 521w/douyin-mcp 或 flyerhzm/douyin-mcp-server 并通过 HTTPS 网关接入。" },
      { title: "人工审阅放行", detail: "结合 DengTa 审批队列确认成片文案与 AI 标识后再提交草稿箱。" },
    ],
    security_notes: ["仅限本人授权单账号使用，严禁批量刷评或绕过验证码。", "发布内容请附带 AI 创作声明。"],
  },
  {
    id: "ai-video-factory",
    name: "AI 视频工坊 (MoneyPrinterTurbo)",
    summary: "MIT 开源短视频自动生成引擎：从 DengTa 脚本自动配音、配字幕、混剪输出 9:16/16:9 成片。",
    transport: "HTTP REST / MCP",
    auth: "Bearer 令牌",
    repo: "https://github.com/harry0703/MoneyPrinterTurbo",
    steps: [
      { title: "部署视频引擎", detail: "本地部署 harry0703/MoneyPrinterTurbo 并启动 REST API 服务。" },
      { title: "一键导出任务", detail: "在 DengTa「AI 视界 · 创作者 → 做视频」生成标准渲染载荷并提交。" },
    ],
    security_notes: ["注意无版权素材与 BGM 授权范围，成片建议保留 AI 标识。"],
  },
  {
    id: "adudir-jianying-studio",
    name: "阿杜导演 (adudir-open) × 本机剪映工作台 MCP",
    summary: "开源 .motion 剪辑引擎 + 本机剪映草稿箱控制 + 全格式音视频/文档/ZIP读取 + 本机 AI 工作区与知识库。",
    transport: "Streamable HTTP MCP",
    auth: "本机一键授权 / 可选 Bearer",
    repo: "https://github.com/adunext/adudir-open",
    steps: [
      { title: "一键启动本机助手", detail: "双击运行 dengta-creator-bridge-mcp/一键启动DengTa本机AI助手.bat（端点 http://127.0.0.1:18088/mcp）。" },
      { title: "在 AI 工作台授权", detail: "打开 DengTa「AI 工作台·剪映」勾选允许的权限，即可操控本机剪映、读取素材包并建个人知识库。" },
      { title: "手机跨端联动", detail: "手机和电脑连同一 Wi-Fi，扫码即可从手机指挥电脑剪映与工作区。" },
    ],
    security_notes: ["默认仅限本机与同局域网配对，自动备份剪映 root_meta_info.json 且不破解专有加密。"],
  },
]);

const NETEASE_MCP_PRESET = Object.freeze({
  ...EMPTY_DRAFT,
  name: "网易云音乐 MCP（Code-MonkeyZhang，自托管）",
  endpoint: "https://你的公网域名/mcp",
  auth_type: "bearer",
  provider_profile: "netease_cloud_music",
});

const NETEASE_TOOL_RISKS = Object.freeze({
  cloud_music_login: "登录与会话",
  cloud_music_status: "登录与会话",
  cloud_music_get_daily_recommend: "账户隐私读取",
  cloud_music_my_playlists: "账户隐私读取",
  cloud_music_playlist_detail: "公开查询",
  cloud_music_create_playlist: "账户写入",
  cloud_music_add_to_playlist: "账户写入",
  cloud_music_search: "公开查询",
  cloud_music_album_info: "公开查询",
  cloud_music_artist_info: "公开查询",
  cloud_music_my_subscriptions: "账户隐私读取",
  cloud_music_play: "启动外部应用",
  song_search: "公开查询",
  lyric_read: "公开查询",
  memo_read: "账户隐私读取",
  her_recent: "账户隐私读取",
  her_netease: "账户隐私读取",
  song_comments: "公开查询",
  playlists: "账户隐私读取",
  song_share: "写队列/外发卡片",
  lyric_share: "外发卡片",
  song_memo: "账户写入",
  song_listen: "账户写入",
  playlist_add: "账户写入",
});

function toolRiskLabel(toolName) {
  return NETEASE_TOOL_RISKS[toolName] || "外部工具";
}

async function mcpRequest(path, { method = "GET", body, signal } = {}) {
  try {
    return await apiRequest(path, {
      method,
      signal,
      timeoutMs: method === "GET" || method === "DELETE" ? 12_000 : 90_000,
      headers: { Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (error?.name === "AbortError" && signal?.aborted) throw error;
    const wrapped = new Error(
      settingsServiceErrorMessage(
        error,
        "无法连接 DengTa 后端，请稍后再试 / Unable to connect to the DengTa backend. Try again shortly.",
      ),
      { cause: error },
    );
    if (error?.status) wrapped.status = error.status;
    if (error?.code) wrapped.code = error.code;
    throw wrapped;
  }
}

function policyLabel(value) {
  return value === "auto" ? "允许 AI 自动执行" : "禁止自动执行（默认）";
}

function userClickOnlyTool(toolName) {
  return toolName === "cloud_music_login" || toolName === "cloud_music_play"
    || toolName === "song_listen" || toolName === "song_share" || toolName === "playlist_add";
}

function safeToolPolicies(policies = {}) {
  return Object.fromEntries(Object.entries(policies).map(([name, value]) => [name, userClickOnlyTool(name) ? "disabled" : value]));
}

const CAPABILITY_LABELS = Object.freeze({
  status: "登录状态",
  my_playlists: "读取歌单",
  playlist_detail: "读取曲目",
  search: "搜索歌曲",
});

export default function McpDeviceCenter() {
  const formRef = useRef(null);
  const [status, setStatus] = useState({ checking: true });
  const [connections, setConnections] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [discovery, setDiscovery] = useState(null);
  const [busy, setBusy] = useState("");
  const [feedback, setFeedback] = useState("");
  const [mcpApps, setMcpApps] = useState(FALLBACK_MCP_APPS);
  const mountedRef = useRef(true);
  const voiceMcpDirtyRef = useRef(false);
  const voiceMcpEditRevRef = useRef(0);
  const voiceMcpBusyRef = useRef(false);
  const [voiceMcp, setVoiceMcp] = useState(DEFAULT_VOICE_MCP_PROFILE);
  const [voiceMcpLoaded, setVoiceMcpLoaded] = useState(false);
  const [voiceMcpBusy, setVoiceMcpBusy] = useState("");
  const [voiceMcpFeedback, setVoiceMcpFeedback] = useState(null);
  const [voiceMcpTestReceipt, setVoiceMcpTestReceipt] = useState(null);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    const controller = new AbortController();
    const { signal } = controller;
    mcpRequest("/api/mcp/connections/status", { signal })
      .then((data) => { if (active) setStatus({ ...data, checking: false }); })
      .catch((error) => { if (active && !signal.aborted) setStatus({ checking: false, available: false, message: error.message }); });
    mcpRequest("/api/mcp/connections/manage", { signal })
      .then((data) => { if (active) setConnections(data.connections || []); })
      .catch((error) => { if (active && !signal.aborted) setFeedback(error.message); })
      .finally(() => { if (active) setLoaded(true); });
    mcpRequest("/api/v2/mcp/catalog", { signal })
      .then((data) => { if (active && Array.isArray(data.apps) && data.apps.length) setMcpApps(data.apps); })
      .catch(() => {});
    getVoiceMcpConfig({ signal })
      .then((data) => {
        if (!active) return;
        if (data?.voice_mcp && !voiceMcpDirtyRef.current) {
          setVoiceMcp(data.voice_mcp);
        }
      })
      .catch((error) => {
        if (active && !signal.aborted) {
          setVoiceMcpFeedback({ tone: "error", text: error?.message || "读取自定义语音 MCP 配置失败，可稍后重试。" });
        }
      })
      .finally(() => {
        if (active) setVoiceMcpLoaded(true);
      });
    return () => {
      active = false;
      mountedRef.current = false;
      controller.abort();
    };
  }, []);

  const enabledTools = useMemo(
    () => connections.reduce(
      (total, connection) => total + Object.values(connection.tool_policies || {}).filter((value) => value === "auto").length,
      0,
    ),
    [connections],
  );

  function updateDraft(field, value) {
    setDraft((current) => ({ ...current, [field]: value }));
    setDiscovery(null);
  }

  function validateDraft() {
    let endpoint;
    try { endpoint = new URL(draft.endpoint); } catch { throw new Error("请填写完整的公网 HTTPS MCP 地址。"); }
    if (endpoint.protocol !== "https:") throw new Error("云端 MCP 只支持公网 HTTPS 端点。");
    if (draft.auth_type === "custom_header" && draft.auth_header.trim().toLowerCase() === "cookie") throw new Error("DengTa 绝不接收或转发 Cookie 请求头，请改用 MCP 服务自己的 Token/API Key（如有）。");
    if (/(?:MUSIC_U|__csrf|NETEASE_COOKIE)\s*=/i.test(draft.credential)) throw new Error("请不要向 DengTa 填写 MUSIC_U、__csrf、NETEASE_COOKIE 或任何 Cookie；它们只能配置在你自托管的 MCP 服务端。");
  }

  function applyMcpApp(app) {
    const prefersBearer = ["x-twitter", "bilibili-creator-mcp", "douyin-creator-mcp", "ai-video-factory", "social-auto-upload"].includes(app.id);
    setDraft({
      ...EMPTY_DRAFT,
      name: app.name || "",
      endpoint: "",
      auth_type: prefersBearer ? "bearer" : "none",
      provider_profile: "auto",
    });
    setDiscovery(null);
    setFeedback(
      app.id === "adudir-jianying-studio"
        ? `已载入「${app.name}」模板。若只是电脑或同 Wi-Fi 手机直连，请直接去「AI 视界·创作者 → 接入向导」或「AI 工作台·剪映」填 http://127.0.0.1:18088；若要给云端对话调用，请先用 Cloudflare Tunnel 转为 https://.../mcp 再填到下方。`
        : `已载入「${app.name}」模板，请把自托管的公网 HTTPS 地址（如 ${app.endpoint_hint || "https://你的域名/mcp"}）填进下方“完整 MCP 地址”后点「测试并读取工具」。`,
    );
    formRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }

  async function discover() {
    setBusy("discover");
    setFeedback("");
    try {
      validateDraft();
      const data = await mcpRequest("/api/mcp/connections/manage/discover", {
        method: "POST",
        body: draft,
      });
      setDiscovery(data);
      setDraft((current) => ({
        ...current,
        protocol_version: data.protocol_version || current.protocol_version,
        provider_profile: data.provider_profile || current.provider_profile,
      }));
      setFeedback(data.provider_profile === "netease_cloud_music"
        ? `连接成功，已自动识别网易云音乐接口和 ${data.tools?.length || 0} 个工具。`
        : `连接成功，发现 ${data.tools?.length || 0} 个工具。保存后可逐项授权给 AI 使用。`);
    } catch (error) {
      setDiscovery(null);
      setFeedback(error.message);
    } finally {
      setBusy("");
    }
  }

  async function createConnection(event) {
    event.preventDefault();
    setBusy("create");
    setFeedback("");
    try {
      validateDraft();
      const data = await mcpRequest("/api/mcp/connections/manage", {
        method: "POST",
        body: draft,
      });
      setConnections((current) => [...current, data.connection]);
      setDraft(EMPTY_DRAFT);
      setDiscovery(null);
      setFeedback("连接已安全保存。所有工具仍默认禁止，请在下方逐项授权。 ");
    } catch (error) {
      setFeedback(error.message);
    } finally {
      setBusy("");
    }
  }

  function editConnection(id, transform) {
    setConnections((current) => current.map((item) => (item.id === id ? transform(item) : item)));
  }

  function updateVoiceMcpField(updater, { resetDiscovery = false } = {}) {
    voiceMcpDirtyRef.current = true;
    voiceMcpEditRevRef.current += 1;
    setVoiceMcp((current) => {
      const next = typeof updater === "function" ? updater(current) : { ...current, ...updater };
      if (!resetDiscovery) return next;
      return {
        ...next,
        discovered_tools: [],
        stt_tool: "",
        tts_tool: "",
        last_status: "untested",
        last_error: null,
      };
    });
    if (resetDiscovery) {
      setVoiceMcpTestReceipt(null);
      setVoiceMcpFeedback(null);
    }
  }

  async function handleDiscoverVoiceMcp() {
    if (voiceMcpBusyRef.current) return;
    voiceMcpBusyRef.current = true;
    const rev = voiceMcpEditRevRef.current;
    setVoiceMcpBusy("discover");
    setVoiceMcpFeedback(null);
    setVoiceMcpTestReceipt(null);
    try {
      const data = await discoverVoiceMcpEndpoint(voiceMcp);
      if (!mountedRef.current) return;
      const nextTools = Array.isArray(data.tools) ? data.tools : [];
      const nextToolNames = new Set(nextTools.map((tool) => tool.name));
      if (voiceMcpEditRevRef.current === rev) {
        setVoiceMcp((current) => ({
          ...current,
          protocol_version: data.protocol_version || current.protocol_version,
          discovered_tools: nextTools,
          stt_tool:
            current.stt_tool && nextToolNames.has(current.stt_tool)
              ? current.stt_tool
              : data.suggested_stt_tool || "",
          tts_tool:
            current.tts_tool && nextToolNames.has(current.tts_tool)
              ? current.tts_tool
              : data.suggested_tts_tool || "",
        }));
      }
      setVoiceMcpFeedback({
        tone: "success",
        text:
          data.protocol_mode === "http_rest"
            ? `HTTP 语音接口校验通过：STT → ${data.stt_url_preview}，TTS → ${data.tts_url_preview}`
            : `已连接 ${data.server_name || "自定义语音 MCP"}，发现 ${nextTools.length} 个工具${data.suggested_stt_tool ? `，推荐 STT: ${data.suggested_stt_tool}` : ""}${data.suggested_tts_tool ? `，推荐 TTS: ${data.suggested_tts_tool}` : ""}。`,
      });
    } catch (error) {
      if (mountedRef.current) {
        setVoiceMcpFeedback({ tone: "error", text: error.message });
      }
    } finally {
      voiceMcpBusyRef.current = false;
      if (mountedRef.current) setVoiceMcpBusy("");
    }
  }

  async function handleSaveVoiceMcp(event) {
    event?.preventDefault?.();
    if (voiceMcpBusyRef.current) return;
    voiceMcpBusyRef.current = true;
    const rev = voiceMcpEditRevRef.current;
    setVoiceMcpBusy("save");
    setVoiceMcpFeedback(null);
    setVoiceMcpTestReceipt(null);
    try {
      const saved = await saveVoiceMcpConfig(voiceMcp);
      if (!mountedRef.current) return;
      if (voiceMcpEditRevRef.current === rev) {
        voiceMcpDirtyRef.current = false;
        setVoiceMcp(saved);
      }
      setVoiceMcpFeedback({
        tone: "success",
        text: saved.enabled
          ? "自定义语音 MCP 接口已加密保存并启用。"
          : "自定义语音 MCP 配置已保存（当前未启用，将继续使用服务器默认语音）。",
      });
    } catch (error) {
      if (mountedRef.current) {
        setVoiceMcpFeedback({ tone: "error", text: error.message });
      }
    } finally {
      voiceMcpBusyRef.current = false;
      if (mountedRef.current) setVoiceMcpBusy("");
    }
  }

  async function handleTestVoiceMcp() {
    if (voiceMcpBusyRef.current) return;
    voiceMcpBusyRef.current = true;
    const rev = voiceMcpEditRevRef.current;
    setVoiceMcpBusy("test");
    setVoiceMcpFeedback(null);
    setVoiceMcpTestReceipt(null);
    try {
      const receipt = await testVoiceMcpConfig(voiceMcp);
      if (!mountedRef.current) return;
      setVoiceMcpTestReceipt(receipt);
      if (voiceMcpEditRevRef.current === rev) {
        setVoiceMcp((current) => ({
          ...current,
          last_status: "connected",
          last_error: null,
          discovered_tools: Array.isArray(receipt.discovered_tools) && receipt.discovered_tools.length
            ? receipt.discovered_tools
            : current.discovered_tools,
        }));
      }
      setVoiceMcpFeedback({
        tone: "success",
        text: `连通自测通过（耗时 ${receipt.latency_ms}ms${receipt.tts_tested ? `，实测返回音频 ${receipt.sample_audio_bytes} 字节 / ${receipt.sample_audio_mime}` : ""}）。`,
      });
    } catch (error) {
      if (mountedRef.current) {
        if (voiceMcpEditRevRef.current === rev) {
          setVoiceMcp((current) => ({
            ...current,
            last_status: "error",
            last_error: error.message,
          }));
        }
        setVoiceMcpFeedback({ tone: "error", text: error.message });
      }
    } finally {
      voiceMcpBusyRef.current = false;
      if (mountedRef.current) setVoiceMcpBusy("");
    }
  }

  async function handleResetVoiceMcp() {
    if (voiceMcpBusyRef.current) return;
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      const confirmed = window.confirm("确定要清除已保存的自定义语音 MCP 配置与加密令牌，并恢复服务器默认语音引擎吗？");
      if (!confirmed) return;
    }
    voiceMcpBusyRef.current = true;
    setVoiceMcpBusy("delete");
    setVoiceMcpFeedback(null);
    setVoiceMcpTestReceipt(null);
    try {
      await deleteVoiceMcpConfig();
      if (!mountedRef.current) return;
      voiceMcpDirtyRef.current = false;
      voiceMcpEditRevRef.current += 1;
      setVoiceMcp(DEFAULT_VOICE_MCP_PROFILE);
      setVoiceMcpFeedback({
        tone: "info",
        text: "已清除自定义语音 MCP 配置，恢复服务器默认语音引擎。",
      });
    } catch (error) {
      if (mountedRef.current) {
        setVoiceMcpFeedback({ tone: "error", text: error.message });
      }
    } finally {
      voiceMcpBusyRef.current = false;
      if (mountedRef.current) setVoiceMcpBusy("");
    }
  }

  async function saveConnection(connection) {
    setBusy(`save-${connection.id}`);
    setFeedback("");
    try {
      const data = await mcpRequest(`/api/mcp/connections/manage/${connection.id}`, {
        method: "PUT",
        body: {
          name: connection.name,
          enabled: connection.enabled,
          voice_enabled: connection.voice_enabled !== false,
          auth_type: connection.auth_type,
          auth_header: connection.auth_header,
          protocol_version: connection.protocol_version,
          provider_profile: connection.provider_profile || "",
           tool_policies: safeToolPolicies(connection.tool_policies),
          ...(connection.credential ? { credential: connection.credential } : {}),
        },
      });
      editConnection(connection.id, () => data.connection);
      setFeedback("设备权限已经保存。之后只有标为“允许自动执行”的工具会交给模型选择。 ");
    } catch (error) {
      setFeedback(error.message);
    } finally {
      setBusy("");
    }
  }

  async function testConnection(connection) {
    setBusy(`test-${connection.id}`);
    setFeedback("");
    try {
      const data = await mcpRequest(`/api/mcp/connections/manage/${connection.id}/test`, {
        method: "POST",
      });
      editConnection(connection.id, () => data.connection);
      setFeedback(`测试成功，当前发现 ${data.connection.discovered_tools?.length || 0} 个工具。`);
    } catch (error) {
      editConnection(connection.id, (current) => ({
        ...current,
        last_status: "error",
        last_error: error.message || "连接测试失败",
      }));
      setFeedback(error.message);
    } finally {
      setBusy("");
    }
  }

  async function removeConnection(connection) {
    if (!window.confirm(`删除“${connection.name}”的 MCP 连接和加密凭据？`)) return;
    setBusy(`delete-${connection.id}`);
    setFeedback("");
    try {
      await mcpRequest(`/api/mcp/connections/manage/${connection.id}`, {
        method: "DELETE",
      });
      setConnections((current) => current.filter((item) => item.id !== connection.id));
      setFeedback("连接和服务器保存的加密凭据已删除。 ");
    } catch (error) {
      setFeedback(error.message);
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="settings-card mcp-device-center">
      <div className="mcp-device-heading">
        <div>
          <h3>自定义 MCP 连接</h3>
          <p className="card-hint">
            自行添加外部记忆、设备或其他 MCP 服务，无需管理员审批。填写服务地址与访问令牌，保存后选择允许 AI 使用的工具。
          </p>
        </div>
        <span className={`status-chip ${status.available ? "online" : "pending"}`}>
          {status.checking ? "检查中" : status.available ? `${connections.length} 个连接` : "待配置"}
        </span>
      </div>

              <section className="mcp-app-catalog" aria-label="MCP 应用目录">
          <div className="mcp-app-catalog-heading">
            <h4>MCP 应用目录</h4>
            <p>挑选一个应用，按教程自托管后填入公网 HTTPS 地址即可接入；不需要改 DengTa 代码。</p>
          </div>
          <div className="mcp-app-grid">
            {mcpApps.map((app) => (
              <article className="mcp-app-card" key={app.id}>
                <div className="mcp-app-card-title">
                  <strong>{app.name}</strong>
                  <span>{(app.dengta_transport || app.upstream_transport || app.transport || "http")} · {app.auth}</span>
                </div>
                <p>{app.summary}</p>
                <details>
                  <summary>查看接入教程</summary>
                  <ol>
                    {(app.steps || []).map((step, index) => (
                      <li key={index}><strong>{step.title}</strong><span>{step.detail}</span></li>
                    ))}
                  </ol>
                  {(app.security_notes || []).length > 0 && (
                    <ul className="mcp-app-safety">
                      {app.security_notes.map((note, index) => <li key={index}>{note}</li>)}
                    </ul>
                  )}
                  {app.repo && <p className="mcp-app-repo"><a href={app.repo} target="_blank" rel="noreferrer">{app.repo}</a></p>}
                </details>
                <button type="button" className="secondary-button" onClick={() => applyMcpApp(app)}>使用此应用</button>
              </article>
            ))}
          </div>
        </section>

<div className="mcp-setup-required" role="note">
        <strong>连接外部 MCP 记忆</strong>
        <p>接口类型选择“外部记忆 MCP”，填写服务商提供的 Streamable HTTP 地址，测试并保存。启用连接，并分别授权记忆查询或写入工具。AI 可在聊天中按需使用；查询结果不会自动导入灯塔记忆库。</p>
        <p>记忆读写权限由你决定。服务器只提供加密保存和账号隔离，不需要人工确认连接。</p>
      </div>

      <div className="mcp-safety-note">
        <strong>默认零权限</strong>
        <p>新连接的所有工具均为“禁止自动执行”。你必须逐项改成允许并启用连接，聊天模型才看得到它。设备凭据只在后端加密保存，不会回传页面。</p>
      </div>

      <div className="mcp-setup-required netease-mcp-preset" role="note">
        <strong>网易云音乐 MCP · Code-MonkeyZhang/cloud-music-mcp</strong>
        <ol>
          <li>在每位用户独占的 Windows/macOS 主机实例中安装上游；它原生是 stdio，配置里的 <code>command</code>/<code>args</code> 不能直接填入 DengTa。</li>
          <li>用 <code>uv run fastmcp run "src/cloud_music_mcp/main.py:mcp" --transport http --host 127.0.0.1 --port 8000</code> 仅监听回环地址。</li>
          <li>在实例前增加带 Bearer 鉴权的包装层，再通过 HTTPS 反向代理公开为 <code>https://你的公网域名/mcp</code>；不要把无鉴权的 FastMCP 端口直接暴露到公网。</li>
          <li>扫码登录必须在运行 Python 的自托管主机完成，或通过另行保护的管理页完成。Cookie 明文只留在该用户实例，绝不填写到 DengTa。</li>
        </ol>
        <p><code>cloud_music_play</code> 只会启动或控制自托管主机上的网易云桌面客户端，不能控制 Android App，也不能为 Together 提供音频。DengTa 不抓取网易云网页、不解析音频直链、不绕过 DRM。</p>
        <p>发现的全部工具仍默认禁用。风险标签只用于解释影响，不构成授权；请按工具逐项审阅后再启用。</p>
        <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => { setDraft(NETEASE_MCP_PRESET); setDiscovery(null); setFeedback("已填入网易云 MCP 安全预设，请把域名替换为你自托管的公网 HTTPS 地址。"); }}>使用网易云 MCP 预设</button>
      </div>

      <div className="mcp-setup-required" role="note">
        <strong>迁移后设备测试失败 / Device test fails after migration</strong>
        <p>无需删除连接。在对应卡片的“更新访问令牌”重新填写 Token，保存权限后再测试 / Re-enter the token on the existing connection, save it, then test again.</p>
      </div>

      {!status.checking && !status.configured && (
        <div className="mcp-setup-required">
          <strong>无需授权的 MCP 可以直接添加</strong>
          <p>只有选择 Bearer 或 API Key 时才需要服务器加密密钥；Token 绝不会明文保存。添加 MCP 时不需要再输入管理口令。</p>
        </div>
      )}

      {feedback && <div className="mcp-feedback" role="status">{feedback}</div>}

      {!loaded ? (
        <div className="mcp-empty">正在读取 MCP 连接…</div>
      ) : (
        <>
          <form ref={formRef} className="mcp-connection-form" onSubmit={createConnection}>
            <h4>添加一个 MCP 连接</h4>
            <div className="mcp-form-grid">
              <label>
                显示名称
                <input value={draft.name} onChange={(event) => updateDraft("name", event.target.value)} placeholder="例如：家里的空调" />
              </label>
              <label>
                 接口类型
                 <select value={draft.provider_profile} onChange={(event) => updateDraft("provider_profile", event.target.value)}>
                   <option value="auto">自动识别（推荐）</option>
                   <option value="">通用 MCP</option>
                   <option value="memory_mcp">外部记忆 MCP</option>
                   <option value="netease_cloud_music">网易云音乐</option>
                </select>
              </label>
              <label>
                 协议版本
                 <select value={draft.protocol_version} onChange={(event) => updateDraft("protocol_version", event.target.value)}>
                   <option value="auto">自动识别（推荐）</option>
                   <option value="2025-11-25">2025-11-25</option>
                   <option value="2025-06-18">2025-06-18</option>
                   <option value="2025-03-26">2025-03-26</option>
                  <option value="2024-11-05">2024-11-05（兼容旧服务）</option>
                </select>
              </label>
              <label className="full-width">
                完整 MCP 地址
                <input value={draft.endpoint} onChange={(event) => updateDraft("endpoint", event.target.value)} placeholder="例如：https://你的-home-assistant.example.com/api/mcp" />
                <small>必须填写完整公网 HTTPS 端点；网易云预设必须以 /mcp 结尾。不要填网站首页、192.168.x.x、localhost 或 Cookie。</small>
              </label>
              <label>
                授权方式
                <select value={draft.auth_type} onChange={(event) => updateDraft("auth_type", event.target.value)}>
                  <option value="none">不需要授权（默认）</option>
                  <option value="bearer">Bearer 访问令牌</option>
                  <option value="custom_header">自定义请求头</option>
                </select>
              </label>
              {draft.auth_type === "custom_header" && (
                <label>
                  请求头名称
                    <input value={draft.auth_header} onChange={(event) => updateDraft("auth_header", event.target.value)} placeholder="X-API-Key（禁止 Cookie）" />
                </label>
              )}
              {draft.auth_type !== "none" && (
                <label className="full-width">
                  访问令牌 / API Key
                  <input type="password" autoComplete="off" value={draft.credential} onChange={(event) => updateDraft("credential", event.target.value)} placeholder="只会发送给 DengTa 后端并加密保存" />
                </label>
              )}
            </div>
            <div className="mcp-form-actions">
              <button type="button" className="secondary-button" onClick={discover} disabled={Boolean(busy) || !draft.endpoint.trim()}>
                {busy === "discover" ? "连接中" : "测试并读取工具"}
              </button>
              <button className="primary-button" disabled={Boolean(busy) || !draft.name.trim() || !draft.endpoint.trim()}>
                {busy === "create" ? "保存中" : "安全保存连接"}
              </button>
            </div>
            {discovery && (
              <div className="mcp-discovery-result">
                 <strong>{discovery.server_name || "MCP 服务"} 已响应</strong>
                 <span>{discovery.provider_profile === "netease_cloud_music" ? `网易云音乐 · ${discovery.adapter_id || "兼容接口"} · 置信度 ${Math.round((discovery.confidence || 0) * 100)}%` : discovery.provider_profile === "memory_mcp" ? "外部记忆 MCP" : "通用 MCP 接口"}</span>
                 {discovery.provider_profile === "netease_cloud_music" && discovery.capabilities && <div className="mcp-discovered-tools">{Object.entries(discovery.capabilities).map(([name, available]) => <span key={name}>{available ? "已识别" : "缺少"} · {CAPABILITY_LABELS[name] || name}</span>)}</div>}
                {(discovery.tools || []).length ? (
                  <div className="mcp-discovered-tools">
                    {discovery.tools.map((tool) => <span key={tool.name}><code>{tool.name}</code><span className="mcp-tool-risk">{toolRiskLabel(tool.name)}</span></span>)}
                  </div>
                ) : <span>没有公开工具</span>}
              </div>
            )}
          </form>

          <div className="mcp-connection-list">
            <div className="mcp-list-heading">
              <h4>已保存连接</h4>
              <span>{enabledTools} 个工具允许自动执行</span>
            </div>
            {connections.length === 0 ? (
              <div className="mcp-empty">还没有设备。先在上面测试并保存一个连接。</div>
            ) : connections.map((connection) => (
              <article className="mcp-connection-card" key={connection.id}>
                <div className="mcp-connection-title">
                  <div>
                    <strong>{connection.name}</strong>
                    <small>{connection.endpoint}</small>
                  </div>
                  <span className={`status-chip ${connection.last_status === "connected" ? "online" : connection.last_status === "error" ? "error" : "pending"}`}>
                    {connection.last_status === "connected" ? "已连接" : connection.last_status === "error" ? "连接失败" : "需测试"}
                  </span>
                </div>
                {connection.last_status === "error" && connection.last_error && (
                  <p className="mcp-connection-error" role="status">{connection.last_error}</p>
                )}
                <label className="mcp-enable-toggle">
                  <input type="checkbox" checked={connection.enabled === true} onChange={(event) => editConnection(connection.id, (current) => ({ ...current, enabled: event.target.checked }))} />
                  <span><strong>启用此连接</strong><small>关闭后，聊天模型看不到这里的任何工具</small></span>
                </label>
                <label className="mcp-enable-toggle">
                  <input type="checkbox" checked={connection.voice_enabled !== false} onChange={(event) => editConnection(connection.id, (current) => ({ ...current, voice_enabled: event.target.checked }))} />
                  <span><strong>允许语音对话调用此设备</strong><small>开启后，Live 通话与语音消息可优先触发该设备的已授权工具</small></span>
                </label>
                {connection.auth_type !== "none" && (
                  <label className="mcp-credential-update">
                    更新访问令牌（可留空）
                    <input
                      type="password"
                      autoComplete="off"
                      value={connection.credential || ""}
                      onChange={(event) => editConnection(connection.id, (current) => ({ ...current, credential: event.target.value }))}
                      placeholder={connection.auth_configured ? "已加密保存；只在轮换密钥时填写新值" : "请填写访问令牌"}
                    />
                  </label>
                )}
                <div className="mcp-tool-list">
                  {(connection.discovered_tools || []).map((tool) => (
                    <label key={tool.name}>
                      <span><strong>{tool.name}</strong><span className="mcp-tool-risk">{toolRiskLabel(tool.name)}</span><small>{tool.description || "服务没有提供说明"}</small></span>
                      <select
                        aria-label={`${tool.name} 的自动执行权限`}
                        value={userClickOnlyTool(tool.name) ? "disabled" : connection.tool_policies?.[tool.name] || "disabled"}
                        disabled={userClickOnlyTool(tool.name)}
                        onChange={(event) => editConnection(connection.id, (current) => ({
                          ...current,
                          tool_policies: { ...current.tool_policies, [tool.name]: event.target.value },
                        }))}
                      >
                        <option value="disabled">{policyLabel("disabled")}</option>
                        <option value="auto" disabled={userClickOnlyTool(tool.name)}>{policyLabel("auto")}</option>
                      </select>
                      {userClickOnlyTool(tool.name) && <small>{tool.name === "cloud_music_login" ? "只能在自托管管理页完成登录，DengTa 不调用此工具。" : "只能由用户点击外部播放按钮触发，禁止 AI 自动执行。"}</small>}
                    </label>
                  ))}
                </div>
                <div className="mcp-card-actions">
                  <button type="button" className="secondary-button" disabled={Boolean(busy)} onClick={() => testConnection(connection)}>
                    {busy === `test-${connection.id}` ? "测试中" : "重新测试"}
                  </button>
                  <button type="button" className="primary-button" disabled={Boolean(busy)} onClick={() => saveConnection(connection)}>
                    {busy === `save-${connection.id}` ? "保存中" : "保存权限"}
                  </button>
                  <button type="button" className="danger-outline-button" disabled={Boolean(busy)} onClick={() => removeConnection(connection)}>
                    删除连接
                  </button>
                </div>
              </article>
            ))}
          </div>
        </>
      )}

          <form className="mcp-form" onSubmit={handleSaveVoiceMcp} aria-label="自定义语音 MCP 接口配置">
            <div className="mcp-device-heading">
              <div>
                <h4>自定义语音 MCP 接口（STT / TTS / 语音动作桥接）</h4>
                <p className="card-hint">
                  可自定义接入你的 Streamable HTTP MCP 语音服务或自定义 HTTP 语音网关（支持自由绑定语音识别 STT、语音合成 TTS 与语音专属动作工具；令牌仅服务端 AES-GCM 加密保存，默认失败自动回退服务器内置免费神经语音）。
                </p>
              </div>
              <span
                className={`status-chip ${voiceMcp.credential_state === "needs_reentry" || voiceMcp.last_status === "error" ? "error" : voiceMcp.enabled && voiceMcp.last_status === "connected" ? "online" : "pending"}`}
                style={{ flexShrink: 0, whiteSpace: "nowrap" }}
              >
                {!voiceMcpLoaded
                  ? "读取中…"
                  : voiceMcp.credential_state === "needs_reentry"
                    ? "需重填令牌"
                    : voiceMcp.last_status === "error"
                      ? "连接异常"
                      : voiceMcp.enabled
                        ? (voiceMcp.last_status === "connected" ? "已接通" : "已启用")
                        : "默认服务器语音"}
              </span>
            </div>
            {voiceMcp.credential_state === "needs_reentry" && (
              <p className="mcp-connection-error" role="alert">
                服务端加密密钥已轮换，原访问令牌无法解密。请重新输入访问令牌后保存，或取消勾选启用 / 点击下方「恢复默认」。
              </p>
            )}
            {voiceMcp.last_status === "error" && voiceMcp.last_error && (
              <p className="mcp-connection-error" role="status">
                最近一次连接异常：{voiceMcp.last_error}
              </p>
            )}
            <div className="mcp-form-grid">
              <label>
                接入协议模式
                <select
                  value={voiceMcp.protocol_mode}
                  onChange={(e) => updateVoiceMcpField({ protocol_mode: e.target.value }, { resetDiscovery: true })}
                >
                  <option value="mcp_jsonrpc">标准 MCP（Streamable HTTP / JSON-RPC 2.0）</option>
                  <option value="http_rest">自定义 HTTP 语音接口（HerVoice / OpenAI Whisper &amp; TTS）</option>
                </select>
              </label>
              <label>
                自定义语音接口地址（HTTPS）
                <input
                  type="url"
                  value={voiceMcp.endpoint}
                  onChange={(e) => updateVoiceMcpField({ endpoint: e.target.value }, { resetDiscovery: true })}
                  placeholder={voiceMcp.protocol_mode === "mcp_jsonrpc" ? "https://你的域名/mcp" : "https://你的语音网关域名"}
                />
              </label>
              <label>
                鉴权方式
                <select
                  value={voiceMcp.auth_type}
                  onChange={(e) => {
                    const nextAuthType = e.target.value;
                    updateVoiceMcpField((c) => ({
                      ...c,
                      auth_type: nextAuthType,
                      auth_header:
                        nextAuthType === "custom_header" && (!c.auth_header || c.auth_header === "Authorization")
                          ? "X-API-Key"
                          : c.auth_header,
                    }));
                  }}
                >
                  <option value="none">无需授权</option>
                  <option value="bearer">Bearer 令牌</option>
                  <option value="custom_header">自定义请求头</option>
                </select>
              </label>
              {voiceMcp.auth_type === "custom_header" && (
                <label>
                  自定义请求头名称
                  <input
                    value={voiceMcp.auth_header}
                    onChange={(e) => updateVoiceMcpField({ auth_header: e.target.value })}
                    placeholder="X-API-Key"
                  />
                </label>
              )}
              {voiceMcp.auth_type !== "none" && (
                <label>
                  访问令牌（服务端加密保存）
                  <input
                    type="password"
                    autoComplete="off"
                    value={voiceMcp.credential || ""}
                    onChange={(e) => updateVoiceMcpField({ credential: e.target.value })}
                    placeholder={voiceMcp.auth_configured ? "已加密保存；更换地址或轮换密钥时填写新值" : "输入 Bearer / API 令牌"}
                  />
                </label>
              )}
              {voiceMcp.protocol_mode === "mcp_jsonrpc" ? (
                <>
                  <label>
                    STT 语音识别工具名（可选）
                    <input
                      value={voiceMcp.stt_tool}
                      onChange={(e) => updateVoiceMcpField({ stt_tool: e.target.value })}
                      placeholder="例如 whisper_transcribe（点击探测可自动填入）"
                    />
                  </label>
                  <label>
                    TTS 语音合成工具名（可选）
                    <input
                      value={voiceMcp.tts_tool}
                      onChange={(e) => updateVoiceMcpField({ tts_tool: e.target.value })}
                      placeholder="例如 speak_tts（点击探测可自动填入）"
                    />
                  </label>
                </>
              ) : (
                <>
                  <label>
                    STT 相对路径
                    <input
                      value={voiceMcp.stt_path}
                      onChange={(e) => updateVoiceMcpField({ stt_path: e.target.value })}
                      placeholder="/api/voice/upload 或 /v1/audio/transcriptions"
                    />
                  </label>
                  <label>
                    TTS 相对路径
                    <input
                      value={voiceMcp.tts_path}
                      onChange={(e) => updateVoiceMcpField({ tts_path: e.target.value })}
                      placeholder="/v1/audio/speech"
                    />
                  </label>
                  <label>
                    STT 模型名（OpenAI 兼容接口可选）
                    <input
                      value={voiceMcp.stt_model}
                      onChange={(e) => updateVoiceMcpField({ stt_model: e.target.value })}
                      placeholder="例如 whisper-1"
                    />
                  </label>
                </>
              )}
              <label>
                默认音色 ID（可选）
                <input
                  value={voiceMcp.default_voice}
                  onChange={(e) => updateVoiceMcpField({ default_voice: e.target.value })}
                  placeholder="留空则跟随当前通话音色"
                />
              </label>
            </div>
            <label className="mcp-enable-toggle">
              <input
                type="checkbox"
                checked={voiceMcp.enabled === true}
                onChange={(e) => updateVoiceMcpField({ enabled: e.target.checked })}
              />
              <span><strong>启用自定义语音 MCP 接口</strong><small>仅当前账号生效，不影响其它用户</small></span>
            </label>
            <label className="mcp-enable-toggle">
              <input
                type="checkbox"
                checked={voiceMcp.stt_enabled === true}
                onChange={(e) => updateVoiceMcpField({ stt_enabled: e.target.checked })}
              />
              <span><strong>使用此接口处理语音识别（STT）</strong><small>Live 通话与语音消息优先经此接口转写</small></span>
            </label>
            <label className="mcp-enable-toggle">
              <input
                type="checkbox"
                checked={voiceMcp.tts_enabled === true}
                onChange={(e) => updateVoiceMcpField({ tts_enabled: e.target.checked })}
              />
              <span><strong>使用此接口处理语音合成（TTS）</strong><small>Live 逐句发声与消息朗读优先经此接口合成</small></span>
            </label>
            <label className="mcp-enable-toggle">
              <input
                type="checkbox"
                checked={voiceMcp.fallback_to_server_default !== false}
                onChange={(e) => updateVoiceMcpField({ fallback_to_server_default: e.target.checked })}
              />
              <span><strong>异常时自动回退服务器默认语音（推荐）</strong><small>自定义服务离线或超时时自动降级，避免通话中断</small></span>
            </label>
            {voiceMcp.protocol_mode === "mcp_jsonrpc" && (
              <label className="mcp-enable-toggle">
                <input
                  type="checkbox"
                  checked={voiceMcp.expose_in_chat === true}
                  onChange={(e) => updateVoiceMcpField({ expose_in_chat: e.target.checked })}
                />
                <span><strong>同时在普通文字聊天中开放此语音 MCP 动作工具</strong><small>默认仅在语音对话与 Live 通话中生效</small></span>
              </label>
            )}
            {voiceMcp.protocol_mode === "mcp_jsonrpc" && (voiceMcp.discovered_tools || []).length > 0 && (
              <div className="mcp-tool-list">
                {voiceMcp.discovered_tools
                  .filter((t) => t.name !== voiceMcp.stt_tool && t.name !== voiceMcp.tts_tool)
                  .map((tool) => (
                    <label key={`vmcp-${tool.name}`}>
                      <span>
                        <strong>{tool.name}</strong>
                        <small>{tool.description || "语音 MCP 扩展动作工具"}</small>
                      </span>
                      <select
                        aria-label={`语音 MCP ${tool.name} 自动执行权限`}
                        value={voiceMcp.tool_policies?.[tool.name] === "auto" ? "auto" : "disabled"}
                        onChange={(e) =>
                          updateVoiceMcpField((c) => ({
                            ...c,
                            tool_policies: { ...(c.tool_policies || {}), [tool.name]: e.target.value },
                          }))
                        }
                      >
                        <option value="disabled">{policyLabel("disabled")}</option>
                        <option value="auto">{policyLabel("auto")}</option>
                      </select>
                    </label>
                  ))}
              </div>
            )}
            <div className="mcp-card-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={Boolean(voiceMcpBusy) || !voiceMcp.endpoint.trim()}
                onClick={handleDiscoverVoiceMcp}
              >
                {voiceMcpBusy === "discover" ? "探测中…" : "探测工具并自动匹配"}
              </button>
              <button
                type="submit"
                className="primary-button"
                disabled={Boolean(voiceMcpBusy) || !voiceMcp.endpoint.trim()}
              >
                {voiceMcpBusy === "save" ? "保存中…" : "保存语音 MCP 配置"}
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={Boolean(voiceMcpBusy) || !voiceMcp.endpoint.trim()}
                onClick={handleTestVoiceMcp}
              >
                {voiceMcpBusy === "test" ? "自测中…" : "全链路连通自测"}
              </button>
              {(voiceMcp.id || voiceMcp.configured) && (
                <button
                  type="button"
                  className="danger-outline-button"
                  disabled={Boolean(voiceMcpBusy)}
                  onClick={handleResetVoiceMcp}
                >
                  恢复默认
                </button>
              )}
            </div>
            {voiceMcpFeedback?.text && (
              <p
                className={voiceMcpFeedback.tone === "error" ? "mcp-connection-error" : "mcp-discovery-result"}
                role="status"
              >
                {voiceMcpFeedback.text}
              </p>
            )}
            {voiceMcpTestReceipt && (
              <div className="mcp-discovery-result">
                <strong>自测回执 · {voiceMcpTestReceipt.protocol_mode}</strong>
                <span>
                  耗时 {voiceMcpTestReceipt.latency_ms}ms · STT {voiceMcpTestReceipt.stt_ready ? "就绪" : "未开启"} · TTS{" "}
                  {voiceMcpTestReceipt.tts_ready ? "就绪" : "未开启"}
                  {voiceMcpTestReceipt.sample_audio_bytes > 0
                    ? ` · 音频 ${voiceMcpTestReceipt.sample_audio_bytes}B (${voiceMcpTestReceipt.sample_audio_mime})`
                    : ""}
                </span>
              </div>
            )}
          </form>

          <details className="mcp-tutorial">
        <summary>语音接入 MCP 教程 &amp; 自证检查清单（怎么连 / 怎么喊 / 怎么证明真执行了）</summary>
        <div>
          <h4>3 步接通「张嘴说话 → 执行 MCP → 语音回执」</h4>
          <ol>
            <li><strong>准备公网 HTTPS MCP 端点</strong>：如果你已有远程 HTTPS MCP 地址（如 <code>https://域名/mcp</code>）可直接填；如果是电脑本地的 <code>stdio</code> MCP（例如 <code>MiniMax-AI/MiniMax-MCP</code>、<code>jwulff/whisper-mcp</code>、B 站/剪映/文件工具），先用 <code>npx -y supergateway --stdio &quot;你的MCP命令&quot; --port 8765 --outputTransport streamableHttp --streamableHttpPath /mcp</code> 包装成 HTTP，再用 <code>cloudflared tunnel --url http://127.0.0.1:8765</code> 映射为公网 <code>https://.../mcp</code>（正式使用建议加 Bearer 鉴权）。</li>
            <li><strong>测试保存并开启自动授权</strong>：在上方填入名称、公网 HTTPS 地址和令牌，点「测试并读取工具」看到工具列表后点击「安全保存连接」；展开已保存卡片，把允许语音触发的工具切换为 <strong>「允许 AI 自动执行」</strong> 并勾选「启用此连接」后保存权限。</li>
            <li><strong>开口语音触发</strong>：回到聊天页按住或轻点麦克风直接说话（如“帮我搜一下……/把台灯调到 35% 暖光”）。后端已将你授权的 MCP 工具置顶注入，不会因中转站工具数量限制被截断；若需要 AI 朗读回复，请在「设置 → 发声接口」配置并试听一次声音。</li>
          </ol>
          <h4>如何证明语音真的调用了 MCP（3 重铁证，拒绝 AI 嘴炮）</h4>
          <ol>
            <li><strong>界面回执卡片</strong>：AI 语音回复气泡正下方出现 <code>设备操作回执</code>（显示 <code>已执行 · 设备名 · 工具名</code>）；若只有文字说“已帮你调好”但无回执卡，说明没有真正调用。</li>
            <li><strong>接口回执实锤</strong>：打开浏览器 F12 → Network 查看 <code>POST /voice/turn</code> 返回 JSON，应能看到非空 <code>mcp_actions</code> 数组以及 <code>voice_metrics.stt_ms</code> 识别耗时。</li>
            <li><strong>外部真实变化</strong>：你的 MCP 服务端控制台打印出 <code>tools/call</code> 请求日志与入参，且 AI 回复里准确念出了服务端返回的实时数值或状态码。</li>
          </ol>
        </div>
      </details>

      <details className="mcp-tutorial">
        <summary>填写教程：空调、Home Assistant 和其他 MCP</summary>
        <div>
          <h4>最省事的空调接法：Home Assistant</h4>
          <ol>
            <li>先让空调接入 Home Assistant，并只公开你愿意让 AI 控制的实体。</li>
            <li>在 Home Assistant 中添加“Model Context Protocol Server”集成。</li>
            <li>在个人资料页打开“安全”，创建长期访问令牌；复制后填到上面的访问令牌。</li>
            <li>完整地址通常为 <code>https://你的公开域名/api/mcp</code>。如果只有 <code>http://192.168…</code>，Render 看不到它，需要先用 Home Assistant Cloud 或你信任的 HTTPS 隧道公开。</li>
            <li>点“测试并读取工具”，确认工具名后保存。最后只把调温等确实需要的工具改成“允许 AI 自动执行”。</li>
          </ol>
          <h4>市面上的其他 MCP</h4>
           <p>如果商家给你的是一个 HTTPS URL 和 Token，通常可以直接填。选择“自动识别”后，DengTa 会依次协商受支持的 MCP 协议版本，读取服务名称、工具与参数结构，并识别网易云元数据能力。每家端点路径、授权方式和工具名可能不同，并不存在所有设备共用的一条固定路径。为控制模型请求大小，每轮最多加载 32 个已授权工具。</p>
          <p>如果给你的是 JSON 里的 <code>command</code>、<code>args</code> 或本地程序，那是 stdio MCP，Render 不能直接运行你电脑上的命令；需要商家提供远程 Streamable HTTP 地址，或先部署一个 HTTPS MCP 网关。</p>
          <p>如果服务只支持网页登录 OAuth，目前这个自定义窗口不会代替你登录；请优先使用服务商提供的访问令牌。OAuth 配对可作为后续升级。</p>
        </div>
      </details>
    </div>
  );
}
