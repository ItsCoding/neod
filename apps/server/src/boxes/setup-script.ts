import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { BoxId, NeoError } from "@neo/shared";

// The script a new box runs (the command the owner pastes downloads it and checks its SHA-256 first). It is made once per adoption
// and kept as text, so the checksum in the command stays true. It holds box 1's address and public keys and the checksum of the
// release, and no secret: the secret is the argument the owner gives it, and only its hash leaves the box (inside an HMAC).
//
// The text is a String.raw template: no dollar-brace and no backtick may appear in it (the shell parts use $(...) and plain $NAME).

export interface SetupScriptParams {
	/** Box 1's address as the new box reaches it: `https://192.168.1.10` or `http://192.168.1.10:8080`, no path. */
	panel: string;
	/** The id of the adoption (and of the box it makes). */
	adoption: string;
	/** The packed release box 1 gives: `neo-<version>-linux-<arch>.tar.gz`. */
	releaseFile: string;
	releaseSha256: string;
	arch: "amd64" | "arm64";
	/** Where box 1 connects from, as the new box will see it (1 to 8 IP literals). */
	panelAddresses: string[];
	controlKey: string;
	terminalKey: string;
	/** Docker's address ranges on this panel's server, so the new box gets the same ones. */
	docker?: DockerRanges;
}

export interface DockerRanges {
	pool?: string;
	proxy?: string;
	lan?: string;
}

/** Each range's installer flag and its setting in neo.env (install stage 72). */
const DOCKER_RANGES = [
	["pool", "--docker-pool", "NEO_DOCKER_POOL"],
	["proxy", "--docker-proxy-subnet", "NEO_DOCKER_PROXY_SUBNET"],
	["lan", "--docker-lan-subnet", "NEO_DOCKER_LAN_SUBNET"],
] as const;

/** The ranges this server runs Docker with; none on a server without Docker. */
export function dockerRangesFromEnv(
	env: Readonly<Record<string, string | undefined>>,
): DockerRanges {
	const ranges: DockerRanges = {};
	for (const [key, , setting] of DOCKER_RANGES) {
		const value = env[setting];
		if (value) ranges[key] = value;
	}
	return ranges;
}

function isIpv4Network(value: string): boolean {
	const [address = "", bits = "", ...rest] = value.split("/");
	return (
		rest.length === 0 &&
		isIP(address) === 4 &&
		/^\d{1,2}$/.test(bits) &&
		Number(bits) <= 32
	);
}

const PANEL = /^https?:\/\/[A-Za-z0-9][A-Za-z0-9.:[\]-]{0,253}$/;
const RELEASE_FILE =
	/^neo-[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}-linux-(?:amd64|arm64)\.tar\.gz$/;
const SHA256 = /^[0-9a-f]{64}$/;
const KEY = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/;

/** Every value is checked before it goes into a single-quoted assignment of the script, so none can end the quote. */
function checked(p: SetupScriptParams): void {
	const bad = (what: string): never => {
		throw new NeoError("INVALID", `The setup script cannot use this ${what}`);
	};
	if (!PANEL.test(p.panel)) bad("panel address");
	if (!BoxId.safeParse(p.adoption).success || p.adoption === "local")
		bad("adoption id");
	if (!RELEASE_FILE.test(p.releaseFile)) bad("release file");
	if (!SHA256.test(p.releaseSha256)) bad("release checksum");
	if (p.arch !== "amd64" && p.arch !== "arm64") bad("processor type");
	if (
		p.panelAddresses.length < 1 ||
		p.panelAddresses.length > 8 ||
		!p.panelAddresses.every((a) => isIP(a) !== 0)
	)
		bad("list of addresses");
	if (!KEY.test(p.controlKey) || !KEY.test(p.terminalKey)) bad("key");
	if (!Object.values(p.docker ?? {}).every(isIpv4Network))
		bad("Docker address range");
}

