import { createHash } from "node:crypto";
import type { AptPackage, OverviewRow } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { groupsFromOverview, titleOf, updateHash } from "./groups.js";

const pkg = (name: string, from: string | null, to: string): AptPackage => ({
	name,
	from,
	to,
	origin: "Debian:13/stable",
	security: false,
	sizeBytes: null,
	restarts: null,
});

const base = {
	exposure: null,
	reason: null,
	action: null,
} as const;

const hostRow = (packages: AptPackage[]): OverviewRow => ({
	...base,
	kind: "host",
	ref: "host",
	name: "neo-host",
	summary: "x",
	state: packages.length > 0 ? "updates" : "ok",
	updates: packages,
});

describe("updateHash", () => {
	test("is the sha256 of the sorted package@from→to lines, so order does not matter", () => {
		const a = updateHash({
			kind: "host",
			ref: "host",
			name: "neo-host",
			packages: [pkg("curl", "1", "2"), pkg("apt", "3", "4")],
			image: null,
			neoSummary: null,
		});
		const b = updateHash({
			kind: "host",
			ref: "host",
			name: "neo-host",
			packages: [pkg("apt", "3", "4"), pkg("curl", "1", "2")],
			image: null,
			neoSummary: null,
		});
		expect(a).toBe(b);
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(a).toBe(
			createHash("sha256").update("apt@3→4\ncurl@1→2").digest("hex"),
		);
	});

	test("a new version of one package, or a new digest, gives another hash", () => {
		const group = (to: string) => ({
			kind: "host" as const,
			ref: "host",
			name: "neo-host",
			packages: [pkg("curl", "1", to)],
			image: null,
			neoSummary: null,
		});
		expect(updateHash(group("2"))).not.toBe(updateHash(group("3")));
		const image = (remote: string) => ({
			kind: "image" as const,
			ref: "nginx:1.27",
			name: "nginx:1.27",
			packages: null,
			neoSummary: null,
			image: {
				ref: "nginx:1.27",
				localDigest: "sha256:a",
				remoteDigest: remote,
				checkedAt: 1,
				error: null,
				usedBy: [],
				containers: 1,
			},
		});
		expect(updateHash(image("sha256:b"))).not.toBe(
			updateHash(image("sha256:c")),
		);
	});
});

describe("groupsFromOverview", () => {
	test("host, VM, image and neod rows with waiting updates are groups; the others are not", () => {
		const rows: OverviewRow[] = [
			hostRow([pkg("curl", "1", "2")]),
			{
				...base,
				kind: "vm",
				ref: "m1",
				name: "dev",
				summary: "x",
				state: "security",
				updates: [pkg("libssl3", "1", "2")],
			},
			{
				...base,
				kind: "vm",
				ref: "m2",
				name: "up",
				summary: "Up to date",
				state: "ok",
				updates: [],
			},
			{
				...base,
				kind: "vm",
				ref: "m3",
				name: "off",
				summary: "Not covered",
				state: "not-covered",
				updates: null,
			},
			{
				...base,
				kind: "image",
				ref: "nginx:1.27",
				name: "nginx:1.27",
				summary: "newer",
				state: "updates",
				updates: {
					ref: "nginx:1.27",
					localDigest: "sha256:a",
					remoteDigest: "sha256:b",
					checkedAt: 1,
					error: null,
					usedBy: ["web"],
					containers: 1,
				},
			},
			{
				...base,
				kind: "image",
				ref: "bad:1",
				name: "bad:1",
				summary: "couldn't check",
				state: "failed",
				updates: null,
			},
			{
				...base,
				kind: "neo",
				ref: "neo",
				name: "0.4.0",
				summary: "Version 0.4.1 is uploaded and waits for your go",
				state: "updates",
				updates: null,
			},
		];
		const groups = groupsFromOverview(rows);
		expect(groups.map((g) => `${g.kind}:${g.ref}`)).toEqual([
			"host:host",
			"vm:m1",
			"image:nginx:1.27",
			"neo:neo",
		]);
		expect(groups.every((g) => /^[0-9a-f]{64}$/.test(g.updateHash))).toBe(true);
		expect(groups[3]?.neoSummary).toMatch(/0\.4\.1/);
	});

	test("a host with no packages is no group", () => {
		expect(groupsFromOverview([hostRow([])])).toEqual([]);
	});
});

describe("titleOf", () => {
	test("names the number of packages, or the target", () => {
		const [one] = groupsFromOverview([hostRow([pkg("curl", "1", "2")])]);
		const [two] = groupsFromOverview([
			hostRow([pkg("curl", "1", "2"), pkg("apt", "1", "2")]),
		]);
		expect(one && titleOf(one)).toBe("neo-host: 1 Debian package");
		expect(two && titleOf(two)).toBe("neo-host: 2 Debian packages");
	});
});
