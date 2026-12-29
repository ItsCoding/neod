import {
	DATA_SLOTS,
	type DataDiskStatus,
	type DataSlot,
	DOCKER_OLD_COPY_FIRST,
	type DockerPlace,
	type DockerStoreCopyProgress,
	type DockerStoreLeft,
	type DockerStoreStatus,
	NeoError,
} from "@neo/shared";

// Docker's store on the mock host: the helper's `docker.store.*`, with the real one's refusals in the same words. It only keeps where the
// store would be; the mock Docker goes on as it is.

const GIB = 1000 ** 3;
const SIZE = 38 * GIB;

export interface MockDockerStore {
	status(): DockerStoreStatus;
	measure(args: { place: DockerPlace }): { bytes: number };
	stop(): Promise<{ ok: true }>;
	copy(
		args: { place: DockerPlace },
		progress?: (p: DockerStoreCopyProgress) => void,
		signal?: AbortSignal,
	): Promise<{ ok: true }>;
	switch(args: { place: DockerPlace }): { ok: true };
	start(): { ok: true };
	leave(): DockerStoreLeft;
	discard(): { ok: true };
	remove(args: { place: DockerPlace }): { ok: true };
	/** Refuses what would take the disk from under Docker, as the real `datadisk.stop`, `eject` and `detach` do. */
	requireNotOn(slot: DataSlot): void;
}

export function createMockDockerStore(opts: {
	disks: () => DataDiskStatus;
	stepMs: number;
}): MockDockerStore {
	let place: DockerPlace = "system";
	let running = true;
	let held = false;
	/** A copy that was compared and waits for the switch. */
	let ready: DockerPlace | null = null;
	const copies = new Set<DockerPlace>();
	const ok = { ok: true as const };
	const wait = () =>
		new Promise<void>((resolve) => setTimeout(resolve, opts.stepMs));
	const there = (at: DockerPlace) =>
		at === "system" ||
		opts.disks().slots.some((s) => s.slot === at && s.mounted);
	const requireThere = (at: DockerPlace) => {
		if (!there(at))
			throw new NeoError("UNAVAILABLE", `There is no data disk at ${at}`);
	};

	return {
		status() {
			const inPlace = there(place);
			return {
				place,
				running: running && inPlace,
				inPlace,
				held,
				copies: ["system" as const, ...DATA_SLOTS].filter((p) => copies.has(p)),
				rests: [],
				oldFits: place !== "system" && copies.has("system"),
				problem: null,
			};
		},
		measure({ place: at }) {
			requireThere(at);
			return { bytes: SIZE };
		},
		async stop() {
			await wait();
			running = false;
			held = true;
			return ok;
		},
		async copy({ place: to }, progress, signal) {
			if (running) throw new NeoError("CONFLICT", "Docker still runs");
			if (to === place)
				throw new NeoError(
					"CONFLICT",
					"Docker's images are on that disk already",
				);
			if (copies.has(to))
				throw new NeoError(
					"CONFLICT",
					"There is still an older copy of Docker's images there. Delete it first.",
				);
			if (place === "system" && copies.has("system"))
				throw new NeoError("CONFLICT", DOCKER_OLD_COPY_FIRST);
			requireThere(to);
			for (let part = 1; part <= 5; part++) {
				await wait();
				signal?.throwIfAborted();
				progress?.({ step: "copy", writtenBytes: (SIZE / 5) * part });
			}
			progress?.({ step: "compare", writtenBytes: SIZE });
			await wait();
			signal?.throwIfAborted();
			ready = to;
			return ok;
		},
		switch({ place: to }) {
			if (running) throw new NeoError("CONFLICT", "Docker still runs");
			// going back takes the store that was left there
			if (ready !== to && !copies.has(to))
				throw new NeoError("CONFLICT", "There is no whole copy on that disk");
			requireThere(to);
			copies.add(place);
			copies.delete(to);
			ready = null;
			place = to;
			return ok;
		},
		start() {
			requireThere(place);
			held = false;
			running = true;
			return ok;
		},
		leave() {
			if (place === "system")
				throw new NeoError(
					"CONFLICT",
					"Docker's images are on the system disk already",
				);
			if (there(place))
				throw new NeoError(
					"CONFLICT",
					"The disk with Docker's images is connected. Move them to the system disk instead: then nothing is lost.",
				);
			copies.add(place);
			place = "system";
			running = false;
			return { used: copies.delete("system") ? "old" : "empty" };
		},
		discard() {
			ready = null;
			return ok;
		},
		remove({ place: at }) {
			if (at === place && at !== "system")
				throw new NeoError("CONFLICT", "Docker uses the images on that disk");
			if (!copies.delete(at))
				throw new NeoError("CONFLICT", "There is no old copy on that disk");
			return ok;
		},
		requireNotOn(slot) {
			if (place === slot)
				throw new NeoError(
					"CONFLICT",
					"Docker's images are on this disk. Move them to another disk first, or use the system disk again.",
				);
		},
	};
}
