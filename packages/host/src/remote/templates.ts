import { remoteCommand } from "../quote.js";

// What runs on another server (B6). Nothing of a request is ever part of a script's text or of a command line that is not quoted:
//
//  - the scripts below are constants. They are sent on standard input to `sh -s -- <arguments>`, and every argument is quoted by
//    `shellQuote` (through `remoteCommand`), the one function that builds a remote command line;
//  - a script reads its arguments as `$1`, `$2`, ... and always uses them in double quotes, after `--` where a command takes options;
//  - the one command that is not a script, `docker exec`, is built word by word through `remoteCommand` too.

/** `sh -s -- <arguments>`, each word quoted: the script itself comes on standard input. */
export const scriptCommand = (args: readonly string[] = []): string =>
	remoteCommand("sh", "-s", "--", ...args);

/** A container name or id as Docker takes it. Anything else is refused before a command line is made. */
const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** `docker exec [-i] <container> <argv…>` (with `sudo -n` in front when needed), every word quoted. */
export function dockerExecCommand(
	container: string,
	argv: readonly string[],
	opts: { sudo: boolean; interactive: boolean },
): string {
	if (!CONTAINER.test(container))
		throw new Error("not a valid container name or id");
	if (argv.length === 0) throw new Error("a command is required");
	return remoteCommand(
		...(opts.sudo ? ["sudo", "-n"] : []),
		"docker",
		"exec",
		...(opts.interactive ? ["-i"] : []),
		container,
		...argv,
	);
}

/** `key=value` lines about the server. Nothing in it needs more than the SSH user. */
export const TEST_SCRIPT = `
printf 'uid=%s\\n' "$(id -u 2>/dev/null)"
os=$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release 2>/dev/null | head -n 1 | tr -d '"')
[ -n "$os" ] || os=$(uname -sr 2>/dev/null)
printf 'system=%s\\n' "$os"
if command -v rsync >/dev/null 2>&1; then echo rsync=1; else echo rsync=0; fi
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then echo docker=1; else echo docker=0; fi
if sudo -n true >/dev/null 2>&1; then echo sudo=1; else echo sudo=0; fi
if sudo -n docker info >/dev/null 2>&1; then echo dockersudo=1; else echo dockersudo=0; fi
`;

/**
 * The folders below `$1` (the home folder when it is empty), as NUL separated records: `P`, the real path; then for each folder
 * `r` or `u` (readable or not) and its name; `T` and an empty record when there were more than 2000. A name may hold anything but
 * NUL, so nothing is split on newlines.
 */
export const BROWSE_SCRIPT = `
p=$1
[ -n "$p" ] || p=$HOME
cd -- "$p" 2>/dev/null || { printf 'cannot open %s\\n' "$p" >&2; exit 3; }
printf 'P\\0%s\\0' "$(pwd -P)"
n=0
for d in .[!.]*/ ..?*/ */; do
  [ -d "$d" ] || continue
  n=$((n + 1))
  if [ "$n" -gt 2000 ]; then printf 'T\\0\\0'; break; fi
  d=\${d%/}
  if [ -r "$d" ] && [ -x "$d" ]; then f=r; else f=u; fi
  printf '%s\\0%s\\0' "$f" "$d"
done
`;

/**
 * The Go template of \`docker inspect\`: one JSON object per container, without environment values and without any label but the
 * compose ones and the five that Coolify sets on every container it deploys (a label that is not there reads as an empty string).
 *
 * Docker runs a template against its typed answer first (`.ID`, not the JSON key `.Id`). When that fails for any reason it quietly
 * runs it again on the raw JSON (a map where a missing key is an error: no `.Config.ExposedPorts` when the container exposes
 * nothing) and reports only the second failure. So every field here is the typed one, and a container that still cannot be read
 * with it is read again with `PS_TEMPLATE`.
 */
const INSPECT_TEMPLATE =
	'{"id":{{json .ID}},"name":{{json .Name}},"image":{{json .Config.Image}},"running":{{json .State.Running}},' +
	'"project":{{json (index .Config.Labels "com.docker.compose.project")}},' +
	'"service":{{json (index .Config.Labels "com.docker.compose.service")}},' +
	'"workdir":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},' +
	'"coolifyManaged":{{json (index .Config.Labels "coolify.managed")}},' +
	'"coolifyProject":{{json (index .Config.Labels "coolify.projectName")}},' +
	'"coolifyResource":{{json (index .Config.Labels "coolify.resourceName")}},' +
	'"coolifyEnvironment":{{json (index .Config.Labels "coolify.environmentName")}},' +
	'"coolifyType":{{json (index .Config.Labels "coolify.type")}},' +
	'"mounts":{{json .Mounts}},"ports":{{json .Config.ExposedPorts}},' +
	'"envKeys":[{{range $i, $e := .Config.Env}}{{if $i}},{{end}}{{json (index (split $e "=") 0)}}{{end}}]}';

/**
 * What \`docker ps\` knows of a container, in the shape of \`INSPECT_TEMPLATE\` without the mounts, ports and environment, and marked
 * \`partial\`. It is the second try for a container whose inspect failed: the list of containers is \`docker ps\`'s own answer, so it
 * can still name it, and one odd container is then reported by name and not a failure of the whole scan.
 */
