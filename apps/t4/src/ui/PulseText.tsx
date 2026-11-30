import React, { useEffect, useState } from "react";
import { pulseFrame, pulseFrames, pulseInterval } from "./pulse.ts";
import { Text, usePalette, type Tone } from "./theme.tsx";

/** Changes only this loading row, with a steady width and no flashing cursor. */
export function PulseText({ children, tone = "accent" }: { children: string; tone?: Tone }) {
  const palette = usePalette();
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame(value => (value + 1) % pulseFrames), pulseInterval);
    timer.unref();
    return () => clearInterval(timer);
  }, []);
  const pulse = pulseFrame(frame, palette.muted, palette[tone]);
  return <Text color={pulse.color} wrap="truncate-end">{pulse.marker} {children}</Text>;
}
