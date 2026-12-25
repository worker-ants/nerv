A task is a single piece of work that comes from an approved spec. People and agents work from the same board.

## The board and its lanes {#board}

Each lane on the board is a task status.

| Name on screen (value)      | Meaning                             |
| --------------------------- | ----------------------------------- |
| Backlog (`backlog`)         | Not ready to be worked on yet       |
| Ready (`ready`)             | **Can be picked up now**            |
| Claimed (`claimed`)         | Someone has claimed it              |
| In progress (`in_progress`) | Being worked on                     |
| In review (`in_review`)     | Waiting for review (optional)       |
| Done (`done`)               | Finished                            |
| Blocked (`blocked`)         | Stuck (the reason is shown with it) |

```mermaid
stateDiagram-v2
    accTitle: Status flow of a task
    direction TB
    state "Backlog (backlog)" as backlog
    state "Ready (ready)" as ready
    state "Claimed (claimed)" as claimed
    state "In progress (in_progress)" as in_progress
    state "In review (in_review)" as in_review
    state "Done (done)" as done
    state "Blocked (blocked)" as blocked
    [*] --> backlog: Create a task
    backlog --> ready: Move to Ready
    ready --> claimed: Claim
    claimed --> in_progress: Work starts
    claimed --> ready: Release · claim expires
    in_progress --> ready: Stopped · session stale
    in_progress --> in_review: Request review
    in_review --> in_progress: Rework
    in_progress --> done: Complete
    in_review --> done: Complete
    ready --> blocked: Blocked
    in_progress --> blocked: Blocked
    blocked --> ready: Unblock
    blocked --> in_progress: Unblock (still claimed)
    done --> [*]
```

The diagram shows only the common paths. Moving a task back (to Ready or Backlog) and the rules for who can do what are covered in the sections below. **Done cannot be undone.**

Screens show each status by its **name**. Board lanes, the task screen, sessions, and a spec's derived-task list all use the same names. The value in parentheses is the identifier that the API, the CLI, and agents use.

**Board cards show whose work it is and who is running it.** The assignee appears only as an initials circle, but hovering over it shows the name, and screen readers read the name aloud. When an agent session is running the task, a small **AI** mark appears. Click it to go to that session. Priority appears as a chip **for P0 and P1 only**, because a chip on every card would no longer stand out. Clicking the source spec key takes you to that spec.

`in_review` is an **optional** step. Use it on a shared board when you want to show which work has been delivered but not yet checked. You can also move a task straight from `in_progress` to `done`. Whether a task can be completed depends on its evidence and spec impact, not on the lanes it passed through.

**You pick a blocked reason from four options**: Waiting for an answer · Broken dependency · Conflicts with the base spec · External factor. There is no free-text reason. If different people describe the same situation in different words, **counts of blocked tasks by reason become inaccurate.** Anything else you want to add goes in a comment or a question.

Board cards and the task screen show the reason **using those four names**. A reason typed as free text before the list existed (before 2026-09-06) is **shown exactly as it was written**. Old reasons are not hidden.

**The screen for a blocked task also shows what would unblock it.** Anything still blocking the task (an open question, an unfinished dependency, a superseded base spec) appears as a link. Once everything is resolved, a **Can be unblocked now** badge appears. The badge does not unblock the task for you. Click **[Unblock]** at the top of the task screen. The task returns to **In progress** if someone has claimed it, and to **Ready** otherwise (or to **Backlog** if the delegation brief is empty). While anything is still blocking the task, the button is disabled and shows why. When the reason is `External factor`, the server cannot evaluate it, so a person checks it and then unblocks the task with **[Check and unblock]**.

**Four kinds of people can move a task to done**: whoever has the active claim on it, the assignee, a planner, or an admin. Agents follow a stricter rule. An agent can move a task to `in progress`, `in review`, or `done` only while **its own claim is still active**. The rejection response includes whether the task can be claimed again, so the agent can decide whether to pick it back up or stop. You cannot move a task into the `claimed` lane by changing its status. The only way in is to claim it.

**Moving a task back to ready is checked too.** The four parts of the delegation brief must be filled in, and every task it depends on must be finished. (If an imported task has "source had no delegation brief" in those fields, they **count as empty**.) If there is an active claim, **release the claim or stop the session first**, and then move the task back to ready or backlog.

