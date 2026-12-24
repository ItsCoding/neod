import { type RealDockerOptions, wallMode } from "@neo/host";

/**
 * How a Docker driver of this server limits Compose, from the settings of the process: the owner's switch
 * (`NEO_COMPOSE_WALL`), and where the stacks (`NEO_STACKS_ROOT`) and their state (`NEO_STACKS_STATE`) are kept.
 */
export function wallOptions(
	env: Record<string, string | undefined>,
): Pick<RealDockerOptions, "wall" | "wallRoots"> {
	const absolute = (path: string | undefined) =>
		path?.startsWith("/") ? path : undefined;
	const stacks = absolute(env.NEO_STACKS_ROOT);
	const state = absolute(env.NEO_STACKS_STATE);
	return {
		wall: wallMode(env),
		...(stacks || state
			? {
					wallRoots: {
						...(stacks ? { stacks } : {}),
						...(state ? { state } : {}),
					},
				}
			: {}),
	};
}

/** The owner's switch as the server hands it to its jobs, which do not read neo.env: the variable as written, or nothing. */
export function wallJobEnv(
	env: Record<string, string | undefined>,
): Record<string, string> {
	return env.NEO_COMPOSE_WALL ? { NEO_COMPOSE_WALL: env.NEO_COMPOSE_WALL } : {};
}
