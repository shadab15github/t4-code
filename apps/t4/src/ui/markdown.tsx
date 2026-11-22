/**
 * A small Markdown renderer for the terminal. Enough for agent replies: headings, lists,
 * quotes, fenced code, inline code, bold and italics. No dependency, no HTML.
 */
import { Box, Text } from "ink";
import React from "react";

import { Gutter, useWidth } from "./layout.tsx";

/**
 * Ink's word wrapper miscounts words longer than the line (long paths, URLs), so text spills
 * past the right edge and the redraw leaves stray lines behind. Breaking such words ourselves
 * first keeps every line inside the screen.
 */
export function breakLongWords(text: string, max: number): string {
  const limit = Math.max(10, max);
  return text.replace(new RegExp(`\\S{${limit + 1},}`, "g"), (word) =>
    (word.match(new RegExp(`.{1,${limit}}`, "g")) ?? [word]).join("\n"),
  );
}

/** Width available to text in the current block, less one column of safety. */
export function useTextWidth(): number {
  return Math.max(10, useWidth() - 1);
}

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\s][^*\n]*\*|\[[^\]\n]+\]\([^)\s]+\))/g;

export function Inline({ text, color }: { text: string; color?: string }) {
  const parts = text.split(INLINE).filter((part) => part.length > 0);
  return (
    <Text color={color}>
      {parts.map((part, index) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
          return (
            <Text key={index} color="cyan">
              {part.slice(1, -1)}
            </Text>
          );
        }
        if ((part.startsWith("**") && part.endsWith("**")) || (part.startsWith("__") && part.endsWith("__"))) {
          return (
            <Text key={index} bold>
              {part.slice(2, -2)}
            </Text>
          );
        }
        if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
          return (
            <Text key={index} italic>
              {part.slice(1, -1)}
            </Text>
          );
        }
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
        if (link) {
          return (
            <Text key={index}>
              <Text underline color="blue">
                {link[1]}
              </Text>
              <Text dimColor> ({link[2]})</Text>
            </Text>
          );
        }
        return <Text key={index}>{part}</Text>;
      })}
    </Text>
  );
}

type Block =
  | { kind: "code"; lang: string; lines: string[] }
  | { kind: "heading"; level: number; text: string }
  | { kind: "bullet"; indent: number; marker: string; text: string }
  | { kind: "quote"; text: string }
  | { kind: "rule" }
  | { kind: "text"; text: string }
  | { kind: "blank" };

export function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let code: { lang: string; lines: string[] } | undefined;
  for (const line of lines) {
    const fence = /^\s*(```|~~~)\s*([\w+-]*)/.exec(line);
    if (code) {
      if (fence) {
        blocks.push({ kind: "code", ...code });
        code = undefined;
      } else {
        code.lines.push(line);
      }
      continue;
    }
    if (fence) {
      code = { lang: fence[2] ?? "", lines: [] };
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]! });
      continue;
    }
    const bullet = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      const marker = /\d/.test(bullet[2]!) ? bullet[2]! : "•";
      blocks.push({ kind: "bullet", indent: bullet[1]!.length, marker, text: bullet[3]! });
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      blocks.push({ kind: "quote", text: line.replace(/^\s*>\s?/, "") });
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ kind: "rule" });
      continue;
    }
    if (line.trim().length === 0) {
      if (blocks.at(-1)?.kind !== "blank") blocks.push({ kind: "blank" });
      continue;
    }
    blocks.push({ kind: "text", text: line });
  }
  // An unterminated fence is still streaming: show what has arrived.
  if (code) blocks.push({ kind: "code", ...code });
  while (blocks.at(-1)?.kind === "blank") blocks.pop();
  while (blocks[0]?.kind === "blank") blocks.shift();
  return blocks;
}

export function Markdown({ text }: { text: string }) {
  const width = useTextWidth();
  const blocks = parseBlocks(text);
  const fit = (line: string) => breakLongWords(line, width);
  return (
    <Box flexDirection="column">
      {blocks.map((block, index) => {
        switch (block.kind) {
          case "code":
            return (
              <Box key={index} flexDirection="column">
                {block.lang ? <Text dimColor> {block.lang}</Text> : null}
                {block.lines
                  .flatMap((line) => (line.length === 0 ? [" "] : (line.match(new RegExp(`.{1,${Math.max(8, width - 3)}}`, "g")) ?? [line])))
                  .map((line, i) => (
                    <Text key={i} color="cyan" wrap="truncate-end">
                      <Text dimColor> │ </Text>
                      {line}
                    </Text>
                  ))}
              </Box>
            );
          case "heading":
            return (
              <Text key={index} bold underline={block.level === 1}>
                {block.text}
              </Text>
            );
          case "bullet":
            return (
              <Gutter key={index} prefix={`${" ".repeat(Math.min(block.indent, 8))}${block.marker} `} dim>
                <Inline text={fit(block.text)} />
              </Gutter>
            );
          case "quote":
            return (
              <Text key={index} dimColor italic>
                ▎ {fit(block.text)}
              </Text>
            );
          case "rule":
            return (
              <Text key={index} dimColor>
                ────────────
              </Text>
            );
          case "blank":
            return <Text key={index}> </Text>;
          case "text":
            return <Inline key={index} text={fit(block.text)} />;
        }
      })}
    </Box>
  );
}

/** Keeps the last `max` lines of a long text, for the live (still streaming) area. */
export function tailLines(text: string, max: number): { text: string; hidden: number } {
  const lines = text.split("\n");
  if (lines.length <= max) return { text, hidden: 0 };
  return { text: lines.slice(-max).join("\n"), hidden: lines.length - max };
}
