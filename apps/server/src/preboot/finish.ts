import type { StartedOpener } from "./opener.js";

// What the unlock program does once the volume is open. The order matters: the page processes relay the `opened` answer to the browser, so they
// are stopped only after the opener has written that answer and given them a moment (`drain`). Stopping them first made the browser show
// "Could not reach the host." for a disk that was open. Node built-ins and preboot files only.

export async function finishAfterOpen(deps: {
	started: Pick<StartedOpener, "done" | "drain" | "close">;
	pages: { close(): void };
	stopConsole(): void;
	graceMs?: number;
}): Promise<void> {
	await deps.started.done;
	await deps.started.drain(deps.graceMs);
	deps.pages.close();
	deps.stopConsole();
	await deps.started.close();
}
