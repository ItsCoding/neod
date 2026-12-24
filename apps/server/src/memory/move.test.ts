import { join } from "node:path";
import type { JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import type { JobImpl } from "../jobs/service.js";
import {
	filesBelow,
	makeStorage,
	row,
	type StorageHarness,
} from "./test-support.js";
import { createMemory, type Memory, type MemoryDeps } from "./wiring.js";

/** The job system, run in this process: what the move needs of it. */
function fakeJobs() {
	let impl: JobImpl<unknown> | undefined;
	let next = 0;
	const active = new Map<string, AbortController>();
	const said: (number | null)[] = [];
	const ended: Promise<string>[] = [];
	/** Holds every job before its work, until it is called. */
	let release = () => {};
	let held = Promise.resolve();
	const jobs = {
		register(made: JobImpl<unknown>) {
			impl = made;
		},
		async start(_kind: string, params: unknown) {
			const id = `job-${++next}`;
			const stop = new AbortController();
			active.set(id, stop);
			const work = impl as JobImpl<unknown>;
			ended.push(
				held
					.then(() =>
						work.run({
							id,
							params: work.params.parse(params),
							signal: stop.signal,
							host: undefined as never,
							progress: (percent) => void said.push(percent),
							step: () => {},
							log: () => {},
						}),
					)
					.then(
						() => "done",
						(error: Error) => error.message,
					)
					.finally(() => active.delete(id)),
			);
			return { id } as JobView;
		},
		list: () => [...active.keys()].map((id) => ({ id }) as JobView),
		async cancel(id: string) {
			active.get(id)?.abort();
		},
	};
	return {
		jobs: jobs as unknown as NonNullable<MemoryDeps["jobs"]>,
		said,
		ended,
		hold() {
			held = new Promise<void>((resolve) => {
				release = resolve;
			});
		},
		release: () => release(),
		kind: () => impl?.kind,
	};
}

let h: StorageHarness;
let fake: ReturnType<typeof fakeJobs>;
let memory: Memory;
const make = () => {
	fake = fakeJobs();
	return createMemory({
		db: h.db,
		secrets: h.secrets,
		tokens: createTokenService(h.db, h.clock),
		clock: h.clock,
		dir: h.disk,
		nas: h.nas,
		hostname: () => "neo-host",
		jobs: fake.jobs,
	});
};
beforeEach(async () => {
	h = await makeStorage();
	h.neoShare();
	memory = make();
});
afterEach(async () => {
	memory.stop();
	await h.cleanup();
});

const nas = () => join(h.nasRoot, "nas1/box1/memory");
async function filled() {
	const session = h.session("p1");
	await memory.raw.append(session, [row("u1")]);
	await memory.raw.append(h.session("p2"), [row("u1")]);
	return session;
}

describe("moving as a job", () => {
	test("to the NAS with progress; one at a time; not to where they are", async () => {
		const session = await filled();
		expect(fake.kind()).toBe("memory.move");
		await expect(memory.startMove("disk")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		fake.hold();
		expect(await memory.startMove("nas")).toBe("job-1");
		await expect(memory.startMove("nas")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		fake.release();
		expect(await fake.ended[0]).toBe("done");
		expect(fake.said.at(-1)).toBe(100);
		expect(memory.places.state()).toEqual({
			at: memory.places.target("nas"),
		});
		expect(await filesBelow(h.disk)).toEqual([]);
		expect(await memory.raw.read(session, 1, 10)).toHaveLength(1);
	});

	test("Stop: the job ends and everything stays where it was", async () => {
		const session = await filled();
		fake.hold();
		await memory.startMove("nas");
		const stopped = memory.stopMove();
		fake.release();
		await stopped;
		await fake.ended[0];
		expect(memory.places.state()).toEqual({ at: { location: "disk" } });
		expect(await filesBelow(h.disk)).toHaveLength(2);
		expect(await memory.raw.read(session, 1, 10)).toHaveLength(1);
	});

	test("a share that is away ends the job with words for the owner; a later start goes on as a job", async () => {
		await filled();
		h.nas.state.gone = true;
		await memory.startMove("nas");
		expect(await fake.ended[0]).toContain("start the move again");
		expect(memory.places.state().moving).toBeDefined();
		memory.stop();
		h.nas.state.gone = false;
		memory = make();
		memory.start();
		for (let i = 0; i < 100 && fake.ended.length === 0; i++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		expect(await fake.ended[0]).toBe("done");
		expect(await filesBelow(nas())).toHaveLength(3); // two sessions and the mark
	});
});
