import { FIND_CLAUDE } from "../claude-view/remote-paths.js";
import { MARKETPLACE_PATH } from "./plugin-package.js";

// The script of "Add a computer": `curl -fsS https://<panel>/memory/connect/<code> | sh`, on macOS and Linux. It adds neod's
// plugin list to Claude Code, installs the plugin, trades the one-time code for this computer's token and hands the token to
// `claude plugin configure` on standard input, so it is in no argument, environment, file of the script's or output. All of it
// is one function, called on the last line: a part that arrived alone does nothing. Plain POSIX sh.

const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;
const CODE = /^[A-Za-z0-9-]{1,64}$/;

const framed = (about: string, body: string) =>
	`#!/bin/sh\n${about}\nneod_connect() {\n${body}}\nneod_connect\n`;

const HEAD = `# neod: connect this computer to neod's memory.
# It adds neod's plugin "neo" to the Claude Code of your user and gives this computer its own access to neod.
# Nothing runs as administrator, no certificate is skipped. Besides Claude Code's own plugin settings, one file is written,
# ~/.config/neo/installation: a random id by which neod knows this computer again.
# Nothing runs until the whole script has arrived: the last line starts it.`;

const AGAIN =
	'Make a new command in neod: Memory, Computers, "Add a computer".';

const STEPS = String.raw`	say() { printf '%s\n' "$1"; }
	stop() { printf 'Stopped: %s\n' "$1" >&2; exit 1; }
	theirs() { printf '%s\n' "$1" | sed 's/^/    /' >&2; }
	certificate="does not accept neod's certificate at $url. If neod uses its own certificate authority, this computer has to trust it first (docs/memory-computers.md)."
	fetch_failed() {
		case $2 in
		*ertificate* | *CERT*) theirs "$2"; stop "Claude Code $certificate Nothing was connected." ;;
		*) theirs "$2"; stop "$1 Nothing was connected." ;;
		esac
	}

	case $(uname -s) in
	Darwin) platform=darwin ;;
	Linux) platform=linux ;;
	*) stop "this command is for macOS and Linux." ;;
	esac
	if [ -d "$HOME/.config/neo/claude-marketplace" ]; then
		stop "neod already manages Claude Code on this machine. Install or update the plugin from neod instead. Nothing was changed."
	fi
@FIND_CLAUDE@
	[ -n "$c" ] || stop "Claude Code is not installed (no claude command found). Install it, then run the command again (it works for 10 minutes)."

	# for the calls below only: Claude Code talks to neod and to no one else
	export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
	version=$("$c" --version </dev/null 2>/dev/null | sed -n 's/^\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)
	[ -n "$version" ] || stop "Claude Code did not say its version. Nothing was changed."
	major=$(printf '%s\n' "$version" | cut -d. -f1)
	minor=$(printf '%s\n' "$version" | cut -d. -f2)
	patch=$(printf '%s\n' "$version" | cut -d. -f3)
	if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 1 ]; } ||
		{ [ "$major" -eq 2 ] && [ "$minor" -eq 1 ] && [ "$patch" -lt 326 ]; }; then
		stop "Claude Code $version is too old: neod's memory needs 2.1.326 or newer. Update it (claude update), then run the command again. Nothing was changed."
	fi

	say "Connecting this computer to neod at $url."
	say "1/4  Adding neod's plugin list to Claude Code ..."
	if ! said=$("$c" plugin marketplace add "$url@MARKETPLACE@" --scope user </dev/null 2>&1); then
		case $said in
		*"source doesn't match"*)
			say "     An earlier entry of neod named another address. It is replaced."
			"$c" plugin marketplace remove neo-os </dev/null >/dev/null 2>&1
			said=$("$c" plugin marketplace add "$url@MARKETPLACE@" --scope user </dev/null 2>&1) ||
				fetch_failed "Claude Code could not reach neod's plugin list." "$said"
			;;
		*) fetch_failed "Claude Code could not reach neod's plugin list." "$said" ;;
		esac
	fi
	said=$("$c" plugin marketplace update neo-os </dev/null 2>&1) ||
		fetch_failed "Claude Code could not fetch neod's plugin list." "$said"

	say "2/4  Installing the plugin \"neo\" ..."
	said=$("$c" plugin install neo@neo-os --scope user </dev/null 2>&1) ||
		fetch_failed "Claude Code could not install the plugin." "$said"
	# installed before: take the newer version and switch it on (both say no when there is nothing to do)
	"$c" plugin update neo@neo-os --scope user </dev/null >/dev/null 2>&1
	"$c" plugin enable neo@neo-os --scope user </dev/null >/dev/null 2>&1

	say "3/4  Getting this computer's own access from neod ..."
	name=$(uname -n | cut -d. -f1 | tr -cd 'A-Za-z0-9 _-' | cut -c1-60)
	[ -n "$name" ] || name=computer
	# not exported, also where the environment already has these names
	unset reply token said installation more
	# the random id of this installation, made once and kept: neod knows the computer again by it, to hold back only
	id_file="$HOME/.config/neo/installation"
	[ -f "$id_file" ] || (umask 077; mkdir -p "$HOME/.config/neo" &&
		od -An -N16 -tx1 /dev/urandom | tr -d ' \n' >"$id_file") >/dev/null 2>&1
	installation=$(tr -cd '0-9a-f' 2>/dev/null <"$id_file" | cut -c1-32)
	more=
	[ ${"$"}{#installation} -ne 32 ] || more=",\"installation\":\"$installation\""
	reply=$(printf '{"v":1,"code":"%s","name":"%s","platform":"%s"%s}' "$code" "$name" "$platform" "$more" |
		curl -sS --max-time 30 -H 'content-type: application/json' --data-binary @- -w '\n%{http_code}' "$url/api/memory/device/connect")
	case $? in
	0) ;;
	35 | 51 | 60) stop "this computer $certificate" ;;
	*) stop "this computer could not reach neod at $url. Nothing was connected; run the command again (it works for 10 minutes)." ;;
	esac
	http=$(printf '%s\n' "$reply" | tail -n 1)
	case $http in
	200) ;;
	401) stop "this command was already used or has expired. @AGAIN@" ;;
	429) stop "neod had too many tries from this address. Wait 15 minutes. @AGAIN@" ;;
	503) stop "neod cannot take a new computer right now. Look at the Memory app in neod, then try again." ;;
	*) stop "neod answered $http. Nothing was connected." ;;
	esac
	token=$(printf '%s\n' "$reply" | sed -n 's/.*"token":"\([A-Za-z0-9_-]*\)".*/\1/p' | head -n 1)
	unset reply
	[ -n "$token" ] || stop "neod's answer was not understood. Nothing was saved."

	say "4/4  Saving the address and the access in Claude Code's plugin settings ..."
	# on standard input: never an argument, never a file of this script
	printf '{"memory_url":"%s","memory_token":"%s"}' "$url" "$token" |
		"$c" plugin configure neo@neo-os --values-stdin >/dev/null 2>&1 ||
		stop "Claude Code could not save the settings. Remove \"$name\" in neod under Memory, Computers, then make a new command."
	unset token

	say ""
	say "Done. This computer is connected as \"$name\"."
	say "Start Claude Code in a project folder: it asks there whether neod should remember the project."
	say "No conversation is sent before you answer Yes."
	say ""
	say "A newer version of the plugin: switch on updates for neo-os in /plugin, Marketplaces, or run"
	say "    claude plugin marketplace update neo-os && claude plugin update neo@neo-os"
	say "Remove everything again:"
	say "    claude plugin marketplace remove neo-os"
`;

