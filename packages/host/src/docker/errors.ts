import { NeoError } from "@neo/shared/errors";

// Docker's and Compose's error text to a NeoError. The text is the CLI's: it carries no secrets neo handed over (those
// never go on argv), and only one line of it is shown.

const MAX_LINE = 300;

/**
 * A call the limit on what Compose may open stopped (`denied`), or one that could not be limited and was not started
 * (`setup`). Its sentence is whole and for the owner: nothing cuts it or puts another line of Compose's in its place.
 */
export class WallError extends NeoError {
	constructor(
		readonly reason: "denied" | "setup",
		message: string,
	) {
		super(reason === "denied" ? "INVALID" : "UNAVAILABLE", message);
	}
}

export const isWallError = (error: unknown): error is WallError =>
	error instanceof WallError;

/** A path as it is shown: no control characters, and not endless. */
const named = (path: string): string => {
	const clean = path.replace(/\p{Cc}/gu, "?");
	return clean.length > 320
		? `${clean.slice(0, 150)}…${clean.slice(-150)}`
		: clean;
};

/** The sentence for a path the call was not allowed to open. */
export function wallDeniedError(
	found: {
		path: string;
		below?: string;
		target?: string;
		foreign?: true;
		unreadable?: true;
	},
	build?: "stack" | "folder",
): WallError {
	const path = named(found.path);
	if (found.unreadable)
		return new WallError(
			"denied",
			`neod may not read ${path} (its owner and permissions), so a build would find it empty. Give the user neo read access to it.`,
		);
	if (found.foreign)
		return new WallError(
			"denied",
			`${path} leads ${found.target === undefined ? "into" : `to ${named(found.target)}, which is among`} neod's own files or another stack's folder, which Compose is not given. Put a file or folder of its own there in place of the link.`,
		);
	// a build of a stack that goes through a link: the link, where it leads, and the way out
	if (
		build === "stack" &&
		found.below !== undefined &&
		found.target !== undefined
	)
		return new WallError(
			"denied",
			`The build follows a link: ${named(found.below)} leads to ${named(found.target)}, which is outside this stack's folder. Put the files themselves into the stack's folder, or write ${named(found.target)} in the compose file's build section, then deploy.`,
		);
	// any other link that leads out is named by where it is, never by where it leads
	if (found.below !== undefined)
		return new WallError(
			"denied",
			`${named(found.below)} leads to a place outside ${build === "folder" ? "the folder it is built from" : "this stack's folder"}. Put the file itself there.`,
		);
	if (build === "folder")
		return new WallError(
			"denied",
			`The build tried to read ${path}, which is outside the folder it is built from.`,
		);
	if (build === "stack")
		return new WallError(
			"denied",
			`The build tried to read ${path}, which is outside this stack's folder and not one of the folders its build section names.`,
		);
	return new WallError(
		"denied",
		`Compose may read only this stack's own folder. It tried to open ${path}, which is outside. Put the file into the stack's folder and change the path.`,
	);
}

export function wallSetupError(reason: string): WallError {
	return new WallError(
		"setup",
		`neod could not limit what Compose may read, so it did not start it: ${named(reason).replace(/\.$/, "")}.`,
	);
}

