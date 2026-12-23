import { execFileResult, spawnStream } from "../exec.js";
import type {
	ContainerRecord,
	DockerDriver,
	RealDockerOptions,
} from "../ports.js";
import { createDockerCli, DOCKER_TIMEOUTS, type DockerCli } from "./cli.js";
import { dockerError } from "./errors.js";
import { assertDockerId } from "./ids.js";
import { readLogs } from "./logs.js";
import { parseInspectContainers } from "./parse.js";

/** One container as `docker inspect` has it; null when there is none. */
export async function inspectContainer(
	cli: DockerCli,
	id: string,
): Promise<ContainerRecord | null> {
	assertDockerId(id);
	const r = await cli.raw(["inspect", "--type", "container", "--", id], {
		timeoutMs: DOCKER_TIMEOUTS.read,
	});
	if (r.code !== 0) {
		if (/No such/i.test(r.stderr)) return null;
		throw dockerError(r.stderr);
	}
	return parseInspectContainers(r.stdout)[0] ?? null;
}

/** The part of the real driver a log stream and a shell need: find the container, follow its logs. */
export function createDockerStreams(
	options: Pick<RealDockerOptions, "exec" | "spawn"> = {},
): Pick<DockerDriver, "container" | "logs"> {
	const cli = createDockerCli(
		options.exec ?? execFileResult,
		options.spawn ?? spawnStream,
		{},
	);
	return {
		container: (id) => inspectContainer(cli, id),
		logs: (ids, opts, onLine) => readLogs(cli, ids, opts, onLine),
	};
}
