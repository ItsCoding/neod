import { isDockerImageRef, NeoError } from "@neo/shared";
import { assertDockerName } from "./ids.js";

// Reading a Docker volume without writing to it and without the Engine socket (D1): a throwaway container, started through
// the Docker CLI, with the volume mounted read-only at /v, no network, a read-only root, no capabilities but the one that lets
// root read any file, and a fixed script. The script takes the operation, the path and a limit as arguments: they are data,
// never code (the script is one fixed string, the arguments are only ever inside double quotes). Everything the script
// prints is parsed strictly; names come back as hex, so a name with a line break or an escape cannot forge a line.

/** What the container is labelled with (a leftover one can be found and removed by label). */
export const VOLUME_BROWSER_LABEL = "dev.neo.volume-browser";
export const VOLUME_MOUNT = "/v";
export const VOLUME_PROTOCOL = "NEOVOL1";

/**
 * `sh -c` script; `$1` is the operation (`list`, `read` or `range`), `$2` the path inside the container (under /v), `$3`
 * the most entries a listing may hold, and for `range` `$4` the first byte and `$5` how many. busybox applets only (the backup
 * tool's image is alpine): `realpath`, `stat`, `od`, `tr`, `head`, `dd`.
 * A file's header says its size and what tells one version of it from another (modification time, change time, inode).
 * `read` and `range` open the file first and take these from what they have open (`/proc/self/fd/3`), so they are of the
 * bytes that follow, also when an app renames another file over this one at that moment. In `range`, `dd` with `count=0`
 * copies nothing and only moves to the first byte (busybox seeks there, it does not read up to it).
 * No `--` is given to any of them: older busybox applets do not parse options, and every path here starts with `/v` or `./`,
 * so none can be read as an option.
 * A path whose real path differs from the path given (a link anywhere in it) is refused, so a link inside the volume
 * cannot lead out of it; even if one were swapped in later, the container sees nothing but its own read-only image and the volume.
 */
export const VOLUME_READ_SCRIPT = `
op=$1; p=$2; max=$3
fail() { echo "${VOLUME_PROTOCOL} ERR $1"; exit 0; }
[ -e "$p" ] || [ -L "$p" ] || fail NOT_FOUND
real=$(realpath "$p" 2>/dev/null) || fail NOT_FOUND
[ "$real" = "$p" ] || fail LINK
case "$op" in
list)
  [ -d "$p" ] || fail NOT_DIR
  echo "${VOLUME_PROTOCOL} LIST"
  cd "$p" || fail NOT_FOUND
  n=0
  for f in ./* ./.[!.]* ./..?*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    n=$((n+1))
    if [ "$n" -gt "$max" ]; then echo TRUNCATED; break; fi
    m=$(stat -c '%f %s %Y' "$f") || continue
    h=$(printf %s "\${f#./}" | od -An -v -tx1 | tr -d ' \\n')
    echo "E $m $h"
  done
  echo END
  ;;
read)
  [ -f "$p" ] && [ ! -L "$p" ] || fail NOT_FILE
  exec 3< "$p"
  s=$(stat -L -c '%s %Y %Z %i' /proc/self/fd/3) || fail NOT_FOUND
  echo "${VOLUME_PROTOCOL} FILE $s"
  exec head -c "\${s%% *}" <&3
  ;;
range)
  [ -f "$p" ] && [ ! -L "$p" ] || fail NOT_FILE
  exec 3< "$p"
  s=$(stat -L -c '%s %Y %Z %i' /proc/self/fd/3) || fail NOT_FOUND
  echo "${VOLUME_PROTOCOL} FILE $s"
  dd bs=1 skip="$4" count=0 <&3 2>/dev/null || exit 1
  exec head -c "$5" <&3
  ;;
*) fail BAD_OP ;;
esac
`.trim();

export interface VolumeReadSpec {
	/** `repo@sha256:<digest>` (the backup tool's image: it has the applets the script needs). */
	image: string;
	volume: string;
	op: "list" | "read" | "range";
	/** Only for `range`: the first byte and how many. */
	offset?: number;
	length?: number;
	/** Inside the volume: "/" is its top. Absolute, normalised, no NUL or control character. */
	path: string;
	/** Most entries a listing may hold (the script says `TRUNCATED` after that many). */
	maxEntries: number;
}

/** Why `path` cannot be handed to the script, or null. */
export function volumePathProblem(path: string): string | null {
	if (path.length === 0 || path.length > 4096)
		return "the path is empty or too long";
	if (!path.startsWith("/")) return "the path must be absolute";
	if (path !== "/" && path.endsWith("/"))
		return "the path must not end with a slash";
	if (path.includes("//")) return "the path must not contain //";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
	if (/[\u0000-\u001f\u007f]/.test(path))
		return "the path must not contain control characters";
	if (path.split("/").some((part) => part === "." || part === ".."))
		return "the path must not contain . or ..";
	return null;
}

