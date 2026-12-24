import type { ThingKind } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import { createThings, type ThingParts } from "./things.js";

const item = (id: string, name: string) => ({
	id,
	name,
	state: "running" as const,
	word: "Running",
	href: `/x/${id}`,
});
const NONE: ReadonlySet<ThingKind> = new Set();

function feed(parts: ThingParts, clock = { now: 1_000 }) {
	return createThings({
		parts,
		clock: () => clock.now,
		ttlMs: 5_000,
		timeoutMs: 20,
	});
}

describe("status", () => {
	it("answers each ref in order, and says gone for what is not there", async () => {
		const things = feed({
			machine: async () => [item("m1", "build")],
			stack: async () => [item("s1", "media")],
		});
		expect(
			await things.status(
				[
					{ kind: "stack", id: "s1" },
					{ kind: "machine", id: "nope" },
					{ kind: "machine", id: "m1" },
				],
				NONE,
			),
		).toEqual([
			{ kind: "stack", ...item("s1", "media") },
			{
				kind: "machine",
				id: "nope",
				name: null,
				state: "gone",
				word: "No longer there",
				href: null,
			},
			{ kind: "machine", ...item("m1", "build") },
		]);
	});

	it("tells nothing of a hidden kind and does not read it", async () => {
		const read = vi.fn(async () => [item("m1", "renamed")]);
		const things = feed({ machine: read });
		const hidden = new Set<ThingKind>(["machine"]);
		expect(
			await things.status(
				[
					{ kind: "machine", id: "m1" },
					{ kind: "machine", id: "nope" },
				],
				hidden,
			),
		).toEqual(
			["m1", "nope"].map((id) => ({
				kind: "machine",
				id,
				name: null,
				state: "hidden",
				word: "Not visible from here",
				href: null,
			})),
		);
		expect(read).not.toHaveBeenCalled();
	});

	it("gives unknown for a part that fails, hangs or is off, and answers the others", async () => {
		const things = feed({
			machine: async () => [item("m1", "build")],
			stack: async () => {
				throw new Error("docker is away");
			},
			share: () => new Promise(() => {}),
		});
		const out = await things.status(
			[
				{ kind: "machine", id: "m1" },
				{ kind: "stack", id: "s1" },
				{ kind: "share", id: "nas" },
				{ kind: "server", id: "v1" },
			],
			NONE,
		);
		expect(out.map((t) => [t.state, t.name, t.word])).toEqual([
			["running", "build", "Running"],
			["unknown", null, "Unknown"],
			["unknown", null, "Unknown"],
			["unknown", null, "Not available"],
		]);
	});

	it("keeps an answer for a few seconds and asks a hanging part only once", async () => {
		const clock = { now: 1_000 };
		const read = vi.fn(async () => [item("m1", "build")]);
		const hang = vi.fn(() => new Promise<never>(() => {}));
		const things = feed({ machine: read, share: hang }, clock);
		const refs = [
			{ kind: "machine" as const, id: "m1" },
			{ kind: "share" as const, id: "nas" },
		];
		await things.status(refs, NONE);
		clock.now += 4_000;
		await things.status(refs, NONE);
		expect(read).toHaveBeenCalledTimes(1);
		clock.now += 2_000;
		await things.status(refs, NONE);
		expect(read).toHaveBeenCalledTimes(2);
		expect(hang).toHaveBeenCalledTimes(1);
	});

	it("answers a late read with the last known list and its age, and says nothing of what that list lacks", async () => {
		const clock = { now: 1_000 };
		let hang = false;
		const things = feed(
			{
				stack: () =>
					hang
						? new Promise<never>(() => {})
						: Promise.resolve([item("s1", "media")]),
			},
			clock,
		);
		const refs = [
			{ kind: "stack" as const, id: "s1" },
			{ kind: "stack" as const, id: "new" },
		];
		await things.status(refs, NONE);
		hang = true;
		clock.now += 12_000;
		expect(await things.status(refs, NONE)).toEqual([
			{ kind: "stack", ...item("s1", "media"), age: 12 },
			expect.objectContaining({ id: "new", state: "unknown" }),
		]);
		expect(await things.search({ query: "" }, NONE)).toMatchObject({
			things: [{ id: "s1", age: 12 }],
			unavailable: [],
		});
	});
});

describe("search", () => {
	it("finds by a part of the name, any case, in the order of the kinds", async () => {
		const things = feed({
			stack: async () => [item("s2", "photos"), item("s1", "Media")],
			machine: async () => [item("m1", "media-vm"), item("m2", "mail")],
		});
		const out = await things.search({ query: " MED " }, NONE);
		expect(out.things.map((t) => t.name)).toEqual(["media-vm", "Media"]);
		expect(out.hidden).toEqual([]);
	});

	it("keeps to the kinds asked for and says which are hidden or cannot be read", async () => {
		const things = feed({
			machine: async () => [item("m1", "a")],
			stack: async () => {
				throw new Error("no");
			},
			share: async () => [item("nas", "a-share")],
		});
		const out = await things.search(
			{ query: "a", kinds: ["machine", "stack", "share"] },
			new Set<ThingKind>(["machine"]),
		);
		expect(out.things.map((t) => t.id)).toEqual(["nas"]);
		expect(out.hidden).toEqual(["machine"]);
		expect(out.unavailable).toEqual(["stack"]);
	});

	it("gives at most 50, and no kind is crowded out", async () => {
		const many = (n: number) =>
			Array.from({ length: n }, (_, i) =>
				item(`i${i}`, `thing ${String(i).padStart(3, "0")}`),
			);
		const things = feed({
			machine: async () => many(80),
			backup: async () => many(3),
		});
		const out = await things.search({ query: "" }, NONE);
		expect(out.things).toHaveLength(50);
		expect(out.things.filter((t) => t.kind === "backup")).toHaveLength(3);
	});
});
