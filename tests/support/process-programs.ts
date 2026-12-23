// Drives one fixture program of tests/integration-real/fixtures/process-sources (JSON lines on stdout, a command per line on
// stdin, ends when stdin ends). The real-host test starts it with `docker exec -i`, the unit test starts it with node.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface ProgramEvent {
	event: string;
	[key: string]: unknown;
}

export interface Program {
	/** The pid the program reported (inside the dev target: the pid there). */
	pid: number;
	ready: ProgramEvent;
	send(line?: string): void;
	/** The next event of this name; rejects when the program ends first or after `ms`. */
	next(event: string, ms?: number): Promise<ProgramEvent>;
	/** Ends stdin and waits for the program to end. */
	stop(): Promise<void>;
}

export async function startProgram(
	command: string,
	args: string[],
	readyMs = 60_000,
): Promise<Program> {
	const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
	const events: ProgramEvent[] = [];
	let waiters: (() => void)[] = [];
	let stderr = "";
	let ended = false;
	const wake = () => {
		for (const w of waiters) w();
		waiters = [];
	};
	createInterface({ input: child.stdout }).on("line", (line) => {
		events.push(JSON.parse(line) as ProgramEvent);
		wake();
	});
	child.stderr.on("data", (data) => {
		stderr += data;
	});
	child.stdin.on("error", () => {});
	const exit = new Promise<void>((resolve) => {
		child.on("close", () => {
			ended = true;
			wake();
			resolve();
		});
	});

	const next = async (event: string, ms = 60_000): Promise<ProgramEvent> => {
		const until = Date.now() + ms;
		for (;;) {
			const at = events.findIndex((e) => e.event === event);
			if (at >= 0) return events.splice(at, 1)[0] as ProgramEvent;
			if (ended || Date.now() >= until)
				throw new Error(
					`${args.join(" ")}: no "${event}" (${ended ? "the program ended" : `waited ${ms} ms`}): ${stderr}`,
				);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 200);
				waiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	};

	const ready = await next("ready", readyMs);
	return {
		pid: Number(ready.pid),
		ready,
		send: (line = "go") => {
			child.stdin.write(`${line}\n`);
		},
		next,
		async stop() {
			child.stdin.end();
			const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
			await exit;
			clearTimeout(timer);
		},
	};
}
