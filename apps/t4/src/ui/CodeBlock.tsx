import { Box } from "ink";
import { parsePatch, type StructuredPatch } from "diff";
import { common, createLowlight } from "lowlight";
import { extname } from "node:path";
import React, { useMemo } from "react";
import stringWidth from "string-width";
import { useWidth } from "./layout.tsx";
import { Text, usePalette } from "./theme.tsx";

type Token = { text: string; style: string };
type SyntaxNode = ReturnType<ReturnType<typeof createLowlight>["highlight"]>["children"][number];

const highlight = createLowlight(common);
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const plain = (text: string): Token[] => [{ text, style: "" }];
const styles = new Map<string, keyof ReturnType<typeof usePalette>["syntax"]>([
  ["keyword", "keyword"], ["selector", "keyword"], ["meta", "keyword"], ["tag", "keyword"],
  ["string", "string"], ["regexp", "string"], ["number", "number"], ["literal", "number"],
  ["comment", "comment"], ["quote", "comment"], ["title", "name"], ["type", "name"], ["built_in", "name"],
  ["attr", "property"], ["attribute", "property"], ["property", "property"], ["variable", "property"],
  ["params", "property"], ["addition", "addition"], ["deletion", "deletion"],
]);

function tokenize(text: string, language: string): Token[] {
  if (!highlight.registered(language)) return plain(text);
  const tokens: Token[] = [];
  function visit(node: SyntaxNode, style: string) {
    if (node.type === "text") tokens.push({ text: node.value, style });
    if (node.type === "element") {
      const classes = node.properties.className;
      const first = Array.isArray(classes) ? String(classes[0] ?? "") : "";
      const scope = first.replace(/^hljs-/, "").split("-")[0]!;
      node.children.forEach(child => visit(child, styles.has(scope) ? scope : style));
    }
  }
  try {
    highlight.highlight(language, text).children.forEach(node => visit(node, ""));
    return tokens;
  } catch {
    return plain(text);
  }
}

function tokenLines(text: string, language: string): Token[][] {
  const lines: Token[][] = [[]];
  for (const token of tokenize(text, language.toLowerCase())) {
    for (const [i, part] of token.text.split("\n").entries()) {
      if (i > 0) lines.push([]);
      if (part) lines.at(-1)!.push({ text: part, style: token.style });
    }
  }
  return lines;
}

/** Wrap a source line without losing indentation, spaces, or wide characters. */
function wrapLine(tokens: Token[], width: number): Token[][] {
  const rows: Token[][] = [[]];
  let column = 0;
  const newRow = () => { rows.push([]); column = 0; };
  for (const token of tokens) {
    for (const { segment } of graphemes.segment(token.text)) {
      const text = segment === "\t" ? " ".repeat(Math.min(width, 4 - column % 4)) : segment;
      const cells = stringWidth(text);
      if (column && column + cells > width) newRow();
      const row = rows.at(-1)!;
      const last = row.at(-1);
      if (last?.style === token.style) last.text += text;
      else row.push({ text, style: token.style });
      column += cells;
    }
  }
  return rows;
}

type Line = { number?: number; change?: "+" | "-"; tokens: Token[] };

function CodeRows({ lines, language }: { lines: Line[]; language?: string }) {
  const palette = usePalette();
  const width = useWidth();
  const digits = lines.reduce((max, line) => Math.max(max, String(line.number ?? "").length), 1);
  const codeWidth = Math.max(2, width - digits - 3);
  return (
    <Box flexDirection="column" backgroundColor={palette.surface}>
      {language ? <Text tone="muted" wrap="truncate-end"> {language}</Text> : null}
      {lines.map((line, index) => {
        if (line.number === undefined && !line.change && line.tokens.length === 0) {
          return <Text key={index} tone="muted"> …</Text>;
        }
        const backgroundColor = line.change === "+" ? palette.diffAdded : line.change === "-" ? palette.diffRemoved : palette.surface;
        const tone = line.change === "+" ? "success" : line.change === "-" ? "error" : "muted";
        return wrapLine(line.tokens, codeWidth).map((tokens, row) => (
          <Box key={`${index}:${row}`} width={width} backgroundColor={backgroundColor}>
            <Text wrap="truncate-end">
              <Text tone={tone}>{` ${String(row === 0 ? line.number ?? "" : "").padStart(digits)} ${row === 0 ? line.change ?? " " : " "}`}</Text>
              {tokens.map((token, i) => {
                const style = styles.get(token.style);
                return <Text key={i} color={style ? palette.syntax[style] : palette.ink}>{token.text}</Text>;
              })}
            </Text>
          </Box>
        ));
      })}
    </Box>
  );
}

