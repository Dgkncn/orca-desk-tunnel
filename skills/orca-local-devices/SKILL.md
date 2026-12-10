---
name: orca-local-devices
description: Control the user's personal Windows, macOS, or Linux computers over Orca's reverse SSH tunnel when online, and operate independently on the cloud server when their computers are powered off.
---

# Controlling User Computers via Reverse Device Tunnel

You are running on a persistent **Orca Server** (`orcad`). All AI agent runtimes, credentials, and cloud workspaces live on this server 24/7, while the user's personal computers dial out an encrypted reverse SSH + MCP tunnel (`/_device-tunnel`) whenever they are powered on.

## 1. Check Online Computers First

Run `devices` in your shell before attempting to reach a personal computer:

```sh
devices
```

- **`[online] Windows "Home-PC"`** with `hosts: device-home-pc device-home-pc-pwsh device-home-pc-bash` (and `device` / `device-pwsh` when only one computer is registered): the computer is awake and reachable right now.
- **`[reconnecting - waits up to 60s]`**: a transient network drop occurred; commands automatically wait up to 60 seconds for reconnect.
- **`No user computers are currently online`**: the user's computer is powered off or disconnected.

## 2. Executing Scripts on an Online Computer

Always pipe multi-line scripts over standard input using a **single-quoted heredoc** (`<<'EOF'`) to the shell-specific host alias so UTF-8 encoding, quotes, and exit codes are preserved without command-line length limits:

### Windows (PowerShell 7 — preferred on Windows)
```sh
ssh device-pwsh <<'EOF'
$ErrorActionPreference = 'Stop'
Set-Location 'D:\Projects\my-app'
git status --short
npm test
EOF
```

### Windows (Git Bash) or Linux / macOS
```sh
ssh device-bash <<'EOF'
set -euo pipefail
cd ~/projects/my-app
ls -la
EOF
```

*(When multiple computers are online, use the specific alias printed by `devices`, such as `ssh device-office-pc-pwsh`.)*

## 3. File Transfer & Port Forwards

- **Copy files** without mounting network filesystems (do NOT use `sshfs`, which causes background watcher storms):
  ```sh
  scp device:/D:/Projects/my-app/config.json ./config.json
  scp ./patch.diff device:/D:/Projects/my-app/patch.diff
  ```
- **Reach local dev servers / LAN services**: `devices` lists active `loopback forwards` (`port:id`), reachable directly from this server at `http://127.0.0.1:<port>`.
- **Local MCP tools**: MCP servers bridged from an online computer appear automatically in your tool list prefixed with `<device-alias>-<mcp-name>`.

## 4. Operating When the User's Computer Is Powered Off

When `devices` reports no online computer (or the target computer is offline):
1. **Never stall or fail server-capable work**: continue editing cloud-cloned Git repositories, running Linux/Docker builds and tests, opening PRs, researching, or executing scheduled automations directly on this server.
2. **Defer hardware-bound steps cleanly**: if a step strictly requires the powered-off PC (e.g. local Windows GUI app, USB/ADB phone attached to the PC, or unpushed files only on `D:\`), finish all server-side preparation, commit to a branch if applicable, and state clearly what command will run once the PC turns on.
