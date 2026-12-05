'use client';

import { ChevronRight, Maximize2, Minus, Plus, RotateCcw, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { Button } from '@calcloak/ui/button';

const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4];
const MIN = STEPS[0]!;
const MAX = STEPS[STEPS.length - 1]!;
const PAD = 24;

const clamp = (s: number) => Math.min(MAX, Math.max(MIN, s));
const noopSubscribe = () => () => {};

/** The viewer renders a second copy of the SVG, so its ids (markers, gradients) need a suffix. */
function suffixIds(svg: string, suffix: string): string {
  return svg
    .replace(/id="([^"]+)"/g, `id="$1${suffix}"`)
    .replace(/url\(#([^)]+)\)/g, `url(#$1${suffix})`)
    .replace(/href="#([^"]+)"/g, `href="#$1${suffix}"`);
}

interface DiagramProps {
  svg: string;
  /** Natural size, from the viewBox. */
  width: number;
  height: number;
  title: string;
  /** Server-rendered CodeBlock with the mermaid source. */
  sourceBlock: React.ReactNode;
}

export function Diagram({ svg, width, height, title, sourceBlock }: DiagramProps) {
  const hydrated = useSyncExternalStore(noopSubscribe, () => true, () => false);
  const [open, setOpen] = useState(false);
  const expandRef = useRef<HTMLButtonElement>(null);

  return (
    <figure className="diagram overflow-hidden rounded-lg border border-subtle bg-canvas">
      <div className="flex h-11 items-center justify-between gap-3 border-b border-subtle bg-surface pl-4 pr-1.5">
        <span className="select-none font-mono text-xs text-secondary">Diagram</span>
        <Button ref={expandRef} type="button" variant="ghost" size="sm" hidden={!hydrated} onClick={() => setOpen(true)}>
          <Maximize2 className="size-3.5" aria-hidden="true" />
          Expand
          <span className="sr-only">{` diagram: ${title}`}</span>
        </Button>
      </div>
      {/* Clicking the canvas also opens the viewer; the Expand button is the keyboard route. */}
      <div className="flex cursor-zoom-in justify-center p-4 sm:p-6" onClick={() => hydrated && setOpen(true)}>
        <div className="diagram-svg w-full" style={{ maxWidth: width }} dangerouslySetInnerHTML={{ __html: svg }} />
      </div>
      <details className="group border-t border-subtle">
        <summary className="flex h-10 cursor-pointer list-none items-center gap-2 px-4 text-xs-plus text-secondary hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-3.5 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
          Diagram source
        </summary>
        {sourceBlock}
      </details>
      {open && (
        <DiagramViewer
          svg={svg}
          width={width}
          height={height}
          title={title}
          onClose={() => {
            setOpen(false);
            expandRef.current?.focus();
          }}
        />
      )}
    </figure>
  );
}

interface ViewerProps {
  svg: string;
  width: number;
  height: number;
  title: string;
  onClose: () => void;
}