const TEMPLATE = String.raw`#!/bin/bash
# neo: turns this computer into a second server (a "box") of a neo panel. It was made for one adoption and holds no secret.
# Run it as root with the one-time secret of the command that downloaded it:  sudo bash neo-setup.sh SECRET [installer flags]
set -euo pipefail

PANEL='@PANEL@'
ADOPTION='@ADOPTION@'
RELEASE_FILE='@RELEASE_FILE@'
RELEASE_SHA256='@RELEASE_SHA256@'
RELEASE_ARCH='@ARCH@'
PANEL_ADDRESSES='@ADDRESSES@'
AGENT_KEY='@AGENT_KEY@'
TERMINAL_KEY='@TERMINAL_KEY@'
DOCKER_FLAGS='@DOCKER_FLAGS@'
OS_RELEASE=/etc/os-release
NEO_ENV=/etc/neo/neo.env
MACHINE_ID_FILE=/etc/machine-id
HOST_KEY_FILE=/etc/ssh/ssh_host_ed25519_key.pub
SSHD=/usr/sbin/sshd
MIN_FREE_KB=8388608
WORK=''

say() { printf '%s\n' "$*"; }
die() {
	printf 'neo setup: %s\n' "$*" >&2
	exit 1
}
cleanup() { [ -z "$WORK" ] || rm -rf "$WORK"; }

# What this computer must be before anything is downloaded: root, Debian 13, the processor type of the release, free space, and
# not already the panel itself. (Whether the panel accepts it is asked in preflight, once curl and openssl are there.)
check_machine() {
	local id version arch free
	[ "$(id -u)" -eq 0 ] || die "run this as root: sudo bash neo-setup.sh SECRET"
	id=$(sed -n 's/^ID=//p' "$OS_RELEASE" | head -n 1 | tr -d '"')
	version=$(sed -n 's/^VERSION_ID=//p' "$OS_RELEASE" | head -n 1 | tr -d '"')
	if [ "$id" != debian ] || [ "$version" != 13 ]; then
		die "this computer does not run Debian 13"
	fi
	arch=$(dpkg --print-architecture)
	if [ "$arch" != "$RELEASE_ARCH" ]; then
		die "this computer has a $arch processor; the panel has a release for $RELEASE_ARCH only"
	fi
	if [ -f "$NEO_ENV" ] && ! grep -qx 'NEO_ROLE=worker' "$NEO_ENV"; then
		die "this computer already runs the neo panel"
	fi
	free=$(df -Pk / | awk 'NR == 2 { print $4 }')
	if [ "$free" -lt "$MIN_FREE_KB" ]; then
		die "less than 8 GiB are free on /"
	fi
}

# curl and openssl are needed here; the installer brings what else it needs.
prepare_tools() {
	if ! command -v curl >/dev/null 2>&1 || ! command -v openssl >/dev/null 2>&1; then
		say "Installing curl and openssl."
		DEBIAN_FRONTEND=noninteractive apt-get update -qq
		DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl openssl
	fi
}

# The release comes from the panel, over a connection whose certificate is not checked (a fresh panel may have none that this
# computer trusts): its SHA-256 is part of this script, which was itself checked against the checksum in the command.
fetch_release() {
	WORK=$(mktemp -d /var/tmp/neo-setup.XXXXXX)
	say "Downloading the neo release from the panel."
	curl -fsS --insecure --max-time 3600 -o "$WORK/$RELEASE_FILE" "$PANEL/api/boxes/setup/$ADOPTION/release" ||
		die "the release could not be downloaded from the panel"
	printf '%s  %s\n' "$RELEASE_SHA256" "$WORK/$RELEASE_FILE" | sha256sum -c --status - ||
		die "the release does not match its checksum; nothing was installed"
	tar -xzf "$WORK/$RELEASE_FILE" -C "$WORK" || die "the release could not be unpacked"
	[ -f "$WORK/neo/install/install.sh" ] || die "the release has no installer"
}

# The keys file the installer reads: where the panel connects from, and the two public keys.
write_keys() {
	install -m 0600 /dev/null "$WORK/keys"
	{
		printf 'from %s\n' "$(printf '%s' "$PANEL_ADDRESSES" | tr ' ' ',')"
		printf 'agent %s\n' "$AGENT_KEY"
		printf 'terminal %s\n' "$TERMINAL_KEY"
	} >>"$WORK/keys"
}

run_installer() {
	say "Installing neo on this computer. This takes a few minutes."
	say "If the installer moves the network card into a bridge, it asks you to confirm from a second ssh session: sudo neo-net-confirm"
	# the panel's Docker ranges, split into words on purpose; flags you pass yourself come after them and win
	# shellcheck disable=SC2086
	bash "$WORK/neo/install/install.sh" --role worker --agent-keys "$WORK/keys" --release-archive "$WORK/$RELEASE_FILE" --yes $DOCKER_FLAGS "$@" ||
		die "the installer failed; the panel was not told"
}

machine_hash() {
	local mid
	mid=$(tr -d '[:space:]' <"$MACHINE_ID_FILE")
	printf 'neo-box-agent:%s' "$mid" | sha256sum | cut -c1-32
}

# The HMAC proof of a message, keyed with the SHA-256 of the secret (the secret itself is never sent).
proof() {
	local hash
	hash=$(printf '%s' "$1" | sha256sum | awk '{ print $1 }')
	printf '%s' "$2" | openssl dgst -sha256 -hmac "$hash" -hex | awk '{ print $NF }'
}

# Posts a JSON body to a route of this adoption and dies with the panel's reason unless it answers 200.
panel_post() {
	local reply code text
	reply=$(curl -sS --insecure --max-time 180 -X POST -H 'content-type: application/json' --data "$2" \
		-w '\n%{http_code}' "$PANEL/api/boxes/setup/$ADOPTION/$1") || die "the panel could not be reached"
	code=$(printf '%s' "$reply" | tail -n 1)
	if [ "$code" != 200 ]; then
		text=$(printf '%s' "$reply" | sed '$d' | tr -cd '[:print:]' | cut -c1-300)
		[ "$code" != 404 ] || text="$text. Ask the panel for a new command (Settings > Boxes) and run that one"
		die "the panel did not accept this computer ($code): $text"
	fi
}

# Asks the panel, before anything on this computer is touched, whether it may become this box. A computer that is a box already
# (its key files belong to that adoption) is refused here, so running a second command on it cannot lock it out of the panel.
preflight() {
	local mid
	mid=$(machine_hash)
	say "Asking the panel whether this computer may be added."
	panel_post check "$(printf '{"machineId":"%s","hmac":"%s"}' "$mid" "$(proof "$1" "$(printf 'neo-box-check\n%s' "$mid")")")"
}

# Tells the panel that this box is ready. The proof is an HMAC over the machine, the ssh port and the host key.
report() {
	local mid port key hmac body
	mid=$(machine_hash)
	port=$("$SSHD" -T 2>/dev/null | awk '$1 == "port" { print $2; exit }')
	key=$(awk '$1 == "ssh-ed25519" { print $1 " " $2; exit }' "$HOST_KEY_FILE")
	[ -n "$port" ] && [ -n "$key" ] || die "the ssh port or host key of this computer could not be read"
	hmac=$(proof "$1" "$(printf 'neo-box-ready\n%s\n%s\n%s' "$mid" "$port" "$key")")
	body=$(printf '{"machineId":"%s","port":%s,"hostKey":"%s","hmac":"%s"}' "$mid" "$port" "$key" "$hmac")
	say "Telling the panel that this computer is ready."
	panel_post ready "$body"
	say "Done. The panel now shows this computer as a box."
}

main() {
	local secret
	[ $# -ge 1 ] || die "usage: sudo bash neo-setup.sh SECRET [installer flags]"
	secret=$1
	shift
	printf '%s' "$secret" | grep -Eqx '[0-9a-f]{64}' || die "that is not the secret of a setup command"
	trap cleanup EXIT
	check_machine
	prepare_tools
	preflight "$secret"
	fetch_release
	write_keys
	run_installer "$@"
	report "$secret"
}

[ "$(printenv NEO_SETUP_NO_MAIN || true)" = 1 ] || main "$@"
`;

