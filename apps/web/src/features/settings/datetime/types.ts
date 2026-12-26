import type { HostTimeView } from "@neo/shared";

/** The key the page reads the server's answer under. */
export const HOST_TIME_KEY = ["host", "time"] as const;

/** The server's answer, with how far its clock is from this device's (taken at the middle of the round trip). */
export type Time = HostTimeView & { offset: number };

/** What waits for neod to be back: the process that goes away, and what to say then. */
export type Restart = {
	replaces: string;
	done: string;
	sub?: string;
	/** A rename: the new name and where neod can be opened under it. */
	renamed?: { name: string; addresses: string[] };
};
