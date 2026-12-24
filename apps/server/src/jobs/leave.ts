import { pendingLooks } from "@neo/host";

/**
 * Ends a job's process or a command that is done. A look at a share whose server is gone holds its thread, and an exit waits
 * for every thread: then the process ends by a signal, once its output is out.
 */
export function leave(
	code: number,
	self: Pick<NodeJS.Process, "exit" | "kill" | "pid" | "stdout"> = process,
	hung: () => number = pendingLooks,
): void {
	self.stdout.write("", () => {
		if (hung() > 0) self.kill(self.pid, "SIGKILL");
		else self.exit(code);
	});
}
