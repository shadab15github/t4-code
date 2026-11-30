import { Box, measureElement, useInput, type DOMElement } from "ink";
import React, { useLayoutEffect, useRef, useState } from "react";
import { attachmentClick, mouseWheel } from "./mouse.ts";
import { containsPoint } from "./layout.tsx";

/** Scroll by terminal rows, including wrapped Markdown and tool output. */
export function Viewport({ children, follow, active, onAttachmentClick }: {
  children: React.ReactNode; follow: boolean; active: boolean;
  onAttachmentClick?: (point: { x: number; y: number }) => void;
}) {
  const frame = useRef<DOMElement>(null);
  const content = useRef<DOMElement>(null);
  const [size, setSize] = useState({ height: 1, limit: 0 });
  const [position, setPosition] = useState<number | null>(follow ? null : 0);
  const top = Math.min(position ?? size.limit, size.limit);
  useLayoutEffect(() => {
    if (!frame.current || !content.current) return;
    const height = measureElement(frame.current).height;
    const limit = Math.max(0, measureElement(content.current).height - height);
    if (height !== size.height || limit !== size.limit) setSize({ height, limit });
  });
  useInput((input, key) => {
    const click = onAttachmentClick && attachmentClick(input);
    if (click && frame.current && containsPoint(frame.current, click)) {
      onAttachmentClick?.(click);
      return;
    }
    if (key.ctrl && key.home) return setPosition(0);
    if (key.ctrl && key.end) return setPosition(follow ? null : size.limit);
    const page = Math.max(1, size.height - 1);
    const delta = key.pageUp ? -page : key.pageDown ? page : (mouseWheel(input) ?? 0) * 3;
    if (!delta) return;
    setPosition(current => {
      const start = Math.min(current ?? size.limit, size.limit);
      const next = Math.max(0, Math.min(size.limit, start + delta));
      return next === size.limit && follow ? null : next;
    });
  }, { isActive: active });
  return <Box ref={frame} flexBasis={0} flexGrow={1} minHeight={0} overflow="hidden" flexDirection="column">
    <Box ref={content} flexShrink={0} flexDirection="column" marginTop={-top}>{children}</Box>
  </Box>;
}
