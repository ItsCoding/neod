import { describe, expect, it } from "vitest";
import {
	CROSS_SIDE_MESSAGE,
	FROZEN_MESSAGE,
	pinnedMessage,
	SAME_MACHINE_MESSAGE,
	SELF_MESSAGE,
} from "./bulk";
import { decideDrop, decodeMove, encodeMove, type MovePayload } from "./drag";

const payload: MovePayload = {
	v: 1,
	target: "host",
	dir: "/a",
	names: ["x.txt", "b"],
};

describe("the drag payload", () => {
	it("round trips, with and without a session", () => {
		expect(
			decodeMove(encodeMove({ target: "host", dir: "/a", names: ["x"] })),
		).toEqual({
			v: 1,
			target: "host",
			dir: "/a",
			names: ["x"],
		});
		const withSession = {
			target: "vm",
			session: "s1",
			dir: "/",
			names: ["a b", "ü.txt"],
		};
		expect(decodeMove(encodeMove(withSession))).toEqual({
			v: 1,
			...withSession,
		});
	});
	// A payload as this page makes it, then changed: every case below fails for its own reason only.
	const mine = JSON.parse(
		encodeMove({ target: "host", dir: "/a", names: ["x.txt", "b"] }),
	) as Record<string, unknown>;
	const bad = (change: Record<string, unknown>) =>
		decodeMove(JSON.stringify({ ...mine, ...change }));

	it("is accepted as made, so the cases below mean what they say", () => {
		expect(decodeMove(JSON.stringify(mine))).toEqual(payload);
	});

	it("is ignored when it is not ours", () => {
		expect(decodeMove("")).toBeNull();
		expect(decodeMove("a\nb")).toBeNull();
		expect(decodeMove("{not json")).toBeNull();
		expect(decodeMove("null")).toBeNull();
		expect(decodeMove("[1]")).toBeNull();
		expect(bad({ v: 2 })).toBeNull();
		expect(bad({ target: undefined })).toBeNull();
		expect(bad({ target: "" })).toBeNull();
		expect(bad({ session: 3 })).toBeNull();
		expect(bad({ dir: "relative" })).toBeNull();
		expect(bad({ dir: "/a\nb" })).toBeNull();
		expect(bad({ names: [] })).toBeNull();
		expect(bad({ names: "x" })).toBeNull();
		expect(bad({ names: [3] })).toBeNull();
		expect(bad({ names: ["a/b"] })).toBeNull();
		expect(bad({ names: ["a\u0000b"] })).toBeNull();
		expect(bad({ names: [".."] })).toBeNull();
		expect(bad({ names: ["."] })).toBeNull();
		expect(bad({ names: [""] })).toBeNull();
	});

	it("is ignored when it did not start in this page: another page's token, none, or an older shape", () => {
		expect(bad({ page: "0".repeat(32) })).toBeNull();
		expect(bad({ page: undefined })).toBeNull();
		expect(bad({ page: 1 })).toBeNull();
		// what a page of another site could write: well formed, but without our token
		expect(
			decodeMove(
				JSON.stringify({
					v: 1,
					target: "host",
					dir: "/home/user/.ssh",
					names: ["authorized_keys"],
				}),
			),
		).toBeNull();
	});

	it("is ignored when its folder is not written the plain way (it would get past the folder-into-itself check)", () => {
		for (const dir of [
			"//a",
			"/a//b",
			"/a/",
			"/a/./b",
			"/./a",
			"/a/../b",
			"/a/x/..",
			"/a/.",
			"/..",
			"/.",
			"//",
		])
			expect(bad({ dir }), dir).toBeNull();
		for (const dir of ["/", "/a", "/a/b c", "/a/.hidden", "/a/b..c", "/..a"])
			expect(bad({ dir }), dir).not.toBeNull();
	});
});

const base = {
	payload,
	to: "/z",
	toTarget: "host",
	altKey: false,
	readOnly: false,
	readOnlyMessage: FROZEN_MESSAGE,
	sideOf: () => "login",
	pinned: () => false,
};

