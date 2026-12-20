import { describe, expect, it } from "vitest";
import { result } from "./fixtures";
import { buildGlobeModel } from "./globe-model";

const build = (over: Partial<Parameters<typeof buildGlobeModel>[1]> = {}) =>
	buildGlobeModel(result(), {
		bytesOff: false,
		liveIps: new Set(),
		allLive: false,
		...over,
	});

describe("globe model", () => {
	it("places what the server placed and puts the rest on the ring around Home", () => {
		const m = build();
		const placed = m.markers.filter((x) => x.vec);
		expect(placed.map((x) => x.label).sort()).toEqual(
			["api.github.com", "cdn.example.net", "image.tmdb.org"].sort(),
		);
		const orbiting = m.markers.filter((x) => !x.vec);
		// an internet address with no place, a LAN device, a tailnet peer and a tunnel host
		expect(orbiting.map((x) => x.scope).sort()).toEqual(
			["internet", "lan", "tailscale", "tunnel"].sort(),
		);
		expect(orbiting.map((x) => x.orbit).sort()).toEqual([0, 1, 2, 3]);
		for (const o of orbiting) expect(o.orbitN).toBe(4);
	});

	it("draws one arc per destination and direction; only placed destinations have a path on the sphere", () => {
		const m = build();
		const keys = m.arcs.map((a) => a.key).sort();
		expect(keys).toContain("140.82.121.4|out");
		expect(keys).toContain("local:lan:192.168.1.23|in");
		const github = m.arcs.find((a) => a.key === "140.82.121.4|out");
		expect(github?.pts).toHaveLength(56);
		expect(
			m.arcs.find((a) => a.key === "local:lan:192.168.1.23|in")?.pts,
		).toBeNull();
		expect(m.markers.find((x) => x.id === "140.82.121.4")?.dirs).toEqual({
			out: true,
		});
	});

	it("an arc is wider for more bytes", () => {
		const m = build();
		const cdn = m.arcs.find((a) => a.key === "104.18.20.10|out");
		const small = m.arcs.find((a) => a.key === "203.0.113.9|out");
		expect(cdn?.lw ?? 0).toBeGreaterThan(small?.lw ?? 0);
	});

	it("marks the live destinations, all of them in the Live range", () => {
		expect(
			build({ liveIps: new Set(["104.18.20.10"]) })
				.markers.filter((x) => x.live)
				.map((x) => x.ip),
		).toEqual(["104.18.20.10"]);
		expect(build({ allLive: true }).markers.every((x) => x.live)).toBe(true);
	});

	it("weighs by connections and draws one width when bytes are not counted", () => {
		const m = build({ bytesOff: true });
		const widths = new Set(m.arcs.map((a) => a.lw));
		expect(widths.size).toBe(1);
		const github = m.markers.find((x) => x.id === "140.82.121.4");
		expect(github?.w).toBeCloseTo(120 * 0.01, 9);
	});

	it("keeps the owner labels for the card and counts the connections of a destination", () => {
		const m = build();
		expect(m.ownerLabels.get("stack:immich")).toBe("immich");
		expect(m.markers.find((x) => x.id === "140.82.121.4")?.connections).toBe(
			120,
		);
	});
});
