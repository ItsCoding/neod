import type { BoxView, HostCapacity, IsoImage } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { formatBytes } from "@/features/machines/format";
import { CAPACITY } from "@/features/machines/test-fixtures";
import {
	defaultImage,
	imageFor,
	initialState,
	stepsFor,
	toCreateInput,
} from "@/features/machines/wizard/state";
import { stepError } from "@/features/machines/wizard/validate";
import {
	figuresOf,
	whereGate,
	whereVerdict,
} from "@/features/machines/wizard/where";
import { ISO_IMAGES } from "../test-fixtures";

const box = (over: Partial<BoxView> = {}): BoxView => ({
	id: "box-00000b02",
	name: "box-2",
	color: "green",
	address: "192.168.1.11",
	link: "online",
	since: Date.UTC(2026, 11, 22, 8, 14),
	reason: null,
	release: "0.9.4",
	memoryBytes: 32e9,
	memoryFreeBytes: 28e9,
	diskBytes: 1e12,
	diskFreeBytes: 9e11,
	threads: 8,
	terminalEnabled: true,
	canWake: true,
	...over,
});
const local = box({ id: "local", name: "neo-host", color: "blue" });

// 8192 MiB of memory and 519 GB of disk are free on the fixture host
const need = { memoryMiB: 4096, diskGiB: 80, vcpus: 4 };
const small: HostCapacity = { ...CAPACITY, assignedMemoryMiB: 32_000 };

describe("what a box has free for a machine", () => {
	it("is the memory no machine holds yet and the room in machine storage", () => {
		expect(figuresOf(CAPACITY)).toEqual({
			memoryFreeMiB: 8192,
			memoryTotalMiB: 32768,
			diskFreeBytes: 519e9,
			diskTotalBytes: 931e9,
		});
	});
});

describe("whether a machine fits a box", () => {
	it("fits when memory and disk have room, and says what stays free", () => {
		const v = whereVerdict({ box: box(), local, capacity: CAPACITY, need });
		expect(v.state).toBe("fits");
		expect(v.title).toBe("Fits.");
		expect(v.text).toContain("of memory");
		expect(v.text).toContain("of disk stay free");
	});

	it("is too small for the memory, names what is missing, and gives the reason Next carries", () => {
		const v = whereVerdict({
			box: box(),
			local,
			capacity: small,
			need: { ...need, memoryMiB: 8192 },
		});
		expect(v.state).toBe("small");
		expect(v.title).toBe("Too small.");
		expect(v.text).toMatch(
			/It needs 8\.6 GB of memory and box-2 has 805 MB free/,
		);
		expect(v.text).toContain("lower the memory in the Hardware step");
		if (v.state === "small")
			expect(v.reason).toBe("box-2 is too small for this machine.");
	});

	it("is too small for the disk, and says so when both are short", () => {
		const disk = whereVerdict({
			box: box(),
			local,
			capacity: CAPACITY,
			need: { ...need, diskGiB: 600 },
		});
		expect(disk.state).toBe("small");
		expect(disk.text).toMatch(/of disk and box-2 has 519 GB free/);
		expect(disk.text).toContain("in the Disk step");
		const both = whereVerdict({
			box: box(),
			local,
			capacity: small,
			need: { memoryMiB: 8192, diskGiB: 600, vcpus: 2 },
		});
		expect(both.text).toMatch(
			/of memory and box-2 has .* free, and .* of disk/,
		);
	});

	it("is not available while the box is offline, with the time and a way out", () => {
		const v = whereVerdict({
			box: box({ link: "offline" }),
			local,
			capacity: undefined,
			need,
		});
		expect(v.state).toBe("away");
		// the time is in the locale of the machine that runs the test ("10:21 PM" or "22:21")
		expect(v.title).toMatch(/^Offline since .*\d.*\.$/);
		expect(v.text).toBe("Wake it first, or pick neo-host.");
		if (v.state === "away") expect(v.reason).toBe("box-2 is offline.");
	});

	it("is not available at another release, while connecting, or when refused", () => {
		for (const [link, reason] of [
			["mismatch", "box-2 runs another version than neo-host."],
			["connecting", "box-2 is connecting."],
			["refused", "box-2 was refused."],
		] as const) {
			const v = whereVerdict({
				box: box({ link }),
				local,
				capacity: undefined,
				need,
			});
			expect(v.state).toBe("away");
			if (v.state === "away") expect(v.reason).toBe(reason);
		}
	});

	it("waits for the figures, and says so when they could not be read", () => {
		const waiting = whereVerdict({
			box: box(),
			local,
			capacity: undefined,
			need,
		});
		expect(waiting.state).toBe("away");
		expect(waiting.text).toContain("Looking at what it has free");
		const failed = whereVerdict({
			box: box(),
			local,
			capacity: undefined,
			capacityError: "box-2 did not answer",
			need,
		});
		expect(failed.text).toContain("could not be read: box-2 did not answer");
	});

	it("is refused when the image the machine installs from is not in that box's library", () => {
		const v = whereVerdict({
			box: box(),
			local,
			capacity: CAPACITY,
			need,
			missingImage: "debian-13.iso",
		});
		expect(v.state).toBe("image");
		expect(v.text).toBe(
			"debian-13.iso cannot be used from any box right now. See the disk image library.",
		);
		// room is judged first: a box that is too small says so before it talks about the image
		const tooSmall = whereVerdict({
			box: box(),
			local,
			capacity: small,
			need: { ...need, memoryMiB: 8192 },
			missingImage: "debian-13.iso",
		});
		expect(tooSmall.state).toBe("small");
	});
});

