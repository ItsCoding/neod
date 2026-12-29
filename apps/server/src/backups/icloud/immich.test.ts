import type { ContainerRecord } from "@neo/host";
import { describe, expect, it } from "vitest";
import { immichEndpoint, immichTargets, importPathOf } from "./immich.js";

const container = (over: Partial<ContainerRecord> = {}) =>
	({
		name: "immich-immich-server-1",
		image: "ghcr.io/immich-app/immich-server:release",
		project: "immich",
		service: "immich-server",
		state: "running",
		networks: [
			{ name: "neo-proxy", ip: "172.30.0.5" },
			{ name: "immich_default", ip: "172.20.1.2" },
		],
		mounts: [
			{
				type: "bind",
				source: "/srv/icloud/me/Photos",
				target: "/external/icloud",
			},
		],
		...over,
	}) as ContainerRecord;

const photos = "/srv/icloud/me/Photos";
const chosen = {
	container: "immich-immich-server-1",
	project: "immich",
	service: "immich-server",
	port: 2283,
	library: "",
};

describe("Immich on this host", () => {
	it("is reached over its own network and sees the photos through its volume", () => {
		expect(immichEndpoint([container()], chosen, photos)).toEqual({
			url: "http://172.20.1.2:2283",
			joinNetwork: "immich_default",
			importPath: "/external/icloud",
		});
		expect(
			importPathOf(
				container({
					mounts: [{ type: "bind", source: "/srv/icloud", target: "/x" }],
				} as Partial<ContainerRecord>),
				photos,
			),
		).toBe("/x/me/Photos");
	});

	it("needs no join on Docker's default bridge", () => {
		const bridged = container({
			networks: [{ name: "bridge", ip: "172.17.0.2" }],
		} as Partial<ContainerRecord>);
		expect(immichEndpoint([bridged], chosen, photos).joinNetwork).toBeNull();
	});

	it("is refused when stopped, without the volume or on the host network", () => {
		const fails = (over: Partial<ContainerRecord>, message: RegExp) =>
			expect(() => immichEndpoint([container(over)], chosen, photos)).toThrow(
				message,
			);
		fails({ state: "exited" } as Partial<ContainerRecord>, /not running/);
		fails({ mounts: [] }, /\/srv\/icloud\/me\/Photos:\/external\/icloud:ro/);
		fails(
			{ networks: [{ name: "host", ip: "" }] } as Partial<ContainerRecord>,
			/no network/,
		);
	});

	describe("with another container name than the stored one, as a power cut can leave it", () => {
		const odd = container({ name: "0123456789ab_immich-immich-server-1" });
		const reach =
			(...all: ContainerRecord[]) =>
			() =>
				immichEndpoint(all, chosen, photos).url;

		it("is found by the project and service that were noted", () => {
			expect(reach(odd)()).toBe("http://172.20.1.2:2283");
			// the stored name went to a container of another stack meanwhile: not that one gets the key
			const other = container({
				project: "other",
				networks: [{ name: "other_default", ip: "172.21.0.9" }],
			} as Partial<ContainerRecord>);
			expect(reach(other, odd)()).toBe("http://172.20.1.2:2283");
		});

		it("is refused when it is not exactly one, not an Immich, or nothing was noted", () => {
			const twin = container({ name: "immich-immich-server-2" });
			expect(reach(odd, twin)).toThrow(/not running/);
			// one of the two being off does not tell which one was meant
			expect(
				reach(odd, { ...twin, state: "exited" } as ContainerRecord),
			).toThrow(/not running/);
			for (const over of [
				{ project: "other" },
				{ service: "immich-server-old" },
				{ service: null },
			])
				expect(
					reach({ ...odd, ...over } as ContainerRecord),
					JSON.stringify(over),
				).toThrow(/not running/);
			const web = { ...chosen, service: "web" };
			expect(() =>
				immichEndpoint(
					[{ ...odd, service: "web", image: "nginx" } as ContainerRecord],
					web,
					photos,
				),
			).toThrow(/not the Immich server that was chosen/);
			for (const noted of [
				{ project: null, service: null },
				{ project: "immich", service: null },
			])
				expect(() =>
					immichEndpoint(
						[{ ...odd, ...noted } as ContainerRecord],
						{ ...chosen, ...noted },
						photos,
					),
				).toThrow(/not running/);
		});
	});

	it("is the container that was chosen, not whatever has its name now (the key goes there)", () => {
		const refused = /not the Immich server that was chosen/;
		// another stack made a container of the same name
		expect(() =>
			immichEndpoint(
				[
					container({
						project: "other",
						service: "web",
						image: "nginx",
					} as Partial<ContainerRecord>),
				],
				chosen,
				photos,
			),
		).toThrow(refused);
		// the same stack, another service
		expect(() =>
			immichEndpoint(
				[
					container({
						image: "nginx",
						service: "web",
					} as Partial<ContainerRecord>),
				],
				chosen,
				photos,
			),
		).toThrow(refused);
		// recreated by a redeploy: another ID, the same project and service
		expect(() =>
			immichEndpoint(
				[container({ id: "f".repeat(12) } as Partial<ContainerRecord>)],
				chosen,
				photos,
			),
		).not.toThrow();
		// a container that is no compose service
		const plain = { ...chosen, project: null, service: null };
		expect(() =>
			immichEndpoint(
				[
					container({
						project: null,
						service: null,
					} as Partial<ContainerRecord>),
				],
				plain,
				photos,
			),
		).not.toThrow();
		expect(() => immichEndpoint([container()], plain, photos)).toThrow(refused);
	});

	it("lists only Immich servers, with the line to add when one is missing", () => {
		const other = container({
			name: "web",
			image: "nginx",
			service: "web",
		} as Partial<ContainerRecord>);
		expect(immichTargets([other, container({ mounts: [] })], photos)).toEqual([
			{
				container: "immich-immich-server-1",
				image: "ghcr.io/immich-app/immich-server:release",
				importPath: null,
				volumeLine: `- "${photos}:/external/icloud:ro"`,
			},
		]);
	});
});
