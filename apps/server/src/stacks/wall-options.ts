import { type RealDockerOptions, wallMode } from "@neo/host";

/**
 * How a Docker driver of this server limits Compose, from the settings of the process: the owner's switch
 * (`NEO_COMPOSE_WALL`), and where the stacks and their state are kept, which no call is ever given as a whole.
 */
export function wallOptions(
	env: Record<string, string | undefined>,
): Pick<RealDockerOptions, "wall" | "wallNever"> {
	const never = [env.NEO_STACKS_ROOT, env.NEO_STACKS_STATE].filter(
		(path): path is string => path !== undefined && path.startsWith("/"),
	);
	return {
		wall: wallMode(env),
		...(never.length > 0 ? { wallNever: never } : {}),
	};
}

/** The owner's switch as the server hands it to its jobs, which do not read neo.env: the variable as written, or nothing. */
export function wallJobEnv(
	env: Record<string, string | undefined>,
): Record<string, string> {
	return env.NEO_COMPOSE_WALL ? { NEO_COMPOSE_WALL: env.NEO_COMPOSE_WALL } : {};
}
