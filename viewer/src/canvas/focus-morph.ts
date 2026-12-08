import tokens from "../../../docs/design/tokens.json";
import type { RectBox } from "./canvas-store.ts";

export interface MorphHandle {
  cancel: () => void;
  reverseToOrigin: (onFinish: () => void) => void;
}

/**
 * Runs the §6 Focus enter morph on an empty `surface1` layer while Focus content
 * mounts at final size and fades in from 120ms to 220ms with no movement.
 * Interruptible: calling `reverseToOrigin` reads the live transform and returns in 160ms.
 */
export function runFocusEnterMorph(params: {
  morphEl: HTMLElement;
  contentEl: HTMLElement;
  originRect: RectBox;
  stageRect: DOMRect;
  reducedMotion: boolean;
}): MorphHandle {
  const { morphEl, contentEl, originRect, stageRect, reducedMotion } = params;
  const inset = tokens.layout.canvasFocusInset; // 16
  const targetW = Math.max(1, stageRect.width - inset * 2);
  const targetH = Math.max(1, stageRect.height - inset * 2);

  if (reducedMotion || typeof morphEl.animate !== "function") {
    morphEl.style.opacity = "0";
    contentEl.style.opacity = "1";
    const fadeAnim =
      typeof contentEl.animate === "function"
        ? contentEl.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: tokens.motion.duration.nodeState,
            easing: tokens.motion.easing.out,
            fill: "forwards",
          })
        : null;
    return {
      cancel: () => fadeAnim?.cancel(),
      reverseToOrigin: (onFinish) => {
        fadeAnim?.cancel();
        if (typeof contentEl.animate === "function") {
          const out = contentEl.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: tokens.motion.duration.fadeFast,
            easing: tokens.motion.easing.out,
            fill: "forwards",
          });
          out.onfinish = () => onFinish();
        } else {
          onFinish();
        }
      },
    };
  }

  const dx = originRect.left - inset;
  const dy = originRect.top - inset;
  const sx = Math.max(0.05, originRect.width / targetW);
  const sy = Math.max(0.05, originRect.height / targetH);
  const fromTransform = `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;
  const toTransform = "translate3d(0px, 0px, 0px) scale(1, 1)";

  morphEl.style.opacity = "1";
  const morphAnim = morphEl.animate([{ transform: fromTransform }, { transform: toTransform }], {
    duration: tokens.motion.duration.tileToFocus, // 220ms
    easing: tokens.motion.easing.canvas, // cubic-bezier(0.2, 0, 0, 1)
    fill: "forwards",
  });
  morphAnim.onfinish = () => {
    morphEl.style.opacity = "0";
  };

  // Focus content mounted at final size, fades in 120ms..220ms with no movement
  const contentAnim = contentEl.animate(
    [
      { opacity: 0, offset: 0 },
      { opacity: 0, offset: 120 / 220 },
      { opacity: 1, offset: 1 },
    ],
    {
      duration: tokens.motion.duration.tileToFocus, // 220ms
      easing: tokens.motion.easing.canvas,
      fill: "forwards",
    },
  );

  return {
    cancel: () => {
      morphAnim.cancel();
      contentAnim.cancel();
    },
    reverseToOrigin: (onFinish) => {
      // Read live computed transform to support mid-flight interruption
      const liveTransform = getComputedStyle(morphEl).transform;
      const startTransform =
        liveTransform && liveTransform !== "none" ? liveTransform : toTransform;
      morphAnim.cancel();
      contentAnim.cancel();

      const liveOpacity = Number.parseFloat(getComputedStyle(contentEl).opacity || "1");
      const contentOut = contentEl.animate(
        [{ opacity: Number.isFinite(liveOpacity) ? liveOpacity : 1 }, { opacity: 0 }],
        {
          duration: tokens.motion.duration.fadeFast, // 60ms
          easing: tokens.motion.easing.canvas,
          fill: "forwards",
        },
      );

      morphEl.style.opacity = "1";
      const morphOut = morphEl.animate(
        [{ transform: startTransform }, { transform: fromTransform }],
        {
          duration: tokens.motion.duration.focusExit, // 160ms
          easing: tokens.motion.easing.canvas,
          fill: "forwards",
        },
      );
      morphOut.onfinish = () => {
        contentOut.cancel();
        onFinish();
      };
    },
  };
}
