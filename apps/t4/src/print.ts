/**
 * `t4 -p "prompt"`: run one turn without the interactive screen and print the answer.
 * Useful in scripts and pipes. Approvals are declined (there is no one to ask), so pick a
 * permission mode with --mode that suits the job. The turn is saved to `.t4/sessions` like
 * any other, so `t4 -c` can pick it up later.
 */
import type { Session } from "./engine/session.ts";
import type { TurnItem } from "./store/sessionFile.ts";

export interface PrintOptions {
  readonly session: Session;
  readonly prompt: string;
  readonly json: boolean;
  readonly verbose: boolean;
}

const dim = (s: string) => (process.stderr.isTTY ? `\x1b[2m${s}\x1b[0m` : s);

function describeTool(item: TurnItem): string | undefined {
  switch (item.type) {
    case "command_execution":
      return `$ ${item.input}`;
    case "file_change":
      return `edit ${item.fileName}`;
    case "file_search":
      return `search ${item.pattern ?? ""}`;
    case "web_search":
      return `web ${(item.patterns ?? []).join(", ")}`;
    case "dynamic_tool":
      return `tool ${item.toolName ?? item.title ?? ""}`;
    case "subagent":
      return `agent ${item.title ?? ""}`;
    case "error":
      return `error: ${item.failure.message}`;
    default:
      return undefined;
  }
}

export async function runPrint(options: PrintOptions): Promise<number> {
  const { session } = options;
  const firstRun = session.data.runs.length;
  const written = new Map<string, number>();
  const reported = new Set<string>();
  const declined = new Set<string>();

  const done = new Promise<number>((resolve) => {
    const update = () => {
      const run = session.latestRun;
      if (run === undefined || session.data.runs.length <= firstRun) return;
      const items = session.items.filter((item) => item.runId === run.id);
      for (const item of items) {
        if (item.type === "approval_request" && !declined.has(item.id)) {
          if (session.request(item.requestId)?.status === "pending") {
            declined.add(item.id);
            process.stderr.write(dim(`declined (non-interactive): ${item.prompt ?? item.requestKind}\n`));
            session.approve(item.requestId, "decline").catch(() => {});
          }
        }
        if (options.json) continue;
        if (item.type === "assistant_message") {
          const shown = written.get(item.id) ?? 0;
          if (item.text.length > shown) {
            if (shown === 0 && written.size > 0) process.stdout.write("\n\n");
            process.stdout.write(item.text.slice(shown));
            written.set(item.id, item.text.length);
          }
        } else if (options.verbose && !reported.has(item.id) && item.status !== "running") {
          const line = describeTool(item);
          if (line) {
            reported.add(item.id);
            process.stderr.write(dim(`${line}\n`));
          }
        }
      }
      if (run.status === "running") return;
      off();
      if (options.json) {
        const answer = items.filter((i) => i.type === "assistant_message").at(-1);
        process.stdout.write(
          `${JSON.stringify(
            {
              session: session.id,
              status: run.status,
              model: run.model,
              result: answer?.type === "assistant_message" ? answer.text : "",
              ...(run.failure ? { error: run.failure } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write("\n");
        if (run.failure) process.stderr.write(`${run.status}: ${run.failure}\n`);
      }
      resolve(run.status === "completed" ? 0 : 1);
    };
    const off = session.onChange(update);
  });

  await session.send(options.prompt);
  return done;
}
