import { NeoError } from "@neo/shared/errors";

// Docker's and Compose's error text to a NeoError. The text is the CLI's: it carries no secrets neo handed over (those
// never go on argv), and only one line of it is shown.

const MAX_LINE = 300;

/** The line that says what went wrong: the first `Error` line, else the first non-empty line; cut and trimmed. */
export function firstErrorLine(text: string): string {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	const line =
		lines.find((l) => /^(error|level=error)/i.test(l)) ?? lines[0] ?? "";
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
