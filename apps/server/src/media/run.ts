import type { DockerDriver } from "@neo/host";
import { type MediaProbe, parseFfprobeOutput } from "./probe.js";

// The one-off containers of the TV-versions feature: ffprobe, ffmpeg, mv, rm and mkdir from the stack's own Jellyfin image.
// neo reads the NAS itself; every write happens in here, as the Jellyfin service's user, with one read-write folder at /work,
// no network and no shell (an entrypoint and an argument array). File names reach the programs only as /work/... or /media/...
// paths, so no name can become an option.

const FFMPEG = "/usr/lib/jellyfin-ffmpeg/ffmpeg";
const FFPROBE = "/usr/lib/jellyfin-ffmpeg/ffprobe";
const PROBE_TIMEOUT_MS = 5 * 60_000;
const QUICK_TIMEOUT_MS = 2 * 60_000;
/** Low CPU weight (the default is 1024): VMs and stacks stay responsive during a conversion. */
export const CPU_SHARES = 256;

export interface MediaRunBase {
	docker: DockerDriver;
	/** The image the containers run: the Jellyfin service's own, pinned by digest when it is known. */
	image: string;
	user: string;
	/** The neo job the containers are labelled with; null for a call outside a job. */
	jobId: string | null;
	signal?: AbortSignal;
}

const labelsOf = (b: MediaRunBase): Record<string, string> => ({
	"dev.neo.media": "1",
	...(b.jobId ? { "dev.neo.job": b.jobId } : {}),
});

/** A relative name below /work or /media: no leading slash, no `..`, no NUL. */
function plainRel(rel: string): string {
	if (
		rel === "" ||
		rel.startsWith("/") ||
		rel.includes("\0") ||
		rel.split("/").some((s) => s === ".." || s === "." || s === "")
	)
		throw new Error(`not a plain name: ${JSON.stringify(rel)}`);
	return rel;
}

const withTimeout = (
	signal: AbortSignal | undefined,
	ms: number,
): AbortSignal =>
	signal
		? AbortSignal.any([signal, AbortSignal.timeout(ms)])
		: AbortSignal.timeout(ms);

async function once(
	b: MediaRunBase,
	spec: {
		entrypoint: string;
		args: string[];
		bind: { host: string; target: "/work" | "/media"; readOnly: boolean };
		timeoutMs: number;
		onLine: (line: string) => void;
		devices?: string[];
		groupAdd?: string[];
		cpuShares?: number;
	},
): Promise<number> {
	const { code } = await b.docker.runOnce({
		image: b.image,
		entrypoint: spec.entrypoint,
		args: spec.args,
		mounts: [
			{
				source: spec.bind.host,
				target: spec.bind.target,
				readOnly: spec.bind.readOnly,
				type: "bind",
			},
		],
		user: b.user,
		network: "none",
		labels: labelsOf(b),
		...(spec.devices?.length ? { devices: spec.devices } : {}),
		...(spec.groupAdd?.length ? { groupAdd: spec.groupAdd } : {}),
		...(spec.cpuShares ? { cpuShares: spec.cpuShares } : {}),
		onLine: spec.onLine,
		signal: withTimeout(b.signal, spec.timeoutMs),
	});
	return code;
}

/** ffprobe of one file below a media folder (mounted read-only, no device). */
export async function probeFile(
	b: MediaRunBase,
	bindHost: string,
	rel: string,
): Promise<MediaProbe> {
	const lines: string[] = [];
	const code = await once(b, {
		entrypoint: FFPROBE,
		args: [
			"-v",
			"error",
			"-print_format",
			"json=compact=1",
			"-show_streams",
			"-show_format",
			"-show_chapters",
			`/media/${plainRel(rel)}`,
		],
		bind: { host: bindHost, target: "/media", readOnly: true },
		timeoutMs: PROBE_TIMEOUT_MS,
		onLine: (l) => lines.push(l),
	});
	if (code !== 0)
		throw new Error(
			`ffprobe failed (${code}): ${lines.slice(-3).join(" ").slice(0, 300)}`,
		);
	return parseFfprobeOutput(lines.join("\n"));
}

/** ffmpeg with `folderHost` at /work (read-write). `gpu` passes the service's devices and groups; an audio fix needs none. */
export function runFfmpeg(
	b: MediaRunBase,
	folderHost: string,
	args: string[],
	opts: {
		gpu: { devices: string[]; groupAdd: string[] } | null;
		onLine: (line: string) => void;
	},
): Promise<number> {
	return once(b, {
		entrypoint: FFMPEG,
		args,
		bind: { host: folderHost, target: "/work", readOnly: false },
		// a video fix runs for hours; Stop (the signal) ends it
		timeoutMs: 7 * 24 * 3_600_000,
		onLine: opts.onLine,
		cpuShares: CPU_SHARES,
		...(opts.gpu ?? {}),
	});
}

async function quick(
	b: MediaRunBase,
	dirHost: string,
	entrypoint: string,
	args: string[],
): Promise<void> {
	const lines: string[] = [];
	const code = await once(b, {
		entrypoint,
		args,
		bind: { host: dirHost, target: "/work", readOnly: false },
		timeoutMs: QUICK_TIMEOUT_MS,
		onLine: (l) => lines.push(l),
	});
	if (code !== 0)
		throw new Error(
			`${entrypoint.split("/").pop()} failed (${code}): ${lines.slice(-3).join(" ").slice(0, 300)}`,
		);
}

/** `mv -n -T`: renames inside `dirHost`. `-n` leaves an existing target alone, so callers check the result on the host. */
export const runMv = (
	b: MediaRunBase,
	dirHost: string,
	from: string,
	to: string,
) =>
	quick(b, dirHost, "/bin/mv", [
		"-n",
		"-T",
		"--",
		`/work/${plainRel(from)}`,
		`/work/${plainRel(to)}`,
	]);

/** `rm -f` of one file below `dirHost`. */
export const runRm = (b: MediaRunBase, dirHost: string, name: string) =>
	quick(b, dirHost, "/bin/rm", ["-f", "--", `/work/${plainRel(name)}`]);

/** `mkdir` (not `-p`: an existing folder is an error) of one folder below `dirHost`. */
export const runMkdir = (b: MediaRunBase, dirHost: string, name: string) =>
	quick(b, dirHost, "/bin/mkdir", ["--", `/work/${plainRel(name)}`]);

/** `rmdir` of one empty folder below `dirHost` (the undo of `runMkdir`). */
export const runRmdir = (b: MediaRunBase, dirHost: string, name: string) =>
	quick(b, dirHost, "/bin/rmdir", ["--", `/work/${plainRel(name)}`]);
