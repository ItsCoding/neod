// What "To terminal" asks, reached through `NotesApi.terminal` so that tests can hand in a fake. The terminal's own
// procedures: they decide what this device and network may see and start.
import type { TerminalSession, TerminalTarget } from "@neo/shared";
import { trpcClient } from "@/lib/trpc";

export type NotesTerminalApi = {
	/** Whether this neod has the Terminal at all. */
	available(): Promise<boolean>;
	sessions(): Promise<TerminalSession[]>;
	targets(): Promise<TerminalTarget[]>;
	create(target: string): Promise<{ id: string }>;
};

export const trpcTerminalApi: NotesTerminalApi = {
	available: async () =>
		(await trpcClient.features.list.query()).includes("terminal"),
	sessions: () => trpcClient.terminal.sessions.list.query(),
	targets: () => trpcClient.terminal.targets.list.query(),
	create: (target) => trpcClient.terminal.sessions.create.mutate({ target }),
};