describe("the Where step in the wizard", () => {
	const base = initialState({
		taken: [],
		isos: ISO_IMAGES,
		machines: [],
		bridged: true,
		natAvailable: true,
	});

	it("is a step only with a second box, after Disk, and never for a clone", () => {
		expect(stepsFor("iso")).not.toContain("where");
		expect(stepsFor("iso", true)).toEqual([
			"source",
			"os",
			"hardware",
			"disk",
			"where",
			"network",
			"review",
		]);
		expect(stepsFor("clone", true)).not.toContain("where");
	});

	it("sends no box for a machine on this one, and names the box otherwise", () => {
		expect(toCreateInput(base, "op-1")).not.toHaveProperty("box");
		expect(toCreateInput({ ...base, box: "box-00000b02" }, "op-1").box).toBe(
			"box-00000b02",
		);
	});

	it("holds Hardware and Disk to the room of a box only while the box is not chosen yet", () => {
		const ctx = { capacity: small, taken: [] as string[] };
		const big = { ...base, memoryMiB: 16384 };
		expect(stepError("hardware", big, ctx)).toMatch(
			/Not enough unassigned memory/,
		);
		expect(stepError("hardware", big, { ...ctx, checkFit: false })).toBeNull();
		const huge = { ...base, diskGiB: 900 };
		expect(stepError("disk", huge, ctx)).toMatch(/larger than the free space/);
		expect(stepError("disk", huge, { ...ctx, checkFit: false })).toBeNull();
	});
});

describe("a box whose library is not known yet does not fit (fix round 1)", () => {
	const base = { box: box(), local, capacity: CAPACITY, need };

	it("while the library is read: Reading, held back, never 'Fits.'", () => {
		const v = whereVerdict({ ...base, imageRead: "reading" });
		expect(v.state).toBe("away");
		expect(v.title).toBe("Reading.");
		expect(v).toMatchObject({ reason: expect.stringContaining("box-2") });
	});

	it("when the library could not be read: Not read", () => {
		const v = whereVerdict({ ...base, imageRead: "failed" });
		expect(v.state).toBe("away");
		expect(v.title).toBe("Not read.");
	});

	it("a machine with no image is not held by a library", () => {
		expect(whereVerdict(base).state).toBe("fits");
	});

	it("says 'Fits, tight.' where the single-box wizard says tight (under 2 GB of memory left)", () => {
		// 8192 MiB are free; 7000 leaves 1192, under the headroom
		const v = whereVerdict({
			...base,
			need: { memoryMiB: 7000, diskGiB: 80, vcpus: 4 },
		});
		expect(v.state).toBe("fits");
		expect(v.title).toBe("Fits, tight.");
	});
});

describe("what holds Next or Create back because of the box (fix round 1)", () => {
	const fits = { state: "fits", title: "Fits.", text: "" } as const;
	const offline = {
		state: "away",
		title: "Offline.",
		text: "",
		reason: "box-2 is offline.",
	} as const;
	const tooSmall = {
		state: "small",
		title: "Too small.",
		text: "",
		reason: "box-2 is too small for this machine.",
	} as const;
	const o = { clone: false, twoBoxes: true } as const;

	it("holds nothing with one box", () => {
		expect(
			whereGate({ ...o, twoBoxes: false, step: "review", verdict: undefined }),
		).toBeUndefined();
	});

	it("holds Where and Review while the picked box does not fit, with its reason", () => {
		expect(whereGate({ ...o, step: "where", verdict: offline })).toBe(
			"box-2 is offline. Pick another box first.",
		);
		expect(whereGate({ ...o, step: "review", verdict: tooSmall })).toMatch(
			/box-2 is too small.*Go back to Where/,
		);
		expect(whereGate({ ...o, step: "review", verdict: fits })).toBeUndefined();
	});

	it("holds both when the picked box is not in the list any more", () => {
		expect(whereGate({ ...o, step: "where", verdict: undefined })).toMatch(
			/not there any more/,
		);
		expect(whereGate({ ...o, step: "review", verdict: undefined })).toMatch(
			/not there any more/,
		);
	});

	it("holds a clone whose source is gone with its box, and says to pick another source", () => {
		expect(
			whereGate({ ...o, clone: true, step: "review", verdict: undefined }),
		).toMatch(/machine to clone is not there any more.*Go back to Source/);
	});

	it("does not hold the steps before Where", () => {
		expect(
			whereGate({ ...o, step: "hardware", verdict: offline }),
		).toBeUndefined();
	});

	it("holds a clone on a box that is away on every step after the source, and says why", () => {
		for (const step of ["hardware", "disk", "network", "review"] as const)
			expect(whereGate({ ...o, clone: true, step, verdict: offline })).toBe(
				"box-2 is offline.",
			);
		expect(
			whereGate({ ...o, clone: true, step: "source", verdict: offline }),
		).toBeUndefined();
	});

	it("leaves 'too small' of a clone to the steps that judge the room", () => {
		expect(
			whereGate({ ...o, clone: true, step: "hardware", verdict: tooSmall }),
		).toBeUndefined();
	});
});

