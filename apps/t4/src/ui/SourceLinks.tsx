import { Box } from "ink";
import React from "react";
import { Text } from "./theme.tsx";

export function httpLink(value: string | undefined): URL | undefined {
  if (!value || !/^https?:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url;
  } catch { /* The source title can still be shown. */ }
}

export function terminalLink(label: string, uri?: string): string {
  const text = label.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  return uri ? `\x1b]8;;${uri}\x1b\\${text}\x1b]8;;\x1b\\` : text;
}

export function sourceBadge(url: URL): string {
  return url.hostname.replace(/^www\./i, "").split(".")[0]!;
}

export function SourceLinks({ sources }: {
  sources: ReadonlyArray<{ title?: string; url?: string; snippet?: string }>;
}) {
  return <Box flexDirection="column">
    {sources.map((source, index) => {
      const url = httpLink(source.url);
      const title = (!source.title || /^(?:\d+|uncite)$/i.test(source.title) ? url?.hostname : source.title) || source.url || "";
      if (!title) return null;
      return <Text key={index} wrap="truncate-end">
        <Text dimColor>↗ </Text><Text tone="info" underline={Boolean(url)}>{terminalLink(title, url?.href)}</Text>
        {url && url.hostname !== title && <Text dimColor> · {terminalLink(url.hostname)}</Text>}
      </Text>;
    })}
  </Box>;
}
