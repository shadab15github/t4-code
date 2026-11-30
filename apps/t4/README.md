# T4 Code

A coding agent in your terminal that works with every provider: Codex, Claude, Cursor, OpenCode,
Grok, Antigravity, Kiro, Pi, Muse Code, fx and ACP agents. Chats are saved as JSON files in the
folder you open it in.

Start `t4` to open a full-width conversation. The header shows the active model and folder,
and the composer stays at the bottom while you scroll with the mouse wheel or **PgUp/PgDn**.
Use **Ctrl+Home** for the beginning or **Ctrl+End** to follow new messages again.
Your messages have an amber background in both themes.

Long steps show three lines. Press **Ctrl+O** in Chat or Activity to toggle all step output
between full details and three-line previews.

Type **/** in the composer to browse commands. Type the first letters of a command, move
with **↑/↓**, then press **Enter** to select or **Tab** to complete. For commands that need
an argument, enter it at the prompt. **Esc** closes the menu. Use `t4 /` to launch directly
into the command menu.

In a chat, session, or model picker, use **↑/↓** to highlight an entry or **PgUp/PgDn** to move
one page. Press **Enter** to open the highlighted entry or **Esc** to return to the composer.

In the composer, use **Shift+←/→** to select text or **Ctrl+A** to select the whole draft.
Use **Ctrl+C** to copy the selection and **Ctrl+V** to paste. To copy text from the transcript,
run `/select`, drag over the text, and use your terminal’s Copy shortcut (**Ctrl+Shift+C** in
Windows Terminal). Press **Esc** to return to normal mouse controls.

| Section | What you can do |
|---|---|
| `/chat` | Read the conversation, submit messages, and answer permission requests |
| `/activity` | Inspect tool calls, results, nested items and provider-reported progress |
| `/files` | Inspect session attachments and add a local file with `/attach <path>` |
| `/readme [number]` | Read the current folder’s README.md, with Ctrl+N/P to move between headings |
| `/sync` | See the linked Copilot chat’s last refresh |

Use `/theme` to choose a light or dark amber palette. T4 remembers the theme across launches.

T4 runs the agents itself. It needs no T3 Code app or server, and nothing it does shows up in
T3 Code.

## Requirements

- Node 24 or newer.
- At least one provider installed and signed in with its own CLI, for example `claude` (then
  `claude login`), `codex` (`codex login`), `opencode`, `cursor-agent` or `pi`. `t4 models`
  shows which ones T4 found.

## Install

From a release:

```sh
tar -xzf t4-code-v1.0.0-linux-x64.tar.gz
ln -s "$PWD/t4-code-v1.0.0-linux-x64/t4" ~/.local/bin/t4
```

From source (needs Bun to build):

```sh
pnpm install
pnpm --filter t4-code build      # writes apps/t4/dist/t4.mjs
node apps/t4/dist/t4.mjs
```

## Use

```sh
t4                              # chat in this folder
t4 "fix the failing test"       # start with a message
t4 -m claude-sonnet-5-5         # pick a model (slug, name, provider/model, or a provider)
t4 -m opencode                  # a provider alone uses its default model
t4 --mode approval-required     # ask before edits and commands
t4 --plan                       # plan mode
t4 -c                           # continue the latest session in this folder
t4 -r 20261122-0934             # continue a session by id (or the start of one)
t4 -p "summarise README.md"     # print mode: one turn, answer on stdout
git diff | t4 -p --json         # prompt from stdin, JSON result
t4 models                       # every provider and model, and which are ready
t4 sessions                     # the sessions saved in this folder
t4 copilot                      # your Microsoft Copilot chats (Windows)
t4 copilot 3 "now write it"     # continue Copilot chat 3 here (number, id, or title words)
```

Inside the screen:

| Command | What it does |
|---|---|
| `/theme [light\|dark]` | Choose the color theme |
| `/effort [level]` | Choose a reasoning effort offered by the active model for this session |
| `/readme [heading number]`, `/activity`, `/files`, `/chat`, `/sync` | Open a workspace section |
| `/attach <path>` | Save a local file for the next T4 provider turn |
| `/select` | Toggle terminal text selection |
| `Ctrl+R` or `/refresh` | Pull the latest messages, sources, and available attachments from the linked Copilot chat |
| `/sendcopilot <message>` | Post text to the linked Copilot chat using its composer |
| `/model [name]` | Pick any model from any ready provider |
| `/mode [mode]` | `approval-required`, `auto-accept-edits`, `auto`, `full-access` |
| `/plan` | Toggle plan mode |
| `/new`, `/clear` | Start a new session |
| `/sessions`, `/resume` | Resume another session from this folder |
| `/copilot [chat]` | Continue a Microsoft Copilot chat here (see below) |
| `/stop` | Stop the running turn (or press Esc) |
| `/providers` | Check every provider again and say why any is not ready |
| `/status` | Folder, session file, model, mode |
| `/quit`, `/exit` | Leave (or Ctrl+C twice) |

Any other `/command` (for example `/compact`) goes to the agent as typed. Keys: Enter sends,
`\` + Enter or Alt+Enter adds a line, ↑/↓ walk history, Tab completes commands, Shift+Tab
cycles the permission mode, Esc interrupts.

You can change model in the middle of a session, even to another provider. The new provider
starts its own conversation and gets the session's transcript as context with your next message.

## Continue a Microsoft Copilot chat

On Windows, with the Microsoft Copilot app installed, T4 can pick up any chat you had in Copilot:

```sh
t4 copilot              # list your Copilot chats, numbered
t4 copilot 2            # continue chat 2 in this folder
```

or `/copilot` inside T4 to pick one from a list. The chat is saved in this folder and replies go
to Microsoft Copilot by default. Use `/model` to select a T4 model for this session or return to
Microsoft Copilot. Use `/sessions`, `-c`, or `-r` to reopen the saved transcript.

Press **Ctrl+R** to pull new items. `/sendcopilot <message>` sends text to the linked Copilot
chat even if a T4 model is selected. The next refresh imports the message and reply.

How it works: Copilot keeps chats in Microsoft's cloud, with no public API for personal
accounts. T4 starts its own hidden copy of the Copilot app with a separate profile
(`~/.t4/copilot/profile`), which Windows signs in with the same Microsoft account, and reads your
chats from it over a private DevTools pipe. No network port is opened, and T4 never sees your
account's tokens. Your own Copilot window is not touched. The hidden copy closes when T4 exits.
If it ever asks you to sign in, run `t4 copilot login` once.

This reads Copilot's own pages, which Microsoft can change at any time. If `t4 copilot` stops
finding chats after a Copilot update, that is why. T4 saves reported progress, supported file descriptors and image references from the chat response.
T4 copies local uploads and available Copilot downloads into `.t4/sessions/assets/<session-id>/`.
File mentions appear inline and matched web citations show a clickable source badge. Click a
saved attachment in Chat or Files to reveal it on disk. **Ctrl+click** opens its folder in
terminals that handle folder links. Click a saved session ID in the header to reveal the session
file. The Files view also has an
**Open attachment folder** link. Copilot attachments with a cloud URL and no local copy open in
your browser. Local files added with `/attach` are available to the provider on your next turn.
`T4_COPILOT_EXE` points T4 at another `copilotapp.exe`.

## Where things are saved

| Path | What |
|---|---|
| `<folder>/.t4/sessions/<id>.json` | One file per chat session |
| `<folder>/.t4/.gitignore` | Keeps sessions out of git. Delete it to commit them. |
| `~/.t4/settings.json` | Optional provider settings (you create it; see below) |
| `~/.t4/prefs.json` | The last model and permission mode you picked |
| `~/.t4/logs/` | T4 and provider logs |
| `~/.t4/userdata/` | Provider secrets and caches |
| `~/.t4/copilot/profile/` | T4's own Copilot app profile, used to read your Copilot chats |

Set `T4_HOME` or `--home` to move `~/.t4`.

A session file holds everything about one chat:

```json
{
  "format": "t4-session",
  "version": 1,
  "id": "20261122-093416-2fde",
  "title": "Create a file named t4.txt containing the word hi",
  "cwd": "/home/me/code/my-app",
  "createdAt": "2026-11-22T04:04:16.120Z",
  "updatedAt": "2026-11-22T04:05:02.871Z",
  "model": { "instanceId": "claudeAgent", "model": "claude-haiku-5-5" },
  "runtimeMode": "approval-required",
  "interactionMode": "default",
  "runs": [{ "id": "run:…", "ordinal": 1, "status": "completed", "model": {…}, "startedAt": "…", "completedAt": "…", "failure": null }],
  "items": [{ "type": "user_message", "text": "…" }, { "type": "command_execution", … }, { "type": "assistant_message", "text": "…" }],
  "requests": [{ "id": "runtime-request:…", "kind": "command", "status": "resolved", "decision": "accept", … }],
  "provider": { "instanceId": "claudeAgent", "turnCount": 1, "session": {…}, "thread": {…} }
}
```

`items` are T3 Code's turn items (messages, reasoning, commands, file changes, plans, to-dos,
searches, sub-agents), in the order they happened. `provider` is what the provider needs to
reopen its own conversation, so `t4 -c` continues where you left off. A session that continues a
Copilot chat also has `"origin": { "kind": "copilot", "chatId": "…", "messageIds": […] }`, the
Copilot messages it already holds, and `unsentContext`, Copilot messages the provider has not
seen yet. The file is rewritten
safely (temporary file, then rename) as the chat streams.

## Provider settings

Without `~/.t4/settings.json`, every built-in provider is switched on with its standard login and
T4 lists the ones that are installed and ready. The file uses T3 Code's settings format, so you can
point a provider at another binary, add a second instance, or switch one off:

```json
{
  "providerInstances": {
    "grok": { "driver": "grok", "enabled": false },
    "claudeWork": { "driver": "claudeAgent", "displayName": "Claude (work)", "config": { "homePath": "~/.claude-work" } }
  }
}
```

## How it works

T4 Code is a separate program built from parts of [T3 Code](https://github.com/pingdotgg/t3code)
(MIT). T3 Code is a server with a database and web, desktop and mobile clients. T4 takes only the
provider layer and puts its own engine, storage and screen around it.

1. **Providers.** `src/engine/providerLayer.ts` builds T3's provider registry and drivers, copied
   into `vendor/t3code`, with T4's settings and no database.
2. **Sessions.** `src/engine/session.ts` is T4's orchestrator. It opens the provider's session,
   creates or resumes the native conversation, starts turns, steers and interrupts them, answers
   approvals, and applies the provider's events to the session in memory.
3. **Storage.** `src/store/sessionFile.ts` writes each session to `.t4/sessions/<id>.json`.
4. **Screen.** `src/ui/` is an Ink (React for terminals) app. The transcript and README scroll inside a bounded viewport, with the composer and keyboard hints anchored below it.

| File | Job |
|---|---|
| `src/bin.ts` | Arguments, subcommands, start-up |
| `src/engine/engine.ts` | The provider runtime and the provider list |
| `src/engine/providerLayer.ts` | Builds T3's provider services without its server |
| `src/engine/settings.ts` | `~/.t4/settings.json` |
| `src/engine/session.ts` | One chat: turns, approvals, provider switching, saving |
| `src/store/sessionFile.ts` | The session file format |
| `src/models.ts` | Finding and naming models |
| `src/print.ts` | `-p` mode |
| `src/ui/App.tsx` | The screen: transcript, live area, commands, keys |
| `src/ui/items.tsx` | How each turn item looks |
| `src/ui/markdown.tsx`, `layout.tsx` | Terminal Markdown and exact line widths |
| `src/ui/Input.tsx`, `Picker.tsx`, `QuestionFlow.tsx` | Prompt box, lists, agent questions |
| `src/copilot/bridge.ts`, `cdp.ts` | T4's hidden Copilot app and the DevTools pipe that drives it |
| `src/copilot/conversation.ts` | Copilot's chat format |
| `src/copilot/link.ts` | Copilot chats into T4 sessions, and catching them up later |
| `src/experiments/` | Small scripts that exercise the engine without the screen |

## Not in v1

`@file` mentions, diffs and checkpoint restore, git worktrees,
generated session titles (the first line of your first message is used), signing in to providers
from inside T4 (use each provider's CLI), answering several choices in one question, and a view
into sub-agent work.
