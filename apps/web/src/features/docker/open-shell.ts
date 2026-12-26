import type { Container } from "@neo/shared";
import { useCallback } from "react";
import { useGo } from "@/components/shell/nav";
import { useToast } from "@/components/ui/toast";
import { messageOf } from "@/features/docker/useStacks";
import { rememberTarget } from "@/features/terminal/new-session";
import { isTransportRefused } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

/** The terminal target of a container: the 12 characters of its id (what `terminal.targets.list` calls it). */
export const shellTargetOf = (containerId: string): string =>
	containerId.slice(0, 12);

/** Whether a shell can be opened in the container: `docker exec` needs it running (not restarting, not paused). */
export const canOpenShell = (container: Pick<Container, "state">): boolean =>
	container.state === "running";

/**
 * "Open shell" of a container: a session in it (`docker exec -it`, no tmux), named like the container, then the Terminal
 * window on that session. A refusal (the container stopped meanwhile, plain HTTP, the host-terminal level) is told in a toast.
 */
export function useOpenShell() {
	const go = useGo();
	const toast = useToast();
	return useCallback(
		async (container: Pick<Container, "id" | "name">) => {
			try {
				const session = await trpcClient.terminal.sessions.create.mutate({
					target: shellTargetOf(container.id),
					name: container.name.slice(0, 60),
				});
				// "+" in the Terminal falls back to the target used last, from any entry point
				rememberTarget(shellTargetOf(container.id));
				go(`/terminal/${session.id}`);
			} catch (error) {
				toast(
					isTransportRefused(error)
						? "The terminal needs HTTPS, Tailscale or a local connection. Open neod over one of those and try again."
						: messageOf(error, "The shell could not be opened."),
					{ kind: "error" },
				);
			}
		},
		[go, toast],
	);
}
