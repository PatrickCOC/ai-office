# AI Office

A local web page that turns your repos into **departments** and your AI coding sessions into **staff**. From the page you open tasks, hold meetings, accept or send back work, and see who is doing what. The agents do the paperwork; you never write a plan file.

- Works with Claude Code, Codex, Grok and Antigravity (`agy`). Every role and every task can pick its own provider, model and effort.
- Calls no model itself. All work runs in the official clients you are already signed in to: in Herdr panes you can see and take over, or headless in the background.
- Node built-ins and plain HTML only. Nothing to install.
- The interface is in Traditional Chinese, with an English option (see [Language](#language)).

![The office in demo mode: what needs you, the pixel office and the quota left](docs/images/office.png)

## Try it first: demo mode

```sh
node bin/office.mjs --demo
```

Then open **http://127.0.0.1:8787/**. Demo mode needs only Node 22: no Herdr, no AI tool, nothing spent. Real use needs Herdr; see [Requirements](#requirements). It starts a made-up office in a temporary folder, with two departments, a few pretend sessions (one working, one idle, one waiting for your confirmation) and two tasks under way. Pretend sessions work for a few seconds and reply with canned text; headless runs play back their steps one by one. You can open tasks, watch a headless run, accept (✓ 通過) or send back (✗ 未完成) a finished task, switch between Herdr and headless mode, and change the theme. Meetings need real sessions and are not available in demo mode. The demo always uses the built-in art. Its made-up departments, tasks and replies are in English or Chinese, following your system's language; `--lang en` or `--lang zh` chooses. Press **🌐 English** / **🌐 中文** in the sidebar to switch the page itself.

## Requirements

- **Node 22** or later.
- **[Herdr](https://herdr.dev)** (tested with 0.9.3), with the office started inside one of its panes. Real use always needs it, even if you only run tasks headless: the office checks for Herdr when it starts and stops if it is missing. Only demo mode runs without it.
- At least one of these CLIs, installed and signed in: `claude`, `codex`, `grok`, `agy`. Headless runs use `claude` or `codex`.

## Start up

1. Clone the repo and open a Herdr pane in its folder.
2. Start the office:

   ```sh
   node bin/office.mjs
   ```

3. Open **http://127.0.0.1:8787/**.
4. Press **＋ 加入 repo** and add the folders you want to work in. Each one becomes a department. Pick the providers each repo may use.
5. If a card says a provider has not trusted a folder, press **全部確認**. Each tool then opens in that folder, and you answer its own trust prompt once per folder. The office never answers trust or permission prompts for you.
6. Optional: on **角色設定** (roles), set each role's default provider, model, effort, skills and character.

You are ready to:

- **開任務** (open a task): write what you want in your own words, choose a department from the list and a role, and send it now or keep it in the queue. When the department has idle sessions, they are listed with their provider, model and effort, and you pick one or 開新的 session (a new session); nothing is picked for you. A new session takes the provider, model and effort you choose in the form; a session already open keeps what it was started with.
![Opening a task: pick an idle session or open a new one](docs/images/task.png)
- **召集會議** (call a meeting): see [Meetings](#meetings).

### Options

| Flag | What it does |
|---|---|
| `--port 8790` | Use another port. |
| `--data path/office.json` | Use another data file, for trying things without touching your real office. |
| `--no-watch` | Run once. By default the server restarts itself when its code changes, and open pages reload on the same view. |
| `--demo` | Demo mode: everything outside the office is pretended (see above). |
| `--lang en` | With `--demo`: the made-up content in English (`zh` for Chinese). |

The page only answers on this machine. Each start issues a new access token; reloading the page picks it up. Web pages in your browser cannot read the page or call the office (it checks the address it is reached by, and every call needs the token), but any program running on this computer can, just as it could start the AI tools itself: run the office only on a computer, and under an account, that you trust.

## What is on the page

| Page | Use |
|---|---|
| 辦公室 Office | A pixel office: one room per department, people at desks in order of rank, with a bubble showing what each is doing. Click someone to see their work or jump to their pane. A list view is one click away. 等你處理 (needs you) lists only what needs your hand. In headless mode (the switch at the top) it shows the background runs instead. |
| 部門安排 Departments | The tasks a head split from a meeting plan, who does each, and the head's checks. Queued tasks can still change provider, model and effort. |
| 會議 Meetings | A pixel boardroom with the chair and the department heads; the plan, the talk, veto and finalize. |
| 待派任務 Queue | Tasks waiting to be sent, when any. |
| 角色設定 Roles | An org chart from the chair down. Each role folds open to its provider, model, effort, skills and character. You can add roles of your own. |
| Skill | Every skill installed for your tools, including Claude plugins, with which roles use it. |

Each provider is shown by its own icon. The bar of sessions above the office names each one's department and pane, so two sessions of the same provider can be told apart. The theme button in the sidebar switches to 紫綠警戒 (Alert): when something new needs you, it flashes a full-page alert for a moment (no motion when your system asks for reduced motion).

![The Alert theme's alarm when something new needs you](docs/images/alert-alarm.png)

Usage follows the sessions. Each running session's context in use is read from the record it keeps itself (Claude, Codex, Grok and Antigravity). Plan limits: Claude's and Codex's come from what their sessions write to disk; Grok's (its agent's `_x.ai/billing`) and Antigravity's (`agy usage --json`) are asked of the local program only while a session of that tool runs, when one appears and when one finishes a turn, at most every 5 minutes. With no session of a tool, nothing about it is read. Only the share left, the reset time and when it was read are kept; no sign-in data.

Each task also records what it used (new input, cached input and output tokens): its session's totals when it finished less those when it went out. Before a task goes out the office checks that the tool is installed and signed in (Claude and Codex through their own `claude auth status` and `codex login status`; Grok by its sign-in file; Antigravity only by its program), and holds the task when the tool has 5% or less of its quota left, until you press 照樣派出 (send anyway). A held task goes out by itself once a newer reading shows more than 5% left; a window whose reset time has passed, with no newer reading, holds nothing. A release is for the hold you saw: a later hold needs its own.

## Language

The page is written in Traditional Chinese and can be shown in English: press **🌐 English** at the bottom of the sidebar (**🌐 中文** goes back). The choice is kept in this browser; a browser set to another language than Chinese starts in English.

The English comes from `web/i18n/en.json`, laid over the page as it is shown: each piece of text is looked up as a whole, then against patterns with `{0}`-style holes for names and numbers. Messages from the server go through the same lookup. What people and agents wrote (task text, agents' replies and steps, anything typed) is never translated. To add a language, copy `en.json` to `<code>.json` and translate the right-hand sides.

The office's own messages to the agents (a task's closing note, the meeting prompts) stay in Chinese, so agents may answer in Chinese.

## Meetings

1. There is one **chair** for the whole office and one **head** per repo. Both are resident sessions. Heads supervise and check work; they never write code.
2. **Call**: press 召集會議, write the agenda, pick the departments and each seat's AI, then press 召集. Everyone takes a seat, but no session is opened and nothing is sent yet. In the boardroom you can still change any seat's AI and add or remove departments.
3. **Start**: press 請主持開始會議 (ask the chair to start). Only now does the office check folder trust, open the sessions and ask the heads for their reports.
4. The chair writes the plan: which department does what, and in what order. You can interject, veto items, or finalize.
5. After you finalize, each head splits its part into tasks with a role, provider, model and effort. The office sends each task when its turn comes, reusing idle sessions of the same provider.
6. The head checks each delivery and accepts it or sends it back. A task sent back twice comes to you.
7. When everything is accepted, the chair sums up and the sessions' conversations are cleared. You can cancel a meeting at any stage; the room then empties.

Meeting files (reports, plan, task tables, checks, summary) are kept in `data/meetings/<meeting>/`.

## Several offices on one data file

Two offices can run on the same data file (a second window, say). Each save writes the next revision number into the file, and first claims that number with a file under `data/revs/<data file name>/` that only one office can create. A save is refused when another office holds the claim or has written since this one last read the file: the request fails with 另一個辦公室剛更改了資料, and the next one works from the file as it is. A claim left by an office that has stopped is passed by, never taken over. A headless run is also claimed with a file that only one office can create.

## Headless runs

Each one-off task runs either in a **Herdr pane** (a session you can see and take over) or **headless** (the tool's own program in the background, no pane). A switch at the top of the page, **Herdr 模式 | headless 模式**, decides which: the office, 等你處理, the queue and 開任務 show only that mode's side, with one line saying what the other side has (and a link to switch). In Herdr mode the office is the rooms of Herdr sessions; in headless mode it is the list 背景執行（headless）, where runs are watched, stopped and accepted. A new task opened in headless mode runs headless (Claude or Codex) with an access level, starting from its role's default (headless 模式的預設權限 on 角色設定); a queued task can still be changed to the other way, and then moves to the other mode's list. A failed headless run can be sent again headless or as a Herdr pane. A headless run cannot be watched or interrupted the way a pane can, but its result window shows what it has done so far, step by step (what it said, the files it read or changed, the commands it ran, errors), read again every 2 seconds while it works. Once it has stopped, 在 Herdr 接手 opens a Herdr pane in the repo on the run's own session (`claude --resume <session>`, `codex resume <session>`), with nothing sent, so you carry on from where it stopped; the task itself stays as it was and can still be accepted. The office then starts the tool's own non-interactive mode in the repo (`claude -p --output-format stream-json …`, `codex exec --json … -`), detached so an office restart does not stop it, with the task on its standard input (a Windows command line holds at most 32,767 characters), and follows its output in `data/runs/<data file name>/` (for example `data/runs/office.json/`). The folder has to be trusted by the tool first, as for a new pane. Nobody is there to answer a permission prompt, so the access level is fixed up front:

| Access | Claude | Codex |
|---|---|---|
| 只讀 read | `--tools Read,Grep,Glob`, no MCP servers, `--permission-mode dontAsk` | `--sandbox read-only` |
| 可改 repo edit | the same plus Edit and Write (no shell commands) | `--sandbox workspace-write` (commands run in its sandbox) |
| 全部放行 all | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` |

With `--tools`, only the listed built-in tools exist in the run, so permissions already granted in your Claude settings (a shell command you allowed, say) do not widen it. On Windows the program has to be an `.exe` on PATH: a `.cmd` or `.bat` cannot be started without a shell, and the office says so instead of starting it.

A finished one-off task can be judged right in 等你處理: it shows the end of the last reply (a headless run's at once, a pane's on request), with **✓ 通過** (accept) and **✗ 未完成** (not finished). 未完成 asks what is still missing and sends only that back to the same session, which already has the task and what it did: a pane task gets it in its pane; a headless run's session is carried on by a new run of the tool's own resume (`claude -p --resume <session>`, `codex exec … resume <session> -`), with the same access. The task stays one task and comes back to 等你處理 when it stops again, counting its rounds. It cannot carry on when its pane has been closed, when the session is busy or doing another task, or when a headless run is still working or has been taken over in a pane (carry on there). A headless round's usage is that round's own.

A pane the office opened for a one-off task stays open after 驗收, so you can ask it more; 驗收並關閉 pane accepts and closes it in one go, offered only for a pane opened for that task alone.

To close a pane on its own, click the person in the pixel office (or 詳情 in the list) and press 關閉 pane; the confirmation names the pane and warns that work under way stops. This also works for a session that was already open: its unfinished one-off tasks are marked as closed, not accepted. The chair's and heads' resident panes, and panes with unfinished meeting tasks, cannot be closed, and say why. Headless runs keep their 停止 button.

A finished run waits under 等你處理 for acceptance with its last reply and what it used; a run still working cannot be accepted. A failed one can be sent again, and a running one stopped. Each run has its own id: a page showing an earlier run cannot accept, stop or resend a later one. The office notes when each run's process started (first in the run's own `<run>.pid` file, so the process is not lost when another office keeps the data file busy at that moment), and only stops a process whose start time matches; one it cannot match, it leaves alone and tells you. A stop the system refuses is reported, and the run stays as it was. A run whose process cannot be identified is still followed, but the office will not stop it or start another beside it; a failed run whose process is gone can be let go (不要了). On a machine with an enterprise-managed Claude MCP configuration (`managed-mcp.json`), Claude cannot start with `--strict-mcp-config`, so read and edit runs are refused there with that reason. In the pixel office a run shows as a person at a desk. Only Claude and Codex run headless so far; other tools, and tasks split from a meeting (their head checks the work in a pane), still use a pane.

## Optional extras

### Pixel art from LimeZu

The office draws its own people and furniture, and that is what everyone gets. If you own LimeZu's **Modern Interiors** and **Modern Office Revamped (v1.2)** packs, the office can use them instead; it expects their folders as they unpack (`moderninteriors-win`, `Modern_Office_Revamped_v1.2`). Name the folder in `data/assets.json`:

```json
{ "limezu": "D:/Assets/LimeZu" }
```

The office only reads PNGs from that folder to show them; it copies nothing. LimeZu's licence forbids redistributing the assets, so the repo contains none, and `data/` is not committed. Everyone uses their own copy. The page credits LimeZu.

### Claude's quota

Claude gives its 5-hour and weekly quota only to Claude Code's status line. The office reads no sign-in data and makes no requests to Anthropic of its own: using a Claude subscription's OAuth token from another tool breaks Anthropic's terms.

On the 額度剩餘 (quota left) card, press **設定 Claude 額度讀取** (set up Claude quota reading). After you confirm, the office:

1. backs up Claude Code's `settings.json` (in `~/.claude/`, or `CLAUDE_CONFIG_DIR`);
2. sets the status line to `bin/claude-statusline.mjs`, which saves the quota to `office-quota.json` and hands the same input to the status line you had before, so Claude shows what it showed before.

**還原原本的 status line** (restore) puts your status line back as it was. Your earlier status line runs through the system shell (`cmd` on Windows), so a command written only for bash may need to start with `bash -c`. Demo mode uses a Claude folder of its own and never touches yours.

### Icons

The providers' icons are from [Lobe Icons](https://github.com/lobehub/lobe-icons) (MIT License, Copyright (c) 2023 LobeHub). The marks are their owners' trademarks and only show which tool is which.

## Your data

Everything the office keeps is in `data/`, which git ignores:

| File | Holds |
|---|---|
| `data/office.json` | Repos, roles, tasks and meetings. |
| `data/meetings/` | Each meeting's files. |
| `data/assets.json` | Optional asset folders. |
| `data/runs/` | Each headless run's prompt and output. |

## Folder trust

Each tool asks once per folder whether to trust it. The office reads each tool's own record, read-only:

| Tool | Record |
|---|---|
| Claude | `~/.claude.json` |
| Codex | `~/.codex/config.toml` |
| Grok | `~/.grok/trusted_folders.toml` |
| Antigravity | `~/.gemini/antigravity-cli/settings.json` |

It will not start a meeting or send a task into a folder that would stop at that prompt. Codex only asks inside a project (a folder with `.git` or `.codex`), so other folders show as needing no confirmation.

## Tests

Each test file covers one module. Run only the ones your change touches, for example:

```sh
node --test test/office.test.mjs
node --test test/meeting-flow.test.mjs
```
