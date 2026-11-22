/**
 * The prompt box: a small line editor.
 *
 * Enter sends. A trailing "\" + Enter, or Alt+Enter, adds a new line. Pasted text keeps its
 * new lines. Up/Down walk history. Ctrl+A/E start/end, Ctrl+U clears, Ctrl+W deletes a word.
 */
import { Box, Text, useInput } from "ink";
import React, { useRef, useState } from "react";

export interface InputProps {
  readonly active: boolean;
  readonly placeholder?: string;
  readonly history: ReadonlyArray<string>;
  readonly onSubmit: (text: string) => void;
  readonly onChange?: (text: string) => void;
  /** Tab: lets the parent complete slash commands. Returns the new text, or undefined. */
  readonly onTab?: (text: string) => string | undefined;
}

export function Input({ active, placeholder, history, onSubmit, onChange, onTab }: InputProps) {
  const [value, setValueState] = useState("");
  const [cursor, setCursor] = useState(0);
  const historyIndex = useRef<number | null>(null);
  const draft = useRef("");

  const setValue = (next: string, nextCursor = next.length) => {
    setValueState(next);
    setCursor(Math.max(0, Math.min(nextCursor, next.length)));
    onChange?.(next);
  };

  useInput(
    (input, key) => {
      if (key.return) {
        if (key.meta || value.endsWith("\\")) {
          const base = value.endsWith("\\") && !key.meta ? value.slice(0, -1) : value;
          const at = value.endsWith("\\") && !key.meta ? cursor - 1 : cursor;
          setValue(base.slice(0, at) + "\n" + base.slice(at), at + 1);
          return;
        }
        const text = value;
        historyIndex.current = null;
        setValue("");
        onSubmit(text);
        return;
      }
      if (key.tab) {
        const completed = onTab?.(value);
        if (completed !== undefined) setValue(completed);
        return;
      }
      if (key.upArrow || key.downArrow) {
        if (value.includes("\n") && historyIndex.current === null) return;
        if (history.length === 0) return;
        if (historyIndex.current === null) {
          if (key.downArrow) return;
          draft.current = value;
          historyIndex.current = history.length - 1;
        } else {
          historyIndex.current += key.upArrow ? -1 : 1;
        }
        if (historyIndex.current < 0) historyIndex.current = 0;
        if (historyIndex.current >= history.length) {
          historyIndex.current = null;
          setValue(draft.current);
          return;
        }
        setValue(history[historyIndex.current] ?? "");
        return;
      }
      if (key.leftArrow) return setCursor((c) => Math.max(0, c - 1));
      if (key.rightArrow) return setCursor((c) => Math.min(value.length, c + 1));
      if (key.backspace || key.delete) {
        // Most terminals send DEL (0x7f) for Backspace, which Ink reports as `delete`.
        if (cursor === 0) return;
        setValue(value.slice(0, cursor - 1) + value.slice(cursor), cursor - 1);
        return;
      }
      if (key.ctrl) {
        if (input === "a") return setCursor(0);
        if (input === "e") return setCursor(value.length);
        if (input === "u") return setValue(value.slice(cursor), 0);
        if (input === "k") return setValue(value.slice(0, cursor), cursor);
        if (input === "w") {
          const before = value.slice(0, cursor).replace(/\S+\s*$/, "");
          setValue(before + value.slice(cursor), before.length);
        }
        return;
      }
      if (key.escape || key.meta) return;
      if (input.length === 0) return;
      // Fast typing (or tmux/IDE send-keys) can deliver "text\r" in one chunk: that is
      // typing followed by Enter. Several line breaks in one chunk are a paste.
      const submitAfter = /^[^\r\n]*\r$/.test(input);
      const text = (submitAfter ? input.slice(0, -1) : input).replace(/\r\n?/g, "\n");
      const next = value.slice(0, cursor) + text + value.slice(cursor);
      if (submitAfter && !next.endsWith("\\")) {
        historyIndex.current = null;
        setValue("");
        onSubmit(next);
        return;
      }
      setValue(next, cursor + text.length);
    },
    { isActive: active },
  );

  const empty = value.length === 0;
  const before = value.slice(0, cursor);
  const at = value[cursor] ?? " ";
  const after = value.slice(cursor + 1);
  return (
    <Box borderStyle="round" borderColor={active ? "gray" : "blackBright"} paddingX={1}>
      <Text color="cyan">{"> "}</Text>
      <Box flexShrink={1}>
        {empty ? (
          <Text>
            <Text inverse>{active ? (placeholder?.[0] ?? " ") : " "}</Text>
            <Text dimColor>{placeholder?.slice(1) ?? ""}</Text>
          </Text>
        ) : (
          <Text>
            {before}
            {active ? <Text inverse>{at === "\n" ? " \n" : at}</Text> : at}
            {after}
          </Text>
        )}
      </Box>
    </Box>
  );
}
