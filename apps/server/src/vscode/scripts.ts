import { SOCKET_PATH } from "@neo/host";
import { NeoError, type NeoErrorCode, VSCODE } from "@neo/shared";
import { type CodeServerPin, PINNED_URL_PREFIX } from "./pins.js";

// The programs neo runs on a machine (as the session's login user, over the terminal's ssh) to get a code-server going.
// Plain POSIX sh with curl or wget, sha256sum or shasum, tar, tmux or systemd-run: all there on Debian, Alpine (busybox)
// and, for the parts a test runs, on macOS. Each prints progress as `STEP <name>` lines and ends with one answer line:
//   OK <detail>            done
//   RUNNING <socket> <version> <heartbeat age s | -1> <seconds since start | -1>     (probe)
//   STOPPED                nothing is running (probe)
//   ERR <CODE> <text>      refused or failed; nothing half-done is left behind
//
// Where things live, in the home of the login user: `~/.local/share/neo/code-server/<version>/` (the unpacked release,
// with `.neo-sha256` as the proof the hash was checked), `~/.local/share/neo/code-server-data/` (0700: the editor's user
// data and extensions, a config that says `auth: none`, the log, and `state` with the socket, the mode and the process, so
// a restarted neo finds the server again) and `~/.local/share/neo/code-server-run/s` (the server's unix socket, in a 0700
// directory, mode 600). `code-server-data/used-by/` holds one empty file for each user of these folders (`host`, a
// machine's id, a saved server's id, and `before` for folders that were there without any), so that switching a saved
// server off takes nothing that another one uses.
//
// The server listens on that socket and on nothing else: "--auth none" is safe only because no other process, of this
// user's machine or the network, can open the socket. Only the login user (which neo's ssh is) can; neo reaches it with
// "ssh -L <socket here>:<this socket>".

const PROLOGUE = `
fail() { printf 'ERR %s %s\\n' "$1" "$2"; exit 1; }
case \${HOME:-} in /*) ;; *) fail NOHOME "the user has no home directory" ;; esac
case $HOME in *[!A-Za-z0-9_./-]*) fail NOHOME "the home directory has characters that cannot be used here" ;; esac
base=$HOME/.local/share/neo
data=$base/code-server-data
state=$data/state
run=$base/code-server-run
sock=$run/s
`;

/**
 * Is the server of the state file ours and alive: the user unit or the tmux session of that mode exists, its main process is
 * the one recorded when it started, that process was started with exactly our socket, and the socket is there. Anything else
 * (a stale state after an idle stop, a crash or a reboot; another program that took the place) is "not ours". Fails closed:
 * a machine that cannot tell (no /proc and no ps) never adopts a server it did not start in this very run.
 */
const OURS = `
mainpid() {
  case $1 in
  systemd)
    systemctl --user is-active --quiet neo-code-server 2>/dev/null || return 1
    systemctl --user show -p MainPID --value neo-code-server 2>/dev/null ;;
  tmux)
    tmux -L neo has-session -t =${VSCODE.TMUX_SESSION} 2>/dev/null || return 1
    tmux -L neo list-panes -t =${VSCODE.TMUX_SESSION} -F '#{pane_pid}' 2>/dev/null | head -n 1 ;;
  *) return 1 ;;
  esac
}
args_of() { if [ -r "/proc/$1/cmdline" ]; then tr '\\0' ' ' < "/proc/$1/cmdline"; else ps -o args= -p "$1" 2>/dev/null; fi; }
ours() {
  pid=$(mainpid "$1") || return 1
  case $pid in ""|0|*[!0-9]*) return 1 ;; esac
  [ "$pid" = "$2" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  case " $(args_of "$pid") " in *" --socket $sock "*) ;; *) return 1 ;; esac
  [ -S "$sock" ]
}
field() { sed -n "s/^$1=//p" "$state" 2>/dev/null | head -n 1; }
`;