**Show backlog is on by default.** A task is always created in `backlog` and moves to `ready` only after the four parts of the delegation brief are filled in. That is why a task you just created appears in the backlog lane. **If you filled in all four parts when you created it, click [Move to ready] on its card.** Creating a task does not put it in the queue. When you press the button, the server checks the four parts and the dependencies, and then queues the task. A card with an incomplete brief shows a **[Fill it in ▸]** button instead. To see only the work that is moving, turn off **Show backlog**. The setting is kept in the URL (`?backlog=0`). The summary strip at the top (**Ready** · **In progress** · **Mine** · **Blocked**) lets you check the state without scanning the whole board.

**Active filters are shown above the board.** Use the **Search** box and the **Spec** and **Assignee** filters above the summary strip to narrow down the tasks. Type part of a title or task key in the search box and press `Enter` to keep only the tasks that contain it (case doesn't matter). If you arrive through a filtered link, such as "Derived tasks → See all on the board" on a spec, the filters show that value. When any filter is set, **Filtered** appears next to them, and the summary counts and the lanes include **only matching tasks**. **[Clear filters]** removes the search text and the spec, assignee, and agent filters, and leaves Show backlog and Show archived as they are. Click the **Mine** count in the summary strip to see only tasks assigned to you. All filters are kept in the URL (`?q=` · `?spec=` · `?assignee=`), so you can share the URL as it is.

**Lanes do not load all their cards at once.** The number next to a lane's name is the **total number of tasks in that lane**, no matter how many cards are loaded. With filters on, it counts only the matching tasks. The Done lane counts tasks finished in the last seven days, or all of them when **Show older done** is on. At the bottom of the lane, **+N more** tells you how many cards are not on the screen yet. Each click shows more cards, so you can read even a long lane to the end. **When the Ready lane is empty**, it shows what to do next: **See N blocked** (goes to the Blocked lane) and **Fill in N backlog tasks** (goes to the Backlog lane, and turns on Show backlog if it is off).

**When the lanes don't fit on the screen, the edges show it.** The side with hidden lanes fades out, and a **‹** or **›** button appears in the page margin on that side. Each click moves the board by one lane. Hover over a button to see the names of the lanes hidden on that side. You can also swipe on a trackpad, or hold `Shift` and turn the mouse wheel. The buttons stay at the top of the lane area as you scroll down the page. On a narrow screen such as a phone, there are no buttons, so swipe to move between lanes.

## The task screen opens over the board {#task-sheet}

Clicking a card opens the task **in a sheet on the right side of the board**. The board stays open behind it. Your filters, collapsed lanes, and expanded "+N more" lists stay as they were, and clicking another card behind the sheet switches the sheet to that task. On a narrow screen, the sheet covers the whole screen.

- **Close** the sheet with the **✕** at its top or with `Esc`. The board's filters are kept in the URL, so closing the sheet does not clear them.
- `j` · `k` move to the **next and previous task in the same lane**. The top of the sheet shows your position, such as "2 of 5 in the lane". If the board has a search or filters on, you move only through the matching tasks. This is handy when you go through several blocked cards in a row.
- `Esc`, `j`, and `k` do nothing while the cursor is in an input field.
- The task's URL (`/p/…/tasks/CLV-T-…`) stays the same when the task opens in a sheet, so you can share it as a link. Opening that URL shows the sheet with the board behind it.

## The next step is at the top of the task screen {#next-step}

The buttons to the right of the task title **move the task from its current status to the next one**.

| Current status | Button at the top                                                                        |
| -------------- | ---------------------------------------------------------------------------------------- |
| Backlog        | **[Move to ready]** when all four parts are filled in, **[Fill in the brief]** otherwise |
| Ready          | **[Claim]**                                                                              |
| Claimed        | **[Start work]** · [Finish]                                                              |
| In progress    | **[Request review]** · [Finish]                                                          |
| In review      | **[Finish]**                                                                             |
| Blocked        | **[Unblock]** ([Check and unblock] when the server cannot evaluate the reason)           |

**Buttons you cannot use are still shown, but disabled.** Hover over one or move to it with `Tab` to see why (which roles can use it · someone else has claimed the task · something is still blocking it). [Claim] appears only on **Ready** tasks. The exception is a task whose only claim has an expired lease. Clicking [Claim] there reclaims the expired claim and claims the task for you. The button used to appear on backlog and blocked tasks too, but pressing it there was refused.

**The top of the task screen shows both the assignee and the runner.** **Assignee {name}** is the person responsible for the work. **Running on {host} ▸** is the agent session that has claimed the task and is running it now. Click it to go to that session. The assignee and the runner can be different: people set the assignee, while the runner is whoever has the claim.

**The finish form is already open when the task is Claimed, In progress, or In review.** Clicking [Finish] takes you to it. Spec impact **starts with nothing selected**. You have to choose **No spec impact** explicitly too, so [Move to done] stays disabled until you make a choice. If you choose **Has impact**, the button is enabled only after you write which spec should change and how. If no evidence is attached, a notice appears before you press the button, because the done gate requires evidence. To mark a task as blocked, pick a reason in the separate **Mark as blocked** card.

**A review the task cannot get is waived with a reason.** When the project's done criteria require review kinds (for example `code` and `consistency`), a task that produced no code has no way to get a `code` review. Re-reviewing approved specs or only drafting specs are such tasks. Instead of faking a review, open **[Waive a review]** in the finish form, pick the kinds to waive, write a reason and press **[Record waiver]**. The done criteria then skip only those kinds.

- Code reviews (`code` · `merge`) are waived by a developer or an admin, spec reviews (`consistency` · `spec_coverage`) by a planner or an admin. You can pick only the kinds your role can waive.
- Only an admin can skip the review criteria wholesale with a waiver that names no kinds (possible only through the API). When a planner or developer records a waiver without kinds, it is recorded as **every kind their role can waive**. So when a project asks for just one review of any kind instead of specific kinds, only an admin can waive it.
- A task with commit, PR or code path evidence cannot have its code review waived. If such evidence is attached after a waiver, that waiver no longer applies.
- A waiver is a permanent record. Who waived which kinds, when and why always shows below the review list.
- The person who recorded a waiver, or an admin, can end it with **[End waiver]** on its line, giving a reason. An ended waiver stays on the list, and that kind then needs a review or a new waiver before the task can be done. A task that is already done stays done.
- Agents cannot waive. When an agent asks for a waiver through a question, a person records it on this screen.

**A branch that will not be reviewed is waived as a whole branch.** A branch that will not get a review, such as one that only changes docs, is blocked as "No review" by the gate verdict that push hooks and CI ask for. Open **[Waive a branch]** in the review card of the task's detail and choose the branch. You can click a branch that this task's reviews or sessions worked on, or type a name. Pick the kinds to waive, write a reason and press **[Record waiver]**, and those kinds pass the gate verdict for that branch as `waived`. The card stays after the task is done, so you can use it when you merge.

- The commit field is optional. Enter a 40-character commit SHA (`git rev-parse HEAD`) to apply the waiver to that commit only. Leave it empty to apply it to every commit of the branch, including new ones.
- The kinds and roles that can waive are the same as for a task waiver. A branch has no task, so code evidence is not checked.
- Kinds that have a review on that branch follow that review's verdict regardless of the waiver. A waiver only passes kinds without a review.
- A branch waiver does not apply to the task's done criteria. Waive reviews for the done criteria with [Waive a review] above.
- A recorded waiver shows on that branch's row in the review center's gate coverage ([Gate coverage](/help/reviews#gate-coverage)). A branch unrelated to any task can be waived right there.

**A new commit after a review needs a new review.** When the done criteria require review, only reviews of the task's latest commit count. If you commit after a review, the done form shows the commit the review saw and the new commit, and asks you to have the new commit reviewed. This is not something to waive; once the new commit is reviewed, the task can be finished. A commit attached as evidence when you finish becomes the latest commit.

## The four parts of a brief {#brief}

A task can become `ready` only when these four parts are filled in.

1. **Goal** — what counts as done
2. **Output format** — what has to be delivered (a PR, a document, a patch)
3. **Tools and sources** — what to refer to, and what to use
4. **Boundaries** — what must not be touched

If any part is empty, the task cannot be claimed. **Large work needs one more step.** When four or more tasks come from the same spec version, or the version is graded T3, the work needs **plan approval** before it starts (see [Inbox](/help/inbox)). **The base spec version is not one of the four parts.** If a base version is set, the agent reads that version. Without one, the task can still move to `ready`. Agents are instructed to **ask a question** instead of guessing what goes in an empty part. When work starts from a guess, you only find out the guess was wrong after the work is finished.

**Tasks are created from approved versions.** On a requirement row in a spec, [Create a task from this requirement] opens the new-task form with the source already filled in. If you open the form directly, you can pick the spec, version, and requirement in the form, and **the version list shows approved versions only**. A task created from an unapproved document would be based on content that nobody has agreed to yet. The source is optional. If you set it, that requirement's implementation status follows this task's progress.

**You edit the brief on the task screen.** Click **[Edit]** on the brief card to open the form in place. Empty parts and import placeholders ("source had no delegation brief") are marked with **❌**. In the form, those parts open **blank**, with "Missing from the source (needs to be filled in)" shown in faint text. Only the parts you fill in are saved, and parts you leave blank stay unchanged, so you can edit just the title. After you save, the parts that are still empty are listed by name. A part that already had content cannot be cleared. The **Re-check instructions** badge also has an [Edit] button next to it, because when the base version changes, the instructions need to be read again. **Planners, developers, admins, and qa can create tasks, and planners, developers, and admins can edit the brief** (qa turns findings into tasks but does not write briefs). People without permission see [+ New task], [Fill it in ▸], and [Edit] disabled, so nobody fills in the whole form only to have it refused.

**Agents fill in empty parts too.** When an agent creates a task with parts left empty, the response tells it which parts are missing. It then fills in those parts on the same task instead of creating the task again. Once all four are filled in, the task moves to `ready`. An agent can edit the brief with the same roles as the body (planner, developer, admin). It never overwrites a part that a person changed in the meantime; it reads the task again and edits on top of that.

The task screen also shows the basis for the task in readable form: the requirement's stable ID and text, the active claim's remaining lease and declared scope, and the reviews that covered this task (open critical findings in red). All three link to the related screen. The requirement goes to the **Requirements** tab of its spec. **[View session ▸]** on the claim row goes to the session that has the claim. The branch on a review row goes to the review center, filtered to **that branch's findings only**.

## Claims and leases {#claims}

Taking on a task is called a **claim**. A claim has a 30-minute lease, and the session sends a heartbeat every 60 seconds to renew it.

- If the heartbeats stop, the lease expires and a claimed or in-progress task returns to `ready`. This keeps an unresponsive session from keeping a task forever. **A task in review stays in review.** Claim it again and you pick it up in review, ready to complete; you do not need to send it back to ready and go through it again.
- When two sessions touch the same declared scope, it counts as an **overlap**, but not every overlap is refused. There are three grades. **Block** applies only when two sessions declare the **same spec document**, and only then is the second claim refused. **Warn** applies to documents connected above or below each other in the spec tree, and to two tasks from the same requirement. **Info** covers any other partial overlap. Warn and info only notify people. They do not stop the claim. **Overlapping file paths alone do not block a claim.** If every overlap were blocked, one large module would force the whole project to work on one task at a time. **When a claim is blocked, the session that claimed first is notified.** The blocked session gets the rejection right away, but the one that needs to know the scopes are colliding is the session that claimed first.
- **You can also claim and release work from the web.** Click [Claim] at the top of the task screen to claim the task right away. The declared scope is this task's source spec, and no files are declared. To release the claim, choose one of two options. **[Hand off]** means someone else should pick up the work next. **[Abandon]** means you are stopping the work. The two are recorded as different reasons, so you can later see why the claim was released. **[Abandon] asks you to confirm** because the task goes back to `ready`.
- A claim is usually released by **whoever claimed it**. An agent releases its own claim when it finishes or gives up (`nerv_task_release`). To stop work that someone else has claimed, **Stop** their session from the session screen. The claim is released immediately and the task returns to `ready`.
- **A Claimed or In progress task with no active claim can be picked up again or sent back.** [Claim] picks it up in its current state. If nobody will continue it, [Send back to ready] or [Send back to backlog] returns it to the queue. The first appears when the four parts of the delegation brief are filled in. The second appears when they are not, which is usually the case for imported tasks. Imported in-progress tasks used to stay in that state for a long time. They did not appear in the queue and could not be claimed, so nobody could pick them up. If there is an active claim, release it or stop the session first.
- The server allows more than the screen offers. **An admin can release someone else's claim**, and planners and admins can change the status of a task that someone else has claimed. The screen does not offer these actions.

## Done, and older done {#done-archive}

Finished tasks stay on the board for **seven days** and then drop out of the list. Turn on **Show older done** to also see tasks that were completed more than seven days ago.

This window is not a status. It is **a period calculated from the completion time**. Tasks past the window are not deleted, and you can still open them by URL. This is different from **archiving**, which puts away work that will not be done ([Archiving tasks](#archive)).

**`done` cannot be undone.** Requests to move a finished task to another lane are refused. Completing a task closes it with its evidence and spec impact, so reopening it would be a new decision. If work remains, **create a new task**.

## Click the evidence {#evidence}

The **Evidence** list on the task screen records the material attached to show what the task produced. Items that link somewhere **open in a new tab** when you click them. A PR opens the URL recorded for it, a commit or code path opens that location in the project repository, and a review opens that finding in the review center. They open in a new tab because you may be filling in the finish form on this screen. If you leave the page in the same tab, you lose the spec impact and evidence you entered.

**Evidence with its own repository opens in that repository.** Evidence attached by CI records which repository it came from. In a project that uses several repositories, the link therefore opens the repository that contains the commit. If no repository is recorded, the project's repository URL is used.

**Evidence can carry a note.** In the finish form, use the note field below the location to say in a sentence or two what the evidence shows (up to 500 characters, optional). The note appears next to the location in the evidence list. Put only what the evidence points to in the location field, such as a commit hash or a PR URL; adding a description after the hash is a format error. Agents leave their notes in the same field (`note`).

**User guide evidence opens a chapter of this manual.** Enter a chapter name (`tasks`) or the full path (`/help/tasks`) to open that chapter. Add a section name (`tasks#evidence`) to open that section; a section name the chapter does not have opens the top of the chapter. A name that does not match a chapter is shown as plain text.

**Some items are not clickable.** Test names are written differently in every repository, so NERV does not guess where they should link. Plain text is better than a link to the wrong place. Commits and code paths **need a repository URL on the project**. When it is empty, those items are shown as plain text, with a note explaining why.

## Requirement links {#requirement-links}

A task can link to the requirement it implements (the task's source requirement). **No task** on the project screen is the number of unimplemented requirements that no task is linked to. So without any links, **No task** equals the number of unimplemented requirements.

The implemented and verified bar is calculated from each requirement's implementation status. The server also derives that status from the progress of the linked tasks (see "Requirements" in the specs chapter).

## When the base version goes stale {#stale-base}

If the spec version a task is based on becomes `superseded`, the task card gets a **Re-check instructions** badge, and the basis row in the task details shows **Re-check instructions** too. You have two options:

- Click **[Update basis]**. This moves the basis to the latest approved version and clears the flag. The delegation brief stays as it is, so update it to match the new spec. **[Edit]** next to it takes you to the brief.
- Finish the task against its current base version, and put the difference into a **new task**.

A person makes this choice. The screen does not choose for you. Only planner, developer, and admin can click [Update basis].

## Tasks built on a baseline {#baseline-tasks}

When a task has a **baseline**, it is built against the versions in that baseline. The agent reads the source document at the task's base version and the surrounding documents at the versions the baseline captured. The basis card in the task details shows the baseline name.

- **A new approved version of a document in the baseline does not change the task.** It gets no Re-check instructions badge and stays in the Ready lane, because the team chose to build on that set.
- **[Update basis] is not available.** Moving only the source document to the latest version would leave the surrounding documents on the old set and mix two points in time. To move to newer versions, pick a **new baseline** in the baseline selector on the basis card. The task's base version moves to the version in the new baseline. If the new baseline does not contain the source document, the base version stays as it is.
- If an older Re-check instructions flag is still on the task, you see "Change the baseline to clear this." instead of [Update basis].
- Pick **[Remove baseline]** to remove the baseline. From then on, the task gets the Re-check instructions badge when its base version is superseded, as described above.
- Only planner, developer, and admin see the baseline selector.
- When you create a task whose source document is in the chosen baseline, **the base version must be the version in that baseline.** Otherwise the task is not created.

## Archiving tasks {#archive}

**Archive** a task that will not be done, such as a duplicate replaced by another task or a task that is no longer needed. Click **[Archive]** at the top of the task screen and choose a reason.

- **Duplicate** or **Replaced by another task**: enter the key of the replacing task. Tasks that were waiting on this one will wait on the replacement instead.
- **No longer needed** or **Won't do**: write one line saying why. Tasks that were waiting on this one stop waiting.

An archived task leaves the board's lanes, and nobody can claim it. It no longer counts toward a requirement's implementation status. Its status is kept as it was. Turn on **Show archived** on the board to see it in the **Archived** lane at the end. If there are many archived tasks, use **+N more** at the bottom to load the rest. The task screen shows an archived line and a **[Restore]** button. Restoring returns the task to the status it had before. Waiting that was moved when it was archived is not moved back.

Planners, developers, and admins can archive and restore. Finished tasks are not archived. Release the claim on a task before archiving it. **An agent can archive only a task that was never started**, together with the task that replaces it. Any other archive or restore is done by a person.
