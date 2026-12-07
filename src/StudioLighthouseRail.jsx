import { memo } from "react";
import {
  BookOpen,
  Command,
  Compass,
  Disc3,
  MessageCircle,
  PanelLeftClose,
  PanelLeftOpen,
  PawPrint,
  Plus,
  Settings,
} from "lucide-react";

const STUDIO_ROOMS = Object.freeze([
  { id: "chat", label: "客厅聊天", shortLabel: "客厅", hint: "回到日常对话与陪伴", Icon: MessageCircle },
  { id: "cotton", label: "小棉花", shortLabel: "棉花", hint: "3D 博美小屋与互动桌宠", Icon: PawPrint },
  { id: "music-studio", label: "留声机", shortLabel: "留声", hint: "网易云歌单与一起听", Icon: Disc3, group: ["music-studio", "music", "together", "cast"] },
  { id: "diary", label: "记忆手账", shortLabel: "手账", hint: "伴侣日记、动态与回忆", Icon: BookOpen, group: ["diary", "moments", "memories", "nursery"] },
  { id: "art", label: "创作工坊", shortLabel: "工坊", hint: "涂鸦画室、AI 视界、医疗与本机工作台", Icon: Compass, group: ["art", "creator-world", "agent-studio", "medical", "knowledge", "x", "wechat", "qq", "treasure", "achievements", "discover", "takeout", "workspace", "duel"] },
]);

export function LighthouseEmblem({ className = "sl-lighthouse-svg" }) {
  return (
    <svg className={className} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <path
        className="sl-emblem-beam"
        d="M17.5 8.5L29 4.5V13.5L17.5 10.5Z"
        fill="currentColor"
        opacity="0.22"
      />
      <path
        d="M12.5 10.5H19.5M13.5 7.5C13.5 6.1 14.6 5 16 5C17.4 5 18.5 6.1 18.5 7.5V10.5H13.5V7.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle className="sl-emblem-core" cx="16" cy="8.2" r="1.8" fill="var(--sl-accent, #d46032)" />
      <path
        d="M13.2 10.5L11.2 26.5H20.8L18.8 10.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M12.4 17.5H19.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M8.5 26.5H23.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

const StudioLighthouseRail = memo(function StudioLighthouseRail({
  activeView = "chat",
  drawerExpanded = false,
  drawerId = "studio-sidebar-drawer",
  isOnline = true,
  isCreatingSession = false,
  commandPaletteOpen = false,
  isSettingsOpen = false,
  onToggleDrawer,
  onNavigate,
  onNewChat,
  onOpenCommandPalette,
  onOpenSettings,
}) {
  return (
    <nav className="sl-rail" aria-label="灯塔空间快捷轨">
      <div className="sl-rail-top">
        <button
          type="button"
          className={`sl-rail-brand${drawerExpanded ? " is-expanded" : ""}`}
          aria-label={drawerExpanded ? "收起完整空间抽屉" : "展开完整空间与历史会话"}
          aria-expanded={drawerExpanded}
          aria-controls={drawerId}
          data-dt-tip={drawerExpanded ? "收起侧栏抽屉，回到极简画室视角" : "展开完整侧栏：查看全部 15+ 空间与最近对话"}
          data-dt-tip-place="right"
          onClick={onToggleDrawer}
        >
          <LighthouseEmblem />
        </button>

        <button
          type="button"
          className="sl-rail-btn sl-rail-new"
          aria-label={isCreatingSession ? "正在创建新对话" : "新建对话"}
          disabled={isCreatingSession}
          data-dt-tip="新建一段空白对话"
          data-dt-tip-place="right"
          onClick={onNewChat}
        >
          <Plus size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="sl-rail-divider" aria-hidden="true" />

      <div className="sl-rail-rooms" role="group" aria-label="五大核心空间">
        {STUDIO_ROOMS.map(({ id, label, shortLabel, hint, Icon, group }) => {
          const isActive = activeView === id || (Array.isArray(group) && group.includes(activeView));
          return (
            <button
              key={id}
              type="button"
              className={`sl-rail-btn${isActive ? " is-active" : ""}`}
              aria-label={label}
              aria-current={isActive ? "page" : undefined}
              data-sl-room={id}
              data-dt-tip={`${label} · ${hint}`}
              data-dt-tip-place="right"
              onClick={() => onNavigate?.(id)}
            >
              <Icon size={19} strokeWidth={1.75} aria-hidden="true" />
              <span className="sl-rail-label">{shortLabel}</span>
            </button>
          );
        })}
      </div>

      <div className="sl-rail-bottom">
        <button
          type="button"
          className="sl-rail-btn"
          aria-label={drawerExpanded ? "收起空间抽屉" : "展开全部空间"}
          aria-expanded={drawerExpanded}
          aria-controls={drawerId}
          data-dt-tip={drawerExpanded ? "收起完整空间抽屉" : "展开全部空间列表与搜索"}
          data-dt-tip-place="right"
          onClick={onToggleDrawer}
        >
          {drawerExpanded ? (
            <PanelLeftClose size={18} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <PanelLeftOpen size={18} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          className="sl-rail-btn"
          aria-label="打开灯塔罗盘命令面板"
          aria-haspopup="dialog"
          aria-expanded={commandPaletteOpen}
          data-dt-tip="灯塔罗盘：快速直达全部玩法与切换昼夜天幕"
          data-dt-tip-key="Ctrl+K"
          data-dt-tip-place="right"
          onClick={onOpenCommandPalette}
        >
          <Command size={17} strokeWidth={1.8} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="sl-rail-btn sl-rail-settings"
          aria-label={isOnline ? "打开设置（灯塔已连接）" : "打开设置（网络已断开）"}
          aria-haspopup="dialog"
          aria-expanded={isSettingsOpen}
          data-dt-tip={isOnline ? "系统设置 · 灯塔在线" : "系统设置 · 当前离线"}
          data-dt-tip-place="right"
          onClick={onOpenSettings}
        >
          <span className={`sl-rail-status-dot${isOnline ? " is-online" : ""}`} aria-hidden="true" />
          <Settings size={18} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
});

export default StudioLighthouseRail;
