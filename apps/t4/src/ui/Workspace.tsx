import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Box, useInput, type DOMElement } from "ink";
import React, { useMemo, useRef } from "react";
import type { Session } from "../engine/session.ts";
import { attachmentFolder, ensureAttachmentFolder, savedAttachmentPath } from "../store/attachments.ts";
import type { SessionFileAsset } from "../store/sessionFile.ts";
import { AttachmentLink, attachmentUri, showAttachment, type AttachmentTarget } from "./AttachmentLink.tsx";
import { ItemView } from "./items.tsx";
import { Markdown } from "./markdown.tsx";
import { containsPoint, WithWidth } from "./layout.tsx";
import { Text } from "./theme.tsx";
import { httpLink } from "./SourceLinks.tsx";
import { Viewport } from "./Viewport.tsx";

export const sections = ["Chat", "Activity", "Files", "README", "Sync"] as const;
export type Section = typeof sections[number];
export interface Entry { key: string; node: React.ReactNode; after: number }

function Readme({ cwd, active, index, onChapter }: {
  cwd: string; active: boolean; index: number; onChapter: (index: number) => void;
}) {
  const doc = useMemo(() => {
    try { return readFileSync(join(cwd, "README.md"), "utf8"); }
    catch { return "This workspace has no readable README.md."; }
  }, [cwd]);
  const chapters = useMemo(() => {
    const result: {title: string; body: string[]}[] = [];
    let fence = "";
    for (const line of doc.split(/\r?\n/)) {
      const delimiter = line.match(/^\s*(`{3,}|~{3,})/)?.[1]?.[0];
      if (delimiter) fence = fence === delimiter ? "" : fence || delimiter;
      const heading = !fence && line.match(/^#{1,3}\s+(.+)/);
      if (heading || !result.length) result.push({ title: heading ? heading[1] : "Overview", body: [] });
      result[result.length - 1]!.body.push(line);
    }
    return result;
  }, [doc]);
  const chapter = Math.min(index, chapters.length - 1);
  useInput((input,key) => {
    if (!key.ctrl) return;
    if (input === "n") onChapter(Math.min(chapters.length - 1, chapter + 1));
    if (input === "p") onChapter(Math.max(0, chapter - 1));
  }, { isActive: active });
  return <>
    <Box flexShrink={0}><Text dimColor wrap="truncate-end">{chapter + 1}/{chapters.length} · /readme &lt;number&gt; · Ctrl+N/P next/previous</Text></Box>
    <Viewport key={chapter} follow={false} active={active}><Markdown text={chapters[chapter]!.body.join("\n")} /></Viewport>
  </>;
}

export function Workspace({ session, section, columns, entries, blocked, readmeChapter, onChapter, stepsExpanded, onAttachmentError }: {
  session: Session; section: Section; columns: number;
  entries: readonly Entry[]; blocked: boolean;
  readmeChapter: number; onChapter: (index: number) => void;
  stepsExpanded: boolean;
  onAttachmentError: (error: unknown) => void;
}) {
  const width = Math.max(10, columns - 2);
  const data = session.data;
  const activity = data.items.filter(item => item.type !== "user_message" && item.type !== "assistant_message");
  const nativeFiles = data.items.flatMap(item => ("attachments" in item ? item.attachments ?? [] : []).map(a => a.name));
  const files = [...nativeFiles, ...data.assets.map(a => a.name)];
  const attachmentLinks = useRef(new Map<DOMElement, AttachmentTarget>());
  const register = (node: DOMElement, target: AttachmentTarget) => {
    attachmentLinks.current.set(node, target);
    return () => { attachmentLinks.current.delete(node); };
  };
  const openAttachment = (point: { x: number; y: number }) => {
    for (const [node, target] of attachmentLinks.current) {
      if (!containsPoint(node, point)) continue;
      try {
        if ("path" in target && !target.file) ensureAttachmentFolder(data);
        showAttachment(target, onAttachmentError);
      } catch (error) {
        onAttachmentError(error);
      }
      return;
    }
  };
  const folderTarget = { path: attachmentFolder(data), file: false };
  const resolveAttachment = (asset: SessionFileAsset): AttachmentTarget | undefined => {
    const path = savedAttachmentPath(data, asset);
    const url = httpLink(asset.reference);
    return path ? { path, file: true } : url ? { url: url.href } : undefined;
  };
  const renderAttachment = (asset: SessionFileAsset) => {
    const target = resolveAttachment(asset);
    const suffix = !target ? " · Copy unavailable" : "url" in target ? " · Open in browser" : "";
    return <AttachmentLink label={`◇ ${asset.name}${suffix}`} register={register} target={target ?? folderTarget} />;
  };
  const byMessage = new Map<string, SessionFileAsset[]>();
  const byName = new Map<string, SessionFileAsset[]>();
  for (const asset of data.assets) {
    const name = asset.name.toLowerCase();
    const names = byName.get(name) ?? [];
    names.push(asset);
    byName.set(name, names);
    if (!asset.messageId) continue;
    const attachments = byMessage.get(asset.messageId) ?? [];
    attachments.push(asset);
    byMessage.set(asset.messageId, attachments);
  }
  const activeRunId = session.activeRun?.id;
  const messageKey = (item: typeof data.items[number]) =>
    item.id.startsWith("item:copilot:") ? item.id.slice("item:".length) : "messageId" in item ? item.messageId : undefined;
  const renderItem = (item: typeof data.items[number]) => <ItemView key={item.id} item={item} expanded={stepsExpanded}
    animate={activeRunId !== undefined && item.runId === activeRunId &&
      (item.status === "running" || item.status === "pending" || item.status === "waiting")}
    sources={data.copilotSources?.[item.id]}
    files={item.type === "assistant_message" && data.origin ? new Map([...byName].flatMap(([name, matches]) => {
      const asset = matches.find(asset => asset.messageId === messageKey(item)) ?? (matches.length === 1 ? matches[0] : undefined);
      const target = asset && resolveAttachment(asset);
      const uri = target && attachmentUri(target);
      return uri ? [[name, uri] as const] : [];
    })) : undefined}
    request={"requestId" in item ? session.request(item.requestId) : undefined} />;
  const linkedAssets = (item: typeof data.items[number]) => {
    // Some tool schemas discard messageId when saved, while the Copilot item ID remains stable.
    const id = messageKey(item);
    return id ? byMessage.get(id)?.map((asset, i) => <React.Fragment key={i}>{renderAttachment(asset)}</React.Fragment>) : null;
  };
  const notes = new Map<number, React.ReactNode[]>();
  for (const entry of entries) {
    const at = Math.min(data.items.length, entry.after);
    const group = notes.get(at) ?? [];
    group.push(<Box key={entry.key} flexDirection="column">{entry.node}</Box>);
    notes.set(at, group);
  }
  return <Box flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column" paddingX={1}>
    {section !== "Chat" && <Box flexShrink={0}><Text bold tone="accent">{section}</Text><Text dimColor> · /chat to return</Text></Box>}
    <WithWidth width={width}>
      {section === "README" ? <Readme cwd={data.cwd} active={!blocked} index={readmeChapter} onChapter={onChapter} /> : <Viewport key={session.id + section} follow={section === "Chat" || section === "Activity"} active={!blocked} onAttachmentClick={openAttachment}>
        {section === "Chat" && <>
          {data.items.length === 0 && entries.length === 0 && <Text wrap="wrap">
            <Text tone="accent">│ </Text><Text tone="muted">Start a conversation, or resume one with </Text>
            <Text tone="accent">/sessions</Text><Text tone="muted">.</Text>
          </Text>}
          {notes.get(0)}
          {data.items.map((item, index) => <React.Fragment key={item.id}>
            {renderItem(item)}
            {linkedAssets(item)}
            {"attachments" in item && item.attachments?.map(attachment =>
              <AttachmentLink key={attachment.id} label={`◇ ${attachment.name} · Provider reference only`}
                target={folderTarget} register={register} />)}
            {notes.get(index + 1)}
          </React.Fragment>)}
        </>}
        {section === "Activity" && (activity.length ? activity.map(item => <React.Fragment key={item.id}>
          {renderItem(item)}{linkedAssets(item)}
        </React.Fragment>) : <Text dimColor>Tool calls and provider-reported progress appear here during a turn.</Text>)}
        {section === "Files" && <Box flexDirection="column">
          <AttachmentLink label="Open attachment folder" target={folderTarget} register={register} />
          <Text dimColor>Click an attachment to find it on disk. /attach &lt;path&gt; adds a file.</Text>
          {nativeFiles.map((name, i) => <AttachmentLink key={i} label={`◇ ${name} · Provider reference only`}
            target={folderTarget} register={register} />)}
          {data.assets.map((asset,i) => <Box key={i} flexDirection="column" marginTop={1}>
            {renderAttachment(asset)}<Text dimColor>{asset.source === "copilot" ? "Microsoft Copilot" : asset.messageId ? "Attached" : session.usesLinkedCopilot ? "Ready for a local model" : "Ready for next turn"}
              {asset.mediaType ? " · " + asset.mediaType : ""}
              {asset.sizeBytes !== undefined ? " · " + asset.sizeBytes.toLocaleString() + " bytes" : ""}</Text>
          </Box>)}
          {!files.length && <Text>No attachments in this session.</Text>}
        </Box>}
        {section === "Sync" && <Box flexDirection="column">
          <Text tone={data.origin ? "success" : "muted"}>{data.origin ? "● Linked to Microsoft Copilot" : "Local session · /copilot links a chat"}</Text>
          <Text>Last pull {data.origin?.syncedAt || "—"}</Text>
          {data.origin && <Text>{session.usesLinkedCopilot ? "Replies go to Microsoft Copilot." : "Replies use your selected T4 model."}</Text>}
          {data.origin && <Text dimColor>Press Ctrl+R to pull new messages.</Text>}
        </Box>}
      </Viewport>}
    </WithWidth>
  </Box>;
}
