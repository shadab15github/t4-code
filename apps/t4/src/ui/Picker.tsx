/** A filterable list: type to filter, arrows to move, Enter to pick, Esc to cancel. */
import { Box, Text, useInput } from "ink";
import React, { useMemo, useState } from "react";

export interface PickerOption<T> {
  readonly label: string;
  readonly hint?: string;
  readonly value: T;
  readonly group?: string;
}

export interface PickerProps<T> {
  readonly title: string;
  readonly subtitle?: string;
  readonly options: ReadonlyArray<PickerOption<T>>;
  readonly onPick: (value: T) => void;
  readonly onCancel?: () => void;
  readonly initialIndex?: number;
  readonly filterable?: boolean;
  readonly color?: string;
  readonly height?: number;
}

export function Picker<T>({
  title,
  subtitle,
  options,
  onPick,
  onCancel,
  initialIndex = 0,
  filterable = true,
  color = "cyan",
  height = 12,
}: PickerProps<T>) {
  const [filter, setFilter] = useState("");
  const [index, setIndex] = useState(initialIndex);
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (q.length === 0) return options;
    return options.filter((option) =>
      `${option.group ?? ""} ${option.label} ${option.hint ?? ""}`.toLowerCase().includes(q),
    );
  }, [filter, options]);
  const selected = Math.min(index, Math.max(0, visible.length - 1));

  useInput((input, key) => {
    if (key.escape) return onCancel?.();
    if (key.return) {
      const option = visible[selected];
      if (option) onPick(option.value);
      return;
    }
    if (key.upArrow || (key.ctrl && input === "p")) return setIndex(Math.max(0, selected - 1));
    if (key.downArrow || (key.ctrl && input === "n")) return setIndex(Math.min(visible.length - 1, selected + 1));
    if (!filterable) {
      const digit = Number.parseInt(input, 10);
      if (!Number.isNaN(digit) && digit >= 1 && digit <= visible.length) onPick(visible[digit - 1]!.value);
      return;
    }
    if (key.backspace || key.delete) {
      setFilter((f) => f.slice(0, -1));
      setIndex(0);
      return;
    }
    if (!key.ctrl && !key.meta && input.length > 0) {
      setFilter((f) => f + input);
      setIndex(0);
    }
  });

  const start = Math.max(0, Math.min(selected - Math.floor(height / 2), visible.length - height));
  const window = visible.slice(start, start + height);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1}>
      <Text bold color={color}>
        {title}
      </Text>
      {subtitle ? <Text dimColor>{subtitle}</Text> : null}
      {filterable ? (
        <Text>
          <Text dimColor>filter: </Text>
          {filter}
          <Text inverse> </Text>
        </Text>
      ) : null}
      {visible.length === 0 ? <Text dimColor>No matches.</Text> : null}
      {window.map((option, i) => {
        const absolute = start + i;
        const active = absolute === selected;
        const showGroup = option.group !== undefined && (absolute === 0 || visible[absolute - 1]?.group !== option.group);
        return (
          <Box key={`${absolute}-${option.label}`} flexDirection="column">
            {showGroup ? <Text dimColor>{option.group}</Text> : null}
            <Text color={active ? color : undefined}>
              {active ? "❯ " : "  "}
              {!filterable ? `${absolute + 1}. ` : ""}
              {option.label}
              {option.hint ? <Text dimColor> {option.hint}</Text> : null}
            </Text>
          </Box>
        );
      })}
      <Text dimColor>
        ↑↓ move · enter select{onCancel ? " · esc cancel" : ""}
        {visible.length > height ? ` · ${visible.length} items` : ""}
      </Text>
    </Box>
  );
}
