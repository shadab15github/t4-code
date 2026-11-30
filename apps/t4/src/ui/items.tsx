/**
 * How each kind of T3 turn item looks in the terminal.
 *
 * T3 Code normalises every provider (Codex, Claude, Cursor, OpenCode, ...) into the same
 * turn items, so this one file renders all of them.
 */
import { Box, measureElement, type DOMElement } from "ink";
import { Text, usePalette, type Tone } from "./theme.tsx";
import React, { useLayoutEffect, useMemo, useRef, useState } from "react";

import { COPILOT_ITEM_TITLE } from "../engine/session.ts";
import type { RuntimeRequest, TurnItem } from "../store/sessionFile.ts";
import { Gutter, WithWidth } from "./layout.tsx";
import { Markdown, breakLongWords, tailLines, useTextWidth } from "./markdown.tsx";
import { CodeBlock, DiffBlock, patchCounts, readPatch } from "./CodeBlock.tsx";
import { httpLink, SourceLinks } from "./SourceLinks.tsx";
import { PulseText } from "./PulseText.tsx";
import { citationKeys, citationMarker, fileMentions, indexCitations, type CopilotSource } from "../copilot/conversation.ts";

const SETTLED = new Set(["completed", "failed", "cancelled", "interrupted", "idle"]);

/** Done changing, so it can be printed into scrollback for good. */
export function isSettled(item: TurnItem, request: RuntimeRequest | undefined): boolean {
  if (item.type === "approval_request" || item.type === "user_input_request") {
    return request !== undefined ? request.status !== "pending" : SETTLED.has(item.status);
  }
  if ("streaming" in item && item.streaming) return false;
  return SETTLED.has(item.status);
}

function clip(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function statusTone(status: TurnItem["status"]): Tone {
  if (status === "failed") return "error";
  if (status === "cancelled" || status === "interrupted") return "warning";
  if (status === "running" || status === "pending" || status === "waiting") return "info";
  return "success";
}

function Tool({
  item,
  name,
  detail,
  children,
}: {
  item: TurnItem;
  name: string;
  detail?: string;
  children?: React.ReactNode;
}) {
  const width = useTextWidth();
  return (
    <Box flexDirection="column">
      <Text>
        <Text tone={statusTone(item.status)}>{item.status === "completed" ? "✓ " : item.status === "failed" ? "× " : "· "}</Text>
        <Text bold>{name}</Text>
        {detail ? <Text>({breakLongWords(detail, width - name.length)})</Text> : null}
      </Text>
      {children ? <Gutter prefix="  ">{children}</Gutter> : null}
    </Box>
  );
}

const PREVIEW_ROWS = 3;

function StepPreview({ expanded, truncated = false, children }: {
  expanded: boolean; truncated?: boolean; children: React.ReactNode;
}) {
  const content = useRef<DOMElement>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const overflows = content.current !== null && measureElement(content.current).height > PREVIEW_ROWS;
    setOverflows(previous => previous === overflows ? previous : overflows);
  });
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" height={!expanded && (overflows || truncated) ? PREVIEW_ROWS : undefined} overflow="hidden">
        <Box ref={content} flexDirection="column" flexShrink={0}>{children}</Box>
      </Box>
      {(truncated || overflows) && <Text dimColor wrap="truncate-end">
        {expanded ? "▾ Ctrl+O to collapse" : "▸ Ctrl+O to expand"}
      </Text>}
    </Box>
  );
}

