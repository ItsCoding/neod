import { EXIT } from "../cli/exit.js";

/**
 * What `neo-power` makes of the `neo device approve --button` it ran for a single press, and of the self-check it runs once at start.
 * Pure, so a test can say what each exit code reads as; `main.ts` only logs the line.
 *
 * Exit 0 = approved, `EXIT.nothing` (3) = nobody was waiting: both normal. Anything else is a failure and says so: a locked
 * database (SQLITE_BUSY after 5 s), a migration error, `runuser` refusing, or the service's sandbox answering a call with EPERM. That
 * used to read as "no sign-in was waiting" (exit 1 meant both), which hid a broken sandbox behind a normal answer.
 */

/** The exit code of an `execFile` error, or undefined (killed by a signal, a timeout, the program not found: `code` is a string or absent). */
export function exitCodeOf(error: unknown): number | string | undefined {
	return (error as { code?: number | string } | null)?.code;
}

export interface Reading {
	/** False for a failure; the line is then logged as an error. */
	ok: boolean;
	line: string;
}

/** A single press: the result of `neo device approve --button`. `error` is null for exit 0. */
export function readApproveResult(error: unknown, output: string): Reading {
	const out = output.trim().replace(/\s+/g, " ").slice(0, 200);
	if (error === null || error === undefined)
		return {
			ok: true,
			line: `single press: approved the waiting sign-in ${out}`.trim(),
		};
	const code = exitCodeOf(error);
	if (code === EXIT.nothing)
		return { ok: true, line: "single press: no sign-in was waiting" };
	return {
		ok: false,
		line: `ERROR single press: neo device approve FAILED (${String(code ?? error)}), so a waiting sign-in was not approved ${out}`.trim(),
	};
}

/**
 * The self-check at start: `neo device list` must run under this service's sandbox (runuser, the database, the migrations). A
 * failure is logged loudly and the service goes on: the double press (`systemctl poweroff`) does not need the CLI.
 */
export function readSelfCheck(error: unknown, output: string): Reading {
	const out = output.trim().replace(/\s+/g, " ").slice(0, 200);
	if (error === null || error === undefined)
		return { ok: true, line: "self-check: neo device list works" };
	const code = exitCodeOf(error);
	return {
		ok: false,
		line: `ERROR self-check FAILED: neo device list exited ${String(code ?? error)}, so a single press will not approve anything until this is fixed (the sandbox in neo-power.service, runuser, the database) ${out}`.trim(),
	};
}
