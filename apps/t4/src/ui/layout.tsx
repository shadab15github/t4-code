/**
 * Explicit widths for indented text.
 *
 * Ink's flex layout lets a text box that is only slightly too long keep its natural width, so
 * a line can spill one or two columns past the screen edge. The terminal then wraps it, Ink's
 * redraw miscounts lines, and stray copies stay on screen. Giving every indented block an
 * exact width avoids that.
 */
import { Box, useStdout, type DOMElement } from "ink";
import { Text, type Tone } from "./theme.tsx";
import React, { createContext, useContext } from "react";

const WidthContext = createContext<number | undefined>(undefined);

export function containsPoint(element: DOMElement, point: { x: number; y: number }, hitWidth = Infinity): boolean {
  const box = element.yogaNode?.getComputedLayout();
  if (!box) return false;
  let { left, top } = box;
  for (let parent = element.parentNode; parent; parent = parent.parentNode) {
    left += parent.yogaNode?.getComputedLeft() ?? 0;
    top += parent.yogaNode?.getComputedTop() ?? 0;
  }
  return point.x >= left && point.x < left + Math.min(box.width, hitWidth) && point.y >= top && point.y < top + box.height;
}

/** Columns available to the current block. */
export function useWidth(): number {
  const inherited = useContext(WidthContext);
  const { stdout } = useStdout();
  // One column short of the edge: writing into the last column makes some terminals wrap early.
  return inherited ?? Math.max(20, (stdout.columns ?? 80) - 1);
}

export function WithWidth({ width, children }: { width: number; children: React.ReactNode }) {
  return <WidthContext.Provider value={width}>{children}</WidthContext.Provider>;
}

/** `prefix` in a fixed column, `children` in exactly the remaining width. */
export function Gutter({
  prefix,
  tone,
  dim,
  children,
}: {
  prefix: string;
  tone?: Tone;
  dim?: boolean;
  children: React.ReactNode;
}) {
  const width = useWidth();
  const prefixWidth = [...prefix].length;
  const inner = Math.max(10, width - prefixWidth);
  return (
    <Box width={width}>
      <Box width={prefixWidth} flexShrink={0}>
        <Text tone={tone} dimColor={dim}>
          {prefix}
        </Text>
      </Box>
      <Box width={inner} flexDirection="column">
        <WithWidth width={inner}>{children}</WithWidth>
      </Box>
    </Box>
  );
}