/** What the machine is and has: operating system, CPU, the tools the install needs, how a server could be kept running. */
export const DETECT_SCRIPT = `# neo-vscode:detect
${PROLOGUE}
printf 'OS %s\\n' "$(uname -s 2>/dev/null)"
printf 'ARCH %s\\n' "$(uname -m 2>/dev/null)"
if command -v curl >/dev/null 2>&1; then echo 'FETCH curl'; elif command -v wget >/dev/null 2>&1; then echo 'FETCH wget'; else echo 'FETCH none'; fi
if command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; then echo 'HASH yes'; else echo 'HASH no'; fi
if command -v tar >/dev/null 2>&1; then echo 'TAR yes'; else echo 'TAR no'; fi
if command -v tmux >/dev/null 2>&1; then echo 'TMUX yes'; else echo 'TMUX no'; fi
sysd=no
if command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  # A user manager without lingering stops with the last login, and takes the server with it: tmux is the better home then.
  [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = yes ] && sysd=yes
fi
echo "SYSTEMD $sysd"
set -- $(df -Pk "$HOME" 2>/dev/null | tail -n 1)
echo "FREEKB \${4:-0}"
echo 'OK detected'
`;

/**
 * Downloads the pinned tarball, checks its size and SHA-256, unpacks it beside the final folder and moves it into place
 * (so a folder that exists is a whole, verified one). `sh -c <script> neo-script <version> <url> <sha256> <size> [any]`.
 * A hash that does not match is refused and nothing is kept. The fifth word is a seam for tests (`any` also allows
 * `file://`); the server never passes it.
 */
export const INSTALL_SCRIPT = `${PROLOGUE}
version=\${1:-}; url=\${2:-}; want=\${3:-}; size=\${4:-}
case $version in ""|*[!0-9.]*) fail ARGS "bad version" ;; esac
case $want in ""|*[!0-9a-f]*) fail ARGS "bad hash" ;; esac
[ \${#want} -eq 64 ] || fail ARGS "bad hash"
case $size in ""|*[!0-9]*) fail ARGS "bad size" ;; esac
case \${5:-} in any) proto='' ;; *) proto='--proto =https --proto-redir =https'; case $url in https://*) ;; *) fail ARGS "only https downloads" ;; esac ;; esac
umask 077
root=$base/code-server
final=$root/$version
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
if [ -x "$final/bin/code-server" ] && [ "$(cat "$final/.neo-sha256" 2>/dev/null)" = "$want" ]; then
  echo "OK $final"; exit 0
fi
command -v tar >/dev/null 2>&1 || fail NOTAR "tar is not installed on the machine"
if command -v curl >/dev/null 2>&1; then tool=curl; elif command -v wget >/dev/null 2>&1; then tool=wget; else fail NOFETCH "neither curl nor wget is installed on the machine"; fi
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then fail NOHASH "neither sha256sum nor shasum is installed on the machine"; fi
mkdir -p "$root" || fail DATA "cannot create $root"
set -- $(df -Pk "$root" 2>/dev/null | tail -n 1)
case \${4:-} in ""|*[!0-9]*) ;; *) [ "$4" -ge 1500000 ] || fail NOSPACE "less than 1.5 GB is free in the home directory of the user" ;; esac
tmp=$root/.tmp.$$
# A run that was killed (SIGKILL, a lost connection, a reboot) leaves its folder of 230 MB: sweep those whose process is gone.
for old in "$root"/.tmp.*; do
  [ -d "$old" ] || continue
  oldpid=\${old##*.tmp.}
  case $oldpid in ""|*[!0-9]*) rm -rf "$old"; continue ;; esac
  kill -0 "$oldpid" 2>/dev/null || rm -rf "$old"
done
rm -rf "$tmp"
mkdir "$tmp" || fail DATA "cannot create $tmp"
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
echo 'STEP download'
# Never more than the pinned size plus a little: a redirect to an endless body must not fill the home directory. The tool's
# own limit helps (curl); the cut is the guarantee (head), and the size check after it refuses the file.
cap=$((size + 1048576))
if [ "$tool" = curl ]; then
  curl -fsSL $proto --connect-timeout 15 --max-filesize "$cap" "$url" 2>"$tmp/err" | head -c "$cap" > "$tmp/pkg.tar.gz"
else
  wget -q -T 30 -O - "$url" 2>"$tmp/err" | head -c "$cap" > "$tmp/pkg.tar.gz"
fi
echo 'STEP verify'
got=$(wc -c < "$tmp/pkg.tar.gz" | tr -d ' ')
if [ "$got" != "$size" ]; then
  # curl refuses a file that announces more than the cap before it writes a byte: that is a wrong size, not a lost connection.
  grep -qiE 'maximum (allowed )?file size' "$tmp/err" 2>/dev/null && fail SIZE "the download is larger than the pinned $size bytes: refused"
  [ -s "$tmp/err" ] && fail DOWNLOAD "could not download it (does the machine have internet access?): $(head -n 1 "$tmp/err" | cut -c1-160)"
  fail SIZE "the download has $got bytes, not $size: refused"
fi
sum=$(sha "$tmp/pkg.tar.gz")
[ "$sum" = "$want" ] || fail HASH "the download does not match the pinned SHA-256: refused"
echo 'STEP unpack'
mkdir "$tmp/x" || fail DATA "cannot create $tmp/x"
tar -xzf "$tmp/pkg.tar.gz" -C "$tmp/x" --strip-components=1 || fail UNPACK "the download could not be unpacked"
[ -x "$tmp/x/bin/code-server" ] || fail UNPACK "the download has no bin/code-server"
printf '%s\\n' "$want" > "$tmp/x/.neo-sha256"
rm -rf "$final"
mv "$tmp/x" "$final" || fail DATA "cannot move the unpacked server into $final"
echo "OK $final"
`;

