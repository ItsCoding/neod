import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BoxDocker } from "@neo/shared";

// What `box.info` says about Docker on this box. Read with the `docker` command as the agent's own user: the server version only
// comes back when that user reaches the daemon, so "there" means usable by neod.

/** Runs `docker <args>` and gives its stdout. */
export type DockerCommand = (args: string[]) => Promise<string>;

const exec = promisify(execFile);
const docker: DockerCommand = async (args) =>
	(await exec("docker", args, { timeout: 5000, maxBuffer: 4096 })).stdout;

/** What the mock box of the dev server reports: nothing of it asks a real Docker. */
export const MOCK_DOCKER: BoxDocker = { version: "28.5.1", compose: "2.40.0" };

/** Null when Docker or Compose is not there, does not answer, or says something that is no version. */
export async function readDockerVersions(
	run: DockerCommand = docker,
): Promise<BoxDocker | null> {
	try {
		const [version, compose] = await Promise.all([
			run(["version", "--format", "{{.Server.Version}}"]),
			run(["compose", "version", "--short"]),
		]);
		const parsed = BoxDocker.safeParse({
			version: version.trim(),
			compose: compose.trim().replace(/^v/, ""),
		});
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** What `box.info` tells: "off" where neo.env says `NEO_DOCKER=0` (`recorded`), else what Docker answers. */
export async function readBoxDocker(
	recorded: string | null,
	run: DockerCommand = docker,
): Promise<BoxDocker | "off" | null> {
	return recorded === "0" ? "off" : await readDockerVersions(run);
}