const HEAD_CLI = `# neod: put the neod command on this computer and, with a code, connect it to neod's memory.
# One file goes into ~/.local/bin, checked against the checksum below. Nothing runs as administrator.
# Nothing runs until the whole script has arrived: the last line starts it.`;

const SHA = /^[0-9a-f]{64}$/;

/** Fetches the command and puts it into ~/.local/bin; what connects the computer is the command itself. */
const INSTALL = String.raw`	say() { printf '%s\n' "$1"; }
	stop() { printf 'Stopped: %s\n' "$1" >&2; exit 1; }
	case $(uname -s) in
	Darwin) platform=darwin ;;
	Linux) platform=linux ;;
	*) stop "this command is for macOS and Linux." ;;
	esac
	case $(uname -m) in
	x86_64 | amd64) arch=amd64 ;;
	arm64 | aarch64) arch=arm64 ;;
	*) stop "this kind of processor is not supported." ;;
	esac
	case $platform-$arch in
@SUMS@
	esac
	dir="$HOME/.local/bin"
	mkdir -p "$dir" || stop "$dir could not be made. Nothing was installed."
	[ ! -d "$dir/neod" ] || stop "$dir/neod is a folder. Nothing was installed."
	part="$dir/.neod.$$"
	# stopped half way (Ctrl-C, a closed window): the half-loaded file goes
	trap 'rm -f "$part"' EXIT
	trap 'exit 130' INT TERM HUP
	if ! curl -fsS --max-time 600 -o "$part" "$url/memory/cli/neod-$platform-$arch"; then
		rm -f "$part"
		stop "the neod command could not be fetched. Nothing was installed."
	fi
	if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum <"$part"); else got=$(shasum -a 256 <"$part"); fi
	if [ "${"$"}{got%% *}" != "$want" ]; then
		rm -f "$part"
		stop "what arrived does not match its checksum. Nothing was installed."
	fi
	chmod 755 "$part" || { rm -f "$part"; stop "the command could not be saved. Nothing was installed."; }
	# it has to run here before it takes the place of anything
	"$part" version >/dev/null 2>&1 || { rm -f "$part"; stop "the command does not run on this computer. Nothing was installed."; }
	[ ! -e "$dir/neod" ] || say "$dir/neod was there already and is replaced."
	mv -f "$part" "$dir/neod" || { rm -f "$part"; stop "the command could not be saved. Nothing was installed."; }
	say "The neod command is in $dir/neod."
`;

