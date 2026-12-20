# Sourced by up.sh, exec.sh and down.sh (not run on its own): settings of the real-host dev target.
#
#   NEO_DEV_TARGET_USER      login user inside the container, uid 1000, passwordless sudo [user]
#   NEO_DEV_TARGET_NAME      container name and hostname [neo-dev-target]
#   NEO_DEV_TARGET_SSH_PORT  sshd port published on 127.0.0.1 [2222]
#
# Personal overrides go into install/dev-target/local.env (git-ignored, never exported): plain `NAME=value` lines, sourced
# here when the file exists. A variable that is already set in the environment wins over local.env, so a one-off
# `NEO_DEV_TARGET_USER=jane pnpm test:real` works whatever the file says.
#
# The login user is not `neo`: that is the service account the installer creates, and the installer refuses a login
# account of that name (neo_account_guard in install/lib.sh).

_neo_dt_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_neo_dt_user="${NEO_DEV_TARGET_USER-}"
_neo_dt_name="${NEO_DEV_TARGET_NAME-}"
_neo_dt_port="${NEO_DEV_TARGET_SSH_PORT-}"

if [ -f "$_neo_dt_dir/local.env" ]; then
	# shellcheck disable=SC1091
	. "$_neo_dt_dir/local.env"
fi

[ -z "$_neo_dt_user" ] || NEO_DEV_TARGET_USER="$_neo_dt_user"
[ -z "$_neo_dt_name" ] || NEO_DEV_TARGET_NAME="$_neo_dt_name"
[ -z "$_neo_dt_port" ] || NEO_DEV_TARGET_SSH_PORT="$_neo_dt_port"
NEO_DEV_TARGET_USER="${NEO_DEV_TARGET_USER:-user}"
NEO_DEV_TARGET_NAME="${NEO_DEV_TARGET_NAME:-neo-dev-target}"
NEO_DEV_TARGET_SSH_PORT="${NEO_DEV_TARGET_SSH_PORT:-2222}"
export NEO_DEV_TARGET_USER NEO_DEV_TARGET_NAME NEO_DEV_TARGET_SSH_PORT
unset _neo_dt_dir _neo_dt_user _neo_dt_name _neo_dt_port

case "$NEO_DEV_TARGET_USER" in
	neo | root)
		echo "NEO_DEV_TARGET_USER must not be $NEO_DEV_TARGET_USER (neo is the service account, the installer refuses a login user of that name)." >&2
		exit 2
		;;
	'' | [!a-z_]* | *[!a-z0-9_-]*)
		echo "NEO_DEV_TARGET_USER must be a plain lowercase login name (a-z, 0-9, _ and -), got: $NEO_DEV_TARGET_USER" >&2
		exit 2
		;;
esac
if [ "${#NEO_DEV_TARGET_USER}" -gt 32 ]; then
	echo "NEO_DEV_TARGET_USER is longer than 32 characters." >&2
	exit 2
fi