/** The script of one adoption. Same input, same text: its checksum is in the command. */
export function renderSetupScript(p: SetupScriptParams): string {
	checked(p);
	const values: Record<string, string> = {
		PANEL: p.panel,
		ADOPTION: p.adoption,
		RELEASE_FILE: p.releaseFile,
		RELEASE_SHA256: p.releaseSha256,
		ARCH: p.arch,
		ADDRESSES: p.panelAddresses.join(" "),
		AGENT_KEY: p.controlKey,
		TERMINAL_KEY: p.terminalKey,
		DOCKER_FLAGS: DOCKER_RANGES.map(([key, flag]) => {
			const value = p.docker?.[key];
			return value ? ` ${flag} ${value}` : "";
		}).join(""),
	};
	return TEMPLATE.replace(/@([A-Z0-9_]+)@/g, (_, name: string) => {
		const value = values[name];
		if (value === undefined)
			throw new Error(`setup script placeholder ${name}`);
		return value;
	});
}

export const sha256Hex = (text: string): string =>
	createHash("sha256").update(text).digest("hex");

/**
 * The command the owner copies. It downloads the script, checks it against its SHA-256 (so the download is safe even where the
 * certificate is not trusted), and runs it with the one-time secret. `--insecure` is only for the certificate; the checksum is not
 * optional: `sha256sum -c` must pass before `bash` runs the file.
 */
export function setupCommand(o: {
	panel: string;
	adoption: string;
	scriptSha256: string;
	secret: string;
}): string {
	return (
		`curl -fsS --insecure -o neo-setup.sh '${o.panel}/api/boxes/setup/${o.adoption}/script'` +
		` && echo '${o.scriptSha256}  neo-setup.sh' | sha256sum -c -` +
		` && sudo bash neo-setup.sh ${o.secret}`
	);
}
