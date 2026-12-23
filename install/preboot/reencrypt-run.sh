#!/usr/bin/env bash
# shellcheck disable=SC2034
# The background pass of the in-place encryption and its finish (docs/encrypt-in-place.md). Run by neo-preboot-reencrypt.service on the running system, as root:
#
#   reencrypt-run.sh [run]   `cryptsetup reencrypt --resume-only` on the partition, its progress into /run/neo-preboot/reencrypt.json, and, when the
#                            pass is complete, the finish below
#   reencrypt-run.sh tail    only the finish steps that need no password (`neo-preboot inplace finish` calls it after a cut that came between the
#                            recovery key and the end, when the password is gone from memory)
#
# The one deliberate exception to "a password never touches a file": /run/neo-preboot/resume.key (tmpfs, 0600). `--resume-only` needs a passphrase after
# every restart; the opener of the unlock environment writes the file again after every unlock while the pass is unfinished. It is read here, never put
# into argv or the environment, never logged, and shredded at the end.
#
# Finish, in this order (every step can be repeated, and a cut at any point is picked up by the next run):
#   1. the recovery key: made, written to recovery-key.new, added to keyslot 1 (with the password of resume.key), proven by --test-passphrase, and only then
#      renamed to recovery-key. SPIKE S6: luksAddKey is refused while a pass is unfinished, so this is the first thing after the pass.
#   2. recovery-key.unseen and header-backup.pending (Home asks for the recovery kit and the header copy until they are done)
#   3. resume.key is shredded and removed
#   4. the step record says encrypt-finished
#   5. neo-preboot refresh --now (the image no longer needs the set-password mode and the in-place tools)
#   6. the progress file says done
set -euo pipefail

RR_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
# shellcheck source-path=SCRIPTDIR
. "$RR_DIR/lib.sh"
# shellcheck source=inplace-journal.sh
# shellcheck source-path=SCRIPTDIR
. "$RR_DIR/inplace-journal.sh"

p() { conv_path "$1"; }

RR_ESP=/boot/efi
RR_RECOVERY_DIR=/etc/neo/preboot/recovery
RR_HEADER_PENDING=/var/lib/neo/header-backup.pending
# the progress file is written at most this often (cryptsetup itself prints a line every 5 s: --progress-frequency=5)
RR_MIN_S="${NEO_PREBOOT_PROGRESS_MIN_S:-4}"
RR_TERM=0

rr_key() { p "$PB_RUN/resume.key"; }
rr_progress_file() { p "$PB_RUN/reencrypt.json"; }
rr_last_file() { p "$PB_STATE/reencrypt.last.json"; }
rr_journal() { printf '%s/%s' "$(p "$RR_ESP")" "$PB_ESP_JOURNAL"; }

# rr_atomic <text> <file>: the file is replaced whole (a reader sees the old text or the new, never half)
rr_atomic() {
	local text="$1" file="$2"
	mkdir -p "$(dirname "$file")"
	printf '%s\n' "$text" >"$file.new"
	mv -f "$file.new" "$file"
}

# rr_num <name> <text>: the number of "name":"123" or "name":123 in a flat JSON text, empty when it is not there
rr_num() {
	printf '%s' "$2" | sed -n 's/.*"'"$1"'":"\{0,1\}\([0-9][0-9]*\)"\{0,1\}.*/\1/p' | head -n 1
}

# rr_write_progress <state> <done> <total> <rate> <eta seconds or empty>
rr_write_progress() {
	local state="$1" done_b="${2:-0}" total="${3:-0}" rate="${4:-0}" eta="${5:-}" text
	text="$(printf '{"state":"%s","bytesDone":%s,"bytesTotal":%s,"rateBps":%s,"etaSeconds":%s,"at":%s}' \
		"$state" "$done_b" "$total" "$rate" "${eta:-null}" "$(($(conv_now) * 1000))")"
	rr_atomic "$text" "$(rr_progress_file)"
	rr_atomic "$text" "$(rr_last_file)"
}

# rr_last_num <name>: a number of the progress file (this run's, else the copy that survived the reboot), 0 when there is none
rr_last_num() {
	local f v=""
	for f in "$(rr_progress_file)" "$(rr_last_file)"; do
		if [ -f "$f" ]; then
			v="$(rr_num "$1" "$(cat "$f")")"
			[ -z "$v" ] || break
		fi
	done
	printf '%s' "${v:-0}"
}

# The parser of the progress lines of `--progress-json` (SPIKE S6: {"device":"/dev/sda1","device_bytes":"754974720","device_size":"21441282048",
# "speed":"28643911","eta_ms":"722188","time_ms":"26357"}, every value a string, speed in bytes per second). Other lines are ignored. It ignores SIGTERM:
# systemd sends it to the whole group, and cryptsetup must not meet a closed pipe while it finishes its step.
rr_parse() {
	local line last=-1 done_b total rate eta_ms eta now
	trap '' TERM INT
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in *'"device_bytes"'*) ;; *) continue ;; esac
		done_b="$(rr_num device_bytes "$line")"
		total="$(rr_num device_size "$line")"
		[ -n "$done_b" ] && [ -n "$total" ] || continue
		rate="$(rr_num speed "$line")"
		eta_ms="$(rr_num eta_ms "$line")"
		eta=""
		[ -z "$eta_ms" ] || eta=$((eta_ms / 1000))
		now=$SECONDS
		if [ "$last" -ge 0 ] && [ $((now - last)) -lt "$RR_MIN_S" ]; then continue; fi
		last=$now
		rr_write_progress running "$done_b" "$total" "${rate:-0}" "$eta"
	done
}

