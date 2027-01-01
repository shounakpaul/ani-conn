#!/bin/sh
# ani-conn installer for Linux
#
#   curl -fsSL https://raw.githubusercontent.com/shounakpaul/ani-conn-cli/main/install.sh | sh
#
# Optional environment overrides:
#   ANI_CONN_REPO       GitHub repo (default: shounakpaul/ani-conn-cli)
#   ANI_CONN_BRANCH     Branch to install (default: main)
#   ANI_CONN_DIR        Install directory (default: ~/.local/share/ani-conn)
#   ANI_CONN_BIN_DIR    Command directory (default: ~/.local/bin)
#   ANI_CONN_SRC_DIR    Install from a local checkout instead of GitHub
#   ANI_CLI_URL         URL of the ani-cli script to install if missing

set -eu

REPO="${ANI_CONN_REPO:-shounakpaul/ani-conn-cli}"
BRANCH="${ANI_CONN_BRANCH:-main}"
INSTALL_DIR="${ANI_CONN_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/ani-conn}"
BIN_DIR="${ANI_CONN_BIN_DIR:-$HOME/.local/bin}"
ANI_CLI_URL="${ANI_CLI_URL:-https://raw.githubusercontent.com/pystardust/ani-cli/master/ani-cli}"
BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"

say() { printf '%s\n' "$*"; }
info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Basic checks
# ---------------------------------------------------------------------------

OS="$(uname -s 2>/dev/null || echo unknown)"
if [ "$OS" != "Linux" ]; then
  die "ani-conn currently supports Linux only (detected: $OS)."
fi

command -v curl >/dev/null 2>&1 || die "curl is required. Install curl and re-run the installer."
command -v tar >/dev/null 2>&1 || die "tar is required. Install tar and re-run the installer."

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ani-conn-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
trap 'cleanup; exit 1' INT TERM

# ---------------------------------------------------------------------------
# System dependencies: mpv, fzf, and unzip (needed by Bun's installer)
# ---------------------------------------------------------------------------

BUN_BIN=""
if command -v bun >/dev/null 2>&1; then
  BUN_BIN="$(command -v bun)"
elif [ -x "$BUN_INSTALL/bin/bun" ]; then
  BUN_BIN="$BUN_INSTALL/bin/bun"
fi

MISSING_PKGS=""
for cmd in mpv fzf; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    MISSING_PKGS="$MISSING_PKGS $cmd"
  fi
done
if [ -z "$BUN_BIN" ] && ! command -v unzip >/dev/null 2>&1; then
  MISSING_PKGS="$MISSING_PKGS unzip"
fi

