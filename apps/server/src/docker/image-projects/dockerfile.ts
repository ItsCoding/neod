import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { DockerfilePath, NeoError } from "@neo/shared";

// The base image of a Dockerfile: the image the last stage starts from, found without running anything. Only what the
// "base image updated" hint needs, not a Dockerfile parser: instructions are joined over line continuations, comments
// and blank lines are skipped, and `ARG` defaults that come before the first `FROM` are substituted.

/** The instructions of a Dockerfile as `[NAME, rest]`, comments and blank lines left out, continuations joined. */
function instructions(text: string): [string, string][] {
	const out: [string, string][] = [];
	const lines = text.split(/\r?\n/);
	// the parser directives at the top: `# escape=`` makes the backtick the line continuation (Windows style)
	let continuation = "\\";
	for (const raw of lines) {
		const directive = /^#\s*([A-Za-z]+)\s*=\s*(\S*)\s*$/.exec(raw.trim());
		if (directive === null) break;
		if (directive[1]?.toLowerCase() === "escape" && directive[2] === "`")
			continuation = "`";
	}
	let pending = "";
	for (const raw of lines) {
		const line = raw.trim();
		if (pending === "" && (line === "" || line.startsWith("#"))) continue;
		// a comment line inside a continued instruction is dropped, the instruction goes on
		if (pending !== "" && line.startsWith("#")) continue;
		if (line.endsWith(continuation)) {
			pending += `${line.slice(0, -1)} `;
			continue;
		}
		const full = `${pending}${line}`.trim();
		pending = "";
		if (full === "") continue;
		const space = full.search(/\s/);
		const name = (space < 0 ? full : full.slice(0, space)).toUpperCase();
		out.push([name, space < 0 ? "" : full.slice(space).trim()]);
	}
	if (pending.trim() !== "") {
		const full = pending.trim();
		const space = full.search(/\s/);
		out.push([
			(space < 0 ? full : full.slice(0, space)).toUpperCase(),
			space < 0 ? "" : full.slice(space).trim(),
		]);
	}
	return out;
}

