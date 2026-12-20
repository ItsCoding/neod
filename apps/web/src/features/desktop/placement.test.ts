import { type AppRef, DesktopPrefs, defaultDesktopPrefs } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	addToDesktop,
	addToFolder,
	createFolder,
	deleteFolder,
	freeCell,
	LIMITS,
	moveFolder,
	moveInFolder,
	moveOnDesktop,
	moveRef,
	pin,
	removeFromDesktop,
	removeFromFolder,
	renameFolder,
	setOverride,
	togglePin,
	unpin,
} from "./placement";

const a = "svc:aaaaaaaaaaaa" as AppRef;
const b = "svc:bbbbbbbbbbbb" as AppRef;
const c = "app:cccccccccccc" as AppRef;
const prefs = () => defaultDesktopPrefs();
/** Every function must hand back something the server accepts. */
const valid = (p: DesktopPrefs) =>
	expect(DesktopPrefs.safeParse(p).success).toBe(true);

describe("the Dock", () => {
	it("pins at the end, unpins, toggles, and ignores a repeat", () => {
		const start = prefs();
		const pinned = pin(start, a);
		expect(pinned.placement.dock.at(-1)).toBe(a);
		expect(pin(pinned, a)).toBe(pinned);
		expect(unpin(pinned, a).placement.dock).toEqual(start.placement.dock);
		expect(unpin(start, a)).toBe(start);
		expect(togglePin(start, a).placement.dock).toContain(a);
		expect(togglePin(pinned, a).placement.dock).not.toContain(a);
		valid(pinned);
		// the input is never changed
		expect(start.placement.dock).not.toContain(a);
	});

	it("stops at the schema's limit instead of producing something the server refuses", () => {
		let p = prefs();
		for (let i = 0; i < LIMITS.dock + 5; i++)
			p = pin(p, `svc:${String(i).padStart(12, "a")}` as AppRef);
		expect(p.placement.dock).toHaveLength(LIMITS.dock);
		valid(p);
	});
});

describe("desktop icons", () => {
	it("fill the first free cell, top to bottom, then the next column", () => {
		let p = prefs();
		p = addToDesktop(p, a, 2);
		p = addToDesktop(p, b, 2);
		p = addToDesktop(p, c, 2);
		expect(p.placement.desktop).toEqual([
			{ ref: a, col: 0, row: 0 },
			{ ref: b, col: 0, row: 1 },
			{ ref: c, col: 1, row: 0 },
		]);
		expect(freeCell(p, 2)).toEqual({ col: 1, row: 1 });
		valid(p);
	});

	it("add twice does nothing; remove takes it off", () => {
		const p = addToDesktop(prefs(), a);
		expect(addToDesktop(p, a)).toBe(p);
		expect(removeFromDesktop(p, a).placement.desktop).toEqual([]);
		expect(removeFromDesktop(prefs(), a).placement.desktop).toEqual([]);
	});

	it("moves to a free cell, and an occupied cell sends the icon to the first free one (never overlap)", () => {
		let p = addToDesktop(addToDesktop(prefs(), a, 3), b, 3);
		p = moveOnDesktop(p, a, 4, 2, 3);
		expect(p.placement.desktop.find((d) => d.ref === a)).toEqual({
			ref: a,
			col: 4,
			row: 2,
		});
		const crowded = moveOnDesktop(p, b, 4, 2, 3);
		const cells = crowded.placement.desktop.map((d) => `${d.col},${d.row}`);
		expect(new Set(cells).size).toBe(cells.length);
		// same cell: nothing changes; unknown app: nothing changes
		expect(moveOnDesktop(p, a, 4, 2, 3)).toBe(p);
		expect(moveOnDesktop(p, c, 1, 1)).toBe(p);
		// negative and huge values are clamped to the schema's range
		const far = moveOnDesktop(p, a, -5, 99999, 3);
		expect(far.placement.desktop.find((d) => d.ref === a)).toMatchObject({
			col: 0,
			row: 1000,
		});
		valid(far);
	});

	it("stops at 64 icons", () => {
		let p = prefs();
		for (let i = 0; i < LIMITS.desktop + 3; i++)
			p = addToDesktop(p, `svc:${String(i).padStart(12, "b")}` as AppRef, 7);
		expect(p.placement.desktop).toHaveLength(LIMITS.desktop);
		valid(p);
	});
});

