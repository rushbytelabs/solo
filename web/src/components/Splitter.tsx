import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { clampSize } from "../lib/layout";

interface SplitterProps {
  /** `vertical` is a vertical bar that resizes width; `horizontal` resizes height. */
  orientation: "vertical" | "horizontal";
  value: number;
  min: number;
  max: number;
  /** Restored on double-click / Enter. */
  defaultValue: number;
  onChange: (value: number) => void;
  onReset?: () => void;
  /** For a pane docked to the right or bottom: dragging left/up grows it. */
  invert?: boolean;
  label: string;
  className?: string;
}

/**
 * Pointer-driven pane splitter with keyboard support and a double-click reset.
 * While dragging it writes the clamped size straight to the caller so the pane
 * tracks the pointer 1:1; the caller persists the layout (debounced).
 */
export function Splitter({
  orientation,
  value,
  min,
  max,
  defaultValue,
  onChange,
  onReset,
  invert = false,
  label,
  className,
}: SplitterProps) {
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ start: number; startValue: number; pointerId: number } | null>(null);
  const latest = useRef({ value, min, max, invert, onChange });
  latest.current = { value, min, max, invert, onChange };

  const vertical = orientation === "vertical";

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = {
        start: vertical ? e.clientX : e.clientY,
        startValue: latest.current.value,
        pointerId: e.pointerId,
      };
      setDragging(true);
    },
    [vertical],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const d = drag.current;
      if (!d || d.pointerId !== e.pointerId) return;
      const { min: lo, max: hi, invert: inv, onChange: notify } = latest.current;
      const pos = vertical ? e.clientX : e.clientY;
      const delta = pos - d.start;
      notify(clampSize(inv ? d.startValue - delta : d.startValue + delta, [lo, hi]));
    },
    [vertical],
  );

  const endDrag = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* capture already released */
    }
  }, []);

  // Safety net: if the window blurs mid-drag, release the drag state.
  useEffect(() => {
    if (!dragging) return;
    const stop = () => {
      drag.current = null;
      setDragging(false);
    };
    window.addEventListener("blur", stop);
    return () => window.removeEventListener("blur", stop);
  }, [dragging]);

  const nudge = useCallback(
    (delta: number) => {
      const { value: cur, min: lo, max: hi, invert: inv, onChange: notify } = latest.current;
      notify(clampSize(inv ? cur - delta : cur + delta, [lo, hi]));
    },
    [],
  );

  const reset = useCallback(() => {
    const { onChange: notify } = latest.current;
    if (onReset) onReset();
    else notify(clampSize(defaultValue, [latest.current.min, latest.current.max]));
  }, [defaultValue, onReset]);

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className={`splitter splitter-${orientation}${dragging ? " is-dragging" : ""}${className ? ` ${className}` : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={reset}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        if (vertical) {
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            nudge(-step);
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            nudge(step);
          }
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          nudge(-step);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          nudge(step);
        } else if (e.key === "Home") {
          e.preventDefault();
          nudge(-100000);
        } else if (e.key === "End") {
          e.preventDefault();
          nudge(100000);
        } else if (e.key === "Enter") {
          e.preventDefault();
          reset();
        }
      }}
    >
      <span className="splitter-grip" aria-hidden />
    </div>
  );
}
