import type { ComposeModel } from "@neo/host";
import { describe, expect, test } from "vitest";
import {
	assertProjectIsOwn,
	listeningPorts,
	portInUse,
	publishedPortsOf,
	takenContainerName,
} from "./box-checks.js";

const HEADER =
	"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
/** One socket line: the port in hex and the state. */
const socket = (port: number, state: string) =>
	`   0: 00000000:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${state} 00000000:00000000\n`;

describe("the ports in use on a box", () => {
	test("listening TCP and bound UDP sockets, not connections", async () => {
		const files: Record<string, string> = {
			"/proc/net/tcp": `${HEADER}${socket(22, "0A")}${socket(50000, "01")}`,
			"/proc/net/tcp6": `${HEADER}${socket(8096, "0A")}`,
			"/proc/net/udp": `${HEADER}${socket(5353, "07")}`,
		};
		const ports = await listeningPorts(async (path) => {
			const text = files[path];
			if (text === undefined) throw new Error("no such file");
			return text;
		});
		expect([...ports].sort((a, b) => a - b)).toEqual([22, 5353, 8096]);
	});

	const model: ComposeModel = {
		services: {
			web: { image: "a" },
			tool: {
				image: "b",
				network_mode: "host",
				expose: ["1900"],
				ports: [{ target: 7000, published: "7001" }],
			},
		},
	};
	const own = (ports: string[], service = "web", state = "running") => ({
		ports,
		service,
		state: state as "running",
	});

	test("the direct port, unless the stack itself publishes it", () => {
		const listening = new Set([8080]);
		expect(portInUse({ model, directPort: 8080, listening, own: [] })).toBe(
			8080,
		);
		expect(
			portInUse({
				model,
				directPort: 8080,
				listening,
				own: [own(["192.168.1.9:8080->80/tcp"])],
			}),
		).toBeNull();
		expect(
			portInUse({ model, directPort: 8081, listening, own: [] }),
		).toBeNull();
	});

	test("what a service in the host's network declares, while it does not run", () => {
		for (const port of [1900, 7001]) {
			const listening = new Set([port]);
			expect(portInUse({ model, directPort: null, listening, own: [] })).toBe(
				port,
			);
			expect(
				portInUse({
					model,
					directPort: null,
					listening,
					own: [own([], "tool")],
				}),
			).toBeNull();
		}
	});

	test("published ports are read from the list's strings", () => {
		expect([
			...publishedPortsOf([
				{ ports: ["0.0.0.0:53->53/udp", "80/tcp", ":::9000->9000/tcp"] },
			]),
		]).toEqual([53, 9000]);
	});
});

describe("whose things on a box", () => {
	const c = (name: string, project: string, stack?: string) => ({
		name,
		project,
		labels: (stack ? { "dev.neo.stack": stack } : {}) as Record<string, string>,
	});

	test("a compose project of the name without the stack's id is left alone", () => {
		const stack = { id: "abcdefghijkl", name: "web" };
		expect(() =>
			assertProjectIsOwn([c("web-1", "web", stack.id)], stack, "box-2"),
		).not.toThrow();
		expect(() =>
			assertProjectIsOwn([c("x", "blog")], stack, "box-2"),
		).not.toThrow();
		for (const other of [c("web-1", "web"), c("web-1", "web", "zzzzzzzzzzzz")])
			expect(() => assertProjectIsOwn([other], stack, "box-2")).toThrow(
				"A compose project named web already runs on box-2; neod leaves it alone",
			);
	});

	test("a container name of the model that another app's container has", () => {
		const model: ComposeModel = {
			services: { a: { container_name: "db" }, b: {} },
		};
		expect(takenContainerName(model, [c("db", "other")], "abcdefghijkl")).toBe(
			"db",
		);
		expect(
			takenContainerName(
				model,
				[c("db", "web", "abcdefghijkl")],
				"abcdefghijkl",
			),
		).toBeNull();
	});
});
