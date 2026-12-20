import type { ComposeProject, ComposeRunner } from "@neo/host";

/**
 * Unpauses a project whose containers are paused (a stack that sleeps in `pause` mode) before Compose does anything else
 * with it: `up`, `start` and `restart` fail on a frozen container, and a frozen process gets no stop signal.
 */
export async function unpausePaused(
	compose: Pick<ComposeRunner, "ps" | "action">,
	project: ComposeProject,
	log: (line: string) => void,
): Promise<void> {
	const containers = await compose.ps(project);
	if (containers.some((c) => c.state === "paused"))
		await compose.action(project, "unpause", { onLine: log });
}