/** What Compose and the builder print on the way (`--progress plain`): status lines, steps and the source they quote. */
const PROGRESS =
	/^((Image|Container|Network|Volume)\s+\S+(\s+(Building|Built|Pulling|Pulled|Creating|Created|Recreate|Recreated|Starting|Started|Running|Waiting|Healthy|Stopping|Stopped|Removing|Removed|Killing|Killed|Exited|Error|Skipped|Interrupted))?$|[0-9a-f]{12}\s|#\d+\s|-{4,}|>|\d+\s*\||Dockerfile:\d+$|time="[^"]*" level=(warning|info))/;

/**
 * The line that says what went wrong: the first `Error` line, else the builder's last word, else the first line that is not
 * progress; cut and trimmed.
 */
export function firstErrorLine(text: string): string {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	const line =
		lines.find((l) => /^(error|level=error)/i.test(l)) ??
		lines.findLast((l) => /^(target \S+: )?failed to solve/.test(l)) ??
		lines.find((l) => !PROGRESS.test(l)) ??
		lines[0] ??
		"";
	const cleaned = line
		.replace(/^level=error msg="?/i, "")
		.replace(/"$/, "")
		.replace(/^error( response from daemon)?:\s*/i, "")
		.trim();
	return (cleaned || "docker failed").slice(0, MAX_LINE);
}

/** The image reference an error text is about, when it names one. */
function imageIn(text: string): string | null {
	const patterns = [
		/pull access denied for ([^\s,"']+)/i,
		/failed to resolve reference "([^"]+)"/i,
		/manifest for ([^\s,"']+) not found/i,
		/repository ([^\s,"']+) not found/i,
		/Error response from daemon: (?:manifest for )?([^\s:]+(?::[0-9]+)?\/[^\s]+?) (?:manifest unknown|not found)/i,
		/(?:image|reference) "?([a-z0-9][^\s"',]*[a-z0-9]):?"? (?:not found|does not exist)/i,
	];
	for (const p of patterns) {
		const m = p.exec(text);
		if (m?.[1]) return m[1];
	}
	return null;
}

const IMAGE_GONE =
	/pull access denied|unauthorized|no basic auth credentials|authentication required|manifest unknown|repository does not exist|failed to resolve reference|manifest for .* not found/i;
const NOT_FOUND = /No such (container|object|image|volume|network)|not found/i;
const CONFLICT =
	/is already in use|Conflict\.|conflict: unable to delete|has active endpoints|is being used|in use by container|volume is in use|port is already allocated|cannot remove a running container|is not stopped/i;
const COMPOSE_INVALID =
	/yaml:|failed to parse|load error|services\.[^ ]+ (additional property|must be)|additional property|invalid compose project|invalid interpolation|validating .*: |invalid|unsupported|must be a|is required/i;

/**
 * Maps the stderr of a failed docker or compose call.
 * `compose: true` for compose verbs: a text about the file's content is INVALID there, before the generic rules.
 */
export function dockerError(
	stderr: string,
	opts: { compose?: boolean; ref?: string } = {},
): NeoError {
	const text = stderr.trim();
	if (
		/Cannot connect to the Docker daemon|permission denied while trying to connect|Is the docker daemon running/i.test(
			text,
		)
	)
		return new NeoError(
			"UNAVAILABLE",
			"Docker is not reachable (is neo in the docker group?)",
		);
	if (/toomanyrequests|rate limit/i.test(text))
		return new NeoError(
			"UNAVAILABLE",
			"the registry rate limit was hit; add credentials under Images > Registries",
		);
	if (/no space left on device/i.test(text))
		return new NeoError("UNAVAILABLE", "the Docker disk is full");
	if (IMAGE_GONE.test(text)) {
		const ref = imageIn(text) ?? opts.ref ?? "the image";
		return new NeoError("NOT_FOUND", `image ${ref} not found or private`);
	}
	if (/Pool overlaps|overlaps with other one/i.test(text))
		return new NeoError("CONFLICT", "the subnet overlaps another network");
	const bind = /bind source path does not exist: ?(\S+)/i.exec(text);
	if (bind)
		return new NeoError(
			"CONFLICT",
			`bind source path does not exist: ${bind[1]}`,
		);
	if (opts.compose && COMPOSE_INVALID.test(text) && !CONFLICT.test(text))
		return new NeoError("INVALID", firstErrorLine(text));
	if (NOT_FOUND.test(text))
		return new NeoError("NOT_FOUND", firstErrorLine(text));
	if (CONFLICT.test(text))
		return new NeoError("CONFLICT", firstErrorLine(text));
	return new NeoError("INTERNAL", firstErrorLine(text));
}
