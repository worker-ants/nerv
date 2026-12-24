This chapter shows how to connect Claude Code or Codex to NERV. Once connected, an agent can read your specs and claim tasks. What the agent is doing appears on the sessions screen.

There are **five steps**. If something goes wrong along the way, see the last section for common causes. For how the pieces work together and why, see [Agents](/help/agents).

## Before you start {#before}

You need three values, and **all three are already on this screen.** They are shown on the "Values on this server" card just above, and every command and file below is already filled in with them. Copy them as they are.

| What                    | Where it comes from                       | Value on this server |
| ----------------------- | ----------------------------------------- | -------------------- |
| The NERV server address | `NERV_API_URL`, set by your administrator | `{{server}}`         |
| The project slug        | The project you are viewing (left column) | `{{project}}`        |
| Your role               | Settings → Members and roles              | `{{role}}`           |

**This may differ from the address in your browser's address bar.** If the web app and the API run on different hosts, the address bar shows `app.…`, but agents connect to `api.…`. The value in the table above is the address agents connect to.

Your role matters because **a token's scopes can never be broader than your role.** With the `viewer` role, you cannot issue a token that can claim tasks.

## 1. Issue a token {#token}

Go to **Settings → Agent tokens → Issue a new token.** Give the token a name that tells you which machine uses it (for example, `mac-02/claude-code`).

