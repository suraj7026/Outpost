import { useEffect, useRef, useState } from 'react';
import type { BrowserPointer } from './browser-stream';

interface BrowserAgentCursorProps {
  pointer: BrowserPointer | undefined;
  frameWidth: number;
  frameHeight: number;
  stageWidth: number;
  stageHeight: number;
  visible: boolean;
}

const GLIDE_OMEGA = 10.5;
const HOVER_OMEGA = 2.8;
const DWELL_MS = 850;
const ACTION_LABEL_MS = 1200;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

/** Exact analytical step for a critically-damped harmonic spring (ζ = 1.0). */
function stepCriticallyDamped(
  pos: number,
  vel: number,
  target: number,
  omega: number,
  dt: number,
): [number, number] {
  const diff = pos - target;
  const exp = Math.exp(-omega * dt);
  const nextPos = target + (diff + (vel + omega * diff) * dt) * exp;
  const nextVel = (vel - (vel + omega * diff) * omega * dt) * exp;
  return [nextPos, nextVel];
}

function actionLabel(action: BrowserPointer['action'] | undefined): string {
  switch (action) {
    case 'click': return 'Clicking';
    case 'type': return 'Typing';
    case 'scroll': return 'Scrolling';
    case 'drag': return 'Dragging';
    default: return 'Outpost';
  }
}