/**
 * Starts the server (`sh -c <script> neo-script <version> <idle seconds> <systemd|tmux> <tmux conf>`) on its unix socket, or
 * reuses the one that is ours and alive. "--auth none" is safe only because the socket (mode 600, in a 0700 directory of the
 * login user) is opened by no one but that user: neo's ssh forward, then the gateway's desktop-only route behind it. The
 * server also stops itself after the idle time ("--idle-timeout-seconds"), in case neo is gone.
 */
export const START_SCRIPT = `${PROLOGUE}${OURS}
version=\${1:-}; idle=\${2:-}; mode=\${3:-}; conf=\${4:-}
case $version in ""|*[!0-9.]*) fail ARGS "bad version" ;; esac
case $idle in ""|*[!0-9]*) fail ARGS "bad idle time" ;; esac
case $mode in systemd|tmux) ;; *) fail ARGS "bad mode" ;; esac
case $conf in *[!A-Za-z0-9_./-]*) fail ARGS "bad tmux settings path" ;; esac
case $conf in /*|"") ;; *) conf=$HOME/$conf ;; esac
umask 077
bin=$base/code-server/$version/bin/code-server
[ -x "$bin" ] || fail NOTINSTALLED "VS Code server $version is not installed on the machine"
[ \${#sock} -le ${VSCODE.SOCKET_PATH_MAX} ] || fail PATH "the path of the home directory is too long for a socket"
mkdir -p "$data/user" "$data/extensions" "$run" || fail DATA "cannot create $data"
chmod 700 "$data" "$run" 2>/dev/null
# The socket's directory is the whole protection: ours, not a link, and closed to everyone else.
if ! { [ -d "$run" ] && [ ! -L "$run" ] && [ -O "$run" ]; }; then fail DATA "$run is not a directory of this user"; fi
modes=$(ls -ld "$run" 2>/dev/null | cut -c1-10)
case $modes in
  d???------) ;;
  *) fail DATA "$run is open to other users" ;;
esac
log=$data/code-server.log
if [ -f "$state" ] && [ "$(field sock)" = "$sock" ] && ours "$(field mode)" "$(field pid)"; then
  echo "OK $sock reused"; exit 0
fi
stop_old() {
  systemctl --user stop neo-code-server >/dev/null 2>&1
  tmux -L neo kill-session -t =${VSCODE.TMUX_SESSION} >/dev/null 2>&1
  return 0
}
stop_old
rm -f "$state" "$sock"
printf 'auth: none\\ncert: false\\n' > "$data/config.yaml"
: > "$log"
cmd="exec $bin --socket $sock --socket-mode 600 --auth none --user-data-dir $data/user --extensions-dir $data/extensions --config $data/config.yaml --disable-telemetry --disable-update-check --idle-timeout-seconds $idle >>$log 2>&1"
echo 'STEP start'
case $mode in
systemd) systemd-run --user --quiet --collect --unit=neo-code-server --description='VS Code server (neod)' sh -c "$cmd" >/dev/null 2>&1 || fail START "systemd-run could not start the server" ;;
tmux)
  command -v tmux >/dev/null 2>&1 || fail NOTMUX "tmux is not installed on the machine"
  tmux -u -L neo -f "$conf" new-session -d -s ${VSCODE.TMUX_SESSION} "$cmd" || fail START "tmux could not start the server"
  ;;
esac
ready() { [ -S "$sock" ] && grep -q 'HTTP server listening' "$log"; }
i=0
while [ "$i" -lt 40 ]; do
  ready && break
  grep -q EADDRINUSE "$log" && break
  i=$((i + 1))
  sleep 1
done
# Ready means OUR server logged that it listens and its socket is there. It must then be provably ours (the process of the
# unit or session, started with this very socket): what is recorded below is what a later look relies on.
pid=
if ready; then pid=$(mainpid "$mode"); fi
if [ -z "$pid" ] || ! ours "$mode" "$pid"; then
  tail=$(tail -n 4 "$log" 2>/dev/null | tr '\\n' ' ' | cut -c1-300)
  stop_old
  rm -f "$sock"
  case $tail in *EADDRINUSE*) fail BUSY "the socket is in use on the machine" ;; esac
  fail START "the server did not come up: $tail"
fi
printf 'sock=%s\\nversion=%s\\nmode=%s\\nstarted=%s\\npid=%s\\n' "$sock" "$version" "$mode" "$(date +%s)" "$pid" > "$state"
echo "OK $sock"
`;