const PS_TEMPLATE =
	'{"id":{{json .ID}},"name":{{json .Names}},"image":{{json .Image}},"running":{{json (eq .State "running")}},"partial":true,' +
	'"project":{{json (.Label "com.docker.compose.project")}},' +
	'"service":{{json (.Label "com.docker.compose.service")}},' +
	'"workdir":{{json (.Label "com.docker.compose.project.working_dir")}},' +
	'"coolifyManaged":{{json (.Label "coolify.managed")}},' +
	'"coolifyProject":{{json (.Label "coolify.projectName")}},' +
	'"coolifyResource":{{json (.Label "coolify.resourceName")}},' +
	'"coolifyEnvironment":{{json (.Label "coolify.environmentName")}},' +
	'"coolifyType":{{json (.Label "coolify.type")}}}';

/**
 * The end of both scans: \`$ids\` are full container ids (hex, checked by the scripts), each inspected alone. A container that cannot
 * be inspected (a failing template, or one that is gone by now, a \`--rm\` container that exited since the list) gets one more try
 * with \`docker ps\`: what that prints is a \`partial\` line, and nothing printed means the container is gone (not a failure). Only
 * a \`docker ps\` that fails is one (its message is on stderr).
 */
const READ_CONTAINERS = `for id in $ids; do
  if line=$($d inspect --format '${INSPECT_TEMPLATE}' "$id" 2>/dev/null) && [ -n "$line" ]; then
    printf '%s\\n' "$line"
    continue
  fi
  line=$($d ps -a --no-trunc --filter "id=$id" --format '${PS_TEMPLATE}') || exit 1
  [ -z "$line" ] || printf '%s\\n' "$line"
done`;

/** \`$1\` is \`sudo\` when docker needs it. First line: \`docker compose ls\` as JSON; then one JSON line per compose container. */
export const PROJECTS_SCRIPT = `
d="docker"
[ "$1" = sudo ] && d="sudo -n docker"
$d compose ls --all --format json 2>/dev/null | head -n 1
echo
ids=$($d ps -aq --no-trunc --filter label=com.docker.compose.project) || exit 1
[ -n "$ids" ] || exit 0
${READ_CONTAINERS}
`;

/**
 * \`$1\` is \`sudo\` when docker needs it. One JSON line (the same as the compose containers') per container that has no
 * \`com.docker.compose.project\` label, i.e. one that was started with \`docker run\`. The list is cut down to those first (the
 * parser checks it again), so no compose container is inspected twice.
 */
export const STANDALONE_SCRIPT = `
d="docker"
[ "$1" = sudo ] && d="sudo -n docker"
rows=$($d ps -a --no-trunc --format '{{.ID}} {{.Label "com.docker.compose.project"}}') || exit 1
ids=$(printf '%s\\n' "$rows" | awk 'NF == 1 && $1 ~ /^[0-9a-f]+$/ { print $1 }')
[ -n "$ids" ] || exit 0
${READ_CONTAINERS}
`;

/**
 * \`$1\` is \`sudo\` when needed, \`$2\` the container's name, \`$3\` stop or start. The name comes after \`--\`, so that nothing is an
 * option; a name that starts with a dash is refused first.
 */
export const CONTAINER_SCRIPT = `
case "$3" in stop|start) ;; *) exit 64 ;; esac
case "$2" in ""|-*) exit 64 ;; esac
s=
[ "$1" = sudo ] && s='sudo -n'
exec $s docker "$3" -- "$2"
`;

/** `$1` is the line a person typed. It is the argument of a second shell, never part of this script. */
export const COMMAND_SCRIPT = `exec sh -c "$1"`;

/** \`$1\` is \`sudo\` when needed, \`$2\` the compose project, \`$3\` stop or start, the rest the services (all of them when none). */
export const COMPOSE_SCRIPT = `
case "$3" in stop|start) ;; *) exit 64 ;; esac
s=
[ "$1" = sudo ] && s='sudo -n'
p=$2
a=$3
shift 3
exec $s docker compose -p "$p" "$a" "$@"
`;

/** `$1` is \`sudo\` when needed, `$2` the path to move, `$3` its new name (which must not exist). Nothing to move is not an error. */
export const MOVE_SCRIPT = `
s=
[ "$1" = sudo ] && s='sudo -n'
if ! $s test -e "$2" && ! $s test -L "$2"; then exit 0; fi
if $s test -e "$3" || $s test -L "$3"; then printf '%s exists\\n' "$3" >&2; exit 4; fi
exec $s mv -- "$2" "$3"
`;

/**
 * `$1` is `sudo` when root is needed (the SSH user's own `test` comes first), the rest are paths. Prints each one that is a folder,
 * one per line, and nothing else. Read only: `test -d` and nothing that writes; a path that is not there is not an error.
 */
export const DIRS_SCRIPT = `
s=
[ "$1" = sudo ] && s='sudo -n'
shift
for p in "$@"; do
  if test -d "$p" || { [ -n "$s" ] && $s test -d "$p" 2>/dev/null; }; then printf '%s\\n' "$p"; fi
done
exit 0
`;

/**
 * The file systems that hold the paths `$@` (the SSH user's home when there are none), one line of `df -Pk` each without its
 * header. Read only: `df` and nothing else. A path that does not exist is skipped; `df` itself missing is a failure.
 */
export const DF_SCRIPT = `
command -v df >/dev/null 2>&1 || { echo 'df is missing' >&2; exit 127; }
[ "$#" -gt 0 ] || set -- "$HOME"
for p in "$@"; do
  LC_ALL=C df -Pk -- "$p" 2>/dev/null | sed 1d
done
exit 0
`;
