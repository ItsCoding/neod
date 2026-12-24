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
