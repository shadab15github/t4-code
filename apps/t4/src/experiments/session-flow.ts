// Experiment: a session that is saved, reopened, and moved from Claude to Codex.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../engine/engine.ts";
import { Session } from "../engine/session.ts";
import { findSession, readSession } from "../store/sessionFile.ts";

const cwd = process.argv[2]!;
const home = join(tmpdir(), "t4-experiment-home");
const engine = await Engine.start({ cwd, home });
const waitIdle = (s: Session) => new Promise<void>((resolve) => {
  const check = () => { if (!s.activeRun) { off(); resolve(); } };
  const off = s.onChange(check);
});
const show = (s: Session) => {
  for (const item of s.items) {
    const text = "text" in item ? String(item.text).slice(0, 70) : "";
    console.log(`  ${item.type} ${item.status} ${JSON.stringify(text)}`);
  }
  console.log("  runs:", s.data.runs.map((r) => `${r.status}${r.failure ? ` (${r.failure})` : ""}`).join(", "));
};

const s1 = Session.create(engine, { cwd, model: { instanceId: "claudeAgent", model: "claude-haiku-5-5" } as never, runtimeMode: "full-access", interactionMode: "default" });
await s1.send("Remember the word PELICAN. Reply only with: ok");
await waitIdle(s1);
show(s1);
await s1.close();

const summary = findSession(cwd)!;
console.log("saved", summary.path, summary.runCount);
const s2 = Session.load(engine, readSession(summary.path));
await s2.send("What word did I ask you to remember? One word.");
await waitIdle(s2);
show(s2);
s2.setModel({ instanceId: "codex", model: "gpt-6-luna" } as never);
await s2.send("Which word was it again? Answer with one word.");
await waitIdle(s2);
show(s2);
await s2.close();
await engine.dispose();