export default function BrowserAgentCursor({
  pointer,
  frameWidth,
  frameHeight,
  stageWidth,
  stageHeight,
  visible,
}: BrowserAgentCursorProps) {
  const cursorRef = useRef<HTMLDivElement>(null);
  const glyphRef = useRef<HTMLDivElement>(null);
  const [pulse, setPulse] = useState<{ seq: number; kind: BrowserPointer['action'] } | null>(null);
  const [activeBadge, setActiveBadge] = useState<string>('Outpost');
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  );

  // Compute rendered image rect inside `.browser-page-stage` (matches `object-fit: contain; object-position: center top`).
  const ready = visible && Boolean(pointer) && frameWidth > 0 && frameHeight > 0 && stageWidth > 0 && stageHeight > 0;
  const scale = ready ? Math.min(stageWidth / frameWidth, stageHeight / frameHeight) : 0;
  const renderW = frameWidth * scale;
  const renderH = frameHeight * scale;
  const offsetX = (stageWidth - renderW) / 2;
  const offsetY = 0;

  const anchorX = ready && pointer ? offsetX + (clamp(pointer.x, 0, 1000) / 1000) * renderW : 0;
  const anchorY = ready && pointer ? offsetY + (clamp(pointer.y, 0, 1000) / 1000) * renderH : 0;

  // Mutable animation state (updated at 60/120fps without React re-renders).
  const sim = useRef({
    initialized: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    tilt: 0,
    anchorX: 0,
    anchorY: 0,
    bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, scale: 1 },
    lastSeq: -1,
    gliding: false,
    glideStartX: 0,
    glideStartY: 0,
    glideArcX: 0,
    glideArcY: 0,
    glideStartAt: 0,
    glideDuration: 420,
    dwellUntil: 0,
    hoverOffsetX: 0,
    hoverOffsetY: 0,
    hoverAngle: Math.PI * 0.25,
    nextHoverAt: 0,
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReducedMotion(query.matches);
    sync();
    query.addEventListener?.('change', sync);
    return () => query.removeEventListener?.('change', sync);
  }, []);

  // Update simulation targets whenever coordinates, stage bounds, or interaction seq change.
  useEffect(() => {
    if (!ready || !pointer) return;
    const state = sim.current;
    const margin = Math.min(10, renderW * 0.05, renderH * 0.05);
    state.bounds = {
      minX: offsetX + margin,
      maxX: offsetX + Math.max(margin, renderW - margin),
      minY: offsetY + margin,
      maxY: offsetY + Math.max(margin, renderH - margin),
      scale,
    };

    const now = performance.now();
    const isNewAction = pointer.seq !== state.lastSeq;

    if (!state.initialized) {
      state.initialized = true;
      state.x = anchorX;
      state.y = anchorY;
      state.vx = 0;
      state.vy = 0;
      state.tilt = 0;
      state.anchorX = anchorX;
      state.anchorY = anchorY;
      state.lastSeq = pointer.seq;
      state.gliding = false;
      state.dwellUntil = now + DWELL_MS;
      state.hoverOffsetX = 0;
      state.hoverOffsetY = 0;
      state.nextHoverAt = now + DWELL_MS;
      if (cursorRef.current) {
        cursorRef.current.style.transform = `translate3d(${anchorX.toFixed(2)}px, ${anchorY.toFixed(2)}px, 0)`;
      }
      if (glyphRef.current) {
        glyphRef.current.style.transform = 'rotate(0deg)';
      }
      return;
    }

    const dx = anchorX - state.x;
    const dy = anchorY - state.y;
    const dist = Math.hypot(dx, dy);

    state.anchorX = anchorX;
    state.anchorY = anchorY;

    if (isNewAction) {
      state.lastSeq = pointer.seq;
      state.hoverOffsetX = 0;
      state.hoverOffsetY = 0;
      state.dwellUntil = now + DWELL_MS;
      state.nextHoverAt = now + DWELL_MS + 350;

      if (dist > 28) {
        // Gentle perpendicular arc so long moves trace a natural human path.
        const nx = -dy / dist;
        const ny = dx / dist;
        const arc = Math.min(22, dist * 0.11) * (pointer.seq % 2 === 0 ? 1 : -1);
        state.gliding = true;
        state.glideStartX = state.x;
        state.glideStartY = state.y;
        state.glideArcX = nx * arc;
        state.glideArcY = ny * arc;
        state.glideStartAt = now;
        state.glideDuration = clamp(240 + dist * 0.45, 280, 560);
      } else {
        state.gliding = false;
      }

      if (pointer.action === 'click' || pointer.action === 'drag' || pointer.action === 'scroll') {
        setPulse({ seq: pointer.seq, kind: pointer.action });
      }
      const label = actionLabel(pointer.action);
      setActiveBadge(label);
    }
  }, [ready, pointer, anchorX, anchorY, offsetX, offsetY, renderW, renderH, scale]);

  // Reset badge back to subtle "Outpost" after the brief active-action window.
  useEffect(() => {
    if (activeBadge === 'Outpost') return;
    const timer = window.setTimeout(() => setActiveBadge('Outpost'), ACTION_LABEL_MS);
    return () => window.clearTimeout(timer);
  }, [activeBadge, pointer?.seq]);

  // Clear pulse class after its CSS animation finishes.
  useEffect(() => {
    if (!pulse) return;
    const timer = window.setTimeout(() => setPulse(null), 540);
    return () => window.clearTimeout(timer);
  }, [pulse]);

  // Main 60/120fps physics & organic idle-hover loop (compositor-only transforms).
  useEffect(() => {
    if (!ready) {
      sim.current.initialized = false;
      return;
    }

    if (reducedMotion) {
      const state = sim.current;
      state.x = anchorX;
      state.y = anchorY;
      state.vx = 0;
      state.vy = 0;
      state.tilt = 0;
      if (cursorRef.current) {
        cursorRef.current.style.transform = `translate3d(${anchorX.toFixed(2)}px, ${anchorY.toFixed(2)}px, 0)`;
      }
      if (glyphRef.current) {
        glyphRef.current.style.transform = 'rotate(0deg)';
      }
      return;
    }

    let rafId = 0;
    let lastTime = performance.now();

    const frame = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;
      const state = sim.current;

      let targetX = state.anchorX;
      let targetY = state.anchorY;
      let omega = GLIDE_OMEGA;

      if (state.gliding) {
        const progress = clamp((now - state.glideStartAt) / state.glideDuration, 0, 1);
        const arcWeight = Math.sin(progress * Math.PI);
        targetX = state.anchorX + state.glideArcX * arcWeight;
        targetY = state.anchorY + state.glideArcY * arcWeight;
        if (progress >= 1 && Math.hypot(state.anchorX - state.x, state.anchorY - state.y) < 2) {
          state.gliding = false;
        }
      } else if (now >= state.dwellUntil) {
        // Organic idle hovering in and around the last interacted coordinates.
        omega = HOVER_OMEGA;
        if (now >= state.nextHoverAt) {
          // Rotate angle by 75°–155° so the pointer sweeps smoothly around the target without jittering.
          const stepAngle = (75 + Math.random() * 80) * (Math.PI / 180) * (Math.random() < 0.25 ? -1 : 1);
          state.hoverAngle += stepAngle;
          const radiusScale = clamp(state.bounds.scale, 0.55, 1.15);
          // Occasionally return close to the exact anchor point, otherwise hover 8–20px around it.
          const radius = Math.random() < 0.25
            ? (2 + Math.random() * 4) * radiusScale
            : (8 + Math.random() * 12) * radiusScale;
          state.hoverOffsetX = Math.cos(state.hoverAngle) * radius;
          state.hoverOffsetY = Math.sin(state.hoverAngle) * radius * 0.78;
          state.nextHoverAt = now + 1500 + Math.random() * 1200;
        }
        // Subtle continuous breathing sway using slow incommensurate waves.
        const t = now * 0.001;
        const swayX = Math.sin(t * 1.15) * 1.6 + Math.cos(t * 0.67) * 1.1;
        const swayY = Math.cos(t * 0.93) * 1.4 + Math.sin(t * 0.53) * 0.9;
        targetX = state.anchorX + state.hoverOffsetX + swayX;
        targetY = state.anchorY + state.hoverOffsetY + swayY;
      }

      targetX = clamp(targetX, state.bounds.minX, state.bounds.maxX);
      targetY = clamp(targetY, state.bounds.minY, state.bounds.maxY);

      const [nextX, nextVx] = stepCriticallyDamped(state.x, state.vx, targetX, omega, dt);
      const [nextY, nextVy] = stepCriticallyDamped(state.y, state.vy, targetY, omega, dt);
      state.x = nextX;
      state.y = nextY;
      state.vx = nextVx;
      state.vy = nextVy;

      // Subtle velocity-reactive tilt during movement, relaxing smoothly back to 0° at rest.
      const desiredTilt = clamp(state.vx * 0.011, -7.5, 7.5);
      state.tilt += (desiredTilt - state.tilt) * Math.min(1, dt * 12);

      if (cursorRef.current) {
        cursorRef.current.style.transform = `translate3d(${state.x.toFixed(2)}px, ${state.y.toFixed(2)}px, 0)`;
      }
      if (glyphRef.current) {
        glyphRef.current.style.transform = `rotate(${state.tilt.toFixed(2)}deg)`;
      }

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafId);
  }, [ready, reducedMotion, anchorX, anchorY]);

  if (!ready || !pointer) return null;

  return (
    <div
      ref={cursorRef}
      className="browser-agent-cursor"
      data-action={pointer.action}
      data-active={activeBadge !== 'Outpost'}
      data-pulse={pulse?.kind ?? ''}
      data-edge-x={pointer.x > 820 ? 'end' : 'start'}
      data-edge-y={pointer.y > 880 ? 'end' : 'start'}
      aria-hidden="true"
    >
      {pulse && (pulse.kind === 'click' || pulse.kind === 'drag') && (
        <span key={pulse.seq} className="browser-agent-cursor-ripple" />
      )}
      {pulse && pulse.kind === 'scroll' && (
        <span key={pulse.seq} className="browser-agent-cursor-scroll-ring" />
      )}
      <div ref={glyphRef} className="browser-agent-cursor-glyph">
        <svg
          className="browser-agent-cursor-svg"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path
            d="M4.5 3.2L19.4 12.1C20.2 12.6 19.9 13.8 19 14L12.7 15.1L9.7 20.6C9.2 21.4 8 21.1 7.9 20.2L4.5 3.2Z"
            fill="#14171f"
            stroke="#ffffff"
            strokeWidth="1.65"
            strokeLinejoin="round"
          />
        </svg>
      </div>
      <span className="browser-agent-cursor-badge">
        <span className="browser-agent-cursor-dot" />
        {activeBadge}
      </span>
    </div>
  );
}
