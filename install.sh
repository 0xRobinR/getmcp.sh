#!/bin/sh
# getmcp installer for macOS and Linux.
#   curl -fsSL https://getmcp.sh/install | sh
#   curl -fsSL https://getmcp.sh/install | sh -s -- --agent claude-code
#
# What it does (no sudo, nothing outside $GETMCP_HOME unless you pass --agent):
#   1. checks git, a security-patched Node.js LTS (22.24+, 24.24+ or 26.15+) and npm
#   2. clones (or updates) getmcp into $GETMCP_HOME/getmcp at the latest release tag (or main)
#   3. installs dependencies and builds
#   4. writes a small launcher at $GETMCP_HOME/bin/getmcp
#   5. runs `getmcp doctor`
#   6. with --agent <id>, runs `getmcp setup --agent <id>` to register getmcp with that agent
#
# Settings (environment variables):
#   GETMCP_HOME  install root            (default: ~/.getmcp)
#   GETMCP_REPO  git URL or local path   (default: https://github.com/0xRobinR/getmcp.sh.git)
#   GETMCP_REF   tag or branch           (default: newest v* tag, else main)
#   GETMCP_AGENT same as --agent
#
# Windows: use install.ps1 (irm https://getmcp.sh/install.ps1 | iex).
set -eu

GETMCP_HOME="${GETMCP_HOME:-$HOME/.getmcp}"
GETMCP_REPO="${GETMCP_REPO:-https://github.com/0xRobinR/getmcp.sh.git}"
GETMCP_REF="${GETMCP_REF:-}"
DIR="$GETMCP_HOME/getmcp"
BIN="$GETMCP_HOME/bin"
AGENT="${GETMCP_AGENT:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --agent) AGENT="${2:-}"; shift 2 ;;
    --agent=*) AGENT="${1#--agent=}"; shift ;;
    -h|--help) sed -n '2,23p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "getmcp-install: unknown option $1" >&2; exit 2 ;;
  esac
done

say() { printf 'getmcp-install: %s\n' "$*"; }
die() { printf 'getmcp-install: error: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required. $2"; }

need git "Install git from https://git-scm.com and run this again."
# Lowest supported version per Node.js LTS line: each line's latest security release.
# Keep in step with "engines" in package.json (a test checks this).
NODE_MINIMUMS="22.24.0 24.24.0 26.15.0"
need node "Install Node.js $(echo "$NODE_MINIMUMS" | sed 's/ /+, /g')+ (an LTS release) from https://nodejs.org and run this again."
need npm "npm comes with Node.js; reinstall Node.js from https://nodejs.org."
GETMCP_NODE_MINIMUMS="$NODE_MINIMUMS" node -e '
  const cur = process.versions.node.split(".").map(Number);
  const mins = process.env.GETMCP_NODE_MINIMUMS.split(" ").map((v) => v.split(".").map(Number));
  const line = mins.find((m) => m[0] === cur[0]);
  const ge = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  process.exit((line ? ge(cur, line) >= 0 : cur[0] > Math.max(...mins.map((m) => m[0]))) ? 0 : 1);' \
  || die "getmcp needs a Node.js LTS release with current security fixes: $(echo "$NODE_MINIMUMS" | sed 's/ /+, /g')+ (found $(node --version)). Update it from https://nodejs.org or your version manager."

if [ -z "$GETMCP_REF" ]; then
  GETMCP_REF=$(git ls-remote --tags --refs --sort=-v:refname "$GETMCP_REPO" 'v*' 2>/dev/null | head -n 1 | sed 's#.*refs/tags/##') || true
  [ -n "$GETMCP_REF" ] || GETMCP_REF=main
fi

mkdir -p "$GETMCP_HOME"
if [ -d "$DIR/.git" ]; then
  if [ -n "$(git -C "$DIR" status --porcelain --untracked-files=no)" ]; then
    die "$DIR has local changes; not updating it. Commit or discard them, or set GETMCP_HOME to install elsewhere."
  fi
  say "updating $DIR to $GETMCP_REF"
  git -C "$DIR" fetch --quiet --depth 1 origin "$GETMCP_REF"
  git -C "$DIR" checkout --quiet --detach FETCH_HEAD
elif [ -e "$DIR" ]; then
  die "$DIR exists but is not a getmcp checkout. Move it away or set GETMCP_HOME."
else
  say "installing getmcp $GETMCP_REF into $DIR"
  git clone --quiet --depth 1 --branch "$GETMCP_REF" "$GETMCP_REPO" "$DIR"
fi

say "installing dependencies and building (this can take a minute)"
( cd "$DIR" && npm ci --no-audit --no-fund --no-update-notifier --loglevel=error >/dev/null && npm run --silent build ) \
  || die "build failed. Run 'cd $DIR && npm ci && npm run build' to see the error."

mkdir -p "$BIN"
cat > "$BIN/getmcp" <<EOF
#!/bin/sh
exec node "$DIR/dist/cli.js" "\$@"
EOF
chmod +x "$BIN/getmcp"

say "running health check"
"$BIN/getmcp" doctor || die "health check failed; see the fixes above."

if [ -n "$AGENT" ]; then
  "$BIN/getmcp" setup --agent "$AGENT"
fi

echo
say "done. getmcp $("$BIN/getmcp" version) is installed."
say "launcher: $BIN/getmcp"
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) say "to use 'getmcp' from any shell, add this to your shell profile: export PATH=\"$BIN:\$PATH\"" ;;
esac
[ -n "$AGENT" ] || say "next: $BIN/getmcp setup --agent <claude-code|codex|cursor|windsurf|vscode|claude-desktop|gemini-cli|openclaw>   (or --detect / --print)"
