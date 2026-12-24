import { isDockerImageRef, NeoError } from "@neo/shared";
import type { RunOnceSpec } from "../ports.js";
import { csvField, runOnceHostFlags } from "./run-once-options.js";

/** What of a `RunOnceSpec` decides the `docker run` argv (everything but the line callback and the abort signal). */
export type RunArgsSpec = Omit<RunOnceSpec, "onLine" | "signal"> & {
	/** Keeps the container's standard input open (`run -i`): only a streamed container has a caller that writes to it. */
	stdin?: boolean;
};

const LABEL_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$/;

/** `--label key=value` pairs: keys are plain names, nothing contains a NUL or a line break. */
function labelFlags(values: Record<string, string>): string[] {
	const out: string[] = [];
	for (const [key, value] of Object.entries(values)) {
		if (!LABEL_KEY.test(key))
			throw new NeoError("INVALID", "not a valid label name");
		if (/[\0\n\r]/.test(value))
			throw new NeoError("INVALID", `the value of ${key} is not valid`);
		out.push("--label", `${key}=${value}`);
	}
	return out;
}

/**
 * The `docker run` argv of a throwaway container (`run --rm [--name] --network ... <image> <args>`) and the environment values that
 * travel in the child's environment (`--env KEY`, never on the argv). Every field is checked first and throws INVALID before anything
 * runs: the image, the user, the entrypoint, the env file, the name, the mounts and the labels. Shared by `runOnce` and
 * `runOnceStream`, so both refuse the same things.
 */
export function runOnceArgv(spec: RunArgsSpec): {
	argv: string[];
	envValues: Record<string, string>;
} {
	if (!isDockerImageRef(spec.image))
		throw new NeoError("INVALID", "not a valid image reference");
	if (spec.user !== undefined && !/^[A-Za-z0-9_.:-]{1,64}$/.test(spec.user))
		throw new NeoError("INVALID", "not a valid user");
	if (
		spec.entrypoint !== undefined &&
		!/^\/?[A-Za-z0-9][A-Za-z0-9_./-]{0,99}$/.test(spec.entrypoint)
	)
		throw new NeoError("INVALID", "not a valid entrypoint");
	if (spec.envFile !== undefined && !spec.envFile.startsWith("/"))
		throw new NeoError("INVALID", "the env file must be an absolute path");
	if (spec.name !== undefined && !/^[a-z][a-z0-9-]{2,63}$/.test(spec.name))
		throw new NeoError("INVALID", "not a valid container name");
	const hostFlags = runOnceHostFlags(spec);
	const mounts = spec.mounts.map((m) => {
		for (const field of [m.source, m.target])
			if (/[\0\n\r]/.test(field))
				throw new NeoError(
					"INVALID",
					"a mount path contains a character that is not allowed",
				);
		if (m.type === "bind" && !m.source.startsWith("/"))
			throw new NeoError("INVALID", "a bind source must be an absolute path");
		return [
			"--mount",
			[
				`type=${m.type}`,
				csvField(`source=${m.source}`),
				csvField(`target=${m.target}`),
				...(m.readOnly ? ["readonly"] : []),
				// a confined container sees the folder it was given, not what is mounted below it
				...(spec.confined && m.type === "bind"
					? ["bind-recursive=disabled"]
					: []),
			].join(","),
		];
	});
	const envValues = spec.env ?? {};
	const envFlags = Object.keys(envValues).flatMap((k) => ["--env", k]);
	return {
		argv: [
			"run",
			...(spec.stdin ? ["-i"] : []),
			"--rm",
			...(spec.name ? ["--name", spec.name] : []),
			"--network",
			spec.joinNetwork ?? spec.network,
			...labelFlags(spec.labels),
			...hostFlags,
			...(spec.user ? ["--user", spec.user] : []),
			...(spec.entrypoint ? ["--entrypoint", spec.entrypoint] : []),
			...(spec.envFile ? ["--env-file", spec.envFile] : []),
			...envFlags,
			...mounts.flat(),
			spec.image,
			...spec.args,
		],
		envValues,
	};
}
