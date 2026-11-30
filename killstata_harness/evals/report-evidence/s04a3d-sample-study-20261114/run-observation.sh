#!/bin/sh
set -u
TASK_DIR=/Users/cw/Desktop/KillStata-main/killstata_harness/.cache/sample-binding-study
mkdir -p "$TASK_DIR/home" "$TASK_DIR/tmp" "$TASK_DIR/mpl" "$TASK_DIR/numba"
/usr/bin/env -i HOME="$TASK_DIR/home" TMPDIR="$TASK_DIR/tmp" PATH=/usr/bin:/bin PYTHONDONTWRITEBYTECODE=1 MPLCONFIGDIR="$TASK_DIR/mpl" NUMBA_CACHE_DIR="$TASK_DIR/numba" /Users/cw/.killstata-harness/runtime/venv/bin/python -I -B "$TASK_DIR/observe.py" > "$TASK_DIR/observation.stdout.log" 2> "$TASK_DIR/observation.stderr.log"
TASK_EXIT=$?
printf '%s\n' "$TASK_EXIT" > "$TASK_DIR/observation.exit.txt"
exit "$TASK_EXIT"
