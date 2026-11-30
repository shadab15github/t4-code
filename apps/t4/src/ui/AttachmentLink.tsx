import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { Box, type DOMElement } from "ink";
import React from "react";
import stringWidth from "string-width";
import { useWidth } from "./layout.tsx";
import { Text } from "./theme.tsx";
import { httpLink, terminalLink } from "./SourceLinks.tsx";

export type AttachmentTarget = { readonly path: string; readonly file: boolean } | { readonly url: string };

export function attachmentUri(target: AttachmentTarget, nativeFile = false): string | undefined {
  if ("url" in target) return httpLink(target.url)?.href;
  const location = target.file && !nativeFile ? dirname(target.path) : target.path;
  if (!existsSync(location)) return;
  const uri = pathToFileURL(location).href;
  // Windows ShellExecute accepts literal Unicode in local file URIs.
  return process.platform === "win32" ? uri.replace(/(?:%[89a-f][0-9a-f])+/gi, encoded => {
    const decoded = decodeURIComponent(encoded);
    return /[\x7f-\x9f]/.test(decoded) ? encoded : decoded;
  }) : uri;
}

export function showAttachment(target: AttachmentTarget, onError: (error: Error) => void) {
  const command = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const selectInExplorer = "path" in target && target.file && process.platform === "win32";
  const url = "url" in target ? httpLink(target.url) : undefined;
  if ("url" in target && !url) return;
  // Explorer parses /select itself. Quote only the path, including names containing spaces.
  const args = "url" in target ? [url!.href] : selectInExplorer ? [`/select,"${target.path}"`] :
    target.file && process.platform === "darwin" ? ["-R", target.path] : [target.file ? dirname(target.path) : target.path];
  const child = spawn(command, args, {
    detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: selectInExplorer,
  });
  child.on("error", onError);
  child.unref();
}

export function AttachmentLink({ label, target, register, nativeFile = false, suffix }: {
  label: string;
  target: AttachmentTarget;
  register: (node: DOMElement, target: AttachmentTarget) => () => void;
  nativeFile?: boolean;
  suffix?: string;
}) {
  const text = label.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  const width = Math.min(useWidth(), stringWidth(text) + stringWidth(suffix ?? ""));
  const uri = attachmentUri(target, nativeFile);
  // Hosts such as Windows Terminal handle Ctrl+click on OSC 8 links themselves.
  const link = terminalLink(text, uri);
  return <Box alignSelf="flex-start" width={width} ref={node => node ? register(node, target) : undefined}>
    <Text wrap="truncate-end">
      <Text tone="accent" underline>{link}</Text>{suffix && <Text dimColor>{suffix}</Text>}
    </Text>
  </Box>;
}
