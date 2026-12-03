import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useMediaQuery } from "./appearance";

export type SidebarMode = "expanded" | "compact" | "hidden";

export function useSidebarMotion(panel: RefObject<HTMLElement | null>, mode: SidebarMode) {
  const visible = mode !== "hidden";
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [present, setPresent] = useState(visible);
  const [settled, setSettled] = useState(visible);
  const animations = useRef<Animation[]>([]);
  const previousMode = useRef<SidebarMode>(mode);
  const start = useRef<{ transform: string; opacity: string; columns: string } | null>(null);

  useLayoutEffect(() => {
    const node = panel.current, shell = node?.parentElement;
    if (!node || !shell) return;
    let current = true;
    if (visible && !present) { setPresent(true); return; }
    if (!present) { setSettled(false); return; }
    const wasMode = previousMode.current;
    previousMode.current = mode;
    const interrupted = start.current;
    start.current = null;
    if (reduced || (wasMode === mode && !interrupted)) {
      setPresent(visible); setSettled(visible);
      return;
    }
    setSettled(false);
    const offscreen = "translateX(calc(-100% - 24px))";
    const styles = getComputedStyle(shell);
    const expandedWidth = parseFloat(styles.getPropertyValue("--sidebar-width")) || 222;
    const compactWidth = parseFloat(styles.getPropertyValue("--sidebar-compact-width")) || 52;
    const widthFor = (target: SidebarMode) => target === "expanded" ? expandedWidth : target === "compact" ? compactWidth : 0;
    const pushed = matchMedia("(min-width: 781px)").matches;
    const columns = (size: number) => `${size}px minmax(0, 1fr)`;
    const wasVisible = wasMode !== "hidden";
    const initial = interrupted ?? {
      transform: wasVisible ? "translateX(0)" : offscreen,
      opacity: wasVisible ? "1" : "0.55",
      columns: columns(widthFor(wasMode)),
    };

    const resizingRail = pushed && wasVisible && visible && wasMode !== mode;
    if (resizingRail) {
      const expanding = mode === "expanded";
      const targetWidth = widthFor(mode);
      const timing: KeyframeAnimationOptions = {
        duration: expanding ? 360 : 220,
        easing: expanding ? "linear" : "cubic-bezier(.32, .72, 0, 1)",
        fill: "both",
      };
      const motion = node.animate(
        [{ opacity: "0.72" }, { opacity: "1" }],
        { duration: expanding ? 240 : 180, easing: "ease-out", fill: "both" },
      );
      const layout = shell.animate(
        expanding ? [
          { gridTemplateColumns: initial.columns, offset: 0, easing: "cubic-bezier(.18,.8,.25,1)" },
          { gridTemplateColumns: columns(targetWidth + 4), offset: 0.72, easing: "ease-in-out" },
          { gridTemplateColumns: columns(targetWidth - 1), offset: 0.88, easing: "ease-out" },
          { gridTemplateColumns: columns(targetWidth), offset: 1 },
        ] : [
          { gridTemplateColumns: initial.columns },
          { gridTemplateColumns: columns(targetWidth) },
        ],
        timing,
      );
      animations.current = [motion, layout];
    } else {
      const targetWidth = widthFor(mode);
      const timing: KeyframeAnimationOptions = {
        duration: visible ? 520 : 240,
        easing: visible ? "linear" : "cubic-bezier(.4,0,.8,.25)",
        fill: "both",
      };
      const motion = node.animate(visible ? [
        { transform: initial.transform, opacity: initial.opacity, offset: 0, easing: "cubic-bezier(.18,.8,.25,1)" },
        { transform: "translateX(7px)", opacity: 1, offset: .67, easing: "ease-in-out" },
        { transform: "translateX(-2px)", opacity: 1, offset: .86, easing: "ease-out" },
        { transform: "translateX(0)", opacity: 1, offset: 1 },
      ] : [{ transform: initial.transform, opacity: initial.opacity }, { transform: offscreen, opacity: 0 }], timing);
      const layout = pushed ? shell.animate(visible ? [
        { gridTemplateColumns: initial.columns, offset: 0, easing: "cubic-bezier(.18,.8,.25,1)" },
        { gridTemplateColumns: columns(targetWidth + 7), offset: .67, easing: "ease-in-out" },
        { gridTemplateColumns: columns(targetWidth - 2), offset: .86, easing: "ease-out" },
        { gridTemplateColumns: columns(targetWidth), offset: 1 },
      ] : [{ gridTemplateColumns: initial.columns }, { gridTemplateColumns: columns(0) }], timing) : null;
      animations.current = layout ? [motion, layout] : [motion];
    }

    void Promise.all(animations.current.map(animation => animation.finished)).then(() => {
      if (!current) return;
      setPresent(visible); setSettled(visible);
      animations.current.forEach(animation => animation.cancel()); animations.current = [];
    }).catch(() => {});
    return () => {
      current = false;
      if (animations.current.length) {
        const style = getComputedStyle(node);
        start.current = { transform: style.transform, opacity: style.opacity, columns: `${parseFloat(getComputedStyle(shell).gridTemplateColumns)}px minmax(0, 1fr)` };
        animations.current.forEach(animation => animation.cancel()); animations.current = [];
      }
    };
  }, [mode, visible, present, reduced, panel]);
  return { present, settled };
}
