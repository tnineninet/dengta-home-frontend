import { useEffect } from "react";
import { usePrivateMediaSource } from "./use-private-media";

export default function ChatBackground({ src }) {
  const media = usePrivateMediaSource(src);
  const visible = Boolean(media.url);

  useEffect(() => {
    if (!visible || typeof window === "undefined") return undefined;
    const notify = () => window.dispatchEvent(new Event("dengta:private-chat-background-change"));
    notify();
    return notify;
  }, [visible]);

  if (!visible) return null;
  return (
    <div className="private-chat-background" aria-hidden="true">
      <img src={media.url} alt="" decoding="async" />
    </div>
  );
}
