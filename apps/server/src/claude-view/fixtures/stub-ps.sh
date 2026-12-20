#!/bin/sh
# A stub `ps` for the unit tests of the fixed tmux programs: it answers the one question about the foreground (state, process group and
# the terminal's foreground group of the Claude) from $STUB_DIR/fg (default "S+ 5 5": running, in the foreground), and passes every
# other call (the walk up the parents) to the real ps. The test process is no Claude on a terminal, so the real answer is not usable.
case "$*" in
*tpgid*)
	if [ -f "${STUB_DIR:?}/fg" ]; then cat "$STUB_DIR/fg"; else echo 'S+ 5 5'; fi
	;;
*) exec /bin/ps "$@" ;;
esac
