import { spawn } from "node:child_process";
import { createContext, type RefObject } from "react";

export const ClipboardContext = createContext<{
  selection: RefObject<string>;
  onError: (error: Error) => void;
} | undefined>(undefined);

function runClipboard(command: string, args: string[], value?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true, timeout: 3000, stdio: ["pipe", value === undefined ? "pipe" : "ignore", "ignore"],
    });
    const output: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
    child.stdin?.on("error", reject);
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) reject(new Error("Clipboard command failed."));
      else resolve(Buffer.concat(output).toString("utf8"));
    });
    child.stdin?.end(value, "utf8");
  });
}

async function clipboard(value?: string): Promise<string> {
  const copy = value !== undefined;
  const windows = process.platform === "win32";
  const script = "$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
    (copy ? "Set-Clipboard -Value ([Console]::In.ReadToEnd())" : "[Console]::Write([string](Get-Clipboard -Raw))");
  const commands: [string, string[]][] = windows ? [["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]]] :
    process.platform === "darwin" ? [[copy ? "pbcopy" : "pbpaste", []]] : [
      ...(process.env.WAYLAND_DISPLAY ? [[copy ? "wl-copy" : "wl-paste", copy ? [] : ["--no-newline"]] as [string, string[]]] : []),
      ["xclip", ["-selection", "clipboard", copy ? "-in" : "-out"]],
      ["xsel", ["--clipboard", copy ? "--input" : "--output"]],
    ];
  for (const [command, args] of commands) {
    try { return await runClipboard(command, args, value); }
    catch { /* Try the next clipboard utility. */ }
  }
  throw new Error(copy ? "Could not copy. Use /select and your terminal’s Copy shortcut." :
    "Could not read the clipboard. Use your terminal’s Paste shortcut.");
}

export const copyText = (value: string) => clipboard(value);
export const pasteText = () => clipboard();
