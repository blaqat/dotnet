#!/usr/bin/env bash
# Screenshot one or many mock pages with headless Chromium.
# Single-shot usage (100% backwards compatible):
#   _tools/shot.sh <page.html[?query]> <out.png> [desktop|mobile|WxH] [wait_ms]
#     desktop = 1440x900 @1x, mobile = 390x844 @2x (rendered at 390 CSS px wide)
#     Full-page height: pass e.g. 1440x2400 to capture more of a long page.
#
# Batch usage (reuses a single headless Chromium instance across screenshots):
#   _tools/shot.sh --batch <manifest.tsv|manifest.json|-> [--concurrency 4] [--timeout-ms 120000]
#   _tools/shot.sh --batch --spec "home/index.html?skip out.png desktop" --spec "music/index.html m.png mobile"
set -euo pipefail
TOOLS_DIR="$(cd "$(dirname "$0")" && pwd)"
HERE="$(cd "$TOOLS_DIR/.." && pwd)"

if [[ "${1:-}" == "--batch" ]]; then
  shift
  exec node "$TOOLS_DIR/shot-batch.mjs" "$@"
fi

find_chrome_shell() {
  if [[ -n "${CHROME_SHELL:-}" ]]; then printf '%s\n' "$CHROME_SHELL"; return 0; fi
  if [[ -n "${CHROME:-}" ]]; then printf '%s\n' "$CHROME"; return 0; fi

  local caches=()
  [[ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" && "${PLAYWRIGHT_BROWSERS_PATH:-}" != "0" ]] && caches+=("$PLAYWRIGHT_BROWSERS_PATH")
  caches+=("$HOME/Library/Caches/ms-playwright" "$HOME/.cache/ms-playwright")

  local cache dir rev cand
  for cache in "${caches[@]}"; do
    [[ -d "$cache" ]] || continue
    while IFS= read -r dir; do
      [[ -n "$dir" ]] || continue
      for cand in \
        "$dir/chrome-headless-shell-mac-arm64/chrome-headless-shell" \
        "$dir/chrome-headless-shell-mac-x64/chrome-headless-shell" \
        "$dir/chrome-mac-arm64/headless_shell" \
        "$dir/chrome-mac/headless_shell" \
        "$dir/chrome-headless-shell-linux64/chrome-headless-shell" \
        "$dir/chrome-linux/headless_shell"; do
        if [[ -x "$cand" ]]; then
          printf '%s\n' "$cand"
          return 0
        fi
      done
    done < <(
      for d in "$cache"/chromium_headless_shell-*; do
        [[ -d "$d" ]] || continue
        rev="${d##*chromium_headless_shell-}"
        printf '%010d %s\n' "${rev//[!0-9]/}" "$d"
      done | sort -rn | awk '{print $2}'
    )
  done
  return 1
}

BIN="$(find_chrome_shell)" || {
  echo "shot.sh: could not find chromium_headless_shell binary (set CHROME_SHELL or CHROME)" >&2
  exit 1
}

page="$1"; out="$2"; size="${3:-desktop}"; wait="${4:-4000}"
case "$size" in
  desktop) W=1440; H=900; DPR=1 ;;
  mobile)  W=390;  H=844; DPR=2 ;;
  *x*)     W="${size%x*}"; H="${size#*x}"; DPR=1 ;;
esac
path="${page%%\?*}"; query=""; [[ "$page" == *\?* ]] && query="?${page#*\?}"
[[ "$path" = /* ]] || path="$HERE/$path"
mkdir -p "$(dirname "$out")"
"$BIN" --headless --disable-gpu --hide-scrollbars --allow-file-access-from-files \
  --force-device-scale-factor="$DPR" --window-size="$W,$H" \
  --virtual-time-budget="$wait" --run-all-compositor-stages-before-draw \
  --screenshot="$out" "file://$path$query" >/dev/null 2>&1
echo "$out"
