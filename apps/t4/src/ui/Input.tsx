/**
 * The prompt box: a small line editor.
 *
 * Enter sends. A trailing "\" + Enter, or Alt+Enter, adds a new line. Pasted text keeps its
 * new lines. Up/Down walk history. Ctrl+A/E start/end, Ctrl+U clears, Ctrl+W deletes a word.
 */
import { Box, useCursor, useInput, useStdout } from "ink";
import stringWidth from "string-width";
import { Text, usePalette } from "./theme.tsx";
import { mouseWheel } from "./mouse.ts";
import { ClipboardContext, pasteText } from "./clipboard.ts";
import React, { useContext, useLayoutEffect, useRef, useState } from "react";

export interface SlashCommand {
  readonly name: string;
  readonly args?: string;
  readonly help: string;
}

export interface InputProps {
  readonly commands?: readonly SlashCommand[];
  readonly initialValue?: string;
  readonly active: boolean;
  readonly placeholder?: string;
  readonly history: ReadonlyArray<string>;
  readonly onSubmit: (text: string) => void;
  readonly onChange?: (text: string) => void;
}

function matchCommands(text: string, commands: readonly SlashCommand[] | undefined): SlashCommand[] {
  if (!commands || !/^\/\S*$/.test(text)) return [];
  const query = text.toLowerCase();
  const matches = commands.filter(command => command.name.startsWith(query));
  // Rank /mode ahead of /model when the user has typed the complete name.
  return matches.sort((a, b) => Number(b.name === query) - Number(a.name === query));
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function Editor({ value, cursor, selection, placeholder }: {
  value: string; cursor: number; selection: readonly [number, number]; placeholder: string;
}) {
  const { stdout } = useStdout();
  const { setCursorPosition } = useCursor();
  const palette = usePalette();
  // One cell of padding on each side, plus the two-cell prompt.
  const width = Math.max(1, (stdout.columns || 80) - 4);
  const lines: Array<Array<{ text: string; selected: boolean }>> = [[]];
  let column = 0;
  let caretRow = 0;
  let caretColumn = 0;
  const nextLine = () => { lines.push([]); column = 0; };
  for (const { segment, index } of graphemes.segment(value)) {
    const text = segment === "\t" ? " ".repeat(Math.min(width, 4 - column % 4)) : segment;
    const cells = stringWidth(text);
    if (text !== "\n" && column + cells > width) nextLine();
    if (index <= cursor) {
      caretRow = lines.length - 1;
      caretColumn = column;
    }
    if (text === "\n") nextLine();
    else {
      const line = lines[lines.length - 1]!;
      const selected = index >= selection[0] && index < selection[1];
      const last = line.at(-1);
      if (last?.selected === selected) last.text += text;
      else line.push({ text, selected });
      column += cells;
    }
  }
  if (cursor === value.length) {
    if (column === width) nextLine();
    caretRow = lines.length - 1;
    caretColumn = column;
  }
  const start = Math.max(0, Math.min(caretRow - 2, lines.length - 4));
  const visible = lines.slice(start, start + 4);
  // The bottom rule and one status row follow the editor in both chat and question mode.
  const firstRow = (stdout.rows || 30) - 2 - visible.length;
  setCursorPosition({ x: 3 + caretColumn, y: Math.max(0, firstRow + caretRow - start) });
  return <Box borderStyle="single" borderLeft={false} borderRight={false} flexShrink={0}
    paddingX={1} borderColor={palette.accent} backgroundColor={palette.surface}>
    <Text tone="accent">❯ </Text>
    <Box flexDirection="column" width={width}>
      {value ? visible.map((line, i) => <Text key={i} wrap="truncate-end">
        {line.length ? line.map((part, j) => <Text key={j} backgroundColor={part.selected ? palette.selection : undefined}
          tone={part.selected ? "accent" : undefined}>{part.text}</Text>) : " "}
      </Text>) :
        <Text dimColor wrap="truncate-end">{placeholder || " "}</Text>}
    </Box>
  </Box>;
}

export function Input({ active, placeholder, history, onSubmit, onChange, commands, initialValue = "" }: InputProps) {
  const { stdout } = useStdout();
  const palette = usePalette();
  const [value, setValueState] = useState(initialValue);
  const [commandIndex, setCommandIndex] = useState(0);
  const [cursor, setCursor] = useState(initialValue.length);
  const [anchor, setAnchor] = useState<number>();
  const clipboard = useContext(ClipboardContext);
  const historyIndex = useRef<number | null>(null);
  const draft = useRef("");
  const selection = [Math.min(anchor ?? cursor, cursor), Math.max(anchor ?? cursor, cursor)] as const;
  const selectionText = value.slice(...selection);
  const pasteRevision = useRef(0);
  useLayoutEffect(() => {
    pasteRevision.current++;
    if (!active || !clipboard) return;
    clipboard.selection.current = selectionText;
    return () => { clipboard.selection.current = ""; pasteRevision.current++; };
  }, [active, clipboard, cursor, selectionText, value]);

  const setValue = (next: string, nextCursor = next.length) => {
    setValueState(next);
    setCommandIndex(0);
    setCursor(Math.max(0, Math.min(nextCursor, next.length)));
    setAnchor(undefined);
    onChange?.(next);
  };

  const matches = active ? matchCommands(value, commands) : [];
  const selected = matches[commandIndex];
  const argumentCommand = commands?.find(command => command.args && value.startsWith(command.name + " "));
  const pageSize = Math.max(1, Math.min(6, (stdout.rows || 24) - 12));
  const first = Math.max(0, commandIndex - pageSize + 1);

  const finish = (text: string, command?: SlashCommand) => {
    if (command?.args?.startsWith("<")) {
      setValue(command.name + " ");
      return;
    }
    historyIndex.current = null;
    setValue("");
    onSubmit(command?.name ?? text);
  };

  const replaceSelection = (text: string) =>
    setValue(value.slice(0, selection[0]) + text + value.slice(selection[1]), selection[0] + text.length);
  const move = (next: number, extend = false) => {
    setAnchor(extend ? anchor ?? cursor : undefined);
    setCursor(next);
  };

  useInput(
    (input, key) => {
      if (mouseWheel(input) !== undefined) return;
      if (key.ctrl && input.toLowerCase() === "v" && !key.shift) {
        const revision = ++pasteRevision.current;
        void pasteText().then(text => {
          if (text && revision === pasteRevision.current) replaceSelection(normalizePaste(text));
        }).catch(error => clipboard?.onError(error));
        return;
      }
      if (key.return) {
        if (key.meta) return replaceSelection("\n");
        if (value.endsWith("\\") && cursor === value.length && !selectionText) {
          setValue(value.slice(0, -1) + "\n");
          return;
        }
        finish(value, selected);
        return;
      }
      if (key.pageDown || key.pageUp || (key.shift && key.tab)) return;
      if (key.tab) {
        if (selected) setValue(selected.name + " ");
        return;
      }
      if (commands && key.escape && value.startsWith("/")) {
        setValue("");
        return;
      }
      if (key.upArrow || key.downArrow) {
        if (matches.length) {
          const direction = key.upArrow ? -1 : 1;
          setCommandIndex(index => (index + direction + matches.length) % matches.length);
          return;
        }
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
      if (key.leftArrow) return move(!key.shift && selectionText ? selection[0] :
        graphemes.segment(value).containing(cursor - 1)?.index ?? 0, key.shift);
      if (key.rightArrow) {
        const next = graphemes.segment(value).containing(cursor);
        return move(!key.shift && selectionText ? selection[1] : next ? next.index + next.segment.length : value.length, key.shift);
      }
      if (!key.ctrl && (key.home || key.end)) return move(key.home ? 0 : value.length, key.shift);
      if (key.backspace || key.delete) {
        // Most terminals send DEL (0x7f) for Backspace, which Ink reports as `delete`.
        if (selectionText) return replaceSelection("");
        if (cursor === 0) return;
        const previous = graphemes.segment(value).containing(cursor - 1)?.index ?? 0;
        setValue(value.slice(0, previous) + value.slice(cursor), previous);
        return;
      }
      if (key.ctrl) {
        if (input === "a") { setAnchor(0); setCursor(value.length); return; }
        if (input === "e") return move(value.length);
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
      const text = normalizePaste(submitAfter ? input.slice(0, -1) : input);
      const next = value.slice(0, selection[0]) + text + value.slice(selection[1]);
      if (submitAfter && !next.endsWith("\\")) {
        if (commands && next === "/") setValue("/");
        else finish(next, matchCommands(next, commands)[0]);
        return;
      }
      replaceSelection(text);
    },
    { isActive: active },
  );

  // Keep the draft mounted while a picker or a question owns the input area.
  if (!active) return null;
  return (
    <Box flexDirection="column" flexShrink={0}>
      {matches.length > 0 && <Box flexDirection="column" paddingX={1} backgroundColor={palette.surface}>
        <Text wrap="truncate-end"><Text bold>Commands</Text><Text dimColor>  {commandIndex + 1}/{matches.length}   ↑↓ choose · Enter select · Esc close</Text></Text>
        {matches.slice(first, first + pageSize).map(command => (
          <Box key={command.name} backgroundColor={command === selected ? palette.selection : palette.surface}>
            <Text wrap="truncate-end">
              <Text bold={command === selected} tone={command === selected ? "accent" : "ink"}>
                {command === selected ? "❯ " : "  "}{command.name.padEnd(14)}
              </Text>
              <Text dimColor>{command.help}</Text>
            </Text>
          </Box>
        ))}
      </Box>}
      {active && argumentCommand && <Text dimColor wrap="truncate-end"> {argumentCommand.name} {argumentCommand.args} · {argumentCommand.help}</Text>}
      <Editor value={value} cursor={cursor} selection={selection} placeholder={placeholder ?? ""} />
    </Box>
  );
}

function normalizePaste(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
