/**
 * How each kind of T3 turn item looks in the terminal.
 *
 * T3 Code normalises every provider (Codex, Claude, Cursor, OpenCode, ...) into the same
 * turn items, so this one file renders all of them.
 */
import { Box, Text } from "ink";
import React from "react";

import type { RuntimeRequest, TurnItem } from "../store/sessionFile.ts";
import { Gutter } from "./layout.tsx";
import { Markdown, breakLongWords, tailLines, useTextWidth } from "./markdown.tsx";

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

function lastLines(text: string, count: number): string[] {
  const lines = text.replace(/\s+$/, "").split("\n");
  return lines.length > count ? [`… ${lines.length - count} more lines`, ...lines.slice(-count)] : lines;
}

function statusColor(status: TurnItem["status"]): string | undefined {
  if (status === "failed") return "red";
  if (status === "cancelled" || status === "interrupted") return "yellow";
  if (status === "running" || status === "pending" || status === "waiting") return "blue";
  return "green";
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
        <Text color={statusColor(item.status)}>⏺ </Text>
        <Text bold>{name}</Text>
        {detail ? <Text>({breakLongWords(detail, width - name.length)})</Text> : null}
      </Text>
      {children ? <Gutter prefix="  ">{children}</Gutter> : null}
    </Box>
  );
}

function DiffPreview({ diff, max }: { diff: string; max: number }) {
  const width = useTextWidth();
  const lines = diff.split("\n").filter((line) => !line.startsWith("---") && !line.startsWith("+++"));
  const shown = lines.slice(0, max);
  return (
    <Box flexDirection="column">
      {shown.map((line, index) => (
        <Text
          key={index}
          color={line.startsWith("+") ? "green" : line.startsWith("-") ? "red" : line.startsWith("@@") ? "cyan" : undefined}
          dimColor={!line.startsWith("+") && !line.startsWith("-")}
        >
          {line.length > 0 ? breakLongWords(line, width) : " "}
        </Text>
      ))}
      {lines.length > max ? <Text dimColor>… {lines.length - max} more lines</Text> : null}
    </Box>
  );
}

export interface ItemViewProps {
  item: TurnItem;
  request?: RuntimeRequest | undefined;
  /** Live items are trimmed so the redrawn area stays shorter than the screen. */
  live?: boolean;
  maxLines?: number;
}

export function ItemView({ item, request, live = false, maxLines = 20 }: ItemViewProps) {
  const width = useTextWidth();
  const fit = (text: string) => breakLongWords(text, width);
  switch (item.type) {
    case "user_message":
      return (
        <Box marginTop={1}>
          <Gutter prefix="> " color="gray">
            <Text color="gray">{fit(item.text)}</Text>
          </Gutter>
        </Box>
      );
    case "assistant_message": {
      const body = live ? tailLines(item.text, maxLines) : { text: item.text, hidden: 0 };
      if (body.text.trim().length === 0) return null;
      return (
        <Box marginTop={1}>
          <Gutter prefix="● ">
            {body.hidden > 0 ? <Text dimColor>… {body.hidden} lines above</Text> : null}
            <Markdown text={body.text} />
          </Gutter>
        </Box>
      );
    }
    case "reasoning": {
      const text = item.text.trim();
      if (text.length === 0) return live ? <Text dimColor italic>✻ Thinking…</Text> : null;
      return (
        <Box marginTop={1} flexDirection="column">
          <Text dimColor italic>
            ✻ {live ? "Thinking…" : "Thought"}
          </Text>
          <Gutter prefix="  ">
            <Text dimColor italic>
              {fit(live ? tailLines(text, 4).text : clip(text, 300))}
            </Text>
          </Gutter>
        </Box>
      );
    }
    case "proposed_plan":
      return (
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1}>
          <Text color="magenta" bold>
            Plan
          </Text>
          <Markdown text={live ? tailLines(item.markdown, maxLines).text : item.markdown} />
        </Box>
      );
    case "todo_list":
      return (
        <Box marginTop={1} flexDirection="column">
          <Text bold>☰ Todo</Text>
          <Gutter prefix="  ">
            {item.steps.map((step) => (
              <Text
                key={step.id}
                color={step.status === "running" ? "blue" : undefined}
                dimColor={step.status === "completed"}
                strikethrough={step.status === "completed"}
              >
                {step.status === "completed" ? "☒" : step.status === "running" ? "◼" : "☐"} {fit(step.text)}
              </Text>
            ))}
          </Gutter>
        </Box>
      );
    case "command_execution": {
      const output = item.output?.trim() ?? "";
      return (
        <Box marginTop={1}>
          <Tool item={item} name={item.monitor ? "Monitor" : "Bash"} detail={clip(item.input, 120)}>
            {output.length > 0 ? (
              <Text dimColor>{fit(lastLines(output, live ? 4 : 6).join("\n"))}</Text>
            ) : item.status === "running" ? (
              <Text dimColor>Running…</Text>
            ) : null}
            {item.exitCode !== undefined && item.exitCode !== 0 ? (
              <Text color="red">exit code {item.exitCode}</Text>
            ) : null}
          </Tool>
        </Box>
      );
    }
    case "file_change": {
      const stats =
        item.additions !== undefined || item.deletions !== undefined
          ? ` +${item.additions ?? 0} -${item.deletions ?? 0}`
          : "";
      return (
        <Box marginTop={1}>
          <Tool item={item} name="Edit" detail={`${item.fileName}${stats}`}>
            {item.diffStr ? <DiffPreview diff={item.diffStr} max={live ? 8 : 16} /> : null}
          </Tool>
        </Box>
      );
    }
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
          <Tool item={item} name="Web" detail={(item.patterns ?? []).join(", ") || (item.title ?? "")}>
            {item.results
              ? item.results.slice(0, 4).map((result, index) => (
                  <Text key={index} dimColor>
                    {result.title ?? result.url}
                  </Text>
                ))
              : null}
          </Tool>
        </Box>
      );
    case "dynamic_tool":
      return (
        <Box marginTop={1}>
          <Tool item={item} name={item.toolName ?? item.title ?? "Tool"} detail={clip(JSON.stringify(item.input ?? ""), 100)} />
        </Box>
      );
    case "subagent":
      return (
        <Box marginTop={1}>
          <Tool item={item} name="Agent" detail={clip(item.title ?? item.prompt, 80)}>
            {item.progress ? <Text dimColor>{fit(clip(item.progress, 200))}</Text> : null}
            {item.result && !live ? <Text dimColor>{fit(clip(item.result, 300))}</Text> : null}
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
          <Text color={accepted ? "green" : expired ? "gray" : "yellow"}>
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
          <Text color="red">✗ {fit(item.failure.message)}</Text>
        </Box>
      );
    case "system_notice":
      return (
        <Box marginTop={1}>
          <Text color={item.level === "error" ? "red" : "yellow"}>⚠ {fit(item.message)}</Text>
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
          <Text color="yellow">⏹ {item.message}</Text>
        </Box>
      );
    case "notification":
      return (
        <Box marginTop={1}>
          <Text dimColor>◆ {item.title ?? "Notification"}</Text>
        </Box>
      );
    default:
      return item.title ? (
        <Box marginTop={1}>
          <Text dimColor>· {item.title}</Text>
        </Box>
      ) : null;
  }
}
