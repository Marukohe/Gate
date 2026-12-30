# Team suggestions

Suggestions are drafts. Creating a team still takes a separate `POST /api/teams`. Existing teams stay unchanged.

## Request an AI suggestion

1. Use `GET /api/monitor` to show connected tools with `supportsSuggestions: true`. Older account Gates may need an
   update before the capability appears. An empty list still allows simple suggestions.
   Say why AI is missing: a connected `claude` or `codex` entry without the field is reached through an older Gate
   (`gatewayName` for a linked Gate, otherwise the server's own). Without such an entry, neither tool is connected.
2. On an explicit user request, send `POST /api/teams/proposals` with `{goal, serverId?, keep?}`. The optional
   `serverId` pins one connection. Otherwise Gate prefers Claude Code, then Codex, skipping unavailable connections
   before submission. Once a prompt may have reached a tool, Gate never sends it again automatically.
3. The response is HTTP 202 and a job with `id` and `status: "running"`. Poll `GET /api/teams/proposals/:id`
   until `status` is `done` or `cancelled`. The optional `tool` contains `serverId`, `serverName`, `tool` and
   `toolName`. Show the current tool while waiting. `DELETE /api/teams/proposals/:id` cancels a running job and
   returns its state. Cancelling a completed job leaves its result intact. Cancelled jobs have no proposal.
4. Read `proposal` on a completed job. Gate returns `source: "ai"` or `source: "rules"`. Label the latter as a simple
   suggestion. Its `fallback` can be `unavailable`, `error`, `invalid` or `timeout`. The 60-second budget includes
   discovery. Jobs stay in memory for five minutes after completion. A missing or expired job returns 404, including
   after a restart. Let the user decide whether to try again.

The tool receives the goal, role presets, up to 60 visible repository names and paths, machine names, available
tool types and any retained members' handles, workflow roles, titles, matched preset IDs and duties. This uses
the selected tool's quota.
Gate does not send session transcripts, credentials or file contents. It uses a fresh temporary directory.
Claude Code runs through its SDK with no built-in tools, MCP or session persistence. Codex must acknowledge an
ephemeral thread with isolated dynamic tools and an empty tool list. Gate records the archive on the owning
Gate before the prompt and leaves native history alone. Other tool types can still be assigned to members.

## Read and edit the proposal

- `name` comes from the goal. `projects` contains `key`, `name`, `path`, `serverName`, `suggested`,
  `tools: [{serverId, tool, toolName}]` and an optional `reason`. Treat project keys as opaque.
- `members` uses the team creation fields with optional `reason`, `projectKey` and `keep`. Gate resolves each
  generated assignment against the candidate snapshot. A new proposal has one lead and two to six people.
  If nothing fits, show the proposal's `reason` and let the user supply a working directory for each empty `cwd`.
- Gate sets each suggested member's `title` from the chosen preset so the role picker and avatar match.
  The model chooses a preset ID and writes only project-specific focus in `duty` (or `""` when the preset alone
  suffices) and `reason` in the goal's language without repeating preset duty text. Gate ignores any extra `title`
  from the model and strips verbatim preset copies from `duty`. Simple suggestions use the corresponding workflow
  role presets and leave generic role duties empty. When the lead hires a helper by preset, that preset supplies
  the title and Gate leaves `duty` empty instead of copying preset text when no project-specific focus is given.
  Hires by workflow role alone can still use a custom title.
- To retry while retaining edited rows, send those members as `keep`. Handles must be distinct. Keep at most
  six members and leave room for one lead. Gate preserves retained settings, including custom titles and directories.
  When starting from a conversation, put the lead in `keep`. Gate retains exactly that lead, including any
  `sessionId`, and discards the suggested lead. Neither the conversation ID nor its contents go to the suggestion
  tool. Keep `keep: true` on this row through repository changes. Only [team creation](session-monitor.md#team-sessions)
  binds the conversation.
  Gate checks each selected repository against the final connections and directories and fills missing assignments.
  At six members, any remaining unassigned repositories are unchecked. Display the proposal's `reason` even when
  some repositories are still selected.
- For a checkbox change use the singular `POST /api/teams/proposal` with `{goal, projects, previousProjects, members}`.
  Send the new and old arrays of project keys and all current rows, including `projectKey` and `keep: true` on
  manually edited rows. Use the returned member list and selected keys. Keep the current team name and any
  existing AI explanations for unchanged repositories. Gate adds owners for new or unassigned repositories.
  Both forms of this endpoint return HTTP 400 if the resulting draft would exceed 20 members including the lead.
  Keep the last valid draft and let the user deselect a repository or remove a member.
- The same singular endpoint accepts the legacy `{goal, projects?}` and returns a proposal directly. It never
  submits an AI prompt. Without a match, even the most recently used repository stays unselected.
