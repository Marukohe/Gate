# Agent teams

[Documentation](../README.md#documentation) · [中文](zh/teams.md)

## Start a team

Put several agents in one team and give it work in a single message. Press **+** next to **Teams** and describe the goal. **Suggest a team** asks a connected tool for a name, repositories and members. **Set up by hand** skips that. You review everything before the team is created, and the draft stays while you look at other pages.

Choose **Start a team** in a conversation to make it the lead. You can ask for suggestions for the other members without sharing the chat history. Once you confirm, the conversation keeps its context and opens from the team. The first team message waits for any work in progress. Existing schedules and todos keep running under their usual rules. The conversation returns to your list when it leaves the team.

[AI suggestions](team-suggestions.md) run only on request and use quota on the selected connection. Gate sends the goal, visible repository names and paths, machine names, available tools, role presets and the roles and duties you keep. Claude Code or Codex runs in a temporary directory with tools disabled. Gate archives the suggestion session. You can cancel while you wait. If a suggestion fails, try again, ask another connected tool or continue by hand. **Suggest again** replaces only the members you have not changed. Changing repository selections uses no AI. A suggestion that takes over a minute counts as failed. Without a suitable tool, Gate matches repository names instead. If nothing matches, choose the working directory yourself.

## Roles, tools and machines

- **Role presets & custom titles:** select a member to change the role, duty, tool, directory or model, both in a new team and in **Team settings**. A preset brings its own description, shown above **Duty**. Use Duty to add what is specific to this team, or leave it empty. Your text wins where the two conflict and stays when the role changes. A role you write yourself needs a duty. Unsaved changes to the settings stay until you save them or choose **Cancel**, also when you go back to the chat. Members keep one of four workflow roles (`lead`, `developer`, `reviewer`, `tester`) and can carry a preset or custom role title (up to 40 characters) such as **UX designer**, **Marketing**, **Technical writer**, **Researcher**, or **Release engineer**. Gate shares each member's role title and duty with the team and lets the lead propose hiring from presets (still asking for your approval before adding permanent members).
- **Any mix of machines and tools:** members work on their own server. Each has one lasting native session for conversations and work, so it remembers earlier tasks. When a Claude Code or Codex team session grows past ~150k context tokens, Gate runs the tool's built-in compaction between independent tasks while the member is idle (keeping the same session and re-sending the team handbook and current task on the next turn; if you send a message during compaction, Claude Code interrupts compaction right away while Codex lets its brief compaction finish without interrupting and answers you first). Use **New session** in that member's editor under **Team settings** to start a fresh session when they are idle. Gate collects changes on a `team/…` branch in a separate worktree inside a hidden `.gate-worktrees` folder next to your checkout (leaving existing tasks at their original paths). You decide when to merge that branch into your own.

## Talk to the team

- **Group chat:** the lead states its understanding, splits the work, and starts right away. Assignments, questions between members, handoffs, reviews, doubts, and the final report appear as messages. Plan cards keep showing the real status, and each message links to the session behind it.
- Start a message with **one `@name`** to ask that member a question or give them work. They can answer directly or queue their own assignment in the selected task, even if it was finished. The same review and integration rules apply. The lead reports the result.
- The **lead** coordinates plain messages and work addressed to several members or `@all`. Type `@` or select a name or avatar in the group to address a member. Questions for you are marked **Needs you** and stay pinned in a collapsible panel above the composer across all tasks—even after dozens of newer messages—so you can switch between open questions, jump to their context in chat, and answer in place. You can pause the team or one member, stop a task, or select a task to add to it.
- **Quick replies & live queue status:** members can work in parallel without a team-wide limit. Each member handles one turn at a time. Your messages and answers go ahead of automatic turns in that member's queue without interrupting work in progress. If the member is busy, paused, offline, or their session is in use, the group immediately shows why and how many messages are ahead.
- **Images:** use the paperclip, paste, or drag an image into a team message or question answer. Each message can carry up to four PNG, JPEG, WebP, or GIF images, up to 5 MB each and 10 MB total. Addressed members receive the images, and Gate brings unseen task images to members when they continue work, take over an assignment, or do a final check. Tools without image support get a text note, and Gate tells the group.

## Follow the work

- **Simple mode in the chat:** press **Simple** at the top of the chat, or use the switch in **Settings**. You then see what was said to you, results, questions, failures and members who are stuck. The work between members becomes one line each, such as "Kai and Rae went 2 rounds on Refund API · Approved", and commands, paths and long logs fold away. Click a line or **Details** to read the original messages.
- **Tasks** opens the list of tasks: those waiting for your answer first, then the ones in progress and the finished ones by day. Search by title, number or member. Choosing a task limits the chat to it. The line above the messages shows how far it is, its steps, **Stop task** and the way back to everything. On a phone the other team buttons are in the **⋯** menu.
- **Members** opens the list of members with what each one is doing. It sits beside the chat in a wide window and slides over it on a phone. Click a row at the end of the chat that shows who is working to see that member's step, how far the task is, their latest remark and a button to pause or resume them. To inspect a full conversation, use **Open session** on a message in full mode or on a group alert when a member asks a question inside its session.
- **Team sessions.** Open member conversations from the team. They stay out of standalone lists, pins and search. A conversation you brought into the team returns to your list when unassigned. [How Gate identifies team sessions](session-monitor.md#team-sessions).

## Reviews and final checks

- **Checked results:** another member reviews each change. Normally someone who did not build it then checks the result against your original words on each affected machine. The report lists what was not verified. Questions and research that change no files get no branch and no final check.
- **Small changes.** For a single, easily reversed change such as rounding a label, the reviewer can also do the final check. Gate waits for follow-up steps such as packaging. It requires a separate check if the integrated files differ, the request changes after review starts, another file assignment is added, or the reviewer asks for one. [Eligibility and examples](session-monitor.md#small-changes).
- Gate prefers someone uninvolved for each machine’s final check. For automatic reviews and final checks, it chooses an idle member with nothing queued, or the shortest queue if everyone is busy. A waiting check can move once to an eligible idle member. Gate announces the change in chat. Gate chooses again after a revision unless the reviewer was named explicitly. A final check stays on the machine where the work was done, even if its checker changes connections. Checks already starting stay assigned. If you accept a result without a final check, the report lists why it was skipped.
- **One result for follow-ups.** A member you address directly can add your request and images to an existing task. If the lead already reported while the member was replying, Gate updates that result after the checks without another alert. If the member already completed a separate read-only step for that task, the lead can attach it without sending another result. See [Team turns](session-monitor.md#team-turns).

## Handbook and backlog

- **Team handbook.** Open Handbook beside the chat or from team settings to search and edit entries. Use Edit as text to paste a whole handbook. The tab keeps unsaved edits separately for each team and asks before a reload or close discards them. If someone edits the same entry, you can compare your draft with the latest text. Among agents, only the lead can add, revise or remove agreements. Members can suggest changes. The lead can accept, reword or decline them on a later turn. No extra turns are started. Chat keeps the old and new wording. The lead has a 4,000-character limit. Longer handbooks stay intact and can be shortened in stages. See [handbook entries and updates](session-monitor.md#team-handbook).
- **Team backlog:** any member can note an unrelated problem noticed along the way with a `later` action instead of losing it in a summary. Entries stay quiet without waking anyone or counting as **Needs you**, deduplicate open titles per team, and appear to the lead on new requests and reports so done or duplicate entries can be closed. Only you decide what happens to an entry. The list button at the top of the team shows how many are open. Open an entry for its details. **Start** creates a task for the lead and links to it; **Dismiss** removes the entry and offers **Undo** until you close the list. The button is hidden when the connected Gate has no backlog.

## Git worktrees

- Gate warns if your checkout changes while a member works. It skips the warning when the branch and `git status` output stay the same and the HEAD reflog confirms only fast-forward merges or merges of this team's task branches that passed their final check. Direct commits, resets, rebases, other merges and changed files still show the warning. This includes further edits, during a merge, to files you had not committed yet.

Independent Git assignments can run together. Each member reuses a worktree and gets a fresh branch per assignment.
When the lead updates an unfinished assignment for the same member, they continue in its existing branch.
Gate integrates reviewed changes into the task worktree before dependents and any separate final checks start.
A conflict goes back to the author for resolution and another review. Work outside Git runs one member at a time.

## Automatic cleanup

Once a task has been complete for an hour, Gate checks its worktrees every ten minutes.
It skips stopped tasks and waits for pending turns, merges and questions to settle. Gate removes a recorded worktree
only when its path and branch still match, it has no uncommitted or untracked files, no merge or rebase is in progress,
no known session is active there, and its commit is on a local branch outside `team/` and `team-work/`.
If archives or directory filters hide session activity, Gate keeps worktrees that might still be in use.
Asking about a stopped task leaves it stopped. New work must finish before the one-hour wait begins again.
**Git-ignored files, including dependencies and build output, are removed with the directory.** Keep anything you
need elsewhere. Gate reports the count in chat, removes `.gate-worktrees` once empty, and keeps the branches and commits.
When you add work to the task, Gate restores the task directory from its branch and recreates member directories as needed.

## When work stalls

The lead handles confirmed member failures, missing reviewers, paused integrations and disagreements first. After three rejected reviews, the lead can revise, reassign or drop the item, or accept another member's change with a reason. The report flags that exception. The lead cannot accept their own work or waive a failed final check.

Gate asks you if the lead gets stuck, the same item is rejected again after three lead decisions, or the final check fails six times. Gate also asks about uncertain sends, doubts raised by the lead, permanent hires and each additional 40 turns. Members can still ask you directly. The lead asks when authorization or a change to your requirements is needed, or when they cannot decide.

If Gate cannot confirm that a final check started, **Let the lead decide** asks the lead to investigate.
Gate waits for **Try again** before retrying the same check. Only **Accept the result** on the question lets the
team finish without a passing check. Sending a group message leaves that decision open.

If another machine rejects the result or more changes come in while a check is starting, Gate waits for
confirmation and then interrupts the outdated check. If the connection drops or Gate restarts before
confirmation, Gate asks you what to do. The question stays open until you answer. While waiting, the lead
can assign fixes, but Gate cannot start another round of checks or finish the task. **Try again** checks
the latest work on all involved machines.

## Good to know

- **Shorter follow-ups.** Members receive your updates, messages addressed to them and up to five recent discussion messages from their task. Long notices from other tasks include a preview and a reference to the original. The lead can [append requirements](session-monitor.md#team-turns) without repeating the assignment. Reviewers and final checkers still receive the full requirements.
- Gate compresses large team responses. The browser loads the plan without duplicate assignment details and keeps full results in chat. After opening a team, the browser requests only changes, including edits to earlier messages. If Gate restarts, the browser refreshes the loaded history automatically.

Removing a member cancels their queued turns. The lead can reassign unfinished work or remove it from the plan.
Cross-machine reviews wait for the author's server to reconnect if its connection drops.

## Permissions

Members are told to ask before publishing, pushing, merging, or deleting data, and to stay on their own machine. Gate cannot block those commands inside a tool, so give a team only the access you would give an agent working on its own.
