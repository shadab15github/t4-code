/**
 * A small Markdown renderer for the terminal. Enough for agent replies: headings, lists,
 * quotes, fenced code, inline code, bold and italics.
 */
import { Box } from "ink";
import { Text, usePalette } from "./theme.tsx";
import React, { createContext, useContext, useMemo } from "react";
import stringWidth from "string-width";

import { citationKeys, citationMarker, copilotFileName, fileMarker, isCopilotFileHost, type CopilotSource } from "../copilot/conversation.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { Gutter, useWidth } from "./layout.tsx";
import { formatMath } from "./math.ts";
import { httpLink, sourceBadge, terminalLink } from "./SourceLinks.tsx";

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

const INLINE = /(`[^`\n]+`|\\\([^\n]+?\\\)|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\s][^*\n]*\*|\[[^\]\n]+\]\([^)\s]+\))/g;
const LINK = /^\[([^\]]+)\]\(([^)]+)\)$/;
const COPILOT_INLINE = new RegExp(`${INLINE.source}|${fileMarker.source}|${citationMarker.source}`, "gi");

export interface CopilotInlineLinks {
  files: ReadonlyMap<string, string>;
  citations: ReadonlyMap<string, CopilotSource>;
}

const CopilotLinks = createContext<CopilotInlineLinks | undefined>(undefined);

function inlineWidth(text: string): number {
  return text.split(INLINE).reduce((width, part, index) => {
    if (index % 2 === 0) return width + stringWidth(part);
    const link = LINK.exec(part);
    if (link) return width + stringWidth(`${link[1]} (${link[2]})`);
    if (part.startsWith("\\(")) return width + stringWidth(formatMath(part.slice(2, -2)));
    const markerLength = part.startsWith("**") || part.startsWith("__") ? 2 : 1;
    return width + stringWidth(part.slice(markerLength, -markerLength));
  }, 0);
}

export function Inline({ text, color, bold, maxWordWidth }: {
  text: string; color?: string; bold?: boolean; maxWordWidth?: number;
}) {
  const links = useContext(CopilotLinks);
  const palette = usePalette();
  const parts: string[] = [];
  let offset = 0;
  const fit = (part: string) => maxWordWidth === undefined ? part : breakLongWords(part, maxWordWidth);
  for (const match of text.matchAll(links ? COPILOT_INLINE : INLINE)) {
    if (match.index > offset) parts.push(fit(text.slice(offset, match.index)));
    parts.push(match[0]);
    offset = match.index + match[0].length;
  }
  if (offset < text.length) parts.push(fit(text.slice(offset)));
  return (
    <Text color={color} bold={bold}>
      {parts.map((part, index) => {
        if (links) {
          const file = [...part.matchAll(fileMarker)][0];
          if (file?.[0] === part) {
            const name = file[1]!.trim();
            const uri = links.files.get(name.toLowerCase());
            return <Text key={index} tone="accent" underline={Boolean(uri)}>{terminalLink(name, uri)}</Text>;
          }
          const marker = [...part.matchAll(citationMarker)][0];
          if (marker?.[0] === part) {
            const urls = new Set(citationKeys(marker).map(key => links.citations.get(key)?.url));
            return [...urls].flatMap(uri => {
              const url = httpLink(uri);
              if (!url) return [];
              const label = isCopilotFileHost(url) && copilotFileName(url.href) ? "◇" : sourceBadge(url);
              return [<Text key={`${index}-${url.href}`}> <Text tone="muted" backgroundColor={palette.surface}>
                {terminalLink(` ${label} `, url.href)}
              </Text></Text>];
            });
          }
        }
        if (part.startsWith("\\(") && part.endsWith("\\)")) {
          return <Text key={index} tone="info">{formatMath(part.slice(2, -2))}</Text>;
        }
        if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
          return (
            <Text key={index} tone="info">
              {part.slice(1, -1)}
            </Text>
          );
        }
        if ((part.startsWith("**") && part.endsWith("**")) || (part.startsWith("__") && part.endsWith("__"))) {
          return (
            <Text key={index} bold>
              {links ? <Inline text={part.slice(2, -2)} maxWordWidth={maxWordWidth} /> : part.slice(2, -2)}
            </Text>
          );
        }
        if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
          return (
            <Text key={index} italic>
              {links ? <Inline text={part.slice(1, -1)} maxWordWidth={maxWordWidth} /> : part.slice(1, -1)}
            </Text>
          );
        }
        const link = LINK.exec(part);
        if (link) {
          if (links && /^sandbox:/i.test(link[2]!)) {
            const asset = links.files.get((copilotFileName(link[2]!) ?? link[1]!).toLowerCase());
            return <Text key={index} tone="accent" underline={Boolean(asset)}>{terminalLink(link[1]!, asset)}</Text>;
          }
          return (
            <Text key={index}>
              <Text underline tone="info">
                {link[1]}
              </Text>
              <Text dimColor> ({link[2]})</Text>
            </Text>
          );
        }
        return <React.Fragment key={index}>{part}</React.Fragment>;
      })}
    </Text>
  );
}

type TableAlignment = "flex-start" | "center" | "flex-end";
type Block =
  | { kind: "table"; headers: string[]; rows: string[][]; alignments: TableAlignment[] }
  | { kind: "code"; lang: string; lines: string[] }
  | { kind: "math"; text: string }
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
  let delimiter = "";
  let math: { closer: string; lines: string[] } | undefined;
  for (const line of lines) {
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+.-]*)/.exec(line);
    if (code) {
      const closer = line.trim();
      if (closer.startsWith(delimiter) && [...closer].every(char => char === delimiter[0])) {
        blocks.push({ kind: "code", ...code });
        code = undefined;
      } else {
        code.lines.push(line);
      }
      continue;
    }
    if (math) {
      const end = line.indexOf(math.closer);
      if (end < 0) math.lines.push(line);
      else {
        math.lines.push(line.slice(0, end));
        blocks.push({ kind: "math", text: math.lines.join(" ") });
        math = undefined;
      }
      continue;
    }
    if (fence) {
      delimiter = fence[1]!;
      code = { lang: fence[2] ?? "", lines: [] };
      continue;
    }
    const formula = /^\s*(\\\[|\$\$)(.*)$/.exec(line);
    if (formula) {
      const closer = formula[1] === "$$" ? "$$" : "\\]";
      const content = formula[2]!;
      const end = content.indexOf(closer);
      if (end < 0) math = { closer, lines: [content] };
      else blocks.push({ kind: "math", text: content.slice(0, end) });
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
  if (math) blocks.push({ kind: "math", text: math.lines.join(" ") });
  while (blocks.at(-1)?.kind === "blank") blocks.pop();
  while (blocks[0]?.kind === "blank") blocks.shift();
  const grouped: Block[] = [];
  const cells = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map(s => s.trim().replace(/\\\|/g, "|"));
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const divider = blocks[i + 1];
    if (block.kind === "text" && block.text.includes("|") && divider?.kind === "text" &&
        cells(divider.text).every(s => /^:?-{3,}:?$/.test(s))) {
      const headers = cells(block.text);
      const alignments = cells(divider.text).map(value =>
        value.endsWith(":") ? value.startsWith(":") ? "center" : "flex-end" : "flex-start",
      );
      const rows: string[][] = [];
      i++;
      while (i + 1 < blocks.length) {
        const row = blocks[i+1]!;
        if (row.kind !== "text" || !row.text.includes("|")) break;
        rows.push(cells(row.text));
        i++;
      }
      grouped.push({ kind: "table", headers, rows, alignments });
    } else grouped.push(block);
  }
  return grouped;
}

export function Markdown({ text, showCodeLanguage = true, codeLineLimit, copilotLinks }: {
  text: string; showCodeLanguage?: boolean; codeLineLimit?: number; copilotLinks?: CopilotInlineLinks;
}) {
  const width = useTextWidth();
  const blocks = useMemo(() => parseBlocks(text), [text]);
  const fit = (line: string) => breakLongWords(line, width);
  return (
    <CopilotLinks.Provider value={copilotLinks}><Box flexDirection="column">
      {blocks.map((block, index) => {
        switch (block.kind) {
          case "code":
            return <CodeBlock key={index} text={block.lines.join("\n")} language={block.lang}
              showLanguage={showCodeLanguage} lineLimit={codeLineLimit} />;
          case "math":
            return <Gutter key={index} prefix="│ " tone="accent"><Text tone="info">{fit(formatMath(block.text))}</Text></Gutter>;
          case "table":
            return <MarkdownTable key={index} headers={block.headers} rows={block.rows} alignments={block.alignments} width={width} />;
          case "heading":
            return (
              <Text key={index} bold tone={block.level <= 2 ? "accent" : "ink"}>
                {copilotLinks ? <Inline text={block.text} /> : block.text}
              </Text>
            );
          case "bullet":
            return (
              <Gutter key={index} prefix={`${" ".repeat(Math.min(block.indent, 8))}${block.marker} `} dim>
                <Inline text={block.text} maxWordWidth={width} />
              </Gutter>
            );
          case "quote":
            return (
              <Text key={index} dimColor italic>
                ▎ {copilotLinks ? <Inline text={block.text} maxWordWidth={width} /> : fit(block.text)}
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
            return <Inline key={index} text={block.text} maxWordWidth={width} />;
        }
      })}
    </Box></CopilotLinks.Provider>
  );
}

function tableColumns(headers: string[], rows: string[][], width: number): number[] | undefined {
  const available = width - headers.length * 3 - 1;
  if (available < headers.length * 2) return;
  const ideal = headers.map(header => Math.max(2, inlineWidth(header)));
  for (const row of rows) {
    for (let column = 0; column < headers.length; column++) {
      ideal[column] = Math.max(ideal[column]!, inlineWidth(row[column] ?? ""));
    }
  }
  if (ideal.reduce((total, value) => total + value, 0) <= available) return ideal;
  const columns = headers.map(() => 2);
  let remaining = available - columns.length * 2;
  // Grow columns together until each fits its values or the terminal runs out of room.
  while (remaining > 0) {
    for (let column = 0; column < columns.length && remaining > 0; column++) {
      if (columns[column]! >= ideal[column]!) continue;
      columns[column] = columns[column]! + 1;
      remaining--;
    }
  }
  return columns;
}

function MarkdownTable({ headers, rows, alignments, width }: {
  headers: string[]; rows: string[][]; alignments: TableAlignment[]; width: number;
}) {
  const palette = usePalette();
  const columns = tableColumns(headers, rows, width);
  if (!columns) {
    // Keep every field readable when even the smallest grid would overflow.
    const records = rows.length > 0 ? rows : [[]];
    return <Box flexDirection="column">
      {records.map((row, i) => <Box key={i} width={width} flexDirection="column"
        borderStyle="single" borderColor={palette.rule} paddingX={1}>
        {headers.map((header, column) => <Box key={column} flexDirection="column">
          <Inline text={header || " "} color={palette.accent} bold />
          {rows.length > 0 && <Inline text={row[column] || " "} />}
        </Box>)}
      </Box>)}
    </Box>;
  }

  const rules = columns.map(size => "─".repeat(size + 2));
  const line = (left: string, join: string, right: string) =>
    <Text color={palette.rule}>{left}{rules.join(join)}{right}</Text>;
  return <Box flexDirection="column" alignItems="flex-start">
    {line("┌", "┬", "┐")}
    {[headers, ...rows].map((row, i) => <React.Fragment key={i}>
      {i > 0 && line("├", "┼", "┤")}
      <Box alignItems="stretch">
        {columns.map((size, column) => {
          const last = column === columns.length - 1;
          return <Box key={column} width={size + (last ? 4 : 3)} flexShrink={0}
            flexDirection="column" alignItems={alignments[column] ?? "flex-start"} paddingX={1}
            borderStyle="single" borderColor={palette.rule} borderTop={false} borderBottom={false} borderRight={last}
            backgroundColor={i === 0 ? palette.surface : undefined}>
            <Inline text={row[column] || " "} color={i === 0 ? palette.accent : undefined} bold={i === 0} />
          </Box>;
        })}
      </Box>
    </React.Fragment>)}
    {line("└", "┴", "┘")}
  </Box>;
}

/** Keeps the last `max` lines of a long text, for the live (still streaming) area. */
export function tailLines(text: string, max: number): { text: string; hidden: number } {
  const lines = text.split("\n");
  if (lines.length <= max) return { text, hidden: 0 };
  return { text: lines.slice(-max).join("\n"), hidden: lines.length - max };
}