function installSteps(
	origin: string,
	sums: Readonly<Record<string, string>>,
): string {
	const cases = Object.entries(sums).map(([name, sum]) => {
		if (!/^neod-(linux|darwin)-(amd64|arm64)$/.test(name) || !SHA.test(sum))
			throw new Error("Not a file of the neod command");
		return `\t${name.slice("neod-".length)}) want='${sum}' ;;`;
	});
	return `\turl='${origin}'\n${INSTALL.replace("@SUMS@", () => cases.join("\n"))}`;
}

/** The script that only installs the command, for a computer that is connected already. */
export function installScript(input: {
	origin: string;
	sums: Readonly<Record<string, string>>;
}): string {
	if (!ORIGIN.test(input.origin)) throw new Error("Not an address of neod");
	return framed(
		HEAD_CLI,
		`${installSteps(input.origin, input.sums)}	"$dir/neod" status\n`,
	);
}

/**
 * The script for a code that is open. Throws when the address or the code is not what neod makes. With the checksums of the
 * `neod` command it installs that and lets it connect; without them it connects by itself.
 */
export function connectScript(input: {
	origin: string;
	code: string;
	sums?: Readonly<Record<string, string>>;
}): string {
	if (!ORIGIN.test(input.origin)) throw new Error("Not an address of neod");
	if (!CODE.test(input.code)) throw new Error("Not a code of neod");
	if (input.sums)
		return framed(
			HEAD_CLI,
			// on standard input, so the code is in no process list
			`	code='${input.code}'\n${installSteps(input.origin, input.sums)}	printf '%s' "$code" | "$dir/neod" connect --code-stdin "$url" || exit 1\n`,
		);
	const steps = STEPS.replace("@FIND_CLAUDE@", () => FIND_CLAUDE)
		.replaceAll("@MARKETPLACE@", MARKETPLACE_PATH)
		.replaceAll("@AGAIN@", AGAIN.replaceAll('"', '\\"'));
	return framed(
		HEAD,
		`	url='${input.origin}'\n	code='${input.code}'\n${steps}`,
	);
}

/** What a code gets that is used up, too old or was never made: it says so and does nothing. */
export function expiredScript(): string {
	return framed(
		HEAD,
		`	echo 'Stopped: this command was already used or has expired. Nothing was changed.' >&2\n	echo '${AGAIN}' >&2\n	exit 1\n`,
	);
}