/**
 * Is a server running, and how long has nobody used it. `sh -c <script> neo-script [<user> [start]]`. A state that is not
 * ours or not alive (the server idled out or crashed, the machine rebooted, something else answers there) is deleted and
 * reported as stopped. A `user` of the folders is marked when it is about to start the server or finds it running.
 */
export const PROBE_SCRIPT = `# neo-vscode:probe
${PROLOGUE}${OURS}
mark() {
  case \${1:-} in ""|*[!A-Za-z0-9-]*) return 0 ;; esac
  # Folders without any mark are from before there were marks, somebody's: that is written down first, and no own mark is
  # made when it cannot be. A start marks before it installs, so what this user installs is never taken for that.
  if [ ! -d "$data/used-by" ] && { [ -e "$data" ] || [ -e "$base/code-server" ]; }; then
    ( umask 077; mkdir -p "$data/used-by" && : > "$data/used-by/before" ) 2>/dev/null || { rmdir "$data/used-by" 2>/dev/null; return 0; }
  fi
  ( umask 077; mkdir -p "$data/used-by" && : > "$data/used-by/$1" ) 2>/dev/null
  return 0
}
if [ "\${2:-}" = start ]; then mark "\${1:-}"; fi
[ -f "$state" ] || { echo STOPPED; exit 0; }
version=$(field version)
started=$(field started)
if [ "$(field sock)" != "$sock" ] || ! ours "$(field mode)" "$(field pid)"; then
  rm -f "$state"
  echo STOPPED
  exit 0
fi
now=$(date +%s)
case \${XDG_DATA_HOME:-} in /*) xdg=$XDG_DATA_HOME ;; *) xdg=$HOME/.local/share ;; esac
hb=$xdg/code-server/heartbeat
age=-1
if [ -f "$hb" ]; then
  m=$(stat -c %Y "$hb" 2>/dev/null || stat -f %m "$hb" 2>/dev/null)
  case $m in ""|*[!0-9]*) ;; *) age=$((now - m)) ;; esac
fi
since=-1
case $started in ""|*[!0-9]*) ;; *) since=$((now - started)) ;; esac
mark "\${1:-}"
echo "RUNNING $sock \${version:-unknown} $age $since"
`;

/** Stops whatever neo started (the user unit, the tmux session) and forgets the state and the socket. */
export const STOP_SCRIPT = `# neo-vscode:stop
${PROLOGUE}
systemctl --user stop neo-code-server >/dev/null 2>&1
tmux -L neo kill-session -t =${VSCODE.TMUX_SESSION} >/dev/null 2>&1
rm -f "$state" "$sock"
echo 'OK stopped'
`;

// ---- saved servers ------------------------------------------------------------------------------------------------

/**
 * `DETECT_SCRIPT`, whether something of what neod installs is there already (`PRESENT yes`), and whether neod's own key line
 * (`sh -c <script> neo-script <its comment>`) allows the forward already (`FORWARDS yes`).
 */
