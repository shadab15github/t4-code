/** Keyboard list shared by chat, session, model, and approval pickers. */
import { Box, useStdout, useInput } from "ink";
import { Text, usePalette, type Tone } from "./theme.tsx";
import { mouseWheel } from "./mouse.ts";
import { PulseText } from "./PulseText.tsx";
import React, { useState } from "react";

export interface PickerOption<T> {
  readonly label: string;
  readonly hint?: string;
  readonly value: T;
  readonly group?: string;
}

export interface PickerProps<T> {
  readonly title: string;
  readonly emptyLabel?: string;
  readonly loading?: boolean;
  readonly subtitle?: string;
  readonly options: ReadonlyArray<PickerOption<T>>;
  readonly onPick: (value: T) => void;
  readonly onCancel?: () => void;
  readonly initialIndex?: number;
  readonly numbered?: boolean;
  readonly tone?: Tone;
  readonly height?: number;
}

export function Picker<T>({
  title,
  emptyLabel = "No entries.",
  loading = false,
  subtitle,
  options,
  onPick,
  onCancel,
  initialIndex = 0,
  numbered = false,
  tone = "accent",
  height: preferredHeight = 12,
}: PickerProps<T>) {
  const palette = usePalette();
  const { stdout } = useStdout();
  const height = Math.max(1, Math.min(preferredHeight, (stdout.rows || 30) - 14));
  const [index, setIndex] = useState(initialIndex);
  const last = Math.max(0, options.length - 1);
  const selected = Math.min(index, last);
  const shortcuts = numbered && options.length <= 9;
  const move = (offset: number) => setIndex(current =>
    Math.max(0, Math.min(last, Math.min(current, last) + offset))
  );

  useInput((input, key) => {
    const wheel = mouseWheel(input);
    if (wheel) return move(wheel);
    if (key.escape) return onCancel?.();
    if (key.return) {
      const option = options[selected];
      if (option) onPick(option.value);
      return;
    }
    if (key.upArrow || (key.ctrl && input === "p")) return move(-1);
    if (key.downArrow || (key.ctrl && input === "n")) return move(1);
    if (key.pageUp) return move(-height);
    if (key.pageDown) return move(height);
    if (shortcuts && !key.ctrl && !key.meta && /^[1-9]$/.test(input)) {
      const option = options[Number(input) - 1];
      if (option) onPick(option.value);
    }
  });

  // Keep the page still as the highlight moves within it.
  const start = Math.floor(selected / height) * height;
  const page = options.slice(start, start + height);
  return (
    <Box flexDirection="column" borderStyle="single" borderLeft={false} borderRight={false} borderColor={palette.rule} backgroundColor={palette.surface} paddingX={1}>
      <Text bold tone={tone}>
        {title}
      </Text>
      {subtitle ? <Text dimColor>{subtitle}</Text> : null}
      <Box height={Math.max(1, Math.min(height, options.length))} flexDirection="column">
        {options.length === 0 && (loading ? <PulseText>{emptyLabel}</PulseText> : <Text dimColor>{emptyLabel}</Text>)}
        {page.map((option, i) => {
          const absolute = start + i;
          const active = absolute === selected;
          return (
            <Box key={absolute} backgroundColor={active ? palette.selection : palette.surface}>
              <Text wrap="truncate-end" bold={active} tone={active ? tone : "ink"}>
                {active ? "❯ " : "  "}
                {shortcuts ? (absolute + 1) + ". " : ""}
                {option.group && <Text dimColor>{option.group} · </Text>}
                {option.label}
                {option.hint && <Text dimColor>  {option.hint}</Text>}
              </Text>
            </Box>
          );
        })}
      </Box>
      <Text dimColor>
        ↑↓ move · enter select{onCancel ? " · esc cancel" : ""}
        {options.length > height && ` · PgUp/PgDn page · ${selected + 1}/${options.length}`}
      </Text>
    </Box>
  );
}
