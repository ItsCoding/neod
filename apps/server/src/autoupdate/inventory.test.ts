import type { Machine, Stack } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { buildInventory, type InventorySources, looseOf } from "./inventory.js";

const stack = (over: Partial<Stack>): Stack =>
	({
		id: "st-1",
		name: "web",
		source: "directory",
		images: ["nginx:1"],
		...over,
	}) as Stack;

const machine = (id: string, name: string): Machine =>
	({ id, name }) as unknown as Machine;

function sources(over: Partial<InventorySources> = {}): InventorySources {
	return {
		stacks: async () => [],
		machines: () => [],
		isDebianEnrolled: () => true,
		looseContainers: async () => [],
		imageStatus: () => null,
		hostWaiting: () => null,
		vmWaiting: () => null,
		...over,
	};
}

describe("buildInventory", () => {
	test("lists a git stack with git: true and a plain stack without", async () => {
		const inv = await buildInventory(
			sources({
				stacks: async () => [
					stack({ id: "a", name: "a", source: "git" }),
					stack({ id: "b", name: "b", source: "inline" }),
				],
			}),
		);
		const stacks = inv.filter((e) => e.kind === "stack");
		expect(stacks.map((e) => [e.ref, e.name, e.git])).toEqual([
			["a", "a", true],
			["b", "b", false],
		]);
	});

	test("a stack on another box is not one that may update by itself", async () => {
		const inv = await buildInventory(
			sources({
				stacks: async () => [stack({ box: "box-00000b02" as never })],
			}),
		);
		expect(inv.filter((e) => e.kind === "stack")).toEqual([]);
	});

	test("counts the images of a stack that have an update", async () => {
		const inv = await buildInventory(
			sources({
				stacks: async () => [stack({ images: ["x:1", "y:1", "z:1"] })],
				imageStatus: (ref) => ({ available: ref !== "z:1" }),
			}),
		);
		expect(inv.find((e) => e.kind === "stack")?.waiting).toBe(2);
	});

	test("a container whose compose project is a neod stack is not a loose container", () => {
		expect(
			looseOf([
				{ name: "web-1", image: "nginx:1", state: "running", stack: "web" },
				{ name: "plex", image: "plex:1", state: "running", stack: null },
				{ name: "old", image: "x:1", state: "exited", stack: null },
			]),
		).toEqual([
			{ name: "plex", image: "plex:1" },
			// a stopped container keeps its item (M-N, the fixer's concern b)
			{ name: "old", image: "x:1" },
		]);
	});

	test("the driver's records carry no stack: a container of a compose project that is a neod stack is not loose, one of a project neod does not own is", () => {
		expect(
			looseOf(
				[
					{
						name: "jellyfin",
						image: "jf:1",
						state: "running",
						stack: null,
						project: "jellyfin",
					},
					{
						name: "hand-run-1",
						image: "x:1",
						state: "running",
						stack: null,
						project: "hand-run",
					},
					{
						name: "plex",
						image: "plex:1",
						state: "running",
						stack: null,
						project: null,
					},
				],
				new Set(["jellyfin"]),
			),
		).toEqual([
			{ name: "hand-run-1", image: "x:1" },
			{ name: "plex", image: "plex:1" },
		]);
	});

	test("a loose container is listed under its name", async () => {
		const inv = await buildInventory(
			sources({
				looseContainers: async () => [{ name: "plex", image: "plex:1" }],
				imageStatus: () => ({ available: true }),
			}),
		);
		expect(inv.filter((e) => e.kind === "container")).toEqual([
			{
				kind: "container",
				ref: "plex",
				name: "plex",
				git: false,
				waiting: 1,
			},
		]);
	});

	test("a VM that is not covered is not listed", async () => {
		const inv = await buildInventory(
			sources({
				machines: () => [machine("m1", "debian"), machine("m2", "windows")],
				isDebianEnrolled: (m) => m.id === "m1",
				vmWaiting: (id) => (id === "m1" ? 4 : null),
			}),
		);
		expect(inv.filter((e) => e.kind === "vm")).toEqual([
			{ kind: "vm", ref: "m1", name: "debian", git: false, waiting: 4 },
		]);
	});

	test("the host is listed once", async () => {
		const inv = await buildInventory(sources({ hostWaiting: () => 3 }));
		expect(inv.filter((e) => e.kind === "host")).toEqual([
			{ kind: "host", ref: "host", name: "Host", git: false, waiting: 3 },
		]);
	});

	test("image projects are listed only when the source is given", async () => {
		expect(
			(await buildInventory(sources())).some((e) => e.kind === "image-project"),
		).toBe(false);
		const inv = await buildInventory(
			sources({ imageProjects: async () => [{ id: "p1", name: "mine" }] }),
		);
		expect(inv.filter((e) => e.kind === "image-project")).toEqual([
			{
				kind: "image-project",
				ref: "p1",
				name: "mine",
				git: false,
				waiting: null,
			},
		]);
	});

	test("a failing source fails the inventory (the caller must not drop items)", async () => {
		await expect(
			buildInventory(
				sources({
					looseContainers: async () => {
						throw new Error("docker is down");
					},
				}),
			),
		).rejects.toThrow("docker is down");
	});
});
