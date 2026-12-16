import { useLayoutEffect, type RefObject } from "react";

/** Only remember dimensions, never measurements or advice. During an outage
 * shorter placeholders must not pull timing up. Longer warnings can still grow. */
export function useLiveRowSizes(shell: RefObject<HTMLDivElement>, context: string | null, live: boolean, focus: boolean) {
  useLayoutEffect(() => {
    const root = shell.current?.querySelector(".ptp-root");
    if (!root || !context || typeof ResizeObserver === "undefined") return;
    const rows = root.querySelectorAll<HTMLElement>(
      ":scope > :is([data-pitwall-decision-band], .ptp-masthead, .ptp-kpi, .ptp-pit-benchmark)",
    );
    const reset = () => rows.forEach((row) => row.style.removeProperty("--ptp-live-height"));
    if (!live) {
      window.addEventListener("resize", reset);
      return () => {
        window.removeEventListener("resize", reset);
        reset();
      };
    }
    const observer = new ResizeObserver((entries) => {
      for (const { target, borderBoxSize } of entries) {
        const height = borderBoxSize[0]?.blockSize;
        if (height && target instanceof HTMLElement) target.style.setProperty("--ptp-live-height", `${height}px`);
      }
    });
    rows.forEach((row) => observer.observe(row, { box: "border-box" }));
    return () => observer.disconnect();
  }, [shell, context, live, focus]);
}