export const CHECK_SERVER_SCRIPT = `# neo-vscode:check
line=\${1:-}
${DETECT_SCRIPT}if [ -e "$base/code-server" ] || [ -e "$base/code-server-data" ]; then echo 'PRESENT yes'; fi
case $line in neod-*)
  if LC_ALL=C grep -a -q "^restrict,pty,port-forwarding .* $line[[:space:]]*\\$" "$HOME/.ssh/authorized_keys" 2>/dev/null; then echo 'FORWARDS yes'; fi ;;
esac
`;

/**
 * Stops the server and removes what neod installed for it in the user's home, and nothing else: the unpacked releases, the
 * editor's data folder neod made and the socket's folder. A VS Code or code-server of the user's own lives elsewhere.
 * `sh -c <script> neo-script <user>`: only what carries this user's mark and no other's is removed. Else it all stays, the
 * server is left running, only the mark goes, and the answer is `OK kept`.
 */
export const REMOVE_SCRIPT = `# neo-vscode:remove
${PROLOGUE}
who=\${1:-}
case $who in ""|*[!A-Za-z0-9-]*) fail ARGS "bad user of VS Code server" ;; esac
if [ -e "$base/code-server" ] || [ -e "$data" ]; then
  mine=no
  others=no
  for mark in "$data/used-by"/*; do
    case \${mark##*/} in
    "$who") mine=yes ;;
    '*') ;;
    *) others=yes ;;
    esac
  done
  if [ $mine = no ] || [ $others = yes ]; then
    rm -f -- "$data/used-by/$who"
    echo 'OK kept'
    exit 0
  fi
fi
systemctl --user stop neo-code-server >/dev/null 2>&1
tmux -L neo kill-session -t =${VSCODE.TMUX_SESSION} >/dev/null 2>&1
rm -rf -- "$base/code-server" "$data" "$run" || fail DATA "cannot remove the folders of VS Code server"
rmdir "$base" 2>/dev/null
echo 'OK removed'
`;

/** What a machine needs to keep the server running; said by the start and by the switch of a saved server. */
export const NO_KEEPER_MESSAGE =
	"VS Code server needs tmux (or systemd --user with lingering) on the machine to keep running; install tmux and try again";

/**
 * A saved server is a computer neod does not manage: of what a script there said only the code is taken, the sentence is
 * neod's (the machines' one, without the server's own words).
 */
const SERVER_SENTENCES: Readonly<Record<string, string>> = {
	NOHOME: "the home directory of the user cannot be used",
	ARGS: "the server refused what neod asked",
	NOTINSTALLED: "VS Code server is not installed on the server",
	PATH: "the path of the home directory is too long for a socket",
	DATA: "a folder of VS Code server in the home directory of the user cannot be used",
	BUSY: "the socket is in use on the server",
	NOTMUX: "tmux is not installed on the server",
	START:
		"VS Code server did not come up; its log on the server is ~/.local/share/neo/code-server-data/code-server.log",
	NOTAR: "tar is not installed on the server",
	NOFETCH: "neither curl nor wget is installed on the server",
	NOHASH: "neither sha256sum nor shasum is installed on the server",
	NOSPACE: "less than 1.5 GB is free in the home directory of the user",
	DOWNLOAD: "could not download it (does the server have internet access?)",
	SIZE: "the download does not have the pinned size: refused",
	HASH: "the download does not match the pinned SHA-256: refused",
	UNPACK: "the download could not be unpacked",
};

/** A failure of reading a server script's answer, in neod's words. */
export function serverRefusal(name: string, error: unknown): NeoError {
	if (error instanceof ScriptRefusal) {
		const sentence = SERVER_SENTENCES[error.scriptCode];
		return new ScriptRefusal(
			sentence ? error.scriptCode : "FAILED",
			sentence ?? `VS Code server could not be run on ${name}`,
		);
	}
	return new NeoError("UNAVAILABLE", `${name} gave no answer`);
}

// ---- what the machine said ----------------------------------------------------------------------------------------

const ERR_CODE: Record<string, NeoErrorCode> = {
	NOHOME: "INVALID",
	ARGS: "INVALID",
	HASH: "INVALID",
	SIZE: "INVALID",
	BUSY: "CONFLICT",
	PATH: "INVALID",
};

export type ScriptAnswer =
	| { kind: "ok"; detail: string }
	| { kind: "stopped" }
	| {
			kind: "running";
			/** The server's unix socket on the machine. */
			socket: string;
			version: string;
			heartbeatAgeSec: number | null;
			sinceStartSec: number | null;
	  };

