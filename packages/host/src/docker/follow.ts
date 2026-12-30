import type { DockerFollow, SpawnStream } from "../ports.js";
import { lineSplitter } from "./cli.js";
import { parseJsonLines } from "./parse.js";

// `DockerDriver.follow`: a live `docker events` for somebody who must know for certain whether a container was started, unlike the hint stream
// of events.ts. It asks for all Docker still knows and goes on from there: Docker does both in one step, so nothing falls in between, and the
// first line proves that it listens. For the same reason nothing is filtered: with a filter a silent stream could be one that is not open yet.
// What had happened before is read once in advance, to tell it from what is new: by the events themselves and not by their times, as the clock
// may be set meanwhile.

/** 0 would do, but a duration is allowed there as well and "0" could be read as "0 seconds ago". */
const ALL = ["events", "--since", "1970-01-01T00:00:01Z"];
const JSON_LINES = ["--format", "{{json .}}"];
/** For the first line, and for the last removal. */
const WAIT_MS = 5000;

interface Told {
	action: string;
	id: string;
	key: string;
}

/** The starts and removals of containers in this output. The other events are dropped: they can hold command lines. */
function tellOf(text: string): Told[] {
	return parseJsonLines(text).flatMap((e) => {
		const id = (e.Actor as { ID?: unknown } | null | undefined)?.ID;
		const action = e.Action;
		if (e.Type !== "container" || typeof id !== "string") return [];
		if (action !== "start" && action !== "destroy") return [];
		return [{ action, id, key: `${e.timeNano} ${id}` }];
	});
}

export async function followDocker(opts: {
	run: (args: string[]) => Promise<string>;
	open: (args: string[]) => ReturnType<SpawnStream>;
	waitMs?: number;
}): Promise<DockerFollow> {
	const wait = opts.waitMs ?? WAIT_MS;
	/** With an end it answers and does not follow. */
	const past = async () => {
		const until = (Date.now() / 1000).toFixed(3);
		const out = await opts.run([...ALL, "--until", until, ...JSON_LINES]);
		return tellOf(out).filter((e) => e.action === "start");
	};
	const before = new Set((await past()).map((e) => e.key));

	const starts = new Set<string>();
	const removed = new Set<string>();
	let heard = false;
	let over = false;
	let wake: () => void = () => {};
	const child = opts.open([...ALL, ...JSON_LINES]);
	let ended = false;
	const end = () => {
		over = true;
		// also when it only stopped talking: nobody else ends it
		if (!ended) {
			ended = true;
			child.kill();
		}
		wake();
	};
	const split = lineSplitter((line) => {
		if (over) return;
		// a warning or an error is no proof
		if (parseJsonLines(line).length > 0) heard = true;
		for (const e of tellOf(line))
			if (e.action === "destroy") removed.add(e.id);
			else if (!before.has(e.key)) starts.add(e.id);
		wake();
	});
	child.stdout.on("data", (chunk) => split.push(chunk));
	child.stdout.on("error", end);
	child.stdout.on("end", end);
	// no reader on stderr would let its pipe fill up
	child.stderr?.on("data", () => {});
	child.onExit(() => {
		ended = true;
		end();
	});

	/** Waits for this, as long as Docker tells things. */
	const waitFor = (is: () => boolean) =>
		new Promise<boolean>((done) => {
			const look = () => {
				if (!is() && !over) return;
				clearTimeout(timer);
				wake = () => {};
				done(is() && !over);
			};
			const timer = setTimeout(() => {
				wake = () => {};
				done(false);
			}, wait);
			wake = look;
			look();
		});

	if (!(await waitFor(() => heard))) end();
	return {
		started: (id) => starts.has(id),
		async toldRemoved(ids) {
			if (await waitFor(() => ids.every((id) => removed.has(id)))) return true;
			for (const e of await past().catch(() => []))
				if (!before.has(e.key)) starts.add(e.id);
			return false;
		},
		stop: end,
	};
}
