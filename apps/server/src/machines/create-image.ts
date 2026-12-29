import { type VmDriver, type VolumeInfo, vmOn } from "@neo/host";
import {
	type BoxId,
	type CreateMachineInput,
	type ImageRef,
	isNasPool,
	NeoError,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import type { ImageToCopy } from "../jobs/kinds/machine-create.js";
import {
	forgetImage,
	type ImageCopy,
	imageRefusal,
	imageUse,
} from "./image-copies.js";
import { VIRTIO_WIN_ISO } from "./presets.js";
import type { MachineService } from "./service.js";

// Where the image of a new machine lies and what has to be brought to the machine's box before the job can use it. Everything
// that can be said before the job starts is said here: the image is not there, its box is away, another file of that name is on
// the target, or one of the files is not whole (`image-copies.ts`).

export interface ImagePlanDeps {
	machines: Pick<MachineService, "driver" | "isReserved" | "reserveName">;
	db: Db;
	jobs: Parameters<typeof imageUse>[1];
	now: () => number;
	/** What the owner calls a box. */
	boxName(box: BoxId): string;
	/** The other boxes, where an image may also lie. */
	boxes: readonly BoxId[];
	/** Says that a share of the NAS does not answer. */
	assertNasImage(pool: ImageRef["pool"]): Promise<void>;
}

export interface ImagePlan {
	/** The source as the job gets it: `from` only when the image lies on another box. */
	source: CreateMachineInput["source"];
	copies: ImageToCopy[];
	/** The install or import image where it lies (none for a blank disk or a clone). */
	image?: VolumeInfo;
	/** False for a Windows machine whose box has no whole driver image and gets none: the job attaches none. */
	drivers?: false;
	/** What to write down about the files the job writes and reads, once it has its id. */
	records(jobId: string): ImageCopy[];
	/** Gives the claims on the names on the target back (the record of the copies takes over once the job runs). */
	release(): void;
}

const volumeIn = (vm: VmDriver, image: ImageRef) =>
	vm
		.volumes(image.pool)
		.then((list) => list.find((v) => v.name === image.volume))
		.catch((error: unknown) => {
			if (error instanceof NeoError && error.code === "NOT_FOUND")
				return undefined;
			throw error;
		});

export async function planImages(
	d: ImagePlanDeps,
	input: CreateMachineInput,
	box: BoxId,
): Promise<ImagePlan> {
	const releases: Array<() => void> = [];
	const release = () => {
		for (const give of releases.splice(0)) give();
	};
	const library = (on: BoxId) => vmOn(d.machines.driver, on);
	const others = (not: BoxId, first: BoxId) =>
		[...new Set<BoxId>([first, "local", ...d.boxes])].filter((b) => b !== not);

	/** Refuses an image that is not whole on a box; one that a job left unfinished counts only while the file is there. */
	const assertWhole = (on: BoxId, name: string, present: boolean) => {
		const use = imageUse(d.db, d.jobs, { box: on, name });
		if (
			use === "copying" ||
			use === "adding" ||
			(use === "incomplete" && present)
		)
			throw imageRefusal(use, name, d.boxName(on));
	};

	/** What has to happen for `image` of `from` to be in the library of the machine's box. */
	const planCopy = async (
		image: ImageRef,
		from: BoxId,
		bytes: number,
	): Promise<ImageToCopy> => {
		const name = image.volume;
		const claim = `image:${box}/${name}`;
		// claimed before anything is awaited: two creates cannot both decide to write this file
		if (d.machines.isReserved(claim))
			throw imageRefusal("copying", name, d.boxName(box));
		releases.push(d.machines.reserveName(claim));
		assertWhole(box, name, false);
		const existing = (
			await library(box).volumes("neo-iso", { refresh: true })
		).find((v) => v.name === name);
		if (existing) assertWhole(box, name, true);
		else forgetImage(d.db, d.jobs, { box, name }, d.now());
		if (existing && existing.capacityBytes !== bytes)
			throw new NeoError(
				"CONFLICT",
				`${d.boxName(box)} has another image named ${name} (a different size). Delete or rename one of the two`,
			);
		return { image, from, bytes, there: existing !== undefined };
	};

	try {
		const { source } = input;
		const copies: ImageToCopy[] = [];
		let stored = source;
		let image: ImagePlan["image"];
		let lies = box;
		if (source.kind === "iso" || source.kind === "import") {
			const ref = source.image;
			const nas = isNasPool(ref.pool);
			// the NAS shares are this server's
			const from = source.from ?? (nas ? "local" : box);
			lies = from;
			if (nas && from !== "local")
				throw new NeoError(
					"INVALID",
					`The NAS shares belong to ${d.boxName("local")}; ${d.boxName(from)} has no image there`,
				);
			await d.assertNasImage(from === "local" ? ref.pool : "neo-iso");
			// an image that is on its way may not have its file yet
			if (!nas) assertWhole(from, ref.volume, false);
			const found = await volumeIn(library(from), ref);
			if (!found) {
				let elsewhere: BoxId | undefined;
				if (!nas)
					for (const other of others(from, box)) {
						const there = await volumeIn(library(other), ref).catch(
							() => undefined,
						);
						if (there) {
							elsewhere = other;
							break;
						}
					}
				throw new NeoError(
					"NOT_FOUND",
					elsewhere
						? `${d.boxName(from)} has no image named ${ref.volume}; it is on ${d.boxName(elsewhere)}`
						: `No image named ${ref.volume}`,
				);
			}
			if (!nas) assertWhole(from, ref.volume, true);
			image = found;
			stored =
				from === box
					? { kind: source.kind, image: ref }
					: { kind: source.kind, image: ref, from };
			// an installer stays in the machine's CD drive, so it has to be on the machine's box; an import is only read
			if (source.kind === "iso" && from !== box)
				copies.push(await planCopy(ref, from, found.capacityBytes));
		}
		// Windows gets its virtio drivers as a second CD: they come along when the box lacks them and another one has them
		let drivers: false | undefined;
		if (input.preset === "windows11") {
			const virtio: ImageRef = { pool: "neo-iso", volume: VIRTIO_WIN_ISO };
			const name = VIRTIO_WIN_ISO;
			assertWhole(box, name, false);
			if (await volumeIn(library(box), virtio)) assertWhole(box, name, true);
			else {
				drivers = false;
				let refused: NeoError | undefined;
				// a clone brings nothing along
				for (const other of source.kind === "clone" ? [] : others(box, lies)) {
					const found = await volumeIn(library(other), virtio).catch(
						() => undefined,
					);
					if (!found) continue;
					const use = imageUse(d.db, d.jobs, { box: other, name });
					if (use && use !== "reading") {
						refused ??= imageRefusal(use, name, d.boxName(other));
						continue;
					}
					copies.push(await planCopy(virtio, other, found.capacityBytes));
					drivers = undefined;
					refused = undefined;
					break;
				}
				if (refused) throw refused;
			}
		}

		/** What the job reads where it lies: the image of an import. */
		const imported =
			source.kind === "import" && !isNasPool(source.image.pool)
				? { box: lies, name: source.image.volume }
				: null;
		const records = (jobId: string): ImageCopy[] => [
			...copies.flatMap((copy, step): ImageCopy[] => {
				const name = copy.image.volume;
				const from =
					copy.image.pool === "neo-iso" ? { box: copy.from, name } : null;
				const to = { box, name };
				if (!copy.there) return [{ jobId, target: to, source: from, step }];
				// a file that is there already is only compared with the original
				return [from, to].flatMap((place) =>
					place ? [{ jobId, target: null, source: place, step }] : [],
				);
			}),
			...(imported ? [{ jobId, target: null, source: imported }] : []),
		];
		return {
			source: stored,
			copies,
			image,
			...(drivers === false ? { drivers } : {}),
			records,
			release,
		};
	} catch (error) {
		release();
		throw error;
	}
}
