// Where neo keeps its files on a machine (all relative to the login user's home) and the one sh fragment that finds the
// `claude` command. Shared by the fixed scripts of the plugin install (install.ts), the event link (events-socket.ts) and
// "Load into running sessions" (reload.ts).

/** The local marketplace neo writes the plugin into. */
export const MARKET_DIR = ".config/neo/claude-marketplace";
/** neo's state: the event socket, the spool and the record of reloaded sessions. */
export const STATE_DIR = ".local/state/neo/claude";

/**
 * An sh fragment that sets `c` to the `claude` command or leaves it empty. A non-interactive ssh shell does not read the
 * login profile, so the places a Claude Code install usually ends up in are tried by hand: PATH, `~/.local/bin`,
 * `~/.claude/local`, `/usr/local/bin`, `/opt/homebrew/bin`, and the newest `~/.nvm/versions/node/*` folder.
 */
export const FIND_CLAUDE = String.raw`c=$(command -v claude 2>/dev/null)
[ -n "$c" ] && [ -x "$c" ] || c=
if [ -z "$c" ]; then
	for d in "$HOME/.local/bin" "$HOME/.claude/local" /usr/local/bin /opt/homebrew/bin; do
		if [ -x "$d/claude" ]; then c="$d/claude"; break; fi
	done
fi
if [ -z "$c" ]; then
	c=$(ls -dt "$HOME"/.nvm/versions/node/*/bin/claude 2>/dev/null | head -n 1)
	[ -x "$c" ] || c=
fi`;

/**
 * The home folder the hook (`neo-event.sh`) writes under: the passwd entry of this user, `$HOME` only where that gives nothing.
 * The scripts that meet the hook's socket and spool use the same rule, so they look where it writes even when a project's
 * settings moved `HOME` for the hook. Sets `h`.
 */
export const HOME_OF = `h=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)
case $h in /*) ;; *) h=$HOME;; esac`;

/**
 * Says whether the folder in `h` is one the hook can use: it exists, is a folder and belongs to this user. The hook and PREP_SCRIPT
 * do nothing otherwise (never make a home, never fall back to `$HOME`), and STATUS_SCRIPT says why.
 */
export const HOME_USABLE = '[ -d "$h" ] && [ -O "$h" ]';

/** Prints `homecheck ok`, `missing`, `not-directory` or `not-yours` for the folder in `h` (the status of the card). */
export const HOME_CHECK = `if [ ! -e "$h" ]; then echo 'homecheck missing'
elif [ ! -d "$h" ]; then echo 'homecheck not-directory'
elif [ ! -O "$h" ]; then echo 'homecheck not-yours'
else echo 'homecheck ok'; fi`;

/**
 * The perl of the hook needs `IO::Socket::UNIX` (which loads `IO::Select` for its connect timeout), both in Debian's
 * `perl-base`. This probe loads exactly those, so "the machine has perl" means "the hook can deliver by socket" and
 * a perl that lacks one reads as no perl.
 */
export const PERL_PROBE = "perl -MIO::Socket::UNIX -MIO::Select -e1";