describe("folders", () => {
	it("creates, renames, deletes and orders; refs move out of the folder they were in", () => {
		let { prefs: p, id } = createFolder(prefs(), "  Tools  ", [a, b]);
		expect(id).not.toBeNull();
		expect(p.placement.drawer.folders[0]).toMatchObject({
			title: "Tools",
			refs: [a, b],
		});
		valid(p);
		const second = createFolder(p, "Media", [b]);
		p = second.prefs;
		// b left Tools for Media
		expect(p.placement.drawer.folders.map((f) => f.refs)).toEqual([[a], [b]]);
		p = renameFolder(p, id as string, "Utilities");
		expect(p.placement.drawer.folders[0]?.title).toBe("Utilities");
		expect(renameFolder(p, id as string, "   ")).toBe(p);
		expect(renameFolder(p, id as string, "Utilities")).toBe(p);
		p = moveFolder(p, id as string, 1);
		expect(p.placement.drawer.folders.map((f) => f.title)).toEqual([
			"Media",
			"Utilities",
		]);
		expect(moveFolder(p, id as string, 1)).toBe(p);
		p = deleteFolder(p, id as string);
		expect(p.placement.drawer.folders.map((f) => f.title)).toEqual(["Media"]);
		expect(deleteFolder(p, "nope")).toBe(p);
		valid(p);
	});

	it("refuses an empty title and the 33rd folder", () => {
		expect(createFolder(prefs(), "  ").id).toBeNull();
		let p = prefs();
		for (let i = 0; i < LIMITS.folders + 2; i++)
			p = createFolder(p, `f${i}`).prefs;
		expect(p.placement.drawer.folders).toHaveLength(LIMITS.folders);
		valid(p);
	});

	it("a long title is cut to the schema's 40 characters", () => {
		const { prefs: p } = createFolder(prefs(), "x".repeat(80));
		expect(p.placement.drawer.folders[0]?.title).toHaveLength(40);
		valid(p);
	});

	it("add to a folder, remove from it, reorder inside it", () => {
		const { prefs: p0, id } = createFolder(prefs(), "T", [a]);
		let p = addToFolder(p0, id as string, b);
		p = addToFolder(p, id as string, c);
		expect(p.placement.drawer.folders[0]?.refs).toEqual([a, b, c]);
		expect(addToFolder(p, id as string, b)).toBe(p);
		expect(addToFolder(p, "nope", b)).toBe(p);
		p = moveInFolder(p, c, -1);
		expect(p.placement.drawer.folders[0]?.refs).toEqual([a, c, b]);
		expect(moveInFolder(p, a, -1)).toBe(p);
		p = removeFromFolder(p, c);
		expect(p.placement.drawer.folders[0]?.refs).toEqual([a, b]);
		expect(removeFromFolder(p, c)).toBe(p);
		valid(p);
	});
});

describe("order in the Drawer", () => {
	it("moves one place and stores the order that was shown", () => {
		const p = moveRef(prefs(), [a, b, c], b, -1);
		expect(p.placement.drawer.order).toEqual([b, a, c]);
		const q = moveRef(p, [b, a, c], c, -1);
		expect(q.placement.drawer.order).toEqual([b, c, a]);
		// the ends stay
		expect(moveRef(p, [b, a, c], b, -1)).toBe(p);
		expect(moveRef(p, [b, a, c], c, 1)).toBe(p);
		expect(moveRef(p, [b, a, c], "svc:zzzzzzzzzzzz" as AppRef, 1)).toBe(p);
		valid(q);
	});

	it("keeps the order of apps that are not among the siblings", () => {
		const start = moveRef(prefs(), [a, b], b, -1);
		const p = moveRef(start, [c, "app:dddddddddddd" as AppRef], c, 1);
		expect(p.placement.drawer.order).toEqual(["app:dddddddddddd", c, b, a]);
	});
});

describe("renames, icons and hiding", () => {
	it("sets and clears an override; empty means back to the default", () => {
		let p = setOverride(prefs(), a, { title: "  Wiki  " });
		expect(p.overrides[a]).toEqual({ title: "Wiki" });
		p = setOverride(p, a, { icon: { kind: "builtin", name: "server" } });
		expect(p.overrides[a]).toEqual({
			title: "Wiki",
			icon: { kind: "builtin", name: "server" },
		});
		p = setOverride(p, a, { hidden: true });
		expect(p.overrides[a]?.hidden).toBe(true);
		p = setOverride(p, a, { hidden: false });
		expect(p.overrides[a]?.hidden).toBeUndefined();
		p = setOverride(p, a, { title: "", icon: undefined });
		// the icon stays: undefined in a patch means "not mentioned" only when the key is absent
		expect(p.overrides[a]?.title).toBeUndefined();
		valid(p);
	});

	it("a patch that changes nothing returns the same object", () => {
		const p = setOverride(prefs(), a, { title: "Wiki" });
		expect(setOverride(p, a, { title: "Wiki" })).toBe(p);
		expect(setOverride(prefs(), a, {})).toEqual(prefs());
	});

	it("an override with nothing left disappears", () => {
		const p = setOverride(setOverride(prefs(), a, { hidden: true }), a, {
			hidden: false,
		});
		expect(p.overrides).toEqual({});
	});

	it("cuts a long name to 60 and stops at 256 overrides", () => {
		const long = setOverride(prefs(), a, { title: "y".repeat(100) });
		expect(long.overrides[a]?.title).toHaveLength(60);
		let p = prefs();
		for (let i = 0; i < LIMITS.overrides + 3; i++)
			p = setOverride(p, `svc:${String(i).padStart(12, "c")}` as AppRef, {
				hidden: true,
			});
		expect(Object.keys(p.overrides)).toHaveLength(LIMITS.overrides);
		valid(p);
	});
});
