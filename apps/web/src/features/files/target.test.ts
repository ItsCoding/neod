import { describe, expect, it } from "vitest";
import { decideDrop } from "./drag";
import { dragTargetOf, type FilesTarget, scopeOf, whereOf } from "./target";

const MACHINE: FilesTarget = {
	kind: "machine",
	sessionId: "abcde12345",
	device: "d1",
	machine: "web-02",
};
const SERVER: FilesTarget = {
	kind: "server",
	serverId: "srv-00000001",
	name: "web-02",
	account: "user@192.168.1.50:22",
};

describe("whose files", () => {
	it("tells a machine, a server of the same name and the host apart", () => {
		const scopes = [null, MACHINE, SERVER].map((t) => scopeOf(t).join("/"));
		expect(new Set(scopes).size).toBe(3);
		expect(new Set([null, MACHINE, SERVER].map(dragTargetOf)).size).toBe(3);
	});

	it("names the server, or the session the files were opened from", () => {
		expect(whereOf(null)).toEqual({});
		expect(whereOf(MACHINE)).toEqual({ session: "abcde12345", device: "d1" });
		expect(whereOf(SERVER)).toEqual({ server: "srv-00000001" });
		expect(
			whereOf({ ...SERVER, sessionId: "fghij67890", device: "d1" }),
		).toEqual({ session: "fghij67890", device: "d1" });
	});

	it("refuses a drag between a machine's and a server's folder of the same name", () => {
		for (const [from, to] of [
			[MACHINE, SERVER],
			[SERVER, MACHINE],
		] as const)
			expect(
				decideDrop({
					payload: {
						v: 1,
						target: dragTargetOf(from),
						dir: "/a",
						names: ["x"],
					},
					to: "/b",
					toTarget: dragTargetOf(to),
					altKey: false,
					readOnly: false,
					sideOf: () => "login",
					pinned: () => false,
				}).kind,
			).toBe("refuse");
	});
});
