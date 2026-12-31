# Luma

A lightweight, cross-platform terminal and SSH client for Windows, macOS, and
Linux, built with Tauri instead of Electron.

Luma combines local and serial terminals, saved SSH connections, SFTP, and
encrypted configuration sync in a modern desktop interface. It requires no
Luma account or paid cloud service.

> **Status: early development.** Most core workflows are implemented, but the
> project has not reached a stable release. Expect rough edges and breaking
> changes.

## Features

### Terminals

- Local terminals backed by native PTYs and rendered with xterm.js
- Automatic shell discovery plus configurable shell profiles, working
  directories, and environment variables
- Tabs and horizontal or vertical split panes. Focus a divider to resize with
  the arrow keys, hold Shift for larger steps, or press Home or End to move
  to either limit.
- Use Ctrl+Tab and Ctrl+Shift+Tab to switch terminals. When the tab strip
  has focus, use Left, Right, Home or End to browse and Enter or Space to
  switch. The mouse wheel scrolls the strip without switching terminals.
- Press Ctrl+Shift+F (Cmd+Shift+F on macOS) to search the active terminal.
  Use **Match case** or **Whole words** to narrow the results. Enter moves
  forward, Shift+Enter moves back, and Escape returns to the terminal.
  The count stops at 1,000 highlights. You can keep navigating beyond them.
- Clickable links, configurable scrollback, and WebGL rendering where available
- Serial terminals with selectable port and baud rate. Refresh keeps the
  chosen port if available. If the port disappears, choose a new one before
  connecting.
- Input stays in order within each pane. Restarting a terminal discards input
  left over from its previous process. If a write fails, Luma drops queued
  input and warns you to check the prompt before trying again.
- Optional workspace restoration remembers the active tab and the selected
  pane in each tab. Terminal output and scrollback stay out of the snapshot.

### SSH and host management

- Saved hosts, groups, favorites, tags, search, and recent connections
- System OpenSSH integration with agent, password, interactive, and private-key
  authentication
- Encrypted and passphrase-protected private keys, public-key derivation, and
  SSH certificates
- ProxyJump, agent forwarding, keepalive, startup commands, working
  directories, and per-host environment variables
- Explicit unknown-host confirmation and changed-host-key warnings
- Import from OpenSSH config and Termius vault exports
- Parsed connection errors with reconnect support

Search by name, hostname, username or tag in **Hosts**, **New tab** and
**SFTP**. Focus a card and use the arrow keys, Page Up, Page Down, Home or End
to move through the list. Press Tab for the card's other actions.

In **Hosts**, hold Ctrl (Cmd on macOS) while clicking to select several
hosts. Drag the selection onto a folder to move it. Escape, a new search or
a change of folder clears the selection. A folder includes its subfolders
in the host count. A workspace template opens only direct members.

### SFTP and productivity

- Dual-pane local/remote SFTP browser with a switcher for open hosts
- Create, rename, and delete files and directories
- Multi-file upload and download with progress, cancellation, and retry
- Saved snippets with a parameterized snippet runner
- Local and remote port forwarding
- Press Ctrl+Shift+P (Cmd+Shift+P on macOS) to search the command palette.
  Use the arrow keys, Page Up, Page Down, Home or End to select an action.
  Enter runs the selected command. Escape closes the palette.

Choose a connected terminal before using **Insert** or **Run**. A snippet
assigned to a host is available only in an SSH session for that host.
The variable prompt names the destination. Switching panes, closing the
terminal or reconnecting cancels the prompt without sending any text.

Use the arrow keys, Page Up, Page Down, Home and End to move through the
file list. Hold Shift to select a range, or use Ctrl (Cmd on macOS) with
Space to toggle a file. Ctrl+A or Cmd+A selects every file and folder that
matches the filter, including rows outside the viewport. You can browse up
to 20,000 items per directory. Scrolling keeps the selection. Filtering
an item out removes it from the selection. Escape clears the selection.
Tab moves from the focused row to its action menu.

Enter a single name in New folder or Rename. Use Edit path to go to another
directory. On Windows, Up stops at the drive or network share root. While a
change is in progress, Hide or Escape closes the dialog and lets the change
finish. Hiding a deletion does not cancel it.

A rename needs a free destination name, including when a broken link already
occupies the name. On Linux and macOS the filesystem checks that condition
during the rename itself. On other platforms and remote servers, avoid having
another application create the same name during the operation. Luma blocks
changes to its own application data directory and refuses to rename or delete
folders containing it.

Open another SFTP host from the command palette to switch between connected
hosts. Transfers continue when you switch views. A retry must use the original
saved host. After reconnecting, select any existing files again to confirm
replacement. The transfer queue remains available even while disconnected.

Luma starts up to four copies at once across all hosts. Each batch follows
the order of the file list. Open **Transfers** to cancel one copy or remove
the waiting copies for the selected host before they start. **Clear finished**
keeps running and queued copies. Large queues show 50 transfers per page.
Filter by activity or choose **Needs attention** to find problems.

