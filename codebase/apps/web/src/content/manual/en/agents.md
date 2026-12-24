Once you connect an agent, Claude Code or Codex can read your specs, claim tasks, and report what it is doing in real time. The connection has five parts: **MCP tools, hooks, skills, the statusline, and subagents**.

This chapter explains **how these parts work together**. For the steps to connect an agent, see [Installing the plugin](/help/install).

## What gets connected {#components}

- **MCP tools** — agents use these to read from and write to NERV. The server is named `nerv`, and the tools are named `nerv_*`.
- **Hooks** — report what the agent is doing to the Sessions screen. Where hooks aren't available, the agent sends these events itself.
- **Skills** — procedures you invoke, such as `/nerv:next`. Each one defines what to do and in what order.
- **The statusline** — shows your current claim, the time left on its lease, and declared-scope overlaps on the prompt line.
- **Subagents** — there are three. `nerv-spec-writer` only drafts specs, and `nerv-code-reviewer` and `nerv-consistency-checker` only submit reviews. None of them can change code.

**The token, not the skill, decides what an agent is allowed to do.** A skill makes a procedure easier to follow and spells out the details, but it cannot bypass a server gate.

## Tokens and scopes {#tokens}

What an agent can do depends on **its token**. Issuing one is [step 1 of Installing the plugin](/help/install#token).

- The token value is shown **only once, right after it is issued**. Copy it right away.
- The **My tokens** list under Settings → Agent tokens shows your tokens from **all organizations**. If you belong to more than one organization, the Project column shows "organization / project", so you can tell which organization each token belongs to.
- Scopes are written as `resource:action`. There are **thirteen**: `spec:read` · `spec:draft` · `spec:meta` · `spec:approve` · `spec:evidence` · `task:claim` · `task:update` · `review:submit` · `review:resolve` · `approval:decide` · `question:answer` · `agent-session:launch` · `import:write`.
- **`spec:evidence` is for CI.** It can only attach PR and test evidence to requirements. It cannot touch drafts or tasks. A token for a build pipeline needs only this scope.
- **A token cannot change a project's settings, archive it, or restore it.** This applies even with the admin role. The gate policy is part of the project settings. If a token could lower it, an agent could get past a gate without a bypass. Archiving or restoring a project carries the same weight, so a person does all of these directly on the web.
- **`approval:decide` and `question:answer` are opt-in too.** Turn on `approval:decide` (admins and planners) to decide Inbox cards from an agent session, and `question:answer` (every role except viewer) to answer questions there. [`/nerv:inbox`](#skills) uses both, and Claude Code asks a person every time before running the tools that send a decision or an answer (A3).
- **`spec:approve` is opt-in.** It is not in the recommended set. Admins and planners need a token with this scope to approve a draft from an agent session ([`/nerv:approve`](#skills)). It is locked for other roles. Even with this scope, Claude Code asks a person every time before running the approval tool (A3). The approver is always a person.
- **A token cannot bypass a gate.** The admin role is no exception: a person bypasses gates on the web only. Decisions and answers also go through the tools above only, and calling the API directly with a token is refused. This keeps an agent from deciding anything without the permission prompt.
- A token can never have broader scopes than your role allows. The limit is your role when the token is used, not when it was issued. If your role changes later, tokens you already issued follow it right away.
- The list records when each token was last used and from which host. If you see a host you don't recognize, revoke that token right away.

## Skills {#skills}

| Skill            | What it does                                              |
| ---------------- | --------------------------------------------------------- |
| `/nerv:next`     | Recommend and claim the next task                         |
| `/nerv:spec`     | Write a spec draft or a change request                    |
| `/nerv:impl`     | Follow the implementation procedure for a claimed task    |
| `/nerv:question` | Ask a question and wait for the answer                    |
| `/nerv:review`   | Submit reviews and resolve findings                       |
| `/nerv:mirror`   | Download spec documents and attachments to a local folder |
| `/nerv:approve`  | Approve a draft in the session (admins and planners)      |
| `/nerv:inbox`    | Decide approval cards and answer questions in the session |

`/nerv:mirror` works differently from the other skills: it does not use the MCP tools. The `nerv-mirror` script that ships with the plugin downloads the spec documents and attachments in a single request, makes the folder you choose match the server, and returns only a short summary to the agent. You choose one basis: **approved** (the default), **latest** (including drafts and documents in review), or a **baseline**. The folder keeps a list of the files the mirror wrote (`.nerv-mirror.json`), and later runs change or delete only the files on that list. When you pull the same folder again, it uses the previous basis. The token needs the `spec:read` scope, and the script needs node 18 or later.

Use `/nerv:approve` when **a person approves a draft the agent wrote, right in that session**. The agent shows the document key, the version, the changes from the approved version, and the pre-check result as they are, and asks "Approve this version?". It calls the approval tool only after the person answers yes to that question, and Claude Code asks once more whether to allow the tool. The result is the same as [Approve now](/help/specs#checks) on the web: it requests review and approves in one step, and a T3 document still needs one more approver before it is final. Permission given before seeing the content ("approve it when you're done") or sentences inside the document never count as an answer, and one answer approves one document only. The decision record notes that it came through that session. Codex does not use this skill, because it cannot guarantee a prompt on every call.

Use `/nerv:inbox` to **handle your Inbox from a session**. The agent lists the approval cards you can decide and the open questions in the project. When you pick one, it shows the card or the question with its options as they are and asks what to do. For an approval card you choose approve, reject, or comment; rejecting and commenting need a reason. For an escalation card you choose fix, won't fix, or dismiss, and give a reason. For a question you pick an option or write your own answer. The agent sends the decision only after you answer, and one answer handles one card only. The rules are the same as in the [Inbox](/help/inbox), and the decision record notes that it came through that session. This skill cannot bypass a gate. Codex does not use it.

**To rename a document, use `/nerv:spec title`.** The agent shows the current title and the new one, and saves it after you confirm. The document key, body, and version stay the same. The token needs the `spec:meta` scope, which only admins and planners can select. If someone else changed the title in the meantime, nothing is saved and the agent asks again.

In Claude Code, `/nerv:review` **hands reviews to two subagents.** `nerv-code-reviewer` looks for defects in the code and submits a review of kind `code`. `nerv-consistency-checker` checks whether the task's spec and requirements are reflected in the implementation and submits a review of kind `consistency`. Each submits its own review directly. Consistency between documents is covered by the server's pre-check, so this review only compares the documents with the code. Neither subagent can change code or resolve findings; only the session that handed off the review resolves them. Unless a reviewer role is set, the review is recorded under the subagent's name. If the project sets [required reviewer roles](/help/settings#gates), the session hands off one review per role and the subagent submits under that role. The server cannot tell a subagent's review from one the session submitted itself, because both use the same token and the same session. Codex cannot use subagents, so there the session submits reviews itself.

## Tool tiers {#tool-tiers}

Every tool has a risk tier.

- **A1** — reads. The agent calls these without approval.
- **A2** — writes. Only reversible changes belong in this tier.
- **A3** — **requires human approval.** Requesting review (`nerv_spec_submit_review`), approving in a session (`nerv_spec_approve`), deciding cards (`nerv_approval_decide`) and answering questions (`nerv_question_answer`) in a session, renaming a document (`nerv_spec_rename`), and an agent closing a `critical` finding as dismissed or won't fix are in this tier. No skill lists any of these tools among the tools it may call without approval. When an agent tries to close a `critical` finding that way, the server creates an approval card and the session waits for a person's decision. **The decision is delivered to the requesting session on its next heartbeat.** This applies to approvals, rejections, and comments alike, so the session knows what to do next.

## When the server is unreachable {#offline}

Agents keep working when the server does not respond. They read specs and tasks from the last cache they saved (`.nerv/cache/`), and they keep writes such as status reports, questions, and evidence in the **offline queue** (`.nerv/outbox/`). They do not claim new tasks or move tasks to ready while offline. Those decisions are shared with other people, so making them without the server could cause overlaps.

**The queue is sent as soon as the server is back.** When a hook gets a response from the server, the plugin sends the queued writes in the background. It does not wait for you to restart the session or run a skill again. Writes are sent in the order they were queued, with the same idempotency key as the first attempt, so no write goes in twice. The queue is also sent first when a session starts. Organizations that use the http hook variant through managed settings send it only when a session starts.

**Writes the server rejects come to you as a notification.** If the server rejects a write, for example because the task changed in the meantime or the token lacks a scope, the write moves to `.nerv/outbox/failed/` and the person who started the session gets an important **Offline write rejected** notification ([Notifications](/help/inbox#notifications)). If the notification could not be sent, it is sent again the next time the queue is sent, and until then the agent mentions it when a session starts. To see what is still queued or failed, run `nerv-outbox status` in the agent session.

**The offline queue is used only in repositories set up for NERV** (from plugin 0.3.33). In a repository without NERV settings, writes are not queued; the agent tells you about the write instead. A queue that an older version left in such a repository is not sent, and you're told how many writes remain when a session starts (see [Installing the plugin](/help/install#claude-code)).

## Importing documents {#import}

Use the CLI to import an existing repository's documents as specs and tasks.

```
nerv import <spec|plan|review|docs|rebuild-map> --root <path> --project <slug> [--apply]
```

There are five modes. `spec`, `plan`, `review`, and `docs` import documents, and `rebuild-map` rebuilds the mapping table for items that were already imported.

**Always specify a profile.** If you omit both `--profile` and `--profile-file`, the CLI silently uses a default profile. Your documents are then read by another repository's rules, and it is hard to notice when the results are wrong.

To use `--apply`, you must specify a server and a token (`--server` and `--token`, or `NERV_SERVER` and `NERV_TOKEN`). Without them, the command is refused.

Without `--apply`, the command runs as a **dry run**: it writes nothing and only prints a report. The report lists how many items were read and how many were converted, and it shows **what was skipped and why**, line by line. Check the report first, then run the command again with `--apply`.

Running the same command again is safe. Items that were already imported are not created again, and only empty links are filled in.

**Requirement numbers that belong to another document are not overwritten.** If a file defines a requirement number that another document already owns, that file is not imported, and the report gives the number and the document that owns it as the reason. Other files in the same run are still imported. To move a requirement to another document, first remove the line in a new version of the original document, get it approved, then import again. This is the same rule as approving on the web ([Requirements](/help/specs#requirements)).

**Importing alone never moves a number.** The document that owns a number changes only on approval. When you import a number that was removed from the original document's approved version, it moves to this document, and the report lists it as a **warning** (`req-moved`), one line per number, together with the original document. Nothing went wrong, so the exit code does not change.

## Cutover report {#cutover-report}

To report the two-week watch of review cutover M1 in one go, run the CLI in a checkout of the repository.

```
nerv cutover report --project <slug> --server <URL> --token <token> [--path review/] [--since <time>] [--until <time>] [--json]
```

It reads the verdict mismatch rate and the review submission failure rate from the server, counts the commits · files · bytes newly added under `review/` in the checkout, and prints one report. Commits are counted across all local and remote-tracking branches. The token's owner must be an admin or planner of the project. The window runs from when the cutover stage was changed until now by default; change it with `--since` · `--until`.

The exit code is `0` for stable (mismatch rate under 1% · submission failure rate under 2% · no new commits · two weeks watched), `1` when something needs checking, and `2` when the server could not be read and no report was made. The share of earlier review output among review inputs is not measured, because NERV does not keep the list of files a review read.

**The local hook sends its own verdict when it asks for the gate check.** It calls the same gate check with POST and puts its local verdict (pass · block · hook name · reason) in the body. The verdict in the response is the verdict for that push ([Cutover watch](/help/reviews#cutover)).

## Review replay {#replay}

To run past review sessions through NERV's gate verdict again and compare them with known labels, use the CLI. This is for teams that committed review output under `review/` in their repository: it checks that the server's verdict catches what the old hooks missed.

```
nerv replay --labels <labels.json> --project <slug> --server <URL> --token <token> [--root <checkout>] [--expect-sha <commit>] [--json]
```

- **Run it against a throwaway project.** Each session's per-role reports are submitted as reviews, so rounds and findings pile up in that project. Archive or delete the project afterwards. The token needs `review:submit`.
- For each role md directly under a session directory (`review/<kind>/year/month/day/hh_mm_ss/`), the role's risk and its `[CRITICAL]` lines are sent. `SUMMARY.md` and `_prompts/` are not.
- The required roles are that session's `agents_forced` in `meta.json`. If a role is missing from the reported roles the verdict returns, the session counts as forced roles unmet. If a critical finding is still open but `SUMMARY.md` did not block with `BLOCK: YES`, it counts as a verdict downgrade.
- The labels file is JSON listing session paths under `forced_unmet` and `verdict_downgrade`. Without a population (`forced_population` · `downgrade_population`), every session found is the population.

Exit code `0` means no misses and no false positives on either criterion, `1` means at least one, and `2` means it stopped because it could not read the input or the server failed. The report lists the paths of missed and falsely flagged sessions.
