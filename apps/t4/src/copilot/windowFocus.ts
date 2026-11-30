import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const user32 = `
Add-Type -Name Focus -Namespace T4 -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
'@
`;

async function windowCommand(script: string) {
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", user32 + script],
    { windowsHide: true, timeout: 4000 });
  return stdout.trim();
}

export async function captureForeground(): Promise<bigint | undefined> {
  if (process.platform !== "win32" || !process.stdin.isTTY) return;
  const handle = await windowCommand("[T4.Focus]::GetForegroundWindow().ToInt64()").catch(() => "");
  return /^[1-9]\d*$/.test(handle) ? BigInt(handle) : undefined;
}

/** Return keyboard input only if our own background launch took it. */
export async function returnForeground(handle: bigint | undefined, browserPid: number | undefined) {
  if (!handle || !browserPid) return;
  await windowCommand(`
    $previous = [IntPtr]::new([long]${handle})
    $current = [T4.Focus]::GetForegroundWindow()
    if ($current -eq $previous -or ![T4.Focus]::IsWindow($previous)) { return }
    [uint32]$owner = 0
    [void][T4.Focus]::GetWindowThreadProcessId($current, [ref]$owner)
    while ($owner -ne ${browserPid}) {
      if (!$owner) { return }
      $process = Get-CimInstance Win32_Process -Filter "ProcessId=$owner"
      if (!$process -or $process.ParentProcessId -eq $owner) { return }
      $owner = $process.ParentProcessId
    }
    # Put the previous window immediately behind Copilot without activating it.
    # When Windows restricts foreground activation, minimizing Copilot reveals it.
    [void][T4.Focus]::SetWindowPos($previous, $current, 0, 0, 0, 0, 0x213)
    [void][T4.Focus]::SetForegroundWindow($previous)
  `).catch(() => undefined);
}