function StepText({ text, expanded, format = "text" }: {
  text: string; expanded: boolean; format?: "text" | "markdown" | "code" | "json";
}) {
  const width = useTextWidth();
  const normalized = text.replaceAll("\r\n", "\n");
  const hasPatch = format === "markdown" && /^\s*(?:`{3,}|~{3,})\s*(diff|patch)\b/i.test(normalized);
  // The extra source row accommodates the opening code fence. Clip by terminal rows after layout.
  const preview = expanded || hasPatch ? normalized : normalized.split("\n", PREVIEW_ROWS + 1)
    .map(line => line.slice(0, width * (PREVIEW_ROWS + 1))).join("\n");
  return <StepPreview expanded={expanded} truncated={preview !== normalized}>
    {format === "markdown" ? <Markdown text={preview} showCodeLanguage={expanded}
      codeLineLimit={expanded ? undefined : PREVIEW_ROWS + 1} /> :
      format === "text" ? <Text dimColor>{breakLongWords(preview, width)}</Text> :
      <CodeBlock text={preview} language={format === "json" ? "json" : ""} showLanguage={false} />}
  </StepPreview>;
}

function FileChange({ item, expanded }: { item: Extract<TurnItem, { type: "file_change" }>; expanded: boolean }) {
  const patch = item.diffStr ?? "";
  const files = useMemo(() => readPatch(patch), [patch]);
  const stats = useMemo(() => patchCounts(files), [files]);
  const hasStats = files.length > 0 || item.additions !== undefined || item.deletions !== undefined;
  return (
    <Box marginTop={1} flexDirection="column">
      <Box columnGap={1}>
        <Box flexShrink={0}><Text bold tone={statusTone(item.status)}>
          {item.status === "completed" ? "Updated" : item.status === "failed" ? "Edit failed" : "Edit"}
        </Text></Box>
        <Text wrap="truncate-start">{item.fileName}</Text>
        {hasStats && <Box flexShrink={0}>
          <Text tone="success">+{item.additions ?? stats.additions}</Text>
          <Text tone="error"> −{item.deletions ?? stats.deletions}</Text>
        </Box>}
      </Box>
      {files.length > 0 ? (
        <StepPreview expanded={expanded} truncated={stats.rows > PREVIEW_ROWS}>
          <DiffBlock files={files} fileName={item.fileName} lineLimit={expanded ? undefined : PREVIEW_ROWS + 1} />
        </StepPreview>
      ) : patch ? <StepText expanded={expanded} text={patch} format="markdown" /> : null}
    </Box>
  );
}

export interface ItemViewProps {
  item: TurnItem;
  request?: RuntimeRequest | undefined;
  /** Live items are trimmed so the redrawn area stays shorter than the screen. */
  live?: boolean;
  maxLines?: number;
  expanded?: boolean;
  animate?: boolean;
  sources?: ReadonlyArray<CopilotSource>;
  files?: ReadonlyMap<string, string>;
}

export function ItemView({ item, request, live = false, maxLines = 20, expanded = false, sources, files, animate = false }: ItemViewProps) {
  const width = useTextWidth();
  const palette = usePalette();
  const fit = (text: string) => breakLongWords(text, width);
  switch (item.type) {
    case "user_message":
      return (
        <Box marginTop={1} backgroundColor={palette.selection}>
          <Gutter prefix="❯ " tone="accent">
            <Box flexDirection="column"><Text bold tone="accent">You</Text><Text>{fit(item.text)}</Text></Box>
          </Gutter>
        </Box>
      );
    case "assistant_message": {
      const body = live ? tailLines(item.text, maxLines) : { text: item.text, hidden: 0 };
      if (body.text.trim().length === 0 && !item.attachments?.length && !sources?.length) return null;
      // Replies copied from a Microsoft Copilot chat are marked so they read apart from T4's.
      const fromCopilot = item.title === COPILOT_ITEM_TITLE;
      const citations = fromCopilot ? indexCitations(body.text, sources ?? []) : new Map<string, CopilotSource>();
      const links = new Map(files);
      const inlineUrls = new Set([...body.text.matchAll(citationMarker)].flatMap(citationKeys).map(key => citations.get(key)?.url));
      for (const file of fromCopilot ? fileMentions(body.text, sources ?? []) : []) {
        const name = file.name.toLowerCase();
        const uri = links.get(name) ?? httpLink(file.reference)?.href;
        if (uri) {
          links.set(name, uri);
          inlineUrls.add(uri);
        }
      }
      const remainingSources = sources?.filter(source => !inlineUrls.has(source.url));
      return (
        <Box marginTop={1}>
          <Gutter prefix="● " tone="info">
            <Text tone="info" bold>{fromCopilot ? "Microsoft Copilot" : "Assistant"}</Text>
            {body.hidden > 0 ? <Text dimColor>… {body.hidden} lines above</Text> : null}
            <Markdown text={body.text} copilotLinks={fromCopilot ? { files: links, citations } : undefined} />
            {remainingSources?.length ? <Box flexDirection="column" marginTop={1}>
              <Text bold tone="muted">Sources</Text>
              <SourceLinks sources={remainingSources} />
            </Box> : null}
          </Gutter>
        </Box>
      );
    }
    case "reasoning": {
      const text = item.text.trim();
      if (text.length === 0) return animate || live ? <PulseText>Thinking…</PulseText> : null;
      return (
        <Box marginTop={1} flexDirection="column">
          {animate || live ? <PulseText>Thinking…</PulseText> : <Text dimColor italic>✻ Thought</Text>}
          <Gutter prefix="  ">
            <StepText text={text} expanded={expanded} format="markdown" />
          </Gutter>
        </Box>
      );
    }
    case "proposed_plan":
      return (
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={palette.rule} paddingX={1}>
          <Text tone="accent" bold>
            Plan
          </Text>
          <WithWidth width={Math.max(4, width - 3)}>
            <StepText text={item.markdown} expanded={expanded} format="markdown" />
          </WithWidth>
        </Box>
      );
    case "todo_list":
      return (
        <Box marginTop={1} flexDirection="column">
          <Text bold>☰ Todo</Text>
          <Gutter prefix="  ">
            <StepPreview expanded={expanded} truncated={item.steps.length > PREVIEW_ROWS}>
              {(expanded ? item.steps : item.steps.slice(0, PREVIEW_ROWS)).map((step) => (
                <Text
                  key={step.id}
                  tone={step.status === "running" ? "info" : undefined}
                  dimColor={step.status === "completed"}
                  strikethrough={step.status === "completed"}
                >
                  {step.status === "completed" ? "☒" : step.status === "running" ? "◼" : "☐"} {fit(step.text)}
                </Text>
              ))}
            </StepPreview>
          </Gutter>
        </Box>
      );
    case "command_execution": {
      const output = item.output?.trim() ?? "";
      return (
        <Box marginTop={1}>
          <Tool item={item} name={item.monitor ? "Monitor" : "Bash"} detail={live ? clip(item.input, 120) : item.input}>
            {output.length > 0 ? (
              <StepText text={output} expanded={expanded} />
            ) : item.status === "running" ? (
              animate ? <PulseText>Running…</PulseText> : <Text dimColor>Running…</Text>
            ) : null}
            {item.exitCode !== undefined && item.exitCode !== 0 ? (
              <Text tone="error">exit code {item.exitCode}</Text>
            ) : null}
          </Tool>
        </Box>
      );
    }
    case "file_change":
      return <FileChange item={item} expanded={expanded} />;
    case "file_search":
      return (
        <Box marginTop={1}>
          <Tool item={item} name="Search" detail={item.pattern ?? item.title ?? ""}>
            {item.results ? <Text dimColor>{item.results.length} results</Text> : null}
          </Tool>
        </Box>
      );
    case "web_search":
      return (
        <Box marginTop={1}>
          <Tool item={item} name="Web search" detail={(item.patterns ?? []).join(", ") || (item.title ?? "")}>
            {item.results?.length ? <StepPreview expanded={expanded}
              truncated={item.results.length > PREVIEW_ROWS}>
              <SourceLinks sources={expanded ? item.results : item.results.slice(0, PREVIEW_ROWS)} />
            </StepPreview> : null}
          </Tool>
        </Box>
      );
    case "dynamic_tool": {
      const output = item.output;
      const isRawCode = typeof output === "string" && item.toolName === "GeneratedCode" &&
        !/^\s*(?:`{3,}|~{3,})/m.test(output);
      return (
        <Box marginTop={1}>
          <Tool item={item} name={item.toolName ?? item.title ?? "Tool"} detail={item.input == null ? undefined : JSON.stringify(item.input)}>
            {output != null && output !== "" &&
              <StepText
                text={typeof output === "string" ? output : JSON.stringify(output, null, 2)}
                format={isRawCode ? "code" : typeof output === "string" ? "markdown" : "json"}
                expanded={expanded}
              />}
            {sources?.length ? <SourceLinks sources={sources} /> : null}
          </Tool>
        </Box>
      );
    }
    case "subagent":
      return (
        <Box marginTop={1}>
          <Tool item={item} name="Agent" detail={clip(item.title ?? item.prompt, 80)}>
            {(item.progress || item.result) && <StepText text={[item.progress, item.result].filter(Boolean).join("\n")} format="markdown" expanded={expanded} />}
          </Tool>
        </Box>
      );
    case "approval_request": {
      if (request?.status === "pending" || (request === undefined && !isSettled(item, request))) return null;
      const decision = request?.decision ?? "";
      const accepted = decision.startsWith("accept");
      const expired = request?.status === "cancelled" || request?.status === "expired" || item.status === "cancelled";
      return (
        <Box marginTop={1}>
          <Text tone={accepted ? "success" : expired ? "muted" : "warning"}>
            {accepted ? "✓ Allowed" : expired ? "– Not answered" : "✗ Not allowed"}:{" "}
            {fit(clip(item.prompt ?? item.title ?? item.requestKind, 160))}
          </Text>
        </Box>
      );
    }
    case "user_input_request":
      if (request?.status === "pending") return null;
      return (
        <Box marginTop={1} flexDirection="column">
          {item.questions.map((question) => (
            <Text key={question.id} dimColor>
              ? {question.question}
              {request?.answers && question.id in request.answers
                ? ` → ${String((request.answers as Record<string, unknown>)[question.id])}`
                : ""}
            </Text>
          ))}
        </Box>
      );
    case "error":
      return (
        <Box marginTop={1}>
          <Text tone="error">✗ {fit(item.failure.message)}</Text>
        </Box>
      );
    case "system_notice":
      return (
        <Box marginTop={1}>
          <Text tone={item.level === "error" ? "error" : "warning"}>⚠ {fit(item.message)}</Text>
        </Box>
      );
    case "checkpoint": {
      const files = item.files.length;
      if (files === 0) return null;
      return (
        <Box marginTop={1}>
          <Text dimColor>
            ◇ Checkpoint · {files} file{files === 1 ? "" : "s"} changed
          </Text>
        </Box>
      );
    }
    case "compaction":
      return (
        <Box marginTop={1}>
          <Text dimColor>◇ Context compacted</Text>
        </Box>
      );
    case "run_interrupt_request":
    case "run_interrupt_result":
      return (
        <Box marginTop={1}>
          <Text tone="warning">⏹ {item.message}</Text>
        </Box>
      );
    case "notification":
      return (
        <Box marginTop={1}>
          <Text dimColor>◆ {item.title ?? "Notification"}</Text>
        </Box>
      );
    default:
      return (
        <Box marginTop={1}>
          <Text dimColor>· {item.title ?? item.type.replaceAll("_", " ")} · {item.status}</Text>
        </Box>
      );
  }
}
