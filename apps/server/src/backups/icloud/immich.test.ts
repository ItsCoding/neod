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