describe("the drop decision", () => {
	it("moves, and copies with Alt held", () => {
		expect(decideDrop(base)).toEqual({ kind: "move" });
		expect(decideDrop({ ...base, altKey: true })).toEqual({ kind: "copy" });
	});

	it("refuses a copy where the place cannot copy, and still moves", () => {
		expect(decideDrop({ ...base, altKey: true, canCopy: false })).toEqual({
			kind: "refuse",
			message: "Copying is not available for files on servers yet.",
		});
		expect(decideDrop({ ...base, canCopy: false })).toEqual({ kind: "move" });
	});

	it("tells a saved server from the host and from a machine of the same name", () => {
		const from = { ...payload, target: "server:srv-00000001" };
		for (const toTarget of ["host", "web-02", "server:srv-00000002"])
			expect(decideDrop({ ...base, payload: from, toTarget })).toEqual({
				kind: "refuse",
				message: SAME_MACHINE_MESSAGE,
			});
		expect(
			decideDrop({ ...base, payload: from, toTarget: "server:srv-00000001" }),
		).toEqual({ kind: "move" });
	});

	it("refuses in a read-only pane, with the pane's own words, before anything else", () => {
		expect(
			decideDrop({
				...base,
				readOnly: true,
				readOnlyMessage: "Frozen.",
				toTarget: "vm",
			}),
		).toEqual({ kind: "refuse", message: "Frozen." });
	});

	it("refuses between two machines, or a machine and the host", () => {
		const message =
			"Items can only be moved between folders of the same machine.";
		expect(SAME_MACHINE_MESSAGE).toBe(message);
		expect(decideDrop({ ...base, toTarget: "vm" })).toEqual({
			kind: "refuse",
			message,
		});
		expect(
			decideDrop({
				...base,
				payload: { ...payload, target: "vm1" },
				toTarget: "vm2",
			}),
		).toEqual({ kind: "refuse", message });
		expect(
			decideDrop({
				...base,
				payload: { ...payload, target: "vm1" },
				toTarget: "vm1",
			}),
		).toEqual({ kind: "move" });
	});

	it("refuses between the host's files and the shares", () => {
		expect(
			decideDrop({
				...base,
				sideOf: (path) => (path.startsWith("/a") ? "login" : "neo"),
			}),
		).toEqual({ kind: "refuse", message: CROSS_SIDE_MESSAGE });
	});

	it("refuses a pinned item, naming it, but a copy of it is as pinned as a move", () => {
		const pinned = (path: string) => path === "/a/b";
		expect(decideDrop({ ...base, pinned })).toEqual({
			kind: "refuse",
			message: pinnedMessage("b"),
		});
		expect(decideDrop({ ...base, pinned, altKey: true })).toEqual({
			kind: "refuse",
			message: pinnedMessage("b"),
		});
	});

	it("does nothing for a move onto the folder the items are in, but copies beside with Alt", () => {
		expect(decideDrop({ ...base, to: "/a" })).toEqual({ kind: "nothing" });
		expect(decideDrop({ ...base, to: "/a", altKey: true })).toEqual({
			kind: "copy",
		});
	});

	it("refuses a folder into itself or its own subfolder", () => {
		expect(SELF_MESSAGE).toBe("A folder cannot go into itself.");
		const into = (to: string, altKey = false) =>
			decideDrop({
				...base,
				payload: { ...payload, dir: "/a", names: ["b"] },
				to,
				altKey,
			});
		expect(into("/a/b")).toEqual({ kind: "refuse", message: SELF_MESSAGE });
		expect(into("/a/b/c")).toEqual({ kind: "refuse", message: SELF_MESSAGE });
		expect(into("/a/b/c", true)).toEqual({
			kind: "refuse",
			message: SELF_MESSAGE,
		});
		// a sibling whose name only starts the same is another folder
		expect(into("/a/bc")).toEqual({ kind: "move" });
	});

	it("handles the root folder as the source", () => {
		expect(
			decideDrop({
				...base,
				payload: { ...payload, dir: "/", names: ["a"] },
				to: "/a/c",
			}),
		).toEqual({ kind: "refuse", message: SELF_MESSAGE });
	});
});