# ---- the volume

rr_dump() {
	local dump
	dump="$(cryptsetup luksDump "$DEV" 2>/dev/null)" || conv_die "cryptsetup luksDump could not read $DEV."
	case "$dump" in *'Version:'*) ;; *) conv_die "$DEV is not a LUKS volume (luksDump shows no header)." ;; esac
	printf '%s' "$dump"
}

# a pass is unfinished while the header carries the requirement online-reencrypt (SPIKE S6); the exit code of cryptsetup decides nothing
rr_reencrypting() {
	local dump
	dump="$(rr_dump)" || conv_die "the volume could not be read."
	case "$dump" in *online-reencrypt*) return 0 ;; esac
	return 1
}

rr_slot1_in_use() {
	local dump
	dump="$(rr_dump)" || conv_die "the volume could not be read."
	grep -Eq '^[[:space:]]*1:[[:space:]]*luks2' <<<"$dump" # no pipe: under pipefail grep's early end would read as "not in use"
}

# ---- the pass

rr_on_term() { RR_TERM=1; }

rr_pass() {
	local rc=0 key
	key="$(rr_key)"
	[ -s "$key" ] || conv_die "there is no $PB_RUN/resume.key: the password is not in memory. Restart the host and unlock it; the pass goes on by itself."
	# the first progress line: the bytes of the last run, so that neod shows "running" at once after a restart
	rr_write_progress running "$(rr_last_num bytesDone)" "$(rr_last_num bytesTotal)" 0 ""
	trap rr_on_term TERM
	set +e
	cryptsetup reencrypt --resume-only --key-file "$key" --progress-json --progress-frequency=5 "$DEV" 2>&1 | rr_parse
	rc="${PIPESTATUS[0]}"
	set -e
	trap - TERM
	if [ "$RR_TERM" = 1 ]; then
		# a pause (systemctl stop): cryptsetup finished its step and left the volume resumable; the end is clean so that the unit is not restarted
		rr_write_progress paused "$(rr_last_num bytesDone)" "$(rr_last_num bytesTotal)" 0 ""
		conv_say "the pass is paused; 'neo-preboot inplace resume' goes on"
		return 0
	fi
	if [ "$rc" -ne 0 ]; then
		rr_write_progress failed "$(rr_last_num bytesDone)" "$(rr_last_num bytesTotal)" 0 ""
		conv_warn "cryptsetup reencrypt ended with $rc; the unit starts it again in 30 seconds (the pass resumes where it was)"
		return "$rc"
	fi
	return 0
}

# ---- the finish

# 1. the recovery key
rr_recovery_key() {
	local dir key new pass hex pwfile
	dir="$(p "$RR_RECOVERY_DIR")"
	key="$dir/recovery-key"
	new="$dir/recovery-key.new"
	mkdir -p "$dir"
	chmod 0700 "$(p "$PB_DIR")" "$dir"
	if [ -s "$key" ]; then
		pass="$(tr -d '\n-' <"$key")"
	elif [ -s "$new" ]; then
		pass="$(tr -d '\n-' <"$new")"
	else
		hex="$(conv_recovery_key_hex)"
		pass="$(conv_recovery_passphrase "$hex")"
		(
			umask 077
			printf '%s\n' "$(conv_recovery_dashed "$pass")" >"$new.tmp"
		)
		chmod 0600 "$new.tmp"
		sync
		mv -f "$new.tmp" "$new"
		sync
	fi
	[[ "$pass" =~ ^[A-Z2-7]{56}$ ]] || conv_die "the recovery key file in $dir is not a recovery key (56 characters)."
	if rr_slot1_in_use; then
		# a cut came after the key was added: the stored key must open the volume, else keyslot 1 holds something unknown and nothing goes on
		printf '%s' "$pass" | cryptsetup open --test-passphrase --key-file=- -- "$DEV" || {
			rr_write_progress failed "$(rr_last_num bytesDone)" "$(rr_last_num bytesTotal)" 0 ""
			conv_die "keyslot 1 is in use but the stored recovery key does not open the volume. Nothing was removed. Run  sudo neo-unlock passwd --recovery-key  to make a new one."
		}
	else
		pwfile="$(rr_key)"
		[ -s "$pwfile" ] || {
			conv_warn "the pass is finished but the password is not in memory (resume.key is gone), so the recovery key cannot be added now."
			conv_warn "run  sudo neo-unlock passwd --recovery-key  to make the recovery key; the step record stays at encrypt-running until then"
			return 1
		}
		CONV_PASSWORD="$(cat "$pwfile")"
		if ! conv_add_recovery_key "$DEV" "$pass"; then
			CONV_PASSWORD=""
			rr_write_progress failed "$(rr_last_num bytesDone)" "$(rr_last_num bytesTotal)" 0 ""
			conv_die "the recovery key could not be added to keyslot 1 ($CONV_RECOVERY_ERROR). The key is kept in $RR_RECOVERY_DIR/recovery-key.new; the pass is finished and the disk is encrypted."
		fi
		CONV_PASSWORD=""
	fi
	if [ ! -s "$key" ]; then
		mv -f "$new" "$key"
		sync
	fi
	chmod 0600 "$key"
}

