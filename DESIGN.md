# Design context

Codex Workspace runs inside the iStoreOS desktop's LuCI container and at the standalone LuCI service route. Its primary flows are first-run setup and working in an existing conversation.

- Setup presents the current action in a single panel. A suitable data disk is preselected automatically. The account step displays the official device code and sign-in link when available.
- The conversation view puts the scrollable transcript and composer in separate layout rows. In a wide window, recent conversations use a sidebar. The composer keeps the access mode and available action beside the task input. Initial examples fill the composer for editing.
- Keep CSS scoped to the workspace. Use system fonts, local assets, and light and dark palettes. App heading styles override Argon's heading panels and the app uses its own layout containers for both title rows. At narrow widths, use a conversation selector above the transcript. Size the conversation view to the iStore host window when it has room for the composer.
- Preserve draft text through polling. Status and errors use accessible announcements. Codex output is rendered as text. Setup and conversation labels use the LuCI translation catalog.