const BOX2 = "box-00000b02";
const GIB = 1024 ** 3;
const iso = (name: string, over: Partial<IsoImage> = {}): IsoImage => ({
	name,
	pool: "neo-iso",
	folder: null,
	sizeBytes: GIB,
	kind: "installer",
	addedAt: null,
	usedBy: [],
	...over,
});

describe("where the image of a new machine is taken from", () => {
	const isos = [
		iso("here.iso"),
		iso("there.iso", { box: BOX2 }),
		iso("nas.iso", { pool: "neo-nas-0a1b2c3d" }),
	];

	it("is the library of the machine's box when the image is there", () => {
		expect(imageFor(isos, "here.iso", "local")).toEqual({
			image: { pool: "neo-iso", volume: "here.iso" },
		});
		expect(imageFor(isos, "there.iso", BOX2)).toEqual({
			image: { pool: "neo-iso", volume: "there.iso" },
		});
	});

	it("is the box that has it otherwise", () => {
		expect(imageFor(isos, "here.iso", BOX2).from).toBe("local");
		expect(imageFor(isos, "there.iso", "local").from).toBe(BOX2);
	});

	it("keeps the folder of the NAS of an image that lies there, which is this server's", () => {
		expect(imageFor(isos, "nas.iso", "local")).toEqual({
			image: { pool: "neo-nas-0a1b2c3d", volume: "nas.iso" },
		});
		expect(imageFor(isos, "nas.iso", BOX2)).toEqual({
			image: { pool: "neo-nas-0a1b2c3d", volume: "nas.iso" },
			from: "local",
		});
	});

	it("goes into the create request", () => {
		const state = {
			...initialState({
				taken: [],
				isos,
				machines: [],
				bridged: true,
				natAvailable: true,
			}),
			image: "here.iso",
			box: BOX2,
		};
		expect(toCreateInput(state, "op-1", isos).source).toEqual({
			kind: "iso",
			image: { pool: "neo-iso", volume: "here.iso" },
			from: "local",
		});
	});

	it("never starts on an image that is not whole, and prefers one that is on this server", () => {
		expect(
			defaultImage("linux", [
				iso("a.iso", { incomplete: true }),
				iso("b.iso", { copying: true }),
				iso("c.iso", { unavailable: true }),
				iso("d.iso", { box: BOX2 }),
				iso("e.iso"),
			]),
		).toBe("e.iso");
		expect(defaultImage("linux", [iso("d.iso", { box: BOX2 })])).toBe("d.iso");
	});
});

describe("an image that has to be brought to the box first", () => {
	const base = { box: box(), local, capacity: CAPACITY, need };
	const bring = { name: "debian-13.iso", from: "neo-host", bytes: 7 * GIB };

	it("fits, and says what is copied and how large it is", () => {
		const v = whereVerdict({ ...base, bring: { ...bring, how: "copy" } });
		expect(v.state).toBe("fits");
		expect(v.text).toContain(
			`debian-13.iso is copied from neo-host first (${formatBytes(7 * GIB)}).`,
		);
	});

	it("counts the copy in the disk the box needs", () => {
		// 519 GB are free: 480 GiB of disk fit, 480 GiB and a 7 GiB copy do not
		const big = { ...need, diskGiB: 473 };
		expect(whereVerdict({ ...base, need: big }).state).toBe("fits");
		const v = whereVerdict({
			...base,
			need: big,
			bring: { ...bring, how: "copy" },
		});
		expect(v.state).toBe("small");
	});

	it("only reads a disk image from the other box, which takes no room", () => {
		const v = whereVerdict({
			...base,
			need: { ...need, diskGiB: 473 },
			bring: { ...bring, name: "win.qcow2", how: "read" },
		});
		expect(v.state).toBe("fits");
		expect(v.text).toContain("win.qcow2 is read from neo-host.");
	});

	it("is refused while a copy of that name on the box is running or broken off", () => {
		const running = whereVerdict({
			...base,
			broken: { name: "debian-13.iso", how: "copying" },
		});
		expect(running).toMatchObject({ state: "image", title: "Not there yet." });
		expect(running.text).toContain("debian-13.iso is still on its way to ");
		const broken = whereVerdict({
			...base,
			broken: { name: "debian-13.iso", how: "incomplete" },
		});
		expect(broken).toMatchObject({
			state: "image",
			title: "Copy not finished.",
		});
		expect(broken.text).toContain("Delete it in the disk image library");
	});
});
