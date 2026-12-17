import { memo, useEffect, useState } from "react";

function isStaticOnlyMode() {
  const dataset =
    typeof document !== "undefined" ? document.documentElement?.dataset : null;
  return (
    (typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) ||
    dataset?.dengtaReducedMotion === "true" ||
    dataset?.dengtaPerfMode === "lite"
  );
}

// The 288-frame, 426KB animated WebP is too expensive to decode continuously
// (especially on Android). Use a 15KB static first frame by default and only
// start the animation on pointer hover, where it is a deliberate interaction.
function RainbowAgentMark() {
  const [animate, setAnimate] = useState(false);

  useEffect(() => {
    if (
      !animate ||
      typeof document === "undefined" ||
      !document.documentElement ||
      typeof MutationObserver === "undefined"
    ) {
      return undefined;
    }
    const observer = new MutationObserver(() => {
      if (isStaticOnlyMode()) {
        setAnimate(false);
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-dengta-perf-mode", "data-dengta-reduced-motion"],
    });
    return () => observer.disconnect();
  }, [animate]);

  function startAnimation(event) {
    if (event?.pointerType && event.pointerType !== "mouse") return;
    const hoverPointer =
      typeof window !== "undefined" &&
      window.matchMedia?.("(hover: hover) and (pointer: fine)")?.matches;
    if (!hoverPointer) return;
    if (isStaticOnlyMode()) return;
    setAnimate(true);
  }

  return (
    <span
      className="rainbow-agent-mark"
      aria-hidden="true"
      onPointerEnter={startAnimation}
      onPointerLeave={() => setAnimate(false)}
      onPointerCancel={() => setAnimate(false)}
    >
      <img
        className="rainbow-agent-mark-reference"
        src={
          animate
            ? "/assets/rainbow-agent-mark.webp"
            : "/assets/rainbow-agent-mark-static.png"
        }
        width="92"
        height="92"
        alt=""
        draggable="false"
      />
      <span className="rainbow-agent-mark-glint" />
    </span>
  );
}

export default memo(RainbowAgentMark);
