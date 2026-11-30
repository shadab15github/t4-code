// Ink removes the leading ESC from SGR mouse reports before dispatching useInput.
const report = /^\[<(\d+);(\d+);(\d+)([Mm])$/;

export const mouseReporting = (enabled: boolean) => enabled ? "\x1b[?1006h\x1b[?1000h" : "\x1b[?1000l\x1b[?1006l";

export function attachmentClick(input: string): { x: number; y: number } | undefined {
  const match = report.exec(input);
  if (match?.[4] !== "M" || !["0", "16"].includes(match[1]!)) return;
  return { x: Number(match[2]) - 1, y: Number(match[3]) - 1 };
}

/** Signed wheel steps, zero for other mouse events, undefined for keyboard input. */
export function mouseWheel(input: string): number | undefined {
  const match = report.exec(input);
  if (!match) return undefined;
  const button = Number(match[1]) & ~28; // Ignore Shift, Alt and Ctrl modifiers.
  if (match[4] === "M" && button === 64) return -1;
  if (match[4] === "M" && button === 65) return 1;
  return 0;
}