# 2. the markers Home reads
rr_markers() {
	local dir pending
	dir="$(p "$RR_RECOVERY_DIR")"
	( umask 077; : >"$dir/recovery-key.unseen" )
	pending="$(p "$RR_HEADER_PENDING")"
	mkdir -p "$(dirname "$pending")"
	rm -f -- "$pending"
	( umask 022; printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" >"$pending" )
	chmod 0644 "$pending"
}

# 3. the password leaves the memory file
rr_shred_key() {
	local key
	key="$(rr_key)"
	[ -e "$key" ] || return 0
	shred -u -- "$key" 2>/dev/null || rm -f -- "$key"
	[ ! -e "$key" ] || conv_warn "$PB_RUN/resume.key could not be removed"
}

# 4. the step record
rr_journal_finished() {
	local j
	j="$(rr_journal)"
	if [ -f "$j" ]; then
		ij_set "$j" step encrypt-finished at "$(($(conv_now) * 1000))" || conv_warn "the step record could not be updated"
	else
		conv_warn "there is no step record on the ESP ($j): nothing to update"
	fi
}

# 5. the image without the set-password mode and the in-place tools
rr_refresh() {
	local cli
	cli="$(command -v neo-preboot 2>/dev/null || true)"
	[ -n "$cli" ] || cli="$RR_DIR/neo-preboot"
	"$cli" refresh --now || conv_warn "neo-preboot refresh --now failed: run it by hand; the disk is encrypted either way"
}

rr_finish() { # tail-only?
	if [ "${1:-}" != tail ]; then
		rr_recovery_key || return 1
	else
		[ -s "$(p "$RR_RECOVERY_DIR")/recovery-key" ] || {
			conv_warn "there is no recovery key yet: run  sudo neo-unlock passwd --recovery-key"
			return 1
		}
	fi
	rr_markers
	rr_shred_key
	rr_journal_finished
	rr_refresh
	rr_write_progress "done" "$(rr_last_num bytesTotal)" "$(rr_last_num bytesTotal)" 0 0
	conv_say "the disk is encrypted: the recovery key is in $RR_RECOVERY_DIR/recovery-key (show it with  sudo neo-unlock recovery-kit ), then make the header copy with  sudo neo-unlock header-backup"
}

rr_main() {
	local mode="${1:-run}" conf step
	case "$mode" in run | tail) ;; *) conv_die "usage: reencrypt-run.sh [run|tail]" ;; esac
	pb_refuse_overrides
	conv_require_linux_root
	conf="$(p "$PB_CONF")"
	[ -f "$conf" ] || conv_die "there is no $PB_CONF: this host is not encrypted in place."
	[ "$(pb_conf_get "$conf" layout)" = inplace ] || conv_die "$PB_CONF is not the configuration of an in-place encryption."
	DEV="$(pb_device "$conf")"
	step="$(ij_get "$(rr_journal)" step 2>/dev/null || true)"
	case "$step" in
	encrypt-finished)
		conv_say "the in-place encryption is finished already"
		return 0
		;;
	encrypt-running) ;;
	encrypt-initializing)
		# The boot script was killed after `cryptsetup reencrypt --init-only` and before it advanced the record. The unlock program then started again
		# and opened the volume in the same boot (N1): the volume is marked for re-encryption, so the record moves on here and the pass runs.
		if rr_dump >/dev/null 2>&1 && rr_reencrypting; then
			ij_set "$(rr_journal)" step encrypt-running || conv_warn "the step record could not be advanced to encrypt-running"
		else
			conv_die "the step record says 'encrypt-initializing' and the volume is not marked for re-encryption: there is no background pass to run."
		fi
		;;
	'') [ "$mode" = run ] || conv_die "there is no step record." ;;
	*) conv_die "the step record says '$step': there is no background pass to run." ;;
	esac
	if rr_reencrypting; then
		[ "$mode" = run ] || conv_die "the pass is not finished: only the unit runs it."
		rr_pass || return $?
		[ "$RR_TERM" = 0 ] || return 0
		if rr_reencrypting; then
			rr_write_progress failed "$(rr_last_num bytesDone)" "$(rr_last_num bytesTotal)" 0 ""
			conv_warn "cryptsetup ended without an error but the volume is still marked for re-encryption; it is tried again"
			return 1
		fi
	fi
	rr_finish "$mode"
}

trap conv_exit_guard EXIT
rr_main "$@"
conv_done