if [ -n "$MISSING_PKGS" ]; then
  MISSING_PKGS="${MISSING_PKGS# }"
  if [ "$(id -u)" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then
      SUDO="sudo"
    else
      SUDO=""
      warn "sudo is not available; cannot install missing packages automatically: $MISSING_PKGS"
    fi
  else
    SUDO=""
  fi

  if [ "$(id -u)" -eq 0 ] || [ -n "$SUDO" ]; then
    info "Installing missing packages: $MISSING_PKGS"
    if command -v apt-get >/dev/null 2>&1; then
      $SUDO apt-get update -qq || warn "apt-get update failed; trying install anyway"
      $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y $MISSING_PKGS || warn "Package installation failed; some dependencies may be missing"
    elif command -v dnf >/dev/null 2>&1; then
      $SUDO dnf install -y $MISSING_PKGS || warn "Package installation failed; some dependencies may be missing"
    elif command -v yum >/dev/null 2>&1; then
      $SUDO yum install -y $MISSING_PKGS || warn "Package installation failed; some dependencies may be missing"
    elif command -v pacman >/dev/null 2>&1; then
      $SUDO pacman -Sy --noconfirm $MISSING_PKGS || warn "Package installation failed; some dependencies may be missing"
    elif command -v zypper >/dev/null 2>&1; then
      $SUDO zypper --non-interactive install $MISSING_PKGS || warn "Package installation failed; some dependencies may be missing"
    elif command -v apk >/dev/null 2>&1; then
      $SUDO apk add --no-cache $MISSING_PKGS || warn "Package installation failed; some dependencies may be missing"
    else
      warn "No supported package manager found. Please install manually: $MISSING_PKGS"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Bun
# ---------------------------------------------------------------------------

if [ -z "$BUN_BIN" ]; then
  info "Installing Bun..."
  export BUN_INSTALL
  curl -fsSL https://bun.sh/install | bash || die "Failed to install Bun. Install it from https://bun.sh and re-run."
  if [ -x "$BUN_INSTALL/bin/bun" ]; then
    BUN_BIN="$BUN_INSTALL/bin/bun"
  elif command -v bun >/dev/null 2>&1; then
    BUN_BIN="$(command -v bun)"
  fi
  [ -n "$BUN_BIN" ] && [ -x "$BUN_BIN" ] || die "Bun was installed but its binary could not be found."
fi
BUN_DIR="$(dirname "$BUN_BIN")"
export PATH="$BUN_DIR:$PATH"

# ---------------------------------------------------------------------------
# ani-cli
# ---------------------------------------------------------------------------

mkdir -p "$BIN_DIR"
if ! command -v ani-cli >/dev/null 2>&1 && [ ! -x "$BIN_DIR/ani-cli" ]; then
  info "Installing ani-cli to $BIN_DIR/ani-cli..."
  if curl -fsSL "$ANI_CLI_URL" -o "$BIN_DIR/ani-cli.tmp"; then
    chmod +x "$BIN_DIR/ani-cli.tmp"
    mv "$BIN_DIR/ani-cli.tmp" "$BIN_DIR/ani-cli"
  else
    rm -f "$BIN_DIR/ani-cli.tmp"
    warn "Could not download ani-cli automatically. Install it manually: https://github.com/pystardust/ani-cli"
  fi
fi

# ---------------------------------------------------------------------------
# Obtain ani-conn source
# ---------------------------------------------------------------------------

LOCAL_SRC=""
if [ -n "${ANI_CONN_SRC_DIR:-}" ] && [ -f "${ANI_CONN_SRC_DIR}/src/cli.ts" ]; then
  LOCAL_SRC="$ANI_CONN_SRC_DIR"
elif [ -f "$0" ] && [ -f "$(dirname "$0")/src/cli.ts" ]; then
  LOCAL_SRC="$(cd "$(dirname "$0")" && pwd)"
fi

if [ -n "$LOCAL_SRC" ]; then
  SRC="$LOCAL_SRC"
  info "Installing from local checkout: $SRC"
else
  info "Downloading ani-conn ($REPO @ $BRANCH)..."
  ARCHIVE="$TMP_DIR/ani-conn.tar.gz"
  URL="https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz"
  curl -fsSL "$URL" -o "$ARCHIVE" || die "Could not download $URL. Check ANI_CONN_REPO / ANI_CONN_BRANCH or your network."
  SRC="$TMP_DIR/repo"
  mkdir -p "$SRC"
  tar -xzf "$ARCHIVE" -C "$SRC" --strip-components=1 || die "Could not extract the downloaded archive."
fi

[ -f "$SRC/src/cli.ts" ] || die "ani-conn source is missing src/cli.ts."
if [ ! -f "$SRC/package.json" ]; then
  die "ani-conn source is missing package.json."
fi

# ---------------------------------------------------------------------------
# Install into a staging directory, then swap into place
# ---------------------------------------------------------------------------

STAGE="$INSTALL_DIR.tmp.$$"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp -R "$SRC/." "$STAGE/"
rm -rf "$STAGE/node_modules" "$STAGE/.git"

info "Installing dependencies..."
(cd "$STAGE" && "$BUN_BIN" install --production) || die "bun install failed."

mkdir -p "$(dirname "$INSTALL_DIR")"
rm -rf "$INSTALL_DIR"
mv "$STAGE" "$INSTALL_DIR"

# ---------------------------------------------------------------------------
# Command launcher
# ---------------------------------------------------------------------------

LAUNCHER="$BIN_DIR/ani-conn"
cat > "$LAUNCHER" <<EOF
#!/bin/sh
PATH="$BIN_DIR:$BUN_DIR:\$PATH"
export PATH
ANI_CONN_INSTALL_DIR="$INSTALL_DIR"
ANI_CONN_BIN_DIR="$BIN_DIR"
ANI_CONN_REPO="\${ANI_CONN_REPO:-$REPO}"
ANI_CONN_BRANCH="\${ANI_CONN_BRANCH:-$BRANCH}"
export ANI_CONN_INSTALL_DIR ANI_CONN_BIN_DIR ANI_CONN_REPO ANI_CONN_BRANCH
exec "$BUN_BIN" "$INSTALL_DIR/src/cli.ts" "\$@"
EOF
chmod +x "$LAUNCHER"

# ---------------------------------------------------------------------------
# Make sure the command and Bun are on PATH in future shells
# ---------------------------------------------------------------------------

PATH_MARKER="# >>> ani-conn PATH >>>"
PATH_END_MARKER="# <<< ani-conn PATH <<<"
RC_FILES=""
PATH_UPDATED=""

add_path_block() {
  rc="$1"
  [ -f "$rc" ] || return 0
  if grep -F "$PATH_MARKER" "$rc" >/dev/null 2>&1; then
    return 0
  fi
  {
    printf '\n%s\n' "$PATH_MARKER"
    printf 'case ":$PATH:" in *":%s:"*) ;; *) export PATH="%s:$PATH" ;; esac\n' "$BIN_DIR" "$BIN_DIR"
    if [ "$BUN_DIR" != "$BIN_DIR" ]; then
      printf 'case ":$PATH:" in *":%s:"*) ;; *) export PATH="%s:$PATH" ;; esac\n' "$BUN_DIR" "$BUN_DIR"
    fi
    printf '%s\n' "$PATH_END_MARKER"
  } >> "$rc"
  PATH_UPDATED="$PATH_UPDATED $rc"
}

for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  if [ -f "$rc" ]; then
    add_path_block "$rc"
    RC_FILES="$RC_FILES $rc"
  fi
done
if [ -z "$RC_FILES" ]; then
  : > "$HOME/.profile"
  add_path_block "$HOME/.profile"
fi

FISH_CONFIG="$HOME/.config/fish/config.fish"
if [ -f "$FISH_CONFIG" ] && ! grep -F "$PATH_MARKER" "$FISH_CONFIG" >/dev/null 2>&1; then
  {
    printf '\n%s\n' "$PATH_MARKER"
    printf 'contains -- "%s" $PATH; or set -gx PATH "%s" $PATH\n' "$BIN_DIR" "$BIN_DIR"
    if [ "$BUN_DIR" != "$BIN_DIR" ]; then
      printf 'contains -- "%s" $PATH; or set -gx PATH "%s" $PATH\n' "$BUN_DIR" "$BUN_DIR"
    fi
    printf '%s\n' "$PATH_END_MARKER"
  } >> "$FISH_CONFIG"
  PATH_UPDATED="$PATH_UPDATED $FISH_CONFIG"
fi

# ---------------------------------------------------------------------------
# Final checks
# ---------------------------------------------------------------------------

for cmd in mpv fzf; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    warn "'$cmd' is still missing. ani-conn needs it to play anime. Install it with your package manager."
  fi
done
if ! command -v ani-cli >/dev/null 2>&1 && [ ! -x "$BIN_DIR/ani-cli" ]; then
  warn "'ani-cli' is still missing. Install it from https://github.com/pystardust/ani-cli"
fi

if ! "$LAUNCHER" --version >/dev/null 2>&1; then
  warn "Installed, but the self-check failed. Run '$LAUNCHER --version' for details."
fi

say ""
say "✓ ani-conn installed!"
say ""
say "  Install dir: $INSTALL_DIR"
say "  Command:     $LAUNCHER"
if [ -n "$PATH_UPDATED" ]; then
  say "  Updated PATH in:$PATH_UPDATED"
fi
say ""
say "Open a new terminal (or source your shell config), then run:"
say ""
say "  ani-conn"
say ""
if [ -n "$PATH_UPDATED" ]; then
  say "If 'ani-conn' is not found in this shell yet, run:"
  say ""
  say "  export PATH=\"$BIN_DIR:$BUN_DIR:\$PATH\""
  say ""
fi
