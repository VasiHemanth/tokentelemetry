#!/usr/bin/env bash
# Profile the running TokenTelemetry backend with py-spy and save the result as
# a Speedscope-compatible flame graph JSON in profiles/.
#
# Examples:
#   ./scripts/profile_server.sh
#   ./scripts/profile_server.sh --duration 30 --rate 200
#   ./scripts/profile_server.sh --pid 12345 --subprocesses
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

PORT="${TT_API_PORT:-8000}"
DURATION="${TT_PYSPY_DURATION:-15}"
RATE="${TT_PYSPY_RATE:-100}"
OUTPUT=""
PID=""
SUBPROCESSES=0

usage() {
  cat <<'EOF'
Usage: ./scripts/profile_server.sh [options]

Sample the running TokenTelemetry backend with py-spy and write a
Speedscope-compatible flame graph JSON to profiles/.

Options:
  --pid <PID>        Explicit backend PID. When omitted, the script looks up the
                     listener on TT_API_PORT (default 8000), then falls back to
                     pgrep for a running backend/main.py or main.py process.
  --duration <SEC>   Sampling duration in seconds (default: 15, or
                     TT_PYSPY_DURATION).
  --rate <HZ>        Sampling rate in Hz (default: 100, or TT_PYSPY_RATE).
  --output <PATH>    Output file (default:
                     profiles/speedscope_<YYYYMMDD_HHMMSS>.json).
  --subprocesses     Also sample child processes (passed through to py-spy).
  -h, --help         Show this help and exit.

Notes:
  py-spy must be installed. If it is missing, run:
      pip install -r backend/requirements-dev.txt

  On macOS, attaching to a running process needs root (task_for_pid), so the
  script re-runs py-spy through sudo when it is not already root.

  Load the JSON at https://www.speedscope.app/ or run:
      npx speedscope <output.json>
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

is_positive_number() {
  [[ "$1" =~ ^[0-9]+([.][0-9]+)?$ ]] && [[ "$1" != "0" ]]
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pid)
      [[ $# -ge 2 ]] || die "--pid needs a value"
      PID="$2"
      shift 2
      ;;
    --duration)
      [[ $# -ge 2 ]] || die "--duration needs a value"
      DURATION="$2"
      shift 2
      ;;
    --rate)
      [[ $# -ge 2 ]] || die "--rate needs a value"
      RATE="$2"
      shift 2
      ;;
    --output)
      [[ $# -ge 2 ]] || die "--output needs a value"
      OUTPUT="$2"
      shift 2
      ;;
    --subprocesses)
      SUBPROCESSES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      echo >&2
      usage >&2
      exit 2
      ;;
  esac
done

is_positive_number "$DURATION" || die "--duration must be a positive number, got '$DURATION'"
is_positive_number "$RATE" || die "--rate must be a positive number, got '$RATE'"
if [[ -n "$PID" && ! "$PID" =~ ^[0-9]+$ ]]; then
  die "--pid must be a numeric process id, got '$PID'"
fi

# Resolve py-spy from PATH first, then the backend virtualenv, then user site bin dirs.
PY_SPY=""
if command -v py-spy >/dev/null 2>&1; then
  PY_SPY="$(command -v py-spy)"
elif [[ -x "$REPO_ROOT/backend/venv/bin/py-spy" ]]; then
  PY_SPY="$REPO_ROOT/backend/venv/bin/py-spy"
elif [[ -x "$HOME/.local/bin/py-spy" ]]; then
  PY_SPY="$HOME/.local/bin/py-spy"
else
  for candidate in "$HOME"/Library/Python/*/bin/py-spy; do
    if [[ -x "$candidate" ]]; then
      PY_SPY="$candidate"
      break
    fi
  done
fi

if [[ -z "$PY_SPY" ]]; then
  cat >&2 <<'EOF'
error: py-spy was not found.

Install the profiling dependencies into the backend virtualenv:

    pip install -r backend/requirements-dev.txt

or install only py-spy:

    pip install "py-spy>=0.3.14"
EOF
  exit 1
fi

# py-spy may be invoked through sudo, which does not inherit our shell's PATH
# entries, so hand it an absolute path.
case "$PY_SPY" in
  /*) ;;
  *) PY_SPY="$PWD/$PY_SPY" ;;
esac

detect_pid() {
  local found=""

  if command -v lsof >/dev/null 2>&1; then
    found="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
  fi

  if [[ -z "$found" ]] && command -v pgrep >/dev/null 2>&1; then
    found="$(pgrep -f "backend/main.py" 2>/dev/null | head -n 1 || true)"
  fi

  # The CLI launches the backend as `python main.py --port <port>` from the
  # backend directory, so match that shape too.
  if [[ -z "$found" ]] && command -v pgrep >/dev/null 2>&1; then
    found="$(pgrep -f "main.py --port $PORT" 2>/dev/null | head -n 1 || true)"
  fi

  printf '%s' "$found"
}

if [[ -z "$PID" ]]; then
  PID="$(detect_pid)"
fi

if [[ -z "$PID" ]]; then
  cat >&2 <<EOF
error: could not find a running backend on port $PORT.

Start TokenTelemetry (./start.sh) and try again, or pass the PID directly:

    ./scripts/profile_server.sh --pid <PID>
EOF
  exit 1
fi

if ! kill -0 "$PID" 2>/dev/null; then
  die "no process is running with PID $PID"
fi

TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
if [[ -z "$OUTPUT" ]]; then
  OUTPUT="profiles/speedscope_${TIMESTAMP}.json"
fi
mkdir -p "$(dirname "$OUTPUT")"

echo "Profiling PID $PID for ${DURATION}s at ${RATE}Hz"
echo "Output: $OUTPUT"

CMD=(
  "$PY_SPY" record
  --format speedscope
  --output "$OUTPUT"
  --duration "$DURATION"
  --rate "$RATE"
  --pid "$PID"
)

if [[ "$SUBPROCESSES" -eq 1 ]]; then
  CMD+=(--subprocesses)
fi

# macOS gates task_for_pid behind root, so py-spy cannot attach as a normal
# user. Re-run under sudo rather than failing with a bare permission error.
if [[ "$(uname -s)" == "Darwin" && "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Note: macOS requires sudo for py-spy to attach to a running process (task_for_pid)."
  CMD=(sudo "${CMD[@]}")
fi

"${CMD[@]}"

echo
echo "Saved flame graph: $OUTPUT"
echo "View it at https://www.speedscope.app/ (drag the file in), or run:"
echo "    npx speedscope \"$OUTPUT\""
