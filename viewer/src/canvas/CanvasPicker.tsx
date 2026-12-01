import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useCanvasStore } from "./canvas-store.ts";
import { PICKER_CSS } from "./picker-css.ts";
import type { CardVariant } from "./types.ts";

const VARIANTS: ReadonlyArray<{ id: CardVariant; label: string }> = [
  { id: "ledger", label: "Ledger" },
  { id: "lane", label: "Lane" },
];

function updateVariantParam(index: number) {
  if (typeof location === "undefined" || typeof history === "undefined") return;
  const hash = location.hash || "#/canvas";
  const qIdx = hash.indexOf("?");
  const base = qIdx >= 0 ? hash.slice(0, qIdx) : hash;
  const params = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : "");
  params.set("v", String(index + 1));
  const nextHash = `${base}?${params.toString()}`;
  history.replaceState(null, "", `${location.pathname}${location.search}${nextHash}`);
}

export function CanvasPicker() {
  const cardVariant = useCanvasStore((s) => s.cardVariant);
  const setCardVariant = useCanvasStore((s) => s.setCardVariant);
  const replayDemo = useCanvasStore((s) => s.replayDemo);

  const pickerRef = useRef<HTMLElement>(null);
  const highlightRef = useRef<HTMLSpanElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const currentIdx = Math.max(
    0,
    VARIANTS.findIndex((v) => v.id === cardVariant),
  );

  const moveHighlight = useCallback(() => {
    const el = itemRefs.current[currentIdx];
    const hl = highlightRef.current;
    if (!el || !hl) return;
    hl.style.width = `${el.offsetWidth}px`;
    hl.style.transform = `translateX(${el.offsetLeft}px)`;
  }, [currentIdx]);

  useLayoutEffect(() => {
    moveHighlight();
  }, [moveHighlight]);

  useEffect(() => {
    const onResize = () => moveHighlight();
    window.addEventListener("resize", onResize);
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        pickerRef.current?.setAttribute("data-ready", "");
      });
    });
    return () => {
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [moveHighlight]);

  const selectIndex = useCallback(
    (idx: number) => {
      const target = VARIANTS[idx];
      if (!target) return;
      setCardVariant(target.id);
      updateVariantParam(idx);
    },
    [setCardVariant],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (useCanvasStore.getState().commandMenuOpen || useCanvasStore.getState().focusedNodeId) {
        return;
      }
      const num = Number.parseInt(e.key, 10);
      if (num >= 1 && num <= VARIANTS.length) {
        e.preventDefault();
        selectIndex(num - 1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        selectIndex((currentIdx + 1) % VARIANTS.length);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        selectIndex((currentIdx - 1 + VARIANTS.length) % VARIANTS.length);
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        replayDemo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentIdx, selectIndex, replayDemo]);

  return (
    <>
      <style>{PICKER_CSS}</style>
      <nav ref={pickerRef} className="proto-picker" aria-label="Prototype variants">
        <span ref={highlightRef} className="proto-picker-highlight" aria-hidden="true" />
        {VARIANTS.map((v, idx) => (
          <button
            key={v.id}
            ref={(node) => {
              itemRefs.current[idx] = node;
            }}
            type="button"
            className="proto-picker-item"
            data-active={idx === currentIdx ? "" : undefined}
            aria-current={idx === currentIdx ? "true" : undefined}
            onClick={() => selectIndex(idx)}
          >
            {v.label}
          </button>
        ))}
        <span className="proto-picker-divider" aria-hidden="true" />
        <button
          type="button"
          className="proto-picker-item proto-picker-replay"
          aria-label="Replay animation (R)"
          onClick={() => replayDemo()}
        >
          ↻
        </button>
      </nav>
    </>
  );
}