function DiagramViewer({ svg, width, height, title, onClose }: ViewerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const cloned = useMemo(() => suffixIds(svg, '-dv'), [svg]);
  const isMac = useSyncExternalStore(noopSubscribe, () => /Mac|iPhone|iPad/.test(navigator.platform), () => true);

  // Fit to width, never above 100%.
  const fitScale = useCallback(() => clamp(Math.min(1, (window.innerWidth - PAD * 2) / width)), [width]);
  const [scale, setScale] = useState(fitScale);
  const scaleRef = useRef(scale);
  // Content point (unscaled) to keep under a viewport point after the next zoom; or 'reset'.
  const anchor = useRef<{ cx: number; cy: number; px: number; py: number } | 'reset' | null>('reset');
  const [announcement, setAnnouncement] = useState('');
  const [hint, setHint] = useState(true);

  const zoomTo = useCallback((next: number, point?: { x: number; y: number }) => {
    const vp = viewportRef.current;
    const stage = stageRef.current;
    if (!vp || !stage) return;
    const rect = vp.getBoundingClientRect();
    const px = point ? point.x - rect.left : vp.clientWidth / 2;
    const py = point ? point.y - rect.top : vp.clientHeight / 2;
    const s = scaleRef.current;
    anchor.current = {
      cx: (vp.scrollLeft + px - stage.offsetLeft) / s,
      cy: (vp.scrollTop + py - stage.offsetTop) / s,
      px,
      py,
    };
    setScale(clamp(next));
  }, []);

  const zoomIn = useCallback(() => zoomTo(STEPS.find(s => s > scaleRef.current + 0.001) ?? MAX), [zoomTo]);
  const zoomOut = useCallback(() => zoomTo([...STEPS].reverse().find(s => s < scaleRef.current - 0.001) ?? MIN), [zoomTo]);
  const reset = useCallback(() => {
    anchor.current = 'reset';
    setScale(fitScale());
  }, [fitScale]);

  // Keep the anchored point in place once the new size is laid out.
  useLayoutEffect(() => {
    scaleRef.current = scale;
    const vp = viewportRef.current;
    const stage = stageRef.current;
    const a = anchor.current;
    anchor.current = null;
    if (!vp || !stage || !a) return;
    if (a === 'reset') {
      vp.scrollTop = 0;
      vp.scrollLeft = Math.max(0, (vp.scrollWidth - vp.clientWidth) / 2);
      return;
    }
    vp.scrollLeft = a.cx * scale + stage.offsetLeft - a.px;
    vp.scrollTop = a.cy * scale + stage.offsetTop - a.py;
  }, [scale]);

  // Open as a modal (focus trap, Esc, top layer) and lock page scroll.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    viewportRef.current?.focus();
    const root = document.documentElement;
    const previous = root.style.overflow;
    root.style.overflow = 'hidden';
    return () => {
      root.style.overflow = previous;
    };
  }, []);

  // ⌘/Ctrl + wheel (and trackpad pinch, which arrives as ctrl + wheel) zooms; a plain wheel pans.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    function onWheel(e: WheelEvent) {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomTo(scaleRef.current * Math.exp(-e.deltaY * 0.01), { x: e.clientX, y: e.clientY });
    }
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  // Two-finger pinch on touch screens; one finger pans natively.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; scale: number } | null>(null);
  const pinchState = () => {
    const [a, b] = [...pointers.current.values()];
    if (!a || !b) return null;
    return { distance: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };
  function onPointerDown(e: React.PointerEvent) {
    if (e.pointerType !== 'touch') return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const state = pinchState();
    if (pointers.current.size === 2 && state) {
      pinch.current = { distance: state.distance, scale: scaleRef.current };
      setHint(false);
    }
  }
  function onPointerMove(e: React.PointerEvent) {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const state = pinchState();
    if (pinch.current && state && pinch.current.distance > 0) {
      zoomTo(pinch.current.scale * (state.distance / pinch.current.distance), state.mid);
    }
  }
  function onPointerEnd(e: React.PointerEvent) {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  }

  // Announce the zoom level, debounced; hide the touch hint after a few seconds.
  useEffect(() => {
    const t = setTimeout(() => setAnnouncement(`Zoom ${Math.round(scale * 100)}%`), 400);
    return () => clearTimeout(t);
  }, [scale]);
  useEffect(() => {
    const t = setTimeout(() => setHint(false), 4000);
    return () => clearTimeout(t);
  }, []);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomIn();
    }
    else if (e.key === '-') {
      e.preventDefault();
      zoomOut();
    }
    else if (e.key === '0') {
      e.preventDefault();
      reset();
    }
  }

  const percent = Math.round(scale * 100);
  const modifier = isMac ? '⌘' : 'Ctrl';

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={onKeyDown}
      className="fixed inset-0 m-0 flex h-dvh max-h-none w-dvw max-w-none flex-col overscroll-contain border-0 bg-canvas p-0 pb-[env(safe-area-inset-bottom)] text-primary backdrop:bg-overlay"
    >
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-subtle bg-overlay px-4 pt-[env(safe-area-inset-top)] backdrop-blur-md sm:px-6">
        <p id={titleId} className="m-0 min-w-0 flex-1 truncate font-heading text-sm font-semibold text-primary">{title}</p>
        <p className="hidden text-xs text-muted lg:block">{`Scroll to pan · ${modifier} + scroll to zoom · Esc to close`}</p>
        <div role="group" aria-label="Zoom" className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="icon-sm" className="pointer-coarse:size-10" aria-label="Zoom out" disabled={scale <= MIN + 0.001} onClick={zoomOut}>
            <Minus className="size-4" aria-hidden="true" />
          </Button>
          <span className="w-12 text-center font-mono text-xs tabular-nums text-secondary" aria-hidden="true">{`${percent}%`}</span>
          <Button type="button" variant="ghost" size="icon-sm" className="pointer-coarse:size-10" aria-label="Zoom in" disabled={scale >= MAX - 0.001} onClick={zoomIn}>
            <Plus className="size-4" aria-hidden="true" />
          </Button>
          <Button type="button" variant="ghost" size="sm" aria-label="Reset zoom" onClick={reset}>
            <RotateCcw className="size-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Reset</span>
          </Button>
        </div>
        <span className="mx-1 h-5 w-px bg-subtle" aria-hidden="true" />
        <Button type="button" variant="ghost" size="icon-sm" className="pointer-coarse:size-10" aria-label="Close diagram" onClick={onClose}>
          <X className="size-4" aria-hidden="true" />
        </Button>
      </header>
      <div
        ref={viewportRef}
        tabIndex={0}
        role="group"
        aria-label="Diagram canvas. Arrow keys scroll; plus and minus zoom."
        className="relative flex-1 touch-pan-x touch-pan-y overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring"
        style={{ padding: PAD }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div
          ref={stageRef}
          className="mx-auto [&>svg]:block [&>svg]:size-full"
          style={{ width: width * scale, height: height * scale }}
          dangerouslySetInnerHTML={{ __html: cloned }}
        />
      </div>
      <p
        aria-hidden="true"
        className={`pointer-events-none fixed bottom-[calc(1.5rem+env(safe-area-inset-bottom))] left-1/2 hidden -translate-x-1/2 rounded-full border border-subtle bg-overlay px-3 py-1.5 text-xs text-secondary backdrop-blur-md transition-opacity duration-300 motion-reduce:transition-none pointer-coarse:block ${hint ? 'opacity-100' : 'opacity-0'}`}
      >
        Drag to pan · Pinch to zoom
      </p>
      <span role="status" className="sr-only">{announcement}</span>
    </dialog>
  );
}
