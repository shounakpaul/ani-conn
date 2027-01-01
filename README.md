# ani-conn

Watch anime together with [ani-cli](https://github.com/pystardust/ani-cli) and `mpv`, synced across everyone's screen.

The host runs `ani-cli` as usual. Every episode the host starts is launched on all joined peers, and their `mpv` playback follows the host's position, pause/resume, and seeks.

## Features

- **Create or join in seconds** — pick an option from a menu and share a 5-digit code.
- **Works over the internet** — the host's session server is exposed through [OpenTunnel](https://github.com/anomalyco/opentunnel), no port forwarding needed.
- **Same episode for everyone** — `ani-cli` resolves the stream on the host; joiners receive the exact stream URL, headers, subtitles, and audio flags.
- **Synced playback** — host `mpv` is authoritative; pause, seek, buffering, and position are mirrored automatically.
- **Late joining** — join mid-episode and your `mpv` seeks to the host's current position.
- **Linux-first** — one-command installer for common distributions.

## Install (Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/shounakpaul/ani-conn/main/install.sh | sh
```

> If you publish this under a different GitHub owner/repo, update that URL (and `ANI_CONN_REPO` in `install.sh`) accordingly.

The installer:

- installs missing system dependencies (`mpv`, `fzf`, and `unzip` if needed) using your package manager
- installs [Bun](https://bun.sh) to `~/.bun` if it is not already available
- installs [ani-cli](https://github.com/pystardust/ani-cli) to `~/.local/bin/ani-cli` if it is not already available
- installs ani-conn to `~/.local/share/ani-conn`
- creates the `ani-conn` command at `~/.local/bin/ani-conn`
- adds `~/.local/bin` and `~/.bun/bin` to your shell `PATH` if needed

After it finishes, open a new terminal (or source your shell config) and run `ani-conn`.

### Install from a clone

```bash
git clone https://github.com/shounakpaul/ani-conn.git
cd ani-conn
sh install.sh
```

### Manual install

```bash
bun install --production
bun link
```

Requirements: Linux, [Bun](https://bun.sh) >= 1.4, `mpv`, `fzf`, and `ani-cli`.

## Usage

```bash
ani-conn
```

You'll get two options:

```
1) Create session
2) Join session
```

### Create session (host)

1. Pick **Create session**.
2. ani-conn starts a local session server, exposes it through OpenTunnel, and prints a **5-digit code**.
3. `ani-cli` opens. Pick an anime and episode as usual.
4. As soon as `mpv` starts on your machine, everyone joined to the session gets the same episode and is kept in sync with your `mpv`.
5. Use your `mpv` controls (pause, seek, next episode via ani-cli, etc.). Playback is host-authoritative.

The first run creates an OpenTunnel identity for the `ani-conn` profile and may take a few extra seconds.

### Join session

1. Pick **Join session** (or run `ani-conn join <code>`).
2. Enter the 5-digit code.
3. Wait until the host starts playing. The episode opens in `mpv` and syncs to the host automatically. Joining mid-episode also works.

Press `Ctrl-C` (or close the terminal) to leave the session.

### Update

```bash
ani-conn -U
# or
ani-conn --update
```

- **Installed with `install.sh`**: downloads the latest installer and updates ani-conn (and its dependencies) in place.
- **Running from a git checkout**: runs `git pull --ff-only` and `bun install`.

Restart `ani-conn` after updating to use the new version.

### Non-interactive commands

```bash
ani-conn create [ani-cli args...]   # create a session and launch ani-cli
ani-conn join [code]                # join a session (prompts for the code if omitted)
ani-conn -U, --update               # update ani-conn to the latest version
```

## How it works

```
Host                                          Joiners
────                                          ───────
ani-conn
 ├─ local HTTP + WebSocket server             ani-conn join
 ├─ OpenTunnel public URL  ──┐                  ├─ looks up 5-digit code
 ├─ ntfy rendezvous (code→URL)│                  ├─ connects to OpenTunnel URL
 └─ ani-cli                    │                 ├─ waits for "play"
     └─ ANI_CLI_PLAYER wrapper │                 └─ mpv + IPC socket
         └─ host mpv + IPC ────┴─ broadcasts args, time-pos, pause ──► syncs mpv
