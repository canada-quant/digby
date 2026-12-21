# Digby Companion Agents (`agents/`)

Local OS companion agents that connect a user's Mac or Windows PC to Digby over an outbound long-poll channel (no inbound ports required).

| Directory | Platform | Capabilities |
|---|---|---|
| [`agents/macos/`](macos/README.md) | macOS 12+ | iMessage read/send, Apple Calendar, Playwright browser automation (`browser_*`), screen/input control (`computer_*`), AX tree helper, and LaunchAgent self-update. Signed `.pkg` packaging lives in [`agents/macos/pkg/`](macos/pkg/README.md). |
| [`agents/windows/`](windows/README.md) | Windows 10/11 | Playwright browser automation (`browser_*`, Chrome/Edge CDP attach), Rust helper (`rust-helper/`) for Windows Graphics Capture + SendInput + UI Automation (`computer_*`), and unattended device management. |

> The companion desktop apps live under [`apps/macos/`](../apps/macos/README.md) and [`apps/windows/`](../apps/windows/README.md). Both agents are MIT-licensed — see each directory's `LICENSE`.