/** The whole `docker` argv of one read. Every value is checked here; none is ever put into the script's text. */
export function volumeReadArgs(
	spec: VolumeReadSpec,
	containerName: string,
): string[] {
	if (!isDockerImageRef(spec.image))
		throw new NeoError("INVALID", "not a valid image reference");
	assertDockerName(spec.volume, "volume name");
	assertDockerName(containerName, "container name");
	const problem = volumePathProblem(spec.path);
	if (problem) throw new NeoError("INVALID", problem);
	if (
		!Number.isInteger(spec.maxEntries) ||
		spec.maxEntries < 1 ||
		spec.maxEntries > 100_000
	)
		throw new NeoError("INVALID", "not a valid entry limit");
	const part = spec.op === "range" ? [spec.offset, spec.length] : [];
	if (part.some((n) => !Number.isSafeInteger(n) || (n as number) < 0))
		throw new NeoError("INVALID", "not a valid range");
	return [
		"run",
		"--rm",
		"--name",
		containerName,
		// Browsing must not start a download: the image is there from the first backup, or the browser says so.
		"--pull",
		"never",
		"--network",
		"none",
		"--read-only",
		"--cap-drop",
		"ALL",
		"--cap-add",
		"DAC_READ_SEARCH",
		"--security-opt",
		"no-new-privileges",
		"--pids-limit",
		"128",
		"--memory",
		"256m",
		// What the container prints is a file of the volume (a key, a database): the daemon must not copy it into its log.
		"--log-driver",
		"none",
		"--label",
		`${VOLUME_BROWSER_LABEL}=1`,
		"--user",
		"0:0",
		// readonly: the container cannot write; volume-nocopy: it does not fill an empty volume from the image.
		"--mount",
		`type=volume,source=${spec.volume},target=${VOLUME_MOUNT},readonly,volume-nocopy`,
		"--entrypoint",
		"sh",
		spec.image,
		"-c",
		VOLUME_READ_SCRIPT,
		"sh",
		spec.op,
		`${VOLUME_MOUNT}${spec.path === "/" ? "" : spec.path}`,
		String(spec.maxEntries),
		...part.map(String),
	];
}

export type VolumeHeader =
	| { kind: "list" }
	/** `version`: modification time, change time and inode as one text; it differs when the file was changed or replaced. */
	| { kind: "file"; size: number; version: string }
	| {
			kind: "error";
			code: "NOT_FOUND" | "LINK" | "NOT_DIR" | "NOT_FILE" | "BAD_OP";
	  };

/** The first line the script prints, or null when it is not one. */
export function parseVolumeHeader(line: string): VolumeHeader | null {
	const parts = line.split(" ");
	if (parts[0] !== VOLUME_PROTOCOL) return null;
	if (parts.length === 2 && parts[1] === "LIST") return { kind: "list" };
	const file = /^FILE (\d{1,16}) (-?\d{1,12}) (-?\d{1,12}) (\d{1,20})$/.exec(
		parts.slice(1).join(" "),
	);
	if (file)
		return {
			kind: "file",
			size: Number(file[1]),
			version: `${file[2]}.${file[3]}.${file[4]}`,
		};
	if (
		parts.length === 3 &&
		parts[1] === "ERR" &&
		/^(NOT_FOUND|LINK|NOT_DIR|NOT_FILE|BAD_OP)$/.test(parts[2] ?? "")
	)
		return {
			kind: "error",
			code: parts[2] as Extract<VolumeHeader, { kind: "error" }>["code"],
		};
	return null;
}

export interface VolumeListed {
	name: string;
	type: "file" | "dir" | "link" | "other";
	size: number;
	/** Epoch ms. */
	mtime: number;
}

export interface VolumeListing {
	entries: VolumeListed[];
	truncated: boolean;
	/** Entries whose name is not text, or holds a control character or a slash: they are counted, not shown. */
	unshown: number;
}

const TYPE_BITS = 0o170000;
const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * The lines after the header of a listing. Strict: a line that is not `E <mode hex> <size> <mtime> <name hex>`, `TRUNCATED`
 * or the closing `END` is a refusal (INTERNAL), and so is a listing without its `END` (the container was cut off).
 */
export function parseVolumeListing(lines: readonly string[]): VolumeListing {
	const entries: VolumeListed[] = [];
	let truncated = false;
	let unshown = 0;
	let ended = false;
	for (const line of lines) {
		if (ended) throw new NeoError("INTERNAL", "unexpected output after END");
		if (line === "END") {
			ended = true;
			continue;
		}
		if (line === "TRUNCATED") {
			truncated = true;
			continue;
		}
		const m =
			/^E ([0-9a-f]{1,8}) (\d{1,16}) (-?\d{1,12}) ([0-9a-f]{2,510})$/.exec(
				line,
			);
		if (!m || (m[4] as string).length % 2 !== 0)
			throw new NeoError("INTERNAL", "unexpected output in the listing");
		const mode = Number.parseInt(m[1] as string, 16);
		let name: string;
		try {
			name = decoder.decode(Buffer.from(m[4] as string, "hex"));
		} catch {
			unshown += 1;
			continue;
		}
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
		if (name.includes("/") || /[\u0000-\u001f\u007f]/.test(name)) {
			unshown += 1;
			continue;
		}
		const bits = mode & TYPE_BITS;
		entries.push({
			name,
			type:
				bits === 0o100000
					? "file"
					: bits === 0o040000
						? "dir"
						: bits === 0o120000
							? "link"
							: "other",
			size: Number(m[2]),
			// a time before 1970 is shown as 1970
			mtime: Math.max(0, Number(m[3]) * 1000),
		});
	}
	if (!ended)
		throw new NeoError("INTERNAL", "the listing was cut off before its end");
	return { entries, truncated, unshown };
}