const unquote = (value: string): string =>
	/^(["'])(.*)\1$/.test(value) ? value.slice(1, -1) : value;

/** `$NAME`, `${NAME}` and `${NAME:-default}` replaced from `args`; null when a name has no value. */
function substitute(text: string, args: Map<string, string>): string | null {
	let failed = false;
	const out = text.replace(
		/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
		(_all, braced: string | undefined, fallback: string | undefined, bare) => {
			const name = (braced ?? bare) as string;
			const value = args.get(name);
			if (value !== undefined && value !== "") return value;
			if (fallback !== undefined) return fallback;
			failed = true;
			return "";
		},
	);
	return failed || out.includes("$") ? null : out;
}

/**
 * The image the last stage starts from: `FROM x AS a` / `FROM a` chains are followed back to an external reference.
 * `scratch` has no base (null), and so does a reference that stays unresolved after the `ARG` defaults are applied.
 */
export function parseBaseImage(dockerfile: string): string | null {
	const args = new Map<string, string>();
	const stages = new Map<string, string>();
	let last: string | null = null;
	let seenFrom = false;
	for (const [name, rest] of instructions(dockerfile)) {
		if (name === "ARG" && !seenFrom) {
			const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/.exec(rest);
			if (m) args.set(m[1] as string, unquote((m[2] ?? "").trim()));
			continue;
		}
		if (name !== "FROM") continue;
		seenFrom = true;
		const words = rest.split(/\s+/).filter((w) => !w.startsWith("--"));
		const base = words[0];
		if (!base) continue;
		const as = words[1]?.toUpperCase() === "AS" ? words[2] : undefined;
		const resolved = stages.get(base.toLowerCase()) ?? base;
		if (as) stages.set(as.toLowerCase(), resolved);
		last = resolved;
	}
	if (last === null) return null;
	const ref = substitute(last, args);
	if (ref === null || ref === "" || ref.toLowerCase() === "scratch")
		return null;
	return ref;
}

/** The values of `RUN --network` and `RUN --security` a build may use: never the host network, never an insecure sandbox. */
const NETWORK_ALLOWED = new Set(["default", "none"]);
const SECURITY_ALLOWED = new Set(["sandbox"]);

/**
 * Final review M-3: refuses a Dockerfile whose `RUN` (or `ONBUILD RUN`) asks for the host network or an insecure sandbox (the
 * `network.host` and `security.insecure` entitlements). Docker's CLI never asks for them here (`buildImage` passes no `--allow`
 * and no `--network`, so BuildKit refuses such a step with "network.host is not allowed"); this keeps a build from getting them
 * even where a builder would grant them. Any `--network` value but `default` and `none` is refused, a variable included.
 */
export function assertBuildFlags(dockerfile: string): void {
	for (const [name, rest] of instructions(dockerfile)) {
		let instruction = name;
		let body = rest;
		if (instruction === "ONBUILD") {
			const space = body.search(/\s/);
			instruction = (space < 0 ? body : body.slice(0, space)).toUpperCase();
			body = space < 0 ? "" : body.slice(space).trim();
		}
		if (instruction !== "RUN") continue;
		const words = body.split(/\s+/);
		// the flags come first; the command starts at the first word that is not one
		for (let i = 0; i < words.length && words[i]?.startsWith("--"); i++) {
			const match = /^--([A-Za-z-]+)(?:=(.*))?$/.exec(words[i] ?? "");
			const flag = match?.[1]?.toLowerCase();
			if (flag !== "network" && flag !== "security") continue;
			let value = match?.[2];
			if (value === undefined) {
				i++;
				value = words[i] ?? "";
			}
			const plain = unquote(value).toLowerCase();
			if (flag === "network" && !NETWORK_ALLOWED.has(plain))
				throw new NeoError(
					"INVALID",
					plain === "host"
						? "The Dockerfile asks for the host network (RUN --network=host); builds here never get it"
						: "RUN --network takes only default or none here",
				);
			if (flag === "security" && !SECURITY_ALLOWED.has(plain))
				throw new NeoError(
					"INVALID",
					plain === "insecure"
						? "The Dockerfile asks for an insecure build (RUN --security=insecure); builds here never get it"
						: "RUN --security takes only sandbox here",
				);
		}
	}
}

/**
 * M-9: `<stacks folder>/.images` and a project's folder in it are looked at with `lstat`: a link there (planted by a container
 * that has the stacks folder mounted, or by the login user) would send a create, a build context or a delete elsewhere. Missing
 * is fine (create makes them). `skipProject` leaves the project folder out: a delete may remove a link there (`rm` never follows).
 */
export async function assertProjectFolders(
	imagesRoot: string,
	folder: string,
	opts: { skipProject?: boolean } = {},
): Promise<void> {
	for (const [path, what] of [
		[imagesRoot, "The image projects folder"],
		...(opts.skipProject ? [] : [[folder, "The project folder"] as const]),
	] as const) {
		const info = await lstat(path).catch(() => null);
		if (info === null) continue;
		if (info.isSymbolicLink())
			throw new NeoError("INVALID", `${what} must not be a link`);
		if (!info.isDirectory())
			throw new NeoError("INVALID", `${what} must be a folder`);
	}
}

/**
 * Checks that `path` is a regular file inside `folder`, one part at a time with `lstat`: a link anywhere on the way (the
 * folder is written by the owner's containers too) or a file where a folder belongs refuses it. Used when a project is
 * changed and again when a build starts.
 */
export async function assertDockerfileFile(
	folder: string,
	path: string,
): Promise<void> {
	const parsed = DockerfilePath.safeParse(path);
	if (!parsed.success)
		throw new NeoError(
			"INVALID",
			"The Dockerfile must be a path inside the project folder",
		);
	let at = folder;
	const parts = parsed.data.split("/");
	for (const [i, part] of parts.entries()) {
		at = join(at, part);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(at);
		} catch {
			throw new NeoError(
				"INVALID",
				`The Dockerfile ${parsed.data} does not exist in the project folder`,
			);
		}
		if (info.isSymbolicLink())
			throw new NeoError("INVALID", "The Dockerfile must not be a link");
		const last = i === parts.length - 1;
		if (last && !info.isFile())
			throw new NeoError("INVALID", "The Dockerfile must be a regular file");
		if (!last && !info.isDirectory())
			throw new NeoError(
				"INVALID",
				"The Dockerfile path must be a folder path",
			);
	}
}
