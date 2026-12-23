import { NeoError } from "@neo/shared/errors";

// The environment of every docker child (D2): an allow-list, never `process.env`.

export const DOCKER_HOME = "/var/lib/neo";
export const DOCKER_CONFIG_DIR = "/var/lib/neo/docker";
/**
 * G1-7 C-7: Compose's builder (buildx, and `buildx bake` in newer Compose) records git provenance of every local build
 * context: it runs `git` in the context folder, which finds any `.git` a container with a writable bind planted in a
 * project folder (a `core.fsmonitor` or filter there runs as neo). Provenance is off, and a git a child starts anyway
 * reads no repository (`GIT_DIR` that cannot exist) and no system or global config.
 */
export const NO_GIT_ENV: Readonly<Record<string, string>> = {
	BUILDX_GIT_INFO: "0",
	BUILDX_GIT_LABELS: "0",
	GIT_DIR: "/dev/null/neo-no-git",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
};
const BASE_KEYS = [
	"PATH",
	"HOME",
	"DOCKER_CONFIG",
	"LANG",
	...Object.keys(NO_GIT_ENV),
];

/**
 * `PATH`, `HOME`, `DOCKER_CONFIG` and `LANG` with fixed values, plus the per-call keys in `extra` (named by the caller,
 * for example `DOCKER_CONFIG` of a temp directory through `opts.configDir`, or the value of a `--env KEY`). A key may
 * not shadow the four fixed ones and may not start with `NEO_`: neo's own settings never reach a child.
 */
export function dockerEnv(
	extra: Record<string, string> = {},
	opts: { configDir?: string; home?: string } = {},
): Record<string, string> {
	const env: Record<string, string> = {
		PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
		HOME: opts.home ?? DOCKER_HOME,
		DOCKER_CONFIG: opts.configDir ?? DOCKER_CONFIG_DIR,
		LANG: "C.UTF-8",
		...NO_GIT_ENV,
	};
	for (const [key, value] of Object.entries(extra)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
			throw new NeoError("INVALID", `not a valid environment variable name`);
		if (key.startsWith("NEO_"))
			throw new NeoError("INVALID", "NEO_ variables are not passed to Docker");
		if (BASE_KEYS.includes(key))
			throw new NeoError(
				"INVALID",
				`${key} is set by neod and cannot be changed`,
			);
		if (value.includes("\0"))
			throw new NeoError("INVALID", `the value of ${key} contains NUL`);
		env[key] = value;
	}
	return env;
}