- The token value is shown **only once, right after it is issued**. After you close the dialog you cannot see it again, and you would have to issue a new token.
- **A token is bound to one project.** In the first field of the form, you **choose that project** (it defaults to the project you are viewing). The token works only in that project, so if you work in several projects, issue a separate token for each. The project you choose also **determines which scope checkboxes are locked**, because your role can differ from project to project. If you don't belong to any project, the issue button is disabled and the reason is shown on screen.
- **You can set an expiry**: 30 days, 90 days, 1 year, or never. The default is never. An expired token is rejected from that moment on, just like a revoked one. The list shows the expiry date.
- After you issue a token, a card appears with **the token's details** (project, scopes, expiry) and **three connection steps** in order: ① the token (with a copy button), ② two lines that install the plugin (run them in Claude Code), and ③ one `nerv-init` line to run in your working repository. Line ③ looks up `nerv-init` in the install cache, so you can paste it as is. It creates the files from steps 2 and 3 in one go. **That line leaves the token in your shell history.** To avoid this, remove `--token` and its value. You are then prompted for the token, and your input is hidden. The **first time the token is used**, the card changes to **"Connected · machine name"**.
- The **first column** of your token list is the project. Revoked and expired tokens are collapsed; click [Show revoked and expired] to show them. **Organization admins** (people whose organization-wide role is admin) can see who has which token in which project on the **[Organization tokens]** screen, under Organization in Settings. **Only organization admins can use [Revoke] on that screen to cut off someone else's token.** A project admin can revoke only their own tokens. Revoking cannot be undone, so you are asked to confirm.
- Scopes start with the **[Recommended]** preset. It includes the scopes an agent needs for the six skills (next · spec · impl · question · review · mirror): `spec:read` · `spec:draft` · `task:claim` · `task:update` · `review:submit` · `agent-session:launch`. Any of these that your role lacks is left out when the token is issued (a locked scope is never added without your knowledge). `spec:approve`, used by the seventh skill `/nerv:approve`, is not in the recommended set: admins and planners who want to approve drafts from a session turn it on themselves. The same goes for `approval:decide` and `question:answer`, used by the eighth skill `/nerv:inbox`, and `spec:meta`, used by `/nerv:spec title`: turn them on when you need them. To grant a different set, switch to **[Custom]** and check or uncheck the boxes. Under each scope's name, **one line describes what it allows**.
- **Do not remove `agent-session:launch`.** `nerv_bootstrap` requires this scope, so without it you cannot even start steps 4 and 5 below. This is the most common mistake when trimming scopes with [Custom].
- **A token's scopes never exceed your role.** Scopes your role does not have appear **dimmed and locked**. For example, `review:resolve` belongs only to the admin, planner, and qa roles, so it is locked for a `developer`. Locked scopes stay in the list so you can see on screen why you cannot grant them.
- When your role changes, **tokens you have already issued follow it immediately.** A scope your role loses stops working in the token right away. However, a scope that was left out at issue time because your role lacked it is not added later, even if your role gains it. To get that scope, turn it on with [Edit] in the token list.
- **You can change the name and scopes of a token you issued.** Click **[Edit]** in the list and a name field and the scope list open under that row. The scopes lock by the same rules as the issue form, based on **your role in that token's project**. A scope the token already has can be removed even if your role lacks it. New scopes apply from the token's **next call**, so the token value and your settings files stay as they are. The project and expiry cannot change; to change them, issue a new token. **Only the person who issued a token** can edit it. Organization admins can only revoke other people's tokens. A revoked or expired token cannot be edited.
- Only admins and planners can select `spec:approve` and `approval:decide`, and every role except viewer can select `question:answer`. Even with these scopes, the tools that approve, decide, or answer ask a person every time before they run (see [Agents](/help/agents#skills)).

## 2. Environment variables {#env}

**This step shows how to write the settings files by hand.** If you install the plugin first (3-A), the single command at the end of 3-A creates this step's files and the next step's `.mcp.json` **for you**. It never overwrites a value that is already set. Follow this step if you want to know which files are created, or if you prefer to write them yourself.

**These values depend on the project, not the machine.** If you export them in your shell profile, the machine can only work with one project. Every time you switch projects, you have to edit the profile and restart your sessions. Keep the values **inside the working repository** instead.

### Default — the repository's `.claude/settings.local.json` {#env-settings-local}

```jsonc
{
  "env": {
    "NERV_SERVER": "{{server}}",
    "NERV_PROJECT": "{{project}}",
    "NERV_TOKEN": "<the token from step 1>",
  },
}
```

This file is **git-ignored by default**, so the token is not committed. Each repository can have its own values, and you don't have to touch your shell profile.

### `.nerv/env` — for Codex {#env-nerv-env}

**If you only use Claude Code, the file above is all you need.** Don't keep the values in two places. If the two copies differ, which value applies depends on the situation.

`.nerv/env` is a fallback for environments other than Claude Code (Codex). The plugin's scripts read it.

```bash
NERV_SERVER={{server}}
NERV_PROJECT={{project}}
NERV_TOKEN=<the token from step 1>
```

**Values that are already set are never overwritten.** Settings on a company-managed machine and values already in your shell always take precedence. Only variables whose names start with `NERV_` are read.

> **In Codex, only the hooks read this file.** If you install the NERV plugin in Codex, its hooks use the server address and project from this file (see 3-B). The values in this file don't apply to MCP authentication, because Codex's MCP authentication accepts only the _name_ of an environment variable. So keep the token in a shell environment variable. Codex's turn-complete notifications (notify) are sent by the same forwarder, which also reads this file (see 3-B).

### If you use only one project on this machine {#env-single-project}

You can still use your shell profile. However, if `.claude/settings.local.json` sets the same variable, that value is used. `.nerv/env` never overwrites a value that is already set, so a value from your shell profile takes precedence over `.nerv/env`.

```bash
export NERV_TOKEN="<the token from step 1>"
export NERV_PROJECT="{{project}}"
```

**A shell profile only supplies values.** Hooks send to the server only from repositories set up for NERV, so still run the command at the end of 3-A (from plugin 0.3.33).

`NERV_HOSTNAME` is the value the sessions screen shows as "whose machine this is". **We recommend setting it.** Some hooks send events directly to the server and include this value as is. If it is empty, sessions appear in the list with no machine name. Once you run agents on two or more machines, you can no longer tell which session belongs to which machine.

```bash
export NERV_HOSTNAME="$(hostname -s)"
```

The value is **for display only**. The sender can put anything in a header, so it is never used for permission checks.

**Do not commit the token.** Also add `.nerv/` to your working repository's `.gitignore`. The environment file, the plugin's cache, and the offline queue are all stored there. The offline queue is sent automatically when the server is back ([When the server is unreachable](/help/agents#offline)).

## 3-A. Install the plugin in Claude Code {#claude-code}

Run these two lines inside Claude Code. **They install the plugin that this server distributes.**

```text
/plugin marketplace add {{server}}/plugin/marketplace.json
/plugin install nerv@nerv
```

Then **restart** Claude Code. `/plugin` should list `nerv` v{{version}} as active.

Installing from this server means **the version always matches this server**. The server builds the catalog itself, so you always get the build this server expects. On a network without outbound access, it is also the only option.

> **If installing from this address fails, install from GitHub instead.** Change only the first line to `add worker-ants/nerv`. The install command stays the same, and **you get the same files** (both are sources for the same marketplace, so don't register both at once).
>
> Installing from the server requires all three of **HTTPS, a public address, and a trusted CA**. If the install is rejected with `Archive URLs must use https://…`, the problem is one of the first two (the card above already shows a warning for these). If it fails with a certificate error, the problem is the third. **The browser cannot detect a problem with a certificate issued by an internal CA, so it does not appear on the card.**

If your company uses an internal git marketplace, enter that git URL instead and install `nerv@nerv-internal`.

**Three tools must already be installed.** The hook forwarder uses `curl`, the statusline and outbox use `jq`, and the spec mirror (`/nerv:mirror`) uses node 18 or later. If `curl` or `jq` is missing, you get no error; the features that need it **silently do nothing.** If node is missing, the mirror script tells you so.

> To get a new version, run `/plugin marketplace update`. You get a new copy only when an administrator bumps the plugin version. If the version is unchanged, you keep using the copy you already have.

Four things are installed.

| What            | What it does                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| Eight skills    | `/nerv:next` `/nerv:spec` `/nerv:impl` `/nerv:question` `/nerv:review` `/nerv:mirror` `/nerv:approve` `/nerv:inbox` |
| Hooks           | Send what the agent does to the sessions screen                                                                     |
| statusline      | Shows your current claim, time left on the lease, and declared-scope overlaps on the prompt line                    |
| Three subagents | `nerv-spec-writer` only drafts specs; `nerv-code-reviewer` and `nerv-consistency-checker` only submit reviews       |

**The `nerv_*` tools are not among these four.** To use them, your repository needs a `.mcp.json`. The server address and token differ per project, so the plugin does not include this file.

**Instead, the plugin includes a command that creates it.** Run it once in your working repository to set up four things at once: `.mcp.json`, the environment variables in `.claude/settings.local.json`, `.nerv/` in `.gitignore`, and the NERV section of `AGENTS.md`. **The address and project are already filled in with this server's values**, so the token is the only thing left to enter. Your input is hidden when you type it.

```bash
cd <your repository>
"$(ls -d "$HOME"/.claude/plugins/cache/*/nerv/*/bin/nerv-init | sort -V | tail -1)" \
  --server {{server}} --project {{project}}
```

**It never overwrites a value that is already set.** If a token is already in the file, the command keeps it and tells you so. To change it, edit that file yourself. If `.mcp.json` exists but has no `nerv` entry, the command leaves the file untouched and **prints the entry to add.**

**This server writes `AGENTS.md`.** The command downloads a body from the server with this project's server address and its list of convention specs (specs of the convention and vision types). If the file doesn't exist, it creates it from that body. If it does, it replaces only what lies between `<!-- nerv:begin -->` and `<!-- nerv:end -->` and leaves everything else as it is. If an `AGENTS.md` you wrote yourself has neither line, the command leaves the file alone and prints the two lines. Put them where the NERV section should go and run the command again. Without a token, or if the server can't be reached, no `AGENTS.md` is written. When a new version of a convention spec is approved, you're told at session start that `AGENTS.md` is out of date. Running the command again replaces only that section.

In a repository where setup is incomplete, you see what is missing when a session starts. **This is only a notice; no files are created.** Starting the setup is up to you. In a repository with no sign of NERV, nothing is shown.

**Hooks send only from repositories set up for NERV** (from plugin 0.3.33). There is one plugin per machine, so its hooks run in every repository. They send to the server only when the repository has the settings the command above creates: a `nerv` server in `.mcp.json`, `NERV_` values in `.claude/settings.local.json`, or a `.nerv/env` file. Working in a subfolder is fine, because the hooks look for the settings at the top of the repository. In a repository where you only have a token in your shell and never ran the command, the hooks send nothing, so no activity or branch is recorded on the sessions screen. You're told about this when a session starts there. If you run `nerv-init --check` yourself in a terminal, its first line tells you whether hooks send from this repository.

After the files are created, **restart Claude Code**. A newly created `.mcp.json` is read on restart.

To write it by hand, use the content below (together with the environment variables from step 2).

```json
{
  "mcpServers": {
    "nerv": {
      "type": "http",
      "url": "${NERV_SERVER:-{{server}}}/mcp",
      "headers": {
        "Authorization": "Bearer ${NERV_TOKEN}",
        "X-NERV-Project": "${NERV_PROJECT}"
      }
    }
  }
}
```

`/mcp` should show `nerv` as connected.

**On a company-managed machine, skip this step.** The managed settings have already registered the marketplace and enabled the plugin, and `NERV_SERVER` and `NERV_PROJECT` come from them too. You only need steps 1, 2, 4, and 5. If the managed settings put `NERV_MANAGED=1` in `env`, hooks also send from repositories where the command above was never run. Without it, they send only from repositories that are set up.

### Korean writing-style plugin (optional) {#ko-style}

The same marketplace also has **`ko-style`, a Korean writing-style plugin**. It finds translationese, metaphors that give objects human actions, double passives, and mixed speech levels in the Korean your agent writes, and asks the agent to fix them. It works without a connection to the NERV server.

```text
/plugin install ko-style@nerv
```

Once installed, it works like this.

| When                             | What it does                                                        |
| -------------------------------- | ------------------------------------------------------------------- |
| A session starts                 | Gives the agent a summary of the rules                              |
| Before a commit or PR is created | Checks the message and turns it back once if something needs fixing |
| Right after a document is saved  | Checks only the newly written lines and asks for fixes              |
| After a reply                    | Shows a one-line notice if something needs fixing                   |

If a flagged phrase has to stay as it is, such as a quotation or a proper noun, the agent runs the same message again. The second attempt goes through. In a document, add `<!-- ko-style-ignore: reason -->` at the end of a line that has to stay as it is, and the check skips that line. Without a reason, the line is still checked.

Put your team's terms and the speech level for each kind of text in `.ko-style.json` at the repository root. Run `/ko-style:init` and the agent looks through the repository and creates this file for you. To check what you just wrote, run `/ko-style:check`. To turn it off in one repository, add `"enabled": false` to that repository's `.ko-style.json`.

**The checks need node.** Without node, the agent still gets the rule summary, but the checks are skipped.

**It works in Codex too.** Add the marketplace from GitHub and install the plugin.

```bash
codex plugin marketplace add worker-ants/nerv
codex plugin add ko-style@nerv
```

Codex runs only the hooks a person has reviewed. After installing, open `/hooks` in Codex and trust the six `ko-style` hooks. Until you do, only the rule guide (the skills) is used. In `codex exec`, the one-line notice after a reply does not appear. The agent is still told about the flagged phrases with your next request.

## 3-B. Connect Codex {#codex}

You connect with **a single onboarding command.** Run it in your working repository and it sets up everything Codex reads at once: `.codex/config.toml` (the MCP connection), `.nerv/env` (the server address and project), `.nerv/` in `.gitignore`, and the NERV section of `AGENTS.md`. The command ships with the NERV plugin, so install the plugin in Codex first (plugin 0.3.32 or later). With the plugin installed, its hooks also send the session's activity to NERV, just as in Claude Code.

```bash
codex plugin marketplace add worker-ants/nerv
codex plugin add nerv@nerv
```

Then run the command below in your working repository. **The address and project are already filled in with this server's values.** The token is used only to download `AGENTS.md` from the server and is never written to a file.

```bash
cd <your repository>
"$(ls -d "${CODEX_HOME:-$HOME/.codex}"/plugins/cache/*/nerv/*/bin/nerv-init | sort -V | tail -1)" \
  --codex --server {{server}} --project {{project}}
```

**It never overwrites a value that is already set.** If `.codex/config.toml` exists but has no `nerv` server, the command leaves the file untouched and **prints the table to add.** `.nerv/env` only gets its empty fields filled in. `AGENTS.md` follows the same rule as in 3-A: only its NERV section is replaced. Run it with `--codex --check` and it writes nothing and only reports what's missing.

**Keep the token in the `NERV_TOKEN` shell environment variable.** Codex's MCP connection reads the token only from the environment variable named in `bearer_token_env_var`. A token written in `config.toml`, `.claude/settings.local.json`, or `.nerv/env` isn't used for MCP authentication (see step 2). If your shell has no token, the command tells you.

After running the command, restart Codex in this repository. The repository's `.codex/config.toml` is read **only in trusted projects**, so approve it once the first time you open it. Codex runs only the hooks a person has confirmed. Open `/hooks` in Codex and mark the eight NERV hooks as trusted.

To create the file yourself, put the following in `.codex/config.toml`. The plugin package's `codex/config.toml` is a template with the same content. Keep the approval settings above `[mcp_servers.nerv]`. Placed below it, they belong to that table and Codex ignores them.

```toml
# The human approval lane — A3 tools never run unapproved
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[mcp_servers.nerv]
url = "{{server}}/mcp"
bearer_token_env_var = "NERV_TOKEN"
http_headers = { "X-NERV-Project" = "{{project}}" }
startup_timeout_sec = 20
```

Claude Code does not read `AGENTS.md` automatically yet. If you use both agents in the same repository, add this line to `CLAUDE.md`.

```markdown
@AGENTS.md
```

**What works in Codex, and what does not:**

- **All the tools work.** A Codex session can run `bootstrap → next → claim → heartbeat → release` from start to finish using tools alone, because every core capability is available as a tool.
- Skill files (`SKILL.md`) are reused as is. The format is open, so Codex uses the very same files.
- **Hook telemetry needs the plugin.** Without the plugin, Codex sessions show less detail on the sessions screen. You see the milestones the agent posts itself, not every action.
- A repository's `.codex/config.toml` is read only in **trusted projects**. You approve it once, the first time you open the project.
- `/nerv:approve`, `/nerv:inbox`, and `/nerv:spec title` are not used in Codex, because Codex cannot guarantee a prompt on every tool call. Approve, decide, answer, and rename on the web instead.

**Once the plugin is installed and its hooks are trusted,** session start, tool use, the end of each turn, and session end are recorded in NERV. The session card appears before `nerv_bootstrap` is called, and it is labeled `codex`. Tool calls join the same session. If the agent tries to end a turn while still holding a claim, it is told to record the status and release the claim first. The hooks read the server address and project from `.nerv/env`. Keep the token in a shell environment variable. In a repository where the MCP connection is not set up yet, the session start tells you what is missing and which onboarding command to run.

**Turn-complete notifications (notify).** If you installed the plugin, add the line below at the top of your user config (`~/.codex/config.toml`), before any table name (`[…]`). Each time the agent finishes a turn, its last reply is recorded on the sessions screen. A Codex session connected without the plugin can be recorded the same way, but then you need to keep the plugin's `bin/` somewhere and point the line at it. If you put this line in the repository's `.codex/config.toml`, Codex ignores it. When your user config doesn't have this line, the onboarding command prints it. It doesn't write the line itself, since the user config lives outside the repository.

```toml
notify = ["sh", "-c", 'for f in "${CODEX_HOME:-$HOME/.codex}"/plugins/cache/*/nerv/*/bin/nerv-hook-forward; do [ -x "$f" ] && exec "$f" --event notify "$1"; done; exit 0', "nerv-notify"]
```

**Only turns in repositories set up for NERV are sent.** Because the line lives in your user config, Codex runs it in every repository. The forwarder sends to the server only when the turn's working folder (or the top of the git repository it belongs to) has NERV settings: a `.nerv/env` file, or a `nerv` server in the repository's `.codex/config.toml` or `.mcp.json`. It also sends when the managed settings have `NERV_MANAGED=1`. Nothing is sent without a token. So replies from repositories that don't use NERV never reach the server. Hooks follow the same rule (3-A).

## 4. Check the connection {#verify}

- **Claude Code**: Start Claude Code in the project repository and type `/mcp`. The `nerv` server should be connected, with the `nerv_*` tools listed.
- **Codex**: Start a session and call `nerv_bootstrap`. The response includes a `session_id` and the gate policy.

Either way, the connection is only complete when **your session card appears on the sessions screen** in the web app.

In Claude Code, the session card appears **before** `nerv_bootstrap` is called, because the session-start hook registers the session directly. So if you see the tools but no card, check **the hook**: the token may be empty, `curl` may be missing, or the hook could not connect to the server. Hooks also send nothing if this repository is not set up for NERV (3-A). The forwarder fails without reporting an error, so nothing is shown.

## 5. Your first task {#first-task}

```text
/nerv:next
```

The skill calls `nerv_bootstrap` first, recommends the next task, and walks you through claiming it. In Codex, you call the same tools in the same order yourself. That order is described in the NERV section of `AGENTS.md`.

## When it does not work {#troubleshooting}

| Symptom                                                        | Usual cause                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nerv` missing from `/mcp`                                     | You did not restart after installing, or the repository has no `.mcp.json`. Run the command in 3-A once                                                                                                                                                                                                                |
| Cannot connect to the server                                   | A typo in `url`, or you are outside the internal network. Compare it with the address on the card at the top of this chapter                                                                                                                                                                                           |
| `NERV_UNAUTHENTICATED`                                         | `NERV_TOKEN` is empty or was revoked. Issue a new one under Settings → Agent tokens                                                                                                                                                                                                                                    |
| `NERV_FORBIDDEN`, missing scope                                | The token lacks a required scope, or your current role cannot do that                                                                                                                                                                                                                                                  |
| `/nerv:approve` fails with a missing scope                     | The token does not have `spec:approve`, which is not in the recommended set. In Settings → Agent tokens, click [Edit] on that token and turn it on (only admins and planners can select it). The token value and your settings files stay as they are. Until then, click [Approve now] on the document page on the web |
| `/nerv:inbox` or `/nerv:spec title` fails with a missing scope | Deciding cards needs `approval:decide`, answering questions needs `question:answer`, and renaming needs `spec:meta`. None is in the recommended set. In Settings → Agent tokens, click [Edit] on that token and turn on the one you need. Scopes your role lacks are locked                                            |
| Tools work but the project is not visible                      | **That token was issued in a different project.** A token's project is set when it is issued, and no header can change it. Issue a new token in the project you want                                                                                                                                                   |
| `project_mismatch`                                             | `X-NERV-Project` and the token's project differ. The error message shows both values, so fix whichever is wrong                                                                                                                                                                                                        |
| No session card appears                                        | The hook could not connect to the server, or this repository is not set up for NERV (3-A: with only a token in your shell, hooks send nothing). Check `NERV_TOKEN`, `NERV_SERVER`, and `curl`. Hooks fail without showing an error                                                                                     |
| Requesting review just fails                                   | It is an A3 tool, so a person has to allow every call (see [Agents](/help/agents)). When the terminal asks whether to allow the tool, allow it. In a headless run there is no one to allow it, so the call is denied. Once the request is up, the decision is made in the [Inbox](/help/inbox)                         |
| `NERV_RATE_LIMIT`                                              | Too many requests. The limit is 300 requests per minute per token, and 120 requests per minute per session for hooks. Wait for the `retry_after_s` in the response. Don't try to get around the limit with parallel retries                                                                                            |
| The session goes `stale`                                       | Heartbeats stopped. After 30 minutes, the claim is reclaimed (see [Sessions](/help/sessions))                                                                                                                                                                                                                          |
