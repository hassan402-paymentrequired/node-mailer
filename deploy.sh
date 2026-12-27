#!/usr/bin/env bash
#
# Deploy the SMTP server (Node, run by PM2). Run it on the server from this folder:
#
#   ./deploy.sh
#
# Branch: develop (override with DEPLOY_BRANCH=main ./deploy.sh).
# PM2 process: found by this folder. Set PM2_NAME=<name> to pick it yourself.
# If none exists yet, it starts one called "mailvoidr-smtp".

set -Eeuo pipefail

BRANCH="${DEPLOY_BRANCH:-develop}"
APP_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
cd "$APP_DIR"

STEP="starting"
PREVIOUS_COMMIT="$(git rev-parse --short HEAD)"

step() { STEP="$1"; printf '\n\033[1;32m==>\033[0m %s\n' "$1"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$1"; }

on_error() {
    printf '\n\033[1;31mDeploy failed during: %s\033[0m\n' "$STEP" >&2
    echo "The running SMTP server was not restarted unless that step had started." >&2
    echo "Code before this deploy was commit $PREVIOUS_COMMIT." >&2
    echo "To roll back: git reset --hard $PREVIOUS_COMMIT && ./deploy.sh" >&2
    exit 1
}
trap on_error ERR

command -v pm2 >/dev/null || { echo "pm2 is not installed or not on PATH for $(whoami)." >&2; exit 1; }

step "Checking the repository"
if ! git diff --quiet || ! git diff --cached --quiet; then
    echo "There are uncommitted changes on the server. Commit or discard them first:" >&2
    git status --short >&2
    exit 1
fi
CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$CURRENT_BRANCH" != "$BRANCH" ]; then
    echo "On branch '$CURRENT_BRANCH', expected '$BRANCH'. Run: git checkout $BRANCH" >&2
    exit 1
fi

step "Pulling $BRANCH"
git fetch --quiet origin "$BRANCH"
git log --oneline HEAD..origin/"$BRANCH" || true
git merge --ff-only --quiet origin/"$BRANCH"

step "Installing dependencies"
npm ci --no-audit --no-fund --loglevel=error

step "Building"
npm run build
[ -f dist/server.js ] || { echo "Build finished but dist/server.js is missing." >&2; false; }

step "Finding the PM2 process"
PROCESS="${PM2_NAME:-}"
if [ -z "$PROCESS" ]; then
    PROCESS="$(pm2 jlist 2>/dev/null | APP_DIR="$APP_DIR" node -e '
        let raw = "";
        process.stdin.on("data", (c) => (raw += c)).on("end", () => {
            try {
                const match = JSON.parse(raw).find((p) => p.pm2_env && p.pm2_env.pm_cwd === process.env.APP_DIR);
                if (match) process.stdout.write(match.name);
            } catch {}
        });
    ' || true)"
fi

step "Restarting the SMTP server"
if [ -n "$PROCESS" ] && pm2 describe "$PROCESS" >/dev/null 2>&1; then
    echo "Restarting PM2 process: $PROCESS"
    # Read it all first: with pipefail, grep -q stopping early would count as "not found".
    DETAILS="$(pm2 describe "$PROCESS")"
    if grep -q 'dist/index\.js' <<<"$DETAILS"; then
        warn "$PROCESS runs dist/index.js, which this build no longer creates. Run: pm2 delete $PROCESS && PM2_NAME=$PROCESS ./deploy.sh"
        false
    fi
    pm2 restart "$PROCESS" --update-env
else
    PROCESS="${PM2_NAME:-mailvoidr-smtp}"
    warn "No PM2 process found for $APP_DIR. Starting a new one called $PROCESS."
    pm2 start dist/server.js --name "$PROCESS" --cwd "$APP_DIR"
fi
pm2 save >/dev/null

step "Checks"
sleep 3
STATUS="$(pm2 jlist | PROCESS="$PROCESS" node -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c)).on("end", () => {
        const p = JSON.parse(raw).find((x) => x.name === process.env.PROCESS);
        process.stdout.write(p ? p.pm2_env.status : "missing");
    });
')"
if [ "$STATUS" = "online" ]; then
    echo "$PROCESS is online."
else
    warn "$PROCESS is '$STATUS'. Check the logs: pm2 logs $PROCESS --lines 50"
    false
fi

printf '\n\033[1;32mDeployed %s (%s → %s)\033[0m\n' "$BRANCH" "$PREVIOUS_COMMIT" "$(git rev-parse --short HEAD)"
