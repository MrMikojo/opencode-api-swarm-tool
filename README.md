# OpenCode API Swarm Tool

Run several AI coding agents on one project at the same time, and manage them from one page in your browser. Each agent can use a different API provider and model, through [OpenCode](https://opencode.ai).

- **Agents page:** add an agent, pick its provider and model, press Start. Live terminals show what everyone is doing, with requests, tokens and limit reset times.
- **Manage page:** write tasks, put them in order, decide who does what, look at finished work, then merge it or send it back with remarks.
- **No mess:** every agent works in its own copy of your project, on its own branch. Your main branch only changes when you press Merge and your check passes.
- **AI management is optional:** you can let a model suggest tasks or give a second opinion on a review, or let an assistant like Claude Code run the board. You never have to.

This is an independent project. It is not made by or connected to OpenCode.

## Set it up

**1. Install these two programs** (the standard choices in their installers are fine):

- [Node.js](https://nodejs.org), the LTS version (20 or newer)
- [Git](https://git-scm.com) (2.38 or newer)

**2. Download this tool.** Press the green **Code** button at the top of this page, then **Download ZIP**, and extract it (Windows: right-click the file, **Extract All**). Or use Git:

```
git clone https://github.com/MrMikojo/opencode-api-swarm-tool.git
```

**3. Start it.**

- Windows: double-click **start-windows.cmd**. If Windows warns about an unknown publisher, that is because the file was downloaded and is not signed. It is a short text file, so you can open it in Notepad and read it first.
- macOS or Linux: run `sh start.sh` in the tool's folder.

**4. Answer the questions in the window.** The first time, it offers to install OpenCode and to connect an AI provider. For that you need an API key, which you get on your provider's website. OpenCode keeps the key; this tool never reads it.

Your browser then opens the tool at http://127.0.0.1:4850. Keep the small window open while you use it. To add another provider later, run `opencode auth login` in a terminal.

## Your first run

1. Press **Try it with a small example**, or enter the folder of your own Git project.
2. On **Manage**, look at the tasks. In your own project, add some and set the **check command** (for example `npm test`).
3. On **Agents**, press **Add agent**, pick a provider and a model, and press **Start**.
4. When work is finished, a number appears next to **Manage**. Press **Review**, read the changes, then **Merge** or **Send back**.

**Your project does not use Git yet?** Open a terminal in its folder and run these once. First make sure that passwords and keys are listed in a `.gitignore` file.

```
git init
git add -A
git commit -m "first version"
```

If Git asks who you are, it prints the two commands to answer that. Then run the last line again.

## Good to know before you start

- **Agents run commands on your computer without asking.** They use OpenCode's `--auto` mode, because nobody is there to answer questions. Their instructions keep them in their own folder, but that is not a sandbox. Only use projects and models you trust, and block what you never want in your OpenCode permission settings.
- **Your code goes to the provider of each model you pick.** Check their terms, above all for free models.
- **It costs what your providers charge.** Several agents together use a lot of requests, and each one also uses memory and processor time on your computer. There is no limit in the tool, so start with two or three. The counts on the cards are estimates, and the free limits shown can change.
- **The tool never pushes, and agents are told not to.** Merging happens on your computer. Pushing is up to you.
- Only one check runs for each merge: yours. Without a check command, read the changes with extra care.
- The page only works on your own computer and refuses requests from other websites. Do not put it on the internet.

## Writing good tasks

Small tasks that touch different files work best. Say what to build in numbered steps, name the files that matter, and end with how to check it. Use **Wait for these tasks** when one builds on another, and **Who** to keep a task for a certain agent.

If two agents change the same lines, the merge stops and nothing is changed. Send the task back: the next agent is told exactly what clashes and how to solve it.

## The buttons on an agent

| Button | What happens |
|---|---|
| Start | Takes the next free task, or carries on with its unfinished one. Goes on until no free task is left. |
| Stop | Stops at its next safe point, within about 10 minutes. It keeps its task. |
| Force | Stops at once. Its work is saved and its task goes back to the list. |
| Remove | Empties the place. Its folder and work are kept. |

On the keyboard: Left and Right choose an agent, Enter starts or stops it, A adds one.

## Let another AI manage it (optional)

At the bottom of the Manage page is a ready-made text. Paste it into an assistant that can run commands in your project folder, such as Claude Code. It then uses the same board as you do:

```
node src/board.js            (lists all commands)
```

## Where things are

| What | Where |
|---|---|
| Tasks, settings, logs | `.git/opencode-swarm/` inside your project (never committed) |
| The agents' folders | `<your project>-agents/`, next to your project |
| Which project is open | `data/config.json` in this tool's folder |
| What agents are told | `templates/agent.md` (change it if you like) |

To remove everything from a project: stop all agents, run `git worktree remove <folder>` for each folder in `<your project>-agents`, and delete `.git/opencode-swarm`.

## If something goes wrong

- **OpenCode was not found:** install it with `npm install -g @opencode/cli`, then start the tool again. Still not found? Open a new terminal and type `opencode --version`. If that works but the tool does not find it, set `OPENCODE_BIN` to the full path of the program.
- **No models in the list:** run `opencode models`. It is empty until a provider is connected.
- **An agent stops right away:** its terminal and the red text on its card say why. Often it is a limit, an empty balance or a wrong key.
- **Port in use:** set `SWARM_PORT` to another number.

`npm test` checks the tool itself, with a pretend agent and without using any API. It was developed and tested on Windows. The macOS and Linux parts are written but have not been tested yet, so reports are welcome.

The colors come from Sanzo Wada's *A Dictionary of Color Combinations*, no. 126 and 179.

## License

[MIT](LICENSE)
