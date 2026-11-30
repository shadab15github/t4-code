export const pulseInterval = 125;
export const pulseFrames = 12;

export function pulseFrame(frame: number, low: string, high: string) {
  const brightness = (1 - Math.cos(2 * Math.PI * frame / pulseFrames)) / 2;
  const rgb = [1, 3, 5].map(offset => {
    const from = parseInt(low.slice(offset, offset + 2), 16);
    const to = parseInt(high.slice(offset, offset + 2), 16);
    return Math.round(from + (to - from) * brightness);
  });
  return {
    rgb,
    marker: brightness < .2 ? "·" : brightness < .65 ? "•" : "●",
    color: "#" + rgb.map(channel => channel.toString(16).padStart(2, "0")).join(""),
  };
}

/** Animate one CLI status line before Ink is mounted. */
export async function withTerminalPulse<T>(label: string, task: () => Promise<T>): Promise<T> {
  const stdout = process.stdout;
  if (!stdout.isTTY) return task();
  let frame = 0;
  const color = stdout.getColorDepth() === 24;
  const draw = () => {
    const pulse = pulseFrame(frame, "#abaea9", "#ffc062");
    const text = pulse.marker + " " + label.slice(0, Math.max(0, stdout.columns - 3));
    stdout.write(color ? `\r\x1b[38;2;${pulse.rgb.join(";")}m${text}\x1b[39m` : "\r" + text);
    frame = (frame + 1) % pulseFrames;
  };
  draw();
  const timer = setInterval(draw, pulseInterval);
  timer.unref();
  try {
    return await task();
  } finally {
    clearInterval(timer);
    stdout.write("\r\x1b[2K");
  }
}
