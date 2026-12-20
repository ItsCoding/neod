# shellcheck shell=bash disable=SC2034
# Stage 55: the secret key and its recovery blob. Later stages seal secrets with it (the terminal key in stage 60).

# Creates /var/lib/neo/secret.key and its recovery blob. Prints the recovery code only when it made the key just now.
# When the key is gone but sealed secrets or the recovery blob are still there, it prints why and fails without
# touching the secrets (a new key would make the old secrets unreadable): restore secret.key or run "sudo neo secrets recover".
# On an upgrade stage 40 has already stopped neo.service and swapped "current", so the service stays down until then.
RECOVERY_CODE="$("$NEO_BIN" secrets init)" || die "the secret key was not created and no secret was changed (see the message above); if this is an upgrade, neo.service stays stopped until secret.key is back"
# The code is printed by install.sh (before the network change and at the end). This copy keeps it recoverable if the
# terminal is lost in between; the owner deletes it once the code is stored elsewhere (see the banner).
if [ -n "$RECOVERY_CODE" ]; then
	(
		umask 077
		printf 'neod recovery code (delete this file once the code is stored elsewhere):\n%s\n' "$RECOVERY_CODE" >"$NEO_RECOVERY_FILE"
	)
fi
[ -f "$NEO_STATE/secret.key" ] || die "neo secrets init did not create $NEO_STATE/secret.key"
