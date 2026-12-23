import { describe, expect, test } from "vitest";
import {
	ContainerWire,
	ImageWire,
	NetworkWire,
	VolumeWire,
} from "./box-docker.js";
import { fitRow } from "./rows.js";

// What a box says is printed line by line (the Assistant's lists): no value may hold a line break or a direction mark.

const BREAK = "10.0.0.0/8\nweb bridge 172.18.0.0/16\u202E";
const SHOWN = "10.0.0.0/8\uFFFDweb bridge 172.18.0.0/16\uFFFD";
const ID = "a".repeat(64);

describe("values of a box that are shown", () => {
	test("subnets, gateways and addresses of a network are cleaned", () => {
		const row = fitRow(NetworkWire, {
			id: "b".repeat(64),
			name: "web",
			driver: "bridge",
			internal: false,
			subnets: [{ subnet: BREAK, gateway: BREAK }],
			labels: {},
			containers: [{ id: ID, ipv4: BREAK }],
		});
		expect(row?.subnets).toEqual([{ subnet: SHOWN, gateway: SHOWN }]);
		expect(row?.containers).toEqual([{ id: ID, ipv4: SHOWN }]);
	});

	test("the mountpoint of a volume is cleaned", () => {
		const row = fitRow(VolumeWire, {
			name: "v",
			driver: "local",
			labels: {},
			mountpoint: BREAK,
			options: {},
			createdAt: null,
		});
		expect(row?.mountpoint).toBe(SHOWN);
	});

	test("an id with a space or a line break is no id: the row is left out", () => {
		const image = {
			id: `sha256:${"c".repeat(64)}`,
			repoTags: [],
			repoDigests: [],
			sizeBytes: 1,
			createdAt: null,
		};
		expect(fitRow(ImageWire, image)).toEqual(image);
		expect(fitRow(ImageWire, { ...image, id: "sha256:1\nfake" })).toBeNull();
		const network = {
			id: "no id at all",
			name: "web",
			driver: "bridge",
			internal: false,
			subnets: [],
			labels: {},
			containers: [],
		};
		expect(fitRow(NetworkWire, network)).toBeNull();
		expect(
			fitRow(NetworkWire, {
				...network,
				id: "d".repeat(64),
				containers: [{ id: "x\ny", ipv4: null }],
			})?.containers,
		).toEqual([]);
		const container = {
			id: ID,
			name: "web",
			project: null,
			service: null,
			image: "nginx",
			imageId: `sha256:${"c".repeat(64)}`,
			state: "running",
			health: null,
			exitCode: null,
			startedAt: null,
			restartCount: 0,
			ports: [],
			networks: [],
			labels: {},
		};
		expect(fitRow(ContainerWire, container)).toEqual(container);
		expect(
			fitRow(ContainerWire, { ...container, imageId: "a b\n" }),
		).toBeNull();
	});
});