export function readPatch(text: string): StructuredPatch[] {
  try {
    return parsePatch(text.replaceAll("\r\n", "\n")).filter(file => file.hunks.length > 0);
  } catch {
    // Tool output can be incomplete or contain plain text instead of a unified diff.
    return [];
  }
}

export function patchCounts(files: StructuredPatch[]) {
  let additions = 0;
  let deletions = 0;
  let rows = 0;
  for (const { hunks } of files) {
    for (const { lines } of hunks) {
      if (rows > 0) rows++; // Hunk separator.
      for (const line of lines) {
        if (line.startsWith("\\")) continue;
        rows++;
        if (line.startsWith("+")) additions++;
        if (line.startsWith("-")) deletions++;
      }
    }
  }
  return { additions, deletions, rows };
}

const fileLanguages: Readonly<Record<string, string>> = {
  ".tsx": "typescript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".html": "xml", ".htm": "xml", ".ps1": "powershell", ".md": "markdown",
};

export function DiffBlock({ files, fileName, lineLimit = Infinity }: {
  files: StructuredPatch[]; fileName?: string; lineLimit?: number;
}) {
  const rows = useMemo(() => {
    const result: Line[] = [];
    for (const file of files) {
      const path = file.newFileName && file.newFileName !== "/dev/null" ? file.newFileName : file.oldFileName;
      const extension = extname(path ?? fileName ?? "").toLowerCase();
      const language = fileLanguages[extension] ?? extension.slice(1);
      for (const hunk of file.hunks) {
        if (result.length) result.push({ tokens: [] });
        const lines = hunk.lines.filter(line => !line.startsWith("\\")).slice(0, Math.max(0, lineLimit - result.length));
        if (lines.length === 0) return result;
        const old = tokenLines(lines.filter(line => !line.startsWith("+")).map(line => line.slice(1)).join("\n"), language);
        const updated = tokenLines(lines.filter(line => !line.startsWith("-")).map(line => line.slice(1)).join("\n"), language);
        let before = hunk.oldStart;
        let after = hunk.newStart;
        for (const line of lines) {
          if (line.startsWith("-")) {
            result.push({ number: before, change: "-", tokens: old[before++ - hunk.oldStart] ?? [] });
            continue;
          }
          if (!line.startsWith("+")) before++;
          result.push({ number: after, change: line.startsWith("+") ? "+" : undefined, tokens: updated[after++ - hunk.newStart] ?? [] });
        }
        if (result.length >= lineLimit) return result;
      }
    }
    return result;
  }, [files, fileName, lineLimit]);
  return <CodeRows lines={rows} />;
}

export function CodeBlock({ text, language, showLanguage = true, lineLimit }: {
  text: string; language: string; showLanguage?: boolean; lineLimit?: number;
}) {
  const files = useMemo(() => /^(diff|patch)$/i.test(language) ? readPatch(text) : [], [text, language]);
  const lines = useMemo(() => files.length ? [] : tokenLines(text, language)
    .slice(0, lineLimit)
    .map((tokens, i) => ({ number: i + 1, tokens })), [text, language, files, lineLimit]);
  if (files.length) return <DiffBlock files={files} lineLimit={lineLimit} />;
  return <CodeRows lines={lines} language={showLanguage ? language : undefined} />;
}