Transfers operate on individual files. Luma checks the destination folder,
including folders you drop files onto, and asks before replacing an existing
regular file. Each transfer writes a temporary file alongside the destination.
Keep enough free space for the new copy. Luma checks the old file's size and
modification time again before replacing it. Avoid editing it during transfer
as changes with the same size and timestamp may go undetected.

On an SFTP server a replacement needs two renames. Luma temporarily moves
the old file to a hidden `.luma-*.backup` and tries to restore it if the new
copy cannot be put in place. If the connection drops at this point, check the
transfer queue and the destination folder for a backup or an unfinished
`.luma-*.part` file before retrying. Replacing a file can change ownership,
hard links or extended permissions.

Disconnecting cancels queued and running copies for that session. A replacement
already in progress can finish or roll back. Luma waits up to 12 seconds for
cleanup on disconnect and 2 seconds when quitting. A stalled server can still require
manual recovery. Until a transfer finishes, a second transfer to the same
local path or remote path on that saved host is blocked.

### Security, backup, and updates

- SQLite-backed settings and metadata with versioned migrations
- Private keys and passphrases encrypted with Argon2id and
  XChaCha20-Poly1305
- Optional OS keychain storage through Windows Credential Manager, macOS
  Keychain, or Linux Secret Service
- End-to-end-encrypted sync through a local folder, WebDAV, or GitHub Gist
- Sync conflict detection and resolution, plus encrypted backup import/export
- Redacting application logs and narrowly scoped Tauri capabilities
- Signed in-app updates and cross-platform release automation

## Stack

- **Desktop:** Tauri 2, Rust, Tokio
- **Frontend:** React 19, TypeScript, Vite, Zustand, TanStack Query, Tailwind
  CSS, Radix UI, xterm.js
- **Backend:** portable-pty, system OpenSSH, SQLite via SQLx, russh-sftp,
  serialport
- **Security:** keyring, Argon2id, XChaCha20-Poly1305

Terminal byte streams flow directly between the Rust backend and xterm.js
through Tauri channels. React stores session metadata, not terminal output.

## Development

### Prerequisites

- [Rust](https://rustup.rs)
- [Node.js](https://nodejs.org) 22 or newer
- [pnpm](https://pnpm.io)
- The [Tauri platform prerequisites](https://tauri.app/start/prerequisites/)
  for your operating system
- A system OpenSSH client for SSH connections

On Linux, serial support also requires the libudev development package (for
example, `libudev-dev` on Ubuntu).

### Run locally

```sh
pnpm install
pnpm tauri dev
```

Run only the browser frontend with:

```sh
pnpm dev
```

Backend-dependent features are unavailable in that mode.

### Checks and builds

```sh
pnpm typecheck
pnpm test
pnpm build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
pnpm tauri build
```

CI runs frontend tests and builds, formatting, Clippy, Rust tests, and native
bundle builds on Windows, macOS, and Linux.

For the optional browser checks, run `pnpm test:browser` with Chrome installed.
Set `CHROME_BIN` to the path of a Chromium executable to use it instead. The
suite builds the frontend in memory and uses a fresh browser context per test.
It simulates the desktop backend, terminal sessions and serial ports. It
doesn't require a running Tauri app, a server, saved hosts or physical devices.

To check keyboard focus in the native app, open a local terminal and split
it to the right. Run `exit` in the right pane. Activate **Restart** with
the keyboard and type a few characters without clicking. They should appear
only in the right pane. Switch panes during a restart and check that the
selected pane keeps focus when the new shell is ready.

## Project layout

```text
src/                    React application
  features/             Terminal, SSH, SFTP, sync, settings, and other UI
  lib/                  Typed frontend/backend command adapters
  stores/               Zustand application state
src-tauri/
  src/commands/         Tauri command boundary
  src/storage/          SQLite repositories
  src/terminal/         PTY lifecycle and streaming
  src/ssh/              OpenSSH, known-host, and tunnel support
  src/sftp/             File operations and transfers
  src/sync/             Encryption, merge logic, and sync providers
  migrations/           Versioned SQLite schema
docs/                   Build and release documentation
scripts/                Benchmark and Termius export helpers
```

See [the build plan](docs/BUILD_PLAN.md) for the product architecture and
[the release guide](docs/RELEASING.md) for signing and automated release
details. The Termius export helper is documented in
[scripts/README.md](scripts/README.md).

## Releases

Release Please manages versions, changelogs, tags, and draft GitHub releases
from Conventional Commits. Release workflows build installers for Windows,
macOS, and Linux, sign updater artifacts, generate checksums, and publish the
release after verification.

The updater values in the checked-in Tauri configuration are CI placeholders.
A local production bundle must provide its own valid updater endpoint and
public key; see [the release guide](docs/RELEASING.md).

## License

[MIT](LICENSE)
