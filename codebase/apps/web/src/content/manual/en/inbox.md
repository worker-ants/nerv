The inbox collects **only what is waiting on your decision**. If it also counted things that don't need your decision, people would soon ignore the badge, and a badge nobody looks at is as good as no badge.

## Kinds of card {#cards}

| Card               | What you decide                                                |
| ------------------ | -------------------------------------------------------------- |
| **Spec approval**  | Whether this version can become the reference version          |
| **Change request** | Whether the approved version may change this way               |
| **Plan approval**  | Whether this large piece of work can start now                 |
| **Question**       | Something an agent cannot decide on its own. Please answer it. |
| **Escalation**     | How to resolve a review finding an agent escalated to you      |

**Plan approval** is required only for large work. Work counts as large when **four or more** tasks come from the same spec version, or when that version's risk tier is **T3**. Claiming such a task is blocked immediately, and this card is created. Once you approve it, the next claim goes through. The point is to review the design once before any code is written, so the gate sits right before work starts.

A `critical` downgrade from a review also arrives here as a card (see [Reviews](/help/reviews)).

**Gate bypasses** are also recorded as cards. These cards do not ask anything, though. They record **something that already happened**, so they skip the Pending tab and go straight to the Decided tab **of the person who requested the bypass**. A waiver goes through without anyone's confirmation, so the person who requested it is also the person who decided it.

### What a card shows {#card-contents}

An approval card shows two more lines below its header.

- **Request line** — shows who made the request. If an agent session raised it, the machine and agent kind appear too. If that session is **stopped until you decide**, the line shows **"A session is waiting on this"**.
- **Target line** — shows what you are deciding. For a spec, it shows **which version** it is, the risk tier (T0–T3) and the author's **change summary**. Click **[View changes ▸]** to open the difference from the previous version. A first version has no earlier version to compare against, so it has no such link. Click **[Show content]** to expand that version's content inside the card, rendered as on the spec screen (headings, lists, tables and diagrams). For a plan approval, the line shows **which task** the plan is for; for a `critical` downgrade, **which finding** is being downgraded. In both cases, the key in the header links to that task or finding.

