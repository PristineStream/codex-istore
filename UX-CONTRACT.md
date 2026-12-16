# Workspace behavior

| Flow | Behavior |
| --- | --- |
| Launch | LuCI and iStore open the same standalone tab. The web controller requires LuCI workspace permission. The API verifies Origin, CSRF token and method ACL before forwarding the authenticated session to Rust. |
| Full host control | Offer a separate confirmation tab to LuCI root with the host grant, including in a read-only project. Show the scope and risks before activation. Require a separate ChatGPT sign-in on first use. Keep the root indicator and exit action visible. Expire after 90 seconds without contact or 30 minutes of inactivity. |
| Setup | Preselect an eligible data disk, verify the CLI release, check the command sandbox and display device sign-in with cancellation and retry. |
| Upgrade | Keep the existing verified runtime, SSH workflow and separate GUI account data. Never migrate project contents during package installation or removal. |
| Navigation | Keep drafts and selected pictures per thread while the tab remains open. Clear them on logout and project changes. A transient service outage retains the current draft. |
| Conversation | Stream changes through revision-based long polling, stop by task identity and steer only the designated running turn. Allow up to four independent threads and one writer per checkout. Display public activity summaries. History and search are project-scoped and paginated. |
| Files and Git | Default to read-only. Require project identity and an explicit edit selection for writes. Use file or index revisions to reject stale edits. Restrict Git metadata writes to the fixed operations. |
| Automation | Bind each schedule to the project, directory identity and ChatGPT account. Save each occurrence before execution. Start scheduled work when the workspace is idle. |
| Terminal | Keep the PTY across tool tabs. Bind it to the App Server, session, checkout and permission mode. Project terminals run in the sandbox. Full host terminals start as root in /. Reclaim after disconnect, inactivity or explicit close. |
| GitHub | The destination is bound by the administrator. Verify the local branch and commit again on each one-use confirmation. Allow only new branches and fast-forward updates. |
| Recovery | Guard unsaved editor changes, retain data on uninstall and show login when the LuCI session expires. |