/** A `NeoError` carrying the script's own sentence (already free of file content: it names tools, paths and sizes only). */
export class ScriptRefusal extends NeoError {
	constructor(
		readonly scriptCode: string,
		message: string,
	) {
		super(ERR_CODE[scriptCode] ?? "UNAVAILABLE", message);
		this.name = "ScriptRefusal";
	}
}

const seconds = (value: string): number | null => {
	const n = Number(value);
	return Number.isInteger(n) && n >= 0 ? n : null;
};

/** The answer line of a script's output: the last `OK`/`RUNNING`/`STOPPED`/`ERR` line wins. Throws `ScriptRefusal` for `ERR`. */
export function parseAnswer(stdout: string, stderr = ""): ScriptAnswer {
	const lines = stdout.split("\n").map((line) => line.trimEnd());
	for (const line of lines.reverse()) {
		const err = /^ERR ([A-Z]+) (.*)$/.exec(line);
		if (err?.[1] !== undefined)
			throw new ScriptRefusal(err[1], (err[2] ?? "").slice(0, 300));
		if (line === "STOPPED") return { kind: "stopped" };
		const running = /^RUNNING (\S{1,120}) (\S{1,40}) (-?\d+) (-?\d+)$/.exec(
			line,
		);
		if (running) {
			const socket = running[1] ?? "";
			// What goes into an ssh option later: an absolute path of plain characters, short enough for a socket.
			if (!SOCKET_PATH.test(socket) || socket.length > VSCODE.SOCKET_PATH_MAX)
				continue;
			return {
				kind: "running",
				socket,
				version: running[2] ?? "unknown",
				heartbeatAgeSec: seconds(running[3] ?? ""),
				sinceStartSec: seconds(running[4] ?? ""),
			};
		}
		const ok = /^OK (.{1,300})$/.exec(line);
		if (ok) return { kind: "ok", detail: ok[1] ?? "" };
	}
	const hint = stderr.trim().split("\n")[0]?.slice(0, 200);
	throw new NeoError(
		"UNAVAILABLE",
		`The machine gave no answer${hint ? `: ${hint}` : ""}`,
	);
}

export interface Detected {
	os: string;
	arch: string;
	fetch: "curl" | "wget" | "none";
	hash: boolean;
	tar: boolean;
	tmux: boolean;
	systemd: boolean;
	freeKb: number;
}

/** The `KEY value` lines of `DETECT_SCRIPT`. */
export function parseDetected(stdout: string): Detected {
	const values = new Map<string, string>();
	for (const line of stdout.split("\n")) {
		const match = /^([A-Z]+) (.{0,100})$/.exec(line.trimEnd());
		if (match?.[1]) values.set(match[1], match[2] ?? "");
	}
	const fetch = values.get("FETCH");
	return {
		os: values.get("OS") ?? "",
		arch: values.get("ARCH") ?? "",
		fetch: fetch === "curl" || fetch === "wget" ? fetch : "none",
		hash: values.get("HASH") === "yes",
		tar: values.get("TAR") === "yes",
		tmux: values.get("TMUX") === "yes",
		systemd: values.get("SYSTEMD") === "yes",
		freeKb: seconds(values.get("FREEKB") ?? "") ?? 0,
	};
}

/** The words after `neo-script` for the install: only a pinned URL can get through. */
export function installArgs(version: string, pin: CodeServerPin): string[] {
	if (!pin.url.startsWith(PINNED_URL_PREFIX))
		throw new NeoError(
			"INVALID",
			"Only the pinned VS Code release is downloaded",
		);
	return [version, pin.url, pin.sha256, String(pin.size)];
}

export const startArgs = (input: {
	version: string;
	idleSeconds: number;
	mode: "systemd" | "tmux";
	tmuxConf: string;
}): string[] => [
	input.version,
	String(input.idleSeconds),
	input.mode,
	input.tmuxConf,
];

/** The first thing a person must fix on a machine that cannot run the install, or null. */
export function missingToolMessage(found: Detected): string | null {
	if (found.fetch === "none")
		return "VS Code server needs curl or wget on the machine to download it; install one of them and try again";
	if (!found.hash)
		return "VS Code server needs sha256sum or shasum on the machine to check the download";
	if (!found.tar) return "VS Code server needs tar on the machine to unpack it";
	return null;
}
