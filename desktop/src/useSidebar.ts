import { useEffect, useRef, useState } from "react";
import { call, nativeApp, recordedPreview } from "./api";
import type { Appearance } from "./appearance";
import { useSidebarMotion, type SidebarMode } from "./useSidebarMotion";

export function useSidebar(appearance: Appearance, narrow: boolean, suppressed = false) {
  const [peek, setPeek] = useState(false);
  const [nativeError, setNativeError] = useState("");
  const panel = useRef<HTMLElement>(null);
  const keyboard = useRef(false);
  const chromeQueue = useRef<Promise<void>>(Promise.resolve());
  const pinned = !appearance.sidebarCollapsed;
  const docked = pinned && !narrow && !suppressed;
  const compact = !pinned && !peek && !narrow && !suppressed;
  const expanded = !suppressed && (docked || peek);
  const visible = expanded || compact;
  const mode: SidebarMode = suppressed ? "hidden" : expanded ? "expanded" : compact ? "compact" : "hidden";
  const motion = useSidebarMotion(panel, mode);
  const native = nativeApp() && !recordedPreview() && navigator.userAgent.includes("Macintosh");
  const latest = useRef({ pinned, visible, peek });
  latest.current = { pinned, visible, peek };

  const dismiss = () => {
    const wasPeeking = latest.current.peek;
    keyboard.current = false;
    setPeek(false);
    if (wasPeeking && panel.current?.contains(document.activeElement)) {
      document.querySelector<HTMLElement>(".main-shell")?.focus({ preventScroll: true });
    }
  };
  const reveal = (fromKeyboard = false) => {
    if (suppressed || document.querySelector("dialog[open]")) return;
    keyboard.current = fromKeyboard;
    setPeek(true);
    if (fromKeyboard) requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true }));
  };

  useEffect(() => { setPeek(false); }, [narrow, suppressed]);
  useEffect(() => {
    const blur = () => { if (!latest.current.pinned && latest.current.peek) dismiss(); };
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, []);

  useEffect(() => {
    if (!native) return;
    let current = true, revision = 0, lastRequest = "";
    const update = () => {
      const panelRect = panel.current?.getBoundingClientRect();
      let show = false;
      let x = 24;
      let y = 35;
      let vertical = false;
      if (motion.settled && panelRect) {
        if (compact) {
          const lights = panel.current?.querySelector(".compact-traffic-lights")?.getBoundingClientRect();
          if (lights && lights.width > 0) {
            show = true;
            vertical = true;
            x = lights.left + lights.width / 2;
            y = lights.top + 22;
          }
        } else if (expanded) {
          const row = panel.current?.querySelector(".sidebar-chrome")?.getBoundingClientRect();
          const newTask = panel.current?.querySelector(".new-task-button")?.getBoundingClientRect();
          if (row && newTask) {
            show = true;
            vertical = false;
            x = Math.max(panelRect.left + 12, row.left);
            y = newTask.top / 2;
          }
        }
      }
      const key = `${show}:${vertical}:${x}:${y}`;
      if (key === lastRequest) return;
      lastRequest = key;
      const request = ++revision;
      chromeQueue.current = chromeQueue.current.catch(() => {}).then(() => {
        if (!current || request !== revision) return;
        return call<void>("set_sidebar_window_controls", { visible: show, x, y, vertical });
      }).then(() => { if (current && request === revision) setNativeError(""); }).catch(() => {
        if (current && request === revision) {
          lastRequest = "";
          setNativeError("Window controls could not be updated. Reopen the sidebar to retry.");
        }
      });
    };
    update();
    const observer = new ResizeObserver(update);
    if (panel.current) observer.observe(panel.current);
    window.addEventListener("resize", update);
    window.addEventListener("focus", update);
    return () => { current = false; observer.disconnect(); window.removeEventListener("resize", update); window.removeEventListener("focus", update); };
  }, [compact, expanded, native, motion.settled, narrow]);

  return {
    panel, pinned, docked, compact, expanded, visible, peek, mode, nativeError, ...motion,
    reveal, dismiss,
    close: () => { appearance.setSidebarCollapsed(true); dismiss(); },
    expand: () => { appearance.setSidebarCollapsed(false); setPeek(false); },
    toggle: () => {
      if (suppressed) return;
      if (narrow) {
        if (expanded) dismiss();
        else reveal(true);
        return;
      }
      if (expanded) {
        appearance.setSidebarCollapsed(true);
        dismiss();
      } else {
        appearance.setSidebarCollapsed(false);
        setPeek(false);
      }
    },
    pin: () => { appearance.setSidebarCollapsed(false); setPeek(false); },
    pointerInteraction: () => { keyboard.current = false; },
    enter: () => {},
    leave: () => {},
    focus: () => { keyboard.current = !!panel.current?.querySelector(":focus-visible"); },
    blur: () => { if (!panel.current?.contains(document.activeElement)) keyboard.current = false; },
  };
}
