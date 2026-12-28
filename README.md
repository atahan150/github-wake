# GitHub Wake

[Türkçe](README.tr.md)

GitHub Wake is an [Orca](https://github.com/stablyai/orca) plugin. It watches your GitHub notifications and wakes the agent that is subscribed to the repository. The agent picks up the work through a local MCP server (the tool connection agents use), asks you when it needs a decision and reports back when it is done. The queue, subscriptions and per-repository instructions survive Orca restarts.

**Tested on:** Linux (daily use) and Windows 11. macOS has not been tested yet.

## What it does and does not do

Orca shows this plugin as having full access, because it runs its own background process. This is what that process does:

- Runs exactly two programs: the GitHub CLI (`gh`) and the Orca CLI. It never starts a shell.
- Uses your existing `gh` login. It does not ask for, store or send a token.
- Reads from GitHub: notifications, plus the issue or pull request a notification points to.
- Writes to GitHub only one thing: after an agent finishes a job, it marks that notification as read (or as done, if you choose so in Settings). It never comments, pushes, merges, labels or closes anything.
- Drafts reports about GitHub Wake itself when an agent notices a problem or has an idea. Agents are told to write in general terms, so that a reader cannot tell whose project it happened in; the plugin does not filter the text. The plugin never posts it: your agent searches for a similar issue and posts to this repository with your `gh` login, by default only after you approve the text.
- Sends a short wake-up message to a local agent terminal through Orca.
- Listens for agents only on `127.0.0.1`, so other machines cannot reach it.
- Keeps its queue, subscriptions and history in a local database on your machine. Nothing is sent anywhere else.

Whatever the agent does after it wakes up is up to the agent and the instructions you give it. GitHub content is treated as untrusted, and the agent is told not to follow commands found in it.

## Requirements

- Orca 1.4.314 or later.
- Git, because Orca downloads the plugin with it. On Windows install [Git for Windows](https://git-scm.com/download/win). Restart Orca after installing Git or `gh` on Windows, so it picks them up.
- The [GitHub CLI](https://cli.github.com/), signed in: `gh auth login`.
- Check that `gh` can read notifications: `gh api notifications --silent` should print nothing and exit without an error.
- While the repository is private, your GitHub account must be invited as a collaborator, and Git must use your `gh` login: `gh auth setup-git`.

## Find the Orca CLI

The commands below use `orca`. Where it lives depends on your system:

| System | Command |
| --- | --- |
| Linux | `orca-ide` |
| macOS | `orca` |
| Windows (Command Prompt) | `"%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe"` (not on PATH) |
| Windows (PowerShell) | `& "$env:LOCALAPPDATA\Programs\orca\resources\bin\orca.exe"` |

Inside an Orca terminal, `orca` usually works on every system.

## Install

This repository is also an Orca plugin catalog. Add it once, then install the plugin from it:

```sh
orca plugin catalog add atahan150/github-wake
orca plugin install atahan150.github-wake --catalog https://github.com/atahan150/github-wake
```

Each command stops to ask for approval. It prints what you are approving and a command ending in `--approve <fingerprint>`. Read it, then run that command.

Then:

1. Open the **GitHub Wake** panel in Orca's right sidebar. On Windows the plugin may only start after you open the panel once. The panel starts in English; switch to Turkish under **Settings → Language** if you like.
2. Check **Settings → Details**: your GitHub account and the local connection should be shown.
3. The plugin starts in observation: it scans GitHub and lists work, but wakes nobody. When the queue looks right, press the ▷ button at the top right (**Resume delivery**); the status changes from Paused to Running. Until then no agent is woken.
4. In **Settings → Suggestions about GitHub Wake**, choose what agents do when they notice a problem with the plugin: **Ask me first** (default), **Open without asking** or **Off**. Reports are GitHub issues and can be public, and the text is not filtered, so keep the default if you work with confidential projects.
5. Start a new agent session so the agent sees the `github_wake` tools.

### Updates

Installed from the catalog, the plugin updates itself while **Update plugins automatically** is on in Orca's Plugins page (the default). Orca checks every 6 hours and installs a release once it has been listed for 12 hours. An update that asks for new access waits for your approval, and the current version keeps running. To update right away:

```sh
orca plugin update atahan150.github-wake
```

If you installed the plugin before it had a catalog (`orca plugin install atahan150/github-wake`), it does not update by itself. Move it once: note your settings in the panel, run `orca plugin uninstall atahan150.github-wake`, then follow the install steps above. Subscriptions, playbooks and history stay. Settings are reset and the plugin starts in observation again, so set them and press ▷ (**Resume delivery**).

### Agent skill

Optional. The plugin already gives agents their instructions through the tool connection. For extra guidance, the [`skill/en/github-wake`](skill/en/github-wake) folder in this repository (not included in the installed plugin) holds a short guide for agents. Copy it into your agent's skills folder, for example `~/.claude/skills/github-wake` for Claude Code. The agent then knows when and how to use the tools. A [Turkish version](skill/github-wake) is included too. The tool descriptions follow the panel language.

### Antigravity

Antigravity terminals read MCP servers only from their own config file, and Orca adds the plugin's server there only after you allow it. The switch already shows as on, so the prompt never appears (stablyai/orca#71241). Once per machine: Settings → MCP servers → github_wake → switch Antigravity off and on, choose Allow, then open a new Antigravity terminal.

## Subscribe an agent

Open an agent in the repository's workspace and tell it something like:

> Subscribe to this repository with GitHub Wake. Instructions: when a new issue arrives, read it, reproduce the bug and propose a fix; ask me before you push anything.

The agent identifies itself (`whoami`), subscribes (`subscribe`) and saves your instructions as the repository's playbook. From then on:

1. A GitHub notification arrives for that repository.
2. GitHub Wake records a job and, when the agent is idle, sends it a short wake-up message.
3. The agent claims the job (`take`), reads it (`detail`) and follows the playbook.
4. If it needs you, it asks (`ask`); the question shows at the top of the panel and Orca shows a desktop notification. An open question holds back only its own job: the agent still wakes for other work and for new comments on the same thread, and must read those before it continues.
5. It reports the result (`finish`), and GitHub Wake marks the notification as read once every job on the thread is finished.

Your own comments do not wake the agent. Other actions you take yourself, such as adding a label, can.

## The panel

- **Subscriptions**: subscribed repositories. Select one to see its jobs, filters and playbook. **Edit** changes the playbook, **History** shows the last 20 versions.
- **Pending**: repositories with waiting work but no subscriber.
- **Events**: the latest 50 events. **Show scans** includes routine scans, **Only errors** shows failures.
- The question count at the top opens open questions; you can hand them to another live session.
- **Settings**: language (English or Turkish), GitHub closure (mark as read or done), wake limit per agent per hour, suggestions about GitHub Wake (ask first, open without asking or off), hidden repositories.
- The ⏸ button at the top right (**Pause delivery**) returns to observation.

When the focused workspace is a known GitHub repository, the lists show **This project** by default; choose **Show all repositories** for everything. Scanning and delivery always cover all repositories.

## Data and removal

| System | Data folder |
| --- | --- |
| Linux | `~/.local/share/github-wake` (or `$XDG_DATA_HOME/github-wake`) |
| macOS | `~/Library/Application Support/github-wake` |
| Windows | `%LOCALAPPDATA%\github-wake` |

The folder holds `github-wake.sqlite` (queue, subscriptions, playbooks and history) and stays when you remove the plugin. To back up, pause delivery, disable the plugin and copy the folder.

To remove: `orca plugin disable atahan150.github-wake`, then `orca plugin uninstall atahan150.github-wake`. Removing the plugin does not undo notifications it already marked as read.

## Known limits

- The agent server uses port 38470 on `127.0.0.1`. If another program holds it, the panel shows a connection warning and delivery pauses without losing jobs. Build your own package with another port (see below).
- Issue and pull request notifications are supported in full. Other notification types get a summary.
- When an agent opened a job and then released it or let it expire, the job goes to review. The panel shows it but cannot requeue it yet.

## Development

Requires Node.js 24 and Linux; the gate and Orca test scripts call the Orca CLI as `orca-ide`.

```sh
npm run kapi    # validation, tests, Orca tests and privacy scan
npm run paket   # build an installable package in dist/github-wake
orca-ide plugin install dist/github-wake
```

The builder picks a free local port the first time and saves it in `mcp-port` in the data folder; later builds reuse it. `--new-port` picks another free port, `--port <n>` a specific one, `--out <dir>` another output folder; pass them after `--`, for example `npm run paket -- --port 38471`. Set an absolute `GITHUB_WAKE_DATA_DIR` in both the build and the Orca environment to use another data folder. Start new agent sessions after changing the port.

Logs: `orca plugin logs atahan150.github-wake` (or `local.github-wake` for a package you built yourself) prints one JSON event per line. Events never include playbook text, notification titles, questions, answers or finish notes.

## License

[MIT](LICENSE)
