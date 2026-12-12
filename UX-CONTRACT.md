# UX contract

| Flow | Behavior |
| --- | --- |
| Open from iStoreOS or LuCI | Both entry points load the same LuCI view. Administrative write access is required for the workspace RPCs. |
| First run | Discover eligible mounted disks and preselect the one with the most free space, then download, verify, and install asynchronously. Start device sign-in once the workspace is ready. |
| Upgrade | Reuse the existing verified runtime and keep SSH behavior. GUI credentials and conversation history live in a separate data disk directory. |
| Sign-in | Use Codex App Server device authentication. Display a one-time code while authorization is pending, support cancel and retry, and enter the workspace automatically on completion, including when returning to an embedded window. |
| Conversation | Open a new or recent conversation, send a task with explicit access mode, display incremental events, and stop the current task. One task can run at a time. Stop targets the active task even as a new conversation is assigned its ID. |
| Access | Run Codex under the dedicated service account, with the project and Codex home mounted separately and no command network access. Verify the sandbox before opening the workspace. |
| Recovery | Retain the draft during a transient connection error. Prompt for a drive if a previously configured volume is missing. Keep project files and history on the data volume on uninstall. |