**A change request card** is how a spec approval card looks when the draft is a change request. A new draft on top of an approved version becomes a change request ([Change requests in Specs](/help/specs#change-requests)), and the approval card of that draft is the change request card. The same approval never shows as two cards. Its type label is **Change request**, and below the header it shows:

- the change request key (opens the change request screen), the versions such as `v3 → v4`, and the number of added, changed and removed requirements
- the first five changed requirements (number and statement)
- the impact: how many derived tasks, active claims and referencing documents
- the follow-up on approval: "On approval, by default: create N derived tasks and M re-verification tasks" if nobody has chosen yet, or "On approval, as chosen: create N tasks and archive M" if someone has, with **[View the full delta]**

**[Approve]** on the card does what was chosen. **If nobody has chosen, it applies the defaults**: it creates the derived and re-verification tasks and archives nothing, the same as the default checks on the change request screen. A created task can be archived later, but archiving erases someone's plan. If there are archive suggestions, the card also says "Choose the N archive suggestions on the change request page". To do something else, choose on the change request screen and approve there. If you approve there with nothing checked, that is recorded as choosing to do nothing, and a later approval from the card (such as the second approver of a T3) creates no tasks either.

**After you approve, the notice says what was done.** When the approval finalizes a change request, the decision notice ends with "The change request created N tasks." If tasks were archived it adds that count, and if nothing was chosen it adds that the defaults were applied. A bulk approval adds up the counts of its items. You can see the created tasks on the change request page.

### Which organization and project it belongs to {#card-scope}

The inbox collects requests from **every organization and project you belong to**, so each card shows the **name of its project** on the right. If you belong to more than one organization, the organization name comes first, as in "organization / project". Items outside the current organization (shown at the top of the left column) appear in an **accent color**, so you do not mistake another organization's approval for one in the current organization. Items with no project are marked **Whole organization**. The **Today** list on Home and notifications are labeled the same way.

**Use the organizations and projects column to see one project's requests.** The first row in the column on the left of the inbox, **All organizations**, is the default. Below it are the projects you belong to, grouped by organization, and each row shows **how many requests you can decide** in that project. Projects with nothing to decide stay in the list. Click a project to narrow the list to that project. The organization and project you pick are kept in the address (`?org=` · `?project=`) and stay when you switch between the **[Pending · Decided]** tabs. When the list is narrowed, `⇧X` selects only that project's cards. The **Inbox** badge in the left column still counts all organizations.

## Question cards {#questions}

When an agent runs into something it must not decide on its own, it **stops** and asks a question. Question cards show three more things.

- **Options** — the agent sends 2–4 answers it can act on as they are. Pressing a button sends **exactly that value**, which is more precise than rewriting it as a sentence. If you want to add anything, write it in the answer box as well.
- **Source** — the spec, task or finding the question came from, shown as a key. Click the key to open the original, so you do not have to judge from the summary alone.
- **Reason** — why a human is being asked (product decision · spec gap · infrastructure · E2E failed 3× · sensitive change). Use it to decide what to look at first.

When you answer, the session **resumes immediately.**

**Not every question stops an agent.** There are two urgency levels, `blocking` and `normal`. The session stops only for `blocking`; with `normal`, it keeps working while it waits for your answer. A `blocking` question has a **Blocking** mark in its header (the same mark as in the Today list on Home). **When an agent raises a review request or a `critical` downgrade, its session pauses the same way.** A `critical` downgrade card is created only when an agent asks for one. Once you decide, that session receives the result on its next heartbeat.

## Deciding {#deciding}

**The default queue is admins and planners.** If a card names a **discipline**, that discipline can decide it too. This applies to the second approver on a T3 document (designer for `design`, qa for `feature`, developer for `convention` and `adr`). **Anyone who can read a question can answer it.**

**The inbox only shows what is waiting on you.** Cards used to be visible to every member, so people without the right to decide mistook them for their own work. Now an approval card is visible only to its assignee, that discipline and the default queue. Admins, including organization-wide admins, see every approval card, even one assigned to someone else or to a discipline.

**The most sensitive documents need two approvers.** A top-tier (T3) document is approved only when **two different people** approve it, and the second approver comes from the discipline that owns that document type. The card shows how many of the required approvals are in, such as `1/2`. After the first approval, **the document is still in review**, and approving tells you it is not final yet. One person cannot fill both seats.

**Spec cards show why they got their tier.** Below the tier next to the version (T2, T3), one more line appears. It shows the total across the four axes (side effects · sensitivity · reversibility · blast radius, 0–2 points each), the score on each axis, and any signal that raised the tier by one step. For a new document, for example, it reads "Risk score 3 (side effects 2 · sensitivity 1 · reversibility 0 · blast radius 0) · the document's first approved version → tier +1". This shows why a document that would have passed without a human on its score alone came to you. If an agent hit the same failure three times and handed the document to a person, the line includes "the same failure reported three times" with a link to that report, so you can check what broke before you decide. Even with two signals, the tier goes up only one step. If the body shrank sharply against the previous version, the line reads "the body shrank sharply against the previous version → tier +1 · at least T2": even a deletion confirmed as intended comes to a person at T2 or above. NERV computes this line itself, independently of anything the agent wrote. Requests made before this line was added show only the tier.

**Spec cards also show the size against the previous version.** Below the tier rationale, a line such as `Against the previous version v3 · size 34.8KB → 0.5KB · headings 27 → 1` appears; for a document that had requirements, it also shows how many remain. The values were measured when review was requested. If the body shrank sharply, a sentence below says whether the author confirmed it as an intended deletion. Use [View changes] to see what was dropped before you approve. Requests made before this line was added do not show it.

An approval card has three buttons: **Approve, Reject and Comment**. **A rejection requires a reason.** Without one, the requester cannot tell what to redo. A comment does not require a reason, but for the same reason it is better to give one.

**Question cards are different.** They have a single [Send answer] button, and `a` and `r` do nothing on them.

**A decision is sent five seconds after you press it.** When you approve, reject, comment or answer a question (including by picking an option), nothing is sent right away. Instead, the card shows what it is about to send and an **[Undo]** button. Click [Undo] or `z` within those five seconds, while the bar below shrinks, and nothing is sent; the original buttons come back. This is the only way to cancel a decision. **Once sent, a decision cannot be undone** (an approval has already changed the document's status, and the notifications have already gone out). While you wait, the comment box is read-only. What is sent is the text as it was when you pressed the button. If you move to another screen in the meantime, the decision is sent right away. If you try to close or reload the window, the browser asks you to confirm first. Bulk decisions skip the five-second wait, because you already confirmed them once in the confirmation list.

**After a decision is sent, correct it with a new decision.** There is no way to withdraw a sent decision. The moment a decision is sent, the document's status changes, and the decision is passed on to the agent. Withdrawing it would not undo what already happened. Instead, each card on the **Decided** tab has a one-line note on how to correct it, with a link to its subject.

- **An approved spec** — leave a comment on the document, or, if it is already approved, create a new draft and get it approved again. An approved body never changes.
- **A rejected or commented spec** — the document went back to draft. When its author revises and resubmits it, the two-person approval count starts again from zero.
- **An approved plan** — once a plan passes, the gate does not apply again. To stop the work, stop that task's session or release the claim.
- **An approved critical downgrade** — a resolution can't be changed. If it needs another look, file a new finding.
- **A waiver you recorded** — click **[End waiver]** on its line in the review center's gate coverage or on the task page, and give a reason. From the next check on the waiver no longer counts; passes that already happened stay as they are ([Gate coverage](/help/reviews#gate-coverage)).
- **An answer you sent** — the agent receives it right away. If your answer was wrong, click **[Open session]** on the delivery notice and send that session a corrected instruction.

**You usually cannot approve your own work.** Work counts as yours in any of three cases: you **requested** it, you **wrote** the draft, or **your session** wrote the draft. It stays yours even if someone else submits it for you. The rule exists to stop **people from approving their own work**. If only the requester were checked, anyone could get around the rule by asking someone else to submit. There are two exceptions:

- **admins and planners** — a person signing off on their own judgment is a different case from what this rule prevents. Organization-level admins count too. Planners joined this exception on 2026-10-11, because approving a draft their own session wrote, right there, is how planners mainly work. So the rule applies in practice to role slots (designer, qa, developer). Documents needing two approvals (T3) still need two different people, whatever the exception.
- **When nobody else can approve that card** — without this exception, **no approval could ever finish** in a one-person project. What counts is not the number of members but the number of **people who can decide**.

Both exceptions are recorded in the audit log, including which of the three cases made the work yours. The server decides whether the approve button is available and sends that with the card data, so the screen does not check it again. **When the button is locked, the card shows why.**

**These cards are collapsed at the end of the list.** Cards you cannot approve are grouped at the end of the pending list under **N waiting on someone else**. They include role-slot cards you requested or wrote, and T3 documents you already approved where only the second approval remains. The inbox badge, the Home greeting and the count at the top of the screen leave them out, so the count reaches 0 once you have handled everything you can. Expand the group to see why each card is locked. To withdraw a request, reject it there. While the group is collapsed, `j`/`k` skip those cards. The Today list on Home leaves them out too and shows only their count below the list. When a notification or link points to one of these cards, the group expands automatically.

**The requester can still reject and comment.** Only approval is blocked. Also, **leaving a comment returns the document to draft**, so it can be revised and resubmitted.

## Deciding several at once {#bulk}

Use the **checkbox** on the left of a pending card to select several cards and approve or reject them at once. Question cards and decided cards have no checkbox. A question needs an answer rather than an approval, and a decided card is already a record.

The Pending tab always shows the **selection bar** above the list. Before you select anything, it shows only counts, as in `12 cards you can select · 9 can be approved in bulk`, and **[Approve selected]** and **[Reject selected]** are disabled (hover over them to see that you need to select cards first). You can also click around a card's checkbox, not only the box itself. **[Select only approvable]** selects only the visible cards that can be approved in bulk.

**What you select and what actually gets approved can differ.** That is why the selection bar shows two numbers, as in `3 selected · 2 can be approved`. Two kinds of item are left out of bulk approval:

- **Documents that need two approvers (T3)** — the point of this gate is that two different people review the document. Approving it in a batch reduces the review to a formality.
- **Gate waiver requests** — the purpose of this request is to make sure no waiver goes through unnoticed.

**Admins can decide both of these in bulk too.** In that case, the audit log records that the decision was made in bulk (marked `bulk`, with a batch ID). An exception can be allowed, but it is never hidden.

**Rejection applies to everything you selected**, because only approval is restricted. A bulk rejection still **requires a reason**, and that one reason is recorded on every item.

Pressing the button does not send anything right away. It first **lists what you are about to decide**. Because you are deciding without opening each body, this list is the scope of what you agreed to. For a bulk approval, the cards that will be skipped are listed below it with the reason for each (needs two approvers, a gate exemption request, or a document you cannot approve). A document whose body shrank sharply against the previous version is marked **body shrank sharply** on its line in the list; it is better to check its size line on the card before deciding.

**Items that could not be processed stay in the list.** This happens when the body changed after the list was loaded, when someone else already decided it, or when you do not have permission to decide it. Those cards stay selected with the reason shown on each card, and the toast reads `Decided 7, 2 left.` One blocked item does not stop the rest.

You can select up to **50** at a time. Once you have 50, the checkboxes on the other cards are locked and the selection bar says why. The box at the start of the selection bar (Select visible) selects what is **on screen right now**, from the top, up to 50. When only some cards are selected, the box is half filled; once everything is selected, pressing it again clears the selection. Decide those first, then select the rest.

**You can also decide in bulk from the spec list.** Turn on **Awaiting my decision** at the top of the spec list: only the documents in review that you can decide stay in the tree, with a checkbox on each row. Documents you select there go through **the same confirmation** as this screen and follow the same rules (documents needing two approvals · gate bypasses · 50 at a time · a reason for rejecting). Use it when you want to decide while looking at the documents in their tree.

**The list does not load all at once.** Use **[Load more]** at the bottom to load the rest. The count at the top and the badge are counted by the server, regardless of how many items have loaded, and they count **only what you can act on** (the collapsed group above is not counted). The Pending tab shows **the requests that have waited longest first**, so anything you load next is always less urgent. You never have to scroll to the bottom to find something urgent.

Decided cards move to the **Decided** tab. This tab shows only **what you decided**; decisions made by other people are in their own lists. Cards are never deleted, so you can check later what was decided, when and how. A card stays there even after an approval makes the document final or a rejection sends it back to draft. Cards in this tab have no decision buttons or input boxes, and instead of the waiting time they show **what was decided and when**. If you left a note with the decision, it appears on the card too (a rejection always has one). When the Pending tab is empty, **your three most recent decisions** appear below it, so you can see right away where the item you just handled went.

## Keyboard {#keyboard}

| Key       | Action                                             |
| --------- | -------------------------------------------------- |
| `j` · `k` | Move between cards                                 |
| `a`       | Approve                                            |
| `r`       | Reject                                             |
| `c`       | Jump to the comment box                            |
| `z`       | Undo before it sends (within five seconds)         |
| `x`       | Add this card to, or remove it from, the selection |
| `⇧X`      | Select visible (up to 50)                          |
| `⇧A`      | Approve the selection                              |
| `⇧R`      | Reject the selection                               |
| `Esc`     | Clear the selection                                |

Inside the comment or answer box, three more keys work.

| Key   | Action                                                      |
| ----- | ----------------------------------------------------------- |
| `⌘↵`  | Send the comment (or the answer, on a question)             |
| `⌘⇧↵` | Reject, using what you wrote as the reason                  |
| `Esc` | Leave the box and return to the card (shortcuts work again) |

On Windows and Linux, use `Ctrl` instead of `⌘`.

**Keys apply to the highlighted card**, the one with a bar on its left. The highlight moves with `j`/`k`, and also when you **click a card or move into an input box or button inside it.** **`a`, `r` and `x` do not act right away on a card that is off screen.** The first press scrolls the card into view and highlights it briefly. Press the key again once you have checked the card. This keeps a card you cannot see from being approved while you scroll and read another one.

Shortcuts do nothing while the cursor is in a text field, because typing `a` in a comment must never approve anything. The bulk keys are **uppercase** for the same reason: deciding twenty cards should take at least a `Shift` more than deciding one. While the confirmation list is open, `a`, `r` and `c` do nothing.

## Links that land on the card {#card-links}

**Opening a link from the Today list on Home, from a notification, or from the address an agent prints in its terminal takes you to that card in the inbox** (`/inbox?focus=…`). If the card is further down the list, the rest of the list is loaded until the card is found, and the card is highlighted briefly. **If the card is not in the list at all, the screen shows why.** For an approval that was already decided, it shows who decided it, how and when. Otherwise it shows "That request was handled already, or is not in your inbox."

## Notifications {#notifications}

**The badge counts only important notifications.** Notifications come in two grades, and the number on **[Notifications]** in the left column is the count of unread **Important** notifications. Without this split, the few truly urgent ones would be buried under hundreds of other notifications.

| Grade         | Notifications                                                                                                                                                                                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Important** | Approval requested · Agent question · Claim blocked by declared-scope overlap · Spec approved · Spec rejected · Declared-scope overlap warning · Session went stale · Task blocked · Basis changed; re-check instructions · Gate waived · Gate waiver ended · Gate escalated · Approval overdue · Critical review finding opened · Mirror push stopped · Offline write rejected |
| Other         | Approval reminder · Approval expired · Comment added · Comment added to finding · Re-check requested for referenced document · Task ready · Invitation declined · Review finding resolved                                                                                                                                                                                       |

Sessions starting or ending and tasks being claimed or completed do not create notifications. You can see those in the activity feed. **Important does not mean "needs a decision."** Something that is already finished, such as Spec approved, is also Important. Items waiting for your decision are in the inbox.

**Notifications go by role and by involvement.** Notifications with a set recipient, such as approval requests and questions, go to that person, and the rest go to admins and planners. On top of that, **people involved in the work** receive them too. When a spec version is approved or rejected, its author does. When a task is blocked or its instructions need a re-check, its assignee does, and for a re-check so does whoever holds the task's claim. When a spec gets a comment, people with an open comment at the same place do. When a critical review finding opens or a review finding is resolved, the assignee of the reviewed task, the person who submitted that review and the author of the spec version the finding points to do. These two do not go to admins and planners. If you would receive the same notification two ways, it arrives once. You do not get notifications for what you did yourself, and people who have left the project do not get them. The notification for a finding that was already resolved arrives as read.

**You also get notifications for what you watch.** Press **[Watch]** at the top of a spec page or a task page to watch that document or task. You are notified when a watched document is approved or rejected or gets a comment, and when a watched task becomes ready. On an area document the button reads **[Watch area]**, and pressing it also covers the documents and tasks under that area. While you watch, the button stays pressed (**Watching**); press it again to stop. Nobody watches on your behalf: writing a document or taking a task does not watch it automatically. If you would already get the notification through involvement or your role, it arrives once. Task claims, task completion and session start and end create no notifications even when watched. If you leave the project, a remaining watch no longer sends you anything. See and remove what you watch on the **Notifications** tab of [My account](/help/settings#account).

**You are told when your own session stops responding.** When an agent session goes more than 30 minutes without responding and turns `stale`, the person who started that session gets an important **Session went stale** notification. The task it had claimed is reclaimed at that point and returns to `ready` (see [Sessions](/help/sessions#statuses)). This is an exception to the rule that you are not notified about your own actions: the record shows the stopped session as the one that acted, but the person who needs to know is the one who started it. You are not notified when someone else's session goes stale, and neither are admins and planners. Check other people's sessions on the [Sessions](/help/sessions) screen. **When that session moves again, the notification is marked read.** Once you reopen your laptop and the agent carries on, it leaves the badge, and the record stays in the list.

**Admins are told when the mirror push stops.** If your deployment exports approved specs to a git repository (the mirror), and that repository gets a commit NERV did not make, NERV does not overwrite it and stops pushing. The mirror is read-only, so the content of that commit does not come into NERV. If something needed fixing, fix the spec in NERV. Reset the remote branch to the last commit NERV pushed, and the next export resumes pushing. You are told once per commit.

**If the server rejects an agent's queued write, the person who started that session is told.** While the server is unreachable, an agent keeps status reports, questions, and evidence in an offline queue on its own machine and sends them again when the server is back ([When the server is unreachable](/help/agents#offline)). If the server then rejects a write, you get an important **Offline write rejected** notification. This is an exception to the rule that you are not notified about your own actions: without it, you would have no way to know the write did not go in. The notification names the tool and the error code, and the details are in `.nerv/outbox/failed/` on that machine. You are told once per write.

**Approvals nobody has decided are announced again.** If no one has decided an approval request 4 hours after it arrived, an **Approval reminder** comes once. After a day, another one comes. Reminders for the same approval are grouped into one notification row (×2) and go only to the people who received the approval request (the requester is left out). The 4-hour reminder stays in the app, and the 1-day reminder is also included in your email digest if you turned it on. Once someone decides, the reminders are marked read together with the approval request notification. Approvals requested more than 7 days ago are not announced again (spec approvals expire at that point — see [Overdue and expired approvals](#sla)).

Use **[All · Important · Unread]** at the top of the notification center to narrow the list. The filter stays even when nothing is unread, so after reading everything with a filter on, you can still switch back to All. The filter you choose is kept in the address (`?filter=`), so it stays after a reload and in a shared link. Hover over **Notifications** in the left column to see both counts, important and unread. This is why the badge can be empty while the notification center still shows many unread notifications.

**Use the organizations and projects column to see one project's notifications.** The first row in the column on the left of the notification center, **All organizations**, is the default. Below it are the projects you belong to, grouped by organization. Each row shows the number of unread notifications (grey) and how many of them are important (red). Projects with no notifications stay in the list. Click a project to narrow the list to that project. If you belong to more than one organization, click an organization name to see only that organization. The organization and project you pick are kept in the address (`?org=` · `?project=`) and work together with the **[All · Important · Unread]** filter. On a narrow screen the column becomes a single row above the list.

While you look at one project, the project label on each row is hidden. If other projects have unread important notifications, a line above the list says **"N important in other projects"**. Click it to go back to important notifications from all organizations. The **Notifications** badge in the left column still counts all organizations.

**You can choose how many notifications to get from each project.** When you look at one project, **[All · Important only · Off]** appears above the list, with the current level selected. With **Important only**, the project's other notifications arrive already read; with **Off**, all of them arrive already read. Nothing is dropped, so if you pick the project and look at **All**, the history is still there. Notifications you already have stay as they are. **The inbox is not affected**: requests for your decision always reach the inbox, whatever the level. Projects set to a level other than the default show that level next to their name in the left column. To set several projects at once, open **My account** in Settings ([Settings](/help/settings)).

**You can also get unread notifications by email.** Turn on the email digest on the **Notifications** tab of [My account](/help/settings#account) to get one email a day, at the hour you choose, with the notifications that arrived since the last digest. Notifications you have read and projects set to **Off** are left out.

**Critical notifications also go to the project’s Slack channel.** If an admin has connected Slack in [Settings → Integrations](/help/settings#integrations), approval requests, questions, claims blocked by overlap, change requests, and critical findings are posted to that channel once each. A post carries only who it is for and a link back to this card. Anything you handle here first is not posted.

The notification center is where you check **what you missed**. If the inbox is "what I have to do," notifications are "what I should know." The number of unread Important notifications appears on the **[Notifications]** badge and goes away as you read them.

**Each row shows what it is about**: the spec key and version, the task key, and the title. The same goes for approval requests and questions. An approval request shows what is being decided (the document, the plan's task, or the finding being downgraded), and a question shows **its title** and the task it is linked to. Clicking one of these takes you to **that card** in the inbox. Notifications only let you know; decisions are made in the inbox. **Standard notifications are grouped by subject.** When another notification arrives about the same subject, such as a re-review request or a comment on the same document, no new row is added: the count (×N) on the unread row goes up and the row moves to the top. The row also shows the cause: the changed document for a re-review, or the people who commented. Press ×N to see the 10 most recent. Once you read the row, by clicking it or with [Mark all read], the group closes and the next notification starts a new row. **Important notifications are never grouped**: approval requests, spec approvals, and unresponsive sessions arrive one by one. When ungrouped notifications about the same subject arrive in a row, the screen folds them into one row with ×N, and clicking that row marks all of them **as read**.

**Opening a notification shows what changed.** A notification that a spec was approved or rejected opens the **difference from the previous version** instead of the document body, so you do not have to read the document from the top to find what changed. A first version has nothing to compare against, so it opens the body. A notification about a new comment opens the document with the **comments panel already open**.

**Handling a request in the inbox also marks its notifications as read.** Approval requests and questions are counted in both the inbox and notifications. Whoever handles a request, its notifications are marked read for everyone, even when another approver in the queue handles it first. You do not need to clear both badges separately. In the notification list, the row shows who handled it and how, as in **"(handled · Jimin, Approval)"**.

When there are unread notifications, a **[Mark all read]** button appears next to the count. If clearing them one at a time were the only option, people would soon stop looking at the badge. **It marks only the notifications you are looking at.** If you picked a project or turned on the **Important** filter, only those change, and the button names the scope and the count (for example, "Mark 12 important in sudoku as read"). Notifications that arrive while you press it stay unread. After you press it, it tells you how many notifications it marked as read. When nothing is unread, the button is hidden.

The list does not load all at once. Use **[Load more]** at the bottom to continue.

**Notifications are kept for 180 days.** A row whose latest notification arrived more than 180 days ago is deleted, whether you read it or not. A grouped row counts from the last time something was added to it. The records of what happened are not deleted.

## Overdue and expired approvals {#sla}

**After 2 days, a card is marked Overdue.** A card that nobody has decided 2 days after the request gets an **Overdue** mark on its title line. The **Waiting** line on the project overview shows **N overdue approvals** for that project, and clicking it opens the inbox narrowed to that project. This count covers the whole project, not only your decisions.

**Approvals for a role slot are also announced to admins.** Approvals in the default queue already reach admins and planners through the approval request and its reminders, so nothing more is sent. Approvals for a role slot (designer · qa · developer) only reach that role. So after 2 days, an important **Approval overdue** notification goes once to the admins who can decide it. Admins who also hold that role already received the request and are left out.

**After 7 days, a spec approval expires.** A spec still undecided 7 days after review was requested **goes back to draft**. It works like a rejection, so the author can revise it or request review again as it is. When review is requested again, approvals given earlier do not count, and documents that need two approvers (T3) start counting from zero. The requester gets an **Approval expired** notification, and the notifications for that request (approval request · reminders · overdue) are marked read. An agent session that requested the review hears about the expiry through its heartbeat.

**Expired cards stay in the Expired tab.** It is the third of the inbox tabs **[Pending · Decided · Expired]**. Cards you could have decided that ended without a decision appear with the time they expired and a link to the document. They have no decision buttons. If you try to approve an expired card from a page you left open, you are told the approval has expired and nothing changes. The Decided tab only shows what you decided, so expired cards do not mix with it.

**Plan approvals and critical downgrades do not expire.** There is no draft for them to go back to. After 2 days they are marked Overdue and stay until someone decides.

**You can also see how often approvals take longer than a day.** The **Approval flow** line on the project overview shows, of the approvals in the last 30 days, the share that waited more than a day (reached the second reminder). Approvals go to a role queue, not to a specific person. When this share goes above 30%, it is taken as a sign that people in the same role are leaving approvals to each other, and a note suggests considering assigning approvals to specific people. The threshold (30%) and the period (30 days) are starting values and may change. Approvals less than a day old are not counted.

## Escalation cards {#escalations}

When an agent decides it should not resolve a review finding on its own, it hands the finding to a person (an escalation). The finding stays open and becomes a **card** in the inbox. The **reason** for the escalation decides who receives the card.

| Reason                                                        | Who receives the card                                                                        |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Spec gap (`spec`)                                             | Planners                                                                                     |
| Infrastructure (`infra`) · Sensitive change (`sensitive-fix`) | Admins                                                                                       |
| Product decision · E2E failed 3×                              | The assignee of the task the finding came from, plus the default queue (admins and planners) |

Admins can decide any card. The task assignee receives cards from their own task even without an approval role.

The card shows the **original finding** (severity, location, body), the **commit** the finding was seen on, the task it came from and its assignee, and the **reason the agent gave**. If the session that escalated it is waiting for the decision, the card says "The session is waiting for this decision".

**The decision is the finding's resolution.** Write a rationale and press one of three buttons. The session receives your rationale as is.

- **Fix it**: the finding is right and should be fixed. The finding stays open; the session that escalated it fixes it and closes it with the commit.
- **Won't fix**: closes the finding as won't fix. Say in the rationale when to look again.
- **Dismiss**: closes the finding as dismissed. Say in the rationale why it is wrong.

As on other cards, the decision is sent 5 seconds after you press it. Press **Undo** or `z` in the meantime and nothing is sent.

Deciding releases a waiting session **right away**, and the session receives the decision with its next heartbeat. If the agent chose not to wait, the session keeps working in the meantime. If someone resolves the finding in the review center before the card is decided, the card closes too. Escalation cards are decided one at a time and are not part of bulk selection.

**When the reason is spec, there is Send to CR.** If the finding says the spec is wrong (it has the `spec_drift` tag), this button opens a draft from the approved version of the source spec and links the finding to that change request. If the spec already has an open change request, the finding is linked to it. A waiting session is released right away.

### Change requests from the implementation {#drift-change-requests}

A finding sent to a change request shows up in planners' inboxes as a **"The implementation changed the spec. Revise the spec draft and request a review."** card — one card per change request. The card shows the change request key, the versions (such as `v3 → v4`), and the **source findings** with their commits.

The draft starts with the same body as the approved version; a person or an agent decides how to change the spec. **While the draft is still the same as the approved version, a review cannot be requested.** The card says so first, and **Edit the draft** opens that draft. **This card has no approve button.** Once the draft is edited, **Request review** appears next to Reject change request; pressing it starts the approval. This card then leaves the waiting list and the same change request appears as the spec approval card (the change request card), where you approve it. That card also shows the source findings.

- When the change request is **approved**, the finding closes as a spec fix (`spec_change`). The evidence is the approved version.
- **Reject change request** (a reason is required) discards the draft and dismisses the finding. The spec was right, so a **revert task** that undoes the code change is added to the backlog. The task names the finding, the commit, and the change request key, and is assigned to the assignee of the task the finding came from.
- If the author **withdraws** the change request, the finding stays open. You can send it again from the review center.

## Filtering by type {#kinds}

Use the **Type** row above the list to pick a card type: spec approval, change request, plan approval, question, escalation, finding downgrade, gate bypass. In the waiting tab each type shows how many cards are waiting. These counts use the same conditions regardless of which type you picked.

**Escalation** shows escalation cards together with **questions that carry a reason**. Those questions keep the question card layout and also appear under **Question**. Escalation cards that were sent to a change request appear under **Change request**. The type you pick stays in the address (`?kind=`), and it stays when you switch tabs or the organization and project pane.

## Handling cards from an agent session {#from-session}

If you are working in Claude Code, you can decide cards and answer questions from the session without switching to the web. Run [`/nerv:inbox`](/help/agents#skills). The rules, including when a reason is required, are the same as on this screen, and a card handled in a session shows as handled here too. Gates can be bypassed on the web only.