```

- **Tunnel**: the host uses `@opentunnel/client` to expose the local session server at a random `*.opentunnel.xyz` URL. The random route name is the secret in the URL.
- **5-digit code lookup**: the host announces `{code → tunnel URL}` on a public `ntfy.sh` topic (`ani-conn-v1-<code>`) with a 12-hour cache. Joiners poll that topic to resolve the code. Set `ANI_CONN_NTFY_URL` to use your own ntfy server.
- **Playback interception**: the host runs `ani-cli` with `ANI_CLI_PLAYER` set to a small wrapper. The wrapper forwards `ani-cli`'s `mpv` arguments (stream URL, referrer/headers, subtitles, audio, title) to the local session server. The server launches `mpv` with `--input-ipc-server` and broadcasts the exact arguments to all joined peers.
- **Sync**: the host observes `time-pos`, `pause`, `speed`, and `paused-for-cache` over mpv's JSON IPC socket and broadcasts state every 250ms (plus immediately on pause/buffering changes). Each client computes the expected host position, seeks when drift exceeds a threshold, and mirrors pause/buffering. The host's mpv is the single source of truth.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `ANI_CONN_MPV` | `mpv` | `mpv` binary used by the host session and by joiners. |
| `ANI_CONN_OPENTUNNEL_PROFILE` | `ani-conn` | OpenTunnel profile/identity used by the host. |
| `ANI_CONN_NTFY_URL` | `https://ntfy.sh` | Rendezvous (ntfy-compatible) base URL. |
| `ANI_CONN_DEBUG` | unset | Set to `1` to write debug logs to `~/.local/state/ani-conn/debug.log`. |
| `ANI_CONN_INSTALL_URL` | derived from repo/branch | Installer script URL used by `ani-conn -U` (useful for forks or testing). |

Installer-only overrides: `ANI_CONN_REPO`, `ANI_CONN_BRANCH`, `ANI_CONN_DIR`, `ANI_CONN_BIN_DIR`, `ANI_CONN_SRC_DIR`, `ANI_CLI_URL`. `ANI_CONN_REPO` and `ANI_CONN_BRANCH` are also used by `ani-conn -U`.

Errors are appended to `~/.local/state/ani-conn/error.log`.

## Troubleshooting

- **`ani-conn: command not found`** — open a new terminal, or run `export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"`. The installer adds this to your shell config.
- **`ani-cli not found`** — make sure `~/.local/bin` is on `PATH` or install ani-cli from https://github.com/pystardust/ani-cli.
- **`mpv not found`** — install `mpv` with your package manager or set `ANI_CONN_MPV=/path/to/mpv`.
- **Stuck on "Opening OpenTunnel..."** — the first OpenTunnel setup can take a few seconds; check your network connection.
- **`No active session found`** — the code is wrong, the host ended the session, or the host's announcement expired.
- **Debug logs** — run with `ANI_CONN_DEBUG=1 ani-conn` and inspect `~/.local/state/ani-conn/debug.log` / `error.log`.
- **Update fails** — check that the repository/install URL is reachable. For forks or local testing, set `ANI_CONN_INSTALL_URL` to your `install.sh` URL or path.

## Notes and limitations

- Playback sync is built for `mpv`. Do not pass player-changing ani-cli flags such as `--vlc`, `-d`, or `--no-detach` through `ani-conn create`.
- The host must keep `ani-conn` running for the session to stay alive. Joining requires the host to still be in the same session.
- Stream URLs are resolved once by the host and reused by joiners. If a stream URL expires or a joiner's network cannot reach that CDN, that joiner's playback will fail.
- Anyone who knows or guesses the 5-digit code can resolve the session URL and join. The code is the only access secret; use it with people you trust. Sessions are not encrypted end-to-end beyond the TLS on the OpenTunnel link, and the announcement lives on public `ntfy.sh` until its cache expires.
- Currently Linux only. macOS/Windows are not supported yet.
- Older or custom OpenTunnel servers can be used by setting `OPENTUNNEL_API` (handled by `@opentunnel/client`).

## Development

```bash
bun install
bun run src/cli.ts --help
bun run typecheck
```

Project layout:

```
src/cli.ts         interactive menu + command dispatch
src/host.ts        host session server, OpenTunnel, ani-cli runner, mpv playback control
src/join.ts        joiner WebSocket client + mpv sync loop
src/mpv.ts         mpv JSON IPC controller
src/player.ts      ANI_CLI_PLAYER wrapper
src/rendezvous.ts  5-digit code <-> tunnel URL via ntfy
src/tunnel.ts      OpenTunnel SDK wrapper
src/update.ts      self-update via install.sh or git pull
src/util.ts        paths, colors, logging helpers
install.sh         Linux single-command installer
```

## Uninstall

```bash
rm -rf ~/.local/share/ani-conn ~/.local/bin/ani-conn
```

If you installed ani-cli via the installer and don't need it, remove `~/.local/bin/ani-cli` too. You can also delete the `# >>> ani-conn PATH >>>` blocks from your shell config files.

## License

MIT
