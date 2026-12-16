# Codex工作台 design

The iStore desktop and LuCI menu share a small launcher. The workspace opens in a top-level tab with its own styles and TypeScript entry point. All assets are local. Source files live in web/src and the Simplified Chinese catalog lives in luci-app-codex-istore/po/zh_Hans. Run scripts/build-web.sh after changing sources or the catalog.

The navigation column lists active tasks above pinned and recent conversations. Each stop control targets one task and thread. A new conversation remains usable while other tasks run. The main view centers the empty composer and keeps the active composer below a separately scrolling transcript. At 1080 px and wider, files, Git, GitHub publishing, and an interactive terminal can open beside the conversation. Narrow layouts switch to an overlay. At 740 px and below, history opens in a drawer. A separate light/dark setting can override the system theme.

The renderer creates elements and text nodes explicitly. Markdown output uses a restricted set of tags. External images are links. Never place model text, filenames, API messages, or credentials into HTML. Keyboard navigation, IME composition, focus restoration, offline draft retention and assistive status announcements are part of the main workflow.

See UX-CONTRACT.md for behavior and README.md for the service boundary.


## Runtime

The procd instance owns one Rust service. Each App Server has its own child supervisor. The Rust RPC client associates numeric request IDs with independent bounded replies. Notifications go to the owning thread and turn. Terminal output is routed by server identity and process ID to bounded buffers in stream order. Long polls return snapshots for the selected conversation with a separate activity summary for all running tasks.

In an ordinary project, the GitHub publisher reads the root-owned project binding outside the sandbox. A local Git process in an isolated namespace generates a pack. The HTTP process uploads it using a single-use, branch-specific confirmation. No Node.js process runs on the device for this application.

Full host control launches a separate App Server as root with unrestricted filesystem and network access. The LuCI controller verifies the root username and the additional host grant on every request. The Rust service checks a per-tab token bound to the LuCI session. It runs the server from / with its own private home on the selected drive and keeps the scheduler on the ordinary instance. Exiting or expiring the session closes that server and its terminals. Root commands can affect the whole device, including the ordinary project, stored credentials and services that outlive the session.
