import type { TerminalTarget } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import { NOW, server } from "./servers/fixtures.test.support";
import { terminalSidebar } from "./sidebar";
import { DEVICE, PHONE, session } from "./test-socket";

const HOST: TerminalTarget = { id: "host", label: "This host", kind: "host" };
const VM = (
	state: "available" | "stopped" | "unreachable",
): TerminalTarget => ({
	id: "web01",
	label: "web01",
	kind: "vm",
	state,
});

const input = (over: Partial<Parameters<typeof terminalSidebar>[0]> = {}) => ({
	sessions: [] as ReturnType<typeof session>[],
	targets: [HOST],
	device: DEVICE,
	currentId: undefined as string | undefined,
	onHistory: vi.fn(),
	...over,
});

describe("terminalSidebar", () => {
	it("titles an unnamed session by what runs there, the machine under it", () => {
		const sections = terminalSidebar(
			input({
				targets: [HOST, VM("available")],
				currentId: "aaaaaaaaaa",
				sessions: [
					session({
						id: "aaaaaaaaaa",
						name: "Session aaaa",
						named: false,
						target: "web01",
						paneCommand: "npm",
						cwd: "/home/user/site/web",
						repo: "site",
					}),
					session({
						id: "bbbbbbbbbb",
						name: "Session bbbb",
						named: false,
						target: "web01",
						lastActivityAt: 1,
					}),
				],
			}),
		);
		expect(
			sections.at(-1)?.items.map((item) => [item.label, item.sub]),
		).toEqual([
			["npm · site", "web01"],
			["web01", undefined],
		]);
		expect(sections[0]?.items.find((i) => i.id === "history")?.sub).toBe(
			"npm · site",
		);
	});

	it("starts with the overview (with the session count) and New session", () => {
		const sections = terminalSidebar(
			input({
				sessions: [
					session({ id: "aaaaaaaaaa" }),
					session({ id: "bbbbbbbbbb" }),
				],
			}),
		);
		const first = sections[0];
		expect(first?.items.map((i) => [i.label, i.href, i.count])).toEqual([
			["All sessions", "/terminal/sessions", 2],
			["New session", "/terminal/new", undefined],
		]);
	});

	it("offers History only while a session is on screen, and names it", () => {
		const onHistory = vi.fn();
		const none = terminalSidebar(input());
		expect(none[0]?.items.map((i) => i.label)).not.toContain("History");
		const sections = terminalSidebar(
			input({
				sessions: [session({ id: "aaaaaaaaaa", name: "deploy" })],
				currentId: "aaaaaaaaaa",
				onHistory,
			}),
		);
		const history = sections[0]?.items.find((i) => i.label === "History");
		expect(history?.sub).toBe("deploy");
		// A button, not a link: it must not compete with the session's own item for "current".
		expect(history?.href).toBeUndefined();
		history?.onSelect?.();
		expect(onHistory).toHaveBeenCalledWith("aaaaaaaaaa");
	});

	it("groups the sessions by target, the host first, each with a state dot and its attach count", () => {
		const sections = terminalSidebar(
			input({
				targets: [HOST, VM("available")],
				sessions: [
					session({ id: "aaaaaaaaaa", name: "main", target: "host" }),
					session({
						id: "bbbbbbbbbb",
						name: "logs",
						target: "web01",
						controller: { device: PHONE, attachedAt: 1, lastSeenAt: 2 },
						mirrors: [{ device: DEVICE, attachedAt: 1, lastSeenAt: 2 }],
					}),
					session({
						id: "cccccccccc",
						name: "idle",
						target: "web01",
						controller: null,
					}),
					session({
						id: "dddddddddd",
						name: "done",
						target: "web01",
						controller: null,
						state: "ended",
					}),
				],
			}),
		);
		const groups = sections.slice(1);
		expect(groups.map((g) => g.title)).toEqual(["This host", "web01"]);
		expect(groups[0]?.items).toEqual([
			{
				id: "session:aaaaaaaaaa",
				label: "main",
				href: "/terminal/aaaaaaaaaa",
				icon: "terminal",
				dot: "running",
				count: 1,
			},
		]);
		const vm = groups[1]?.items ?? [];
		// Newest activity first, as in the manager; controlled elsewhere + mirrored here = two attached.
		expect(vm.map((i) => [i.label, i.dot, i.count])).toEqual([
			["logs", "info", 2],
			["idle", "neutral", undefined],
			["done", "stopped", undefined],
		]);
	});

	it("names why an offline machine's sessions cannot be reached", () => {
		const sections = terminalSidebar(
			input({
				targets: [HOST, VM("stopped")],
				sessions: [session({ id: "aaaaaaaaaa", target: "web01" })],
			}),
		);
		const group = sections.find((s) => s.title === "web01");
		expect(group?.footer).toBeTruthy();
	});

	it.each([
		["available", { state: "slow", seconds: 9 }, "Slow to respond"],
		[
			"unreachable",
			{ state: "silent", retrySeconds: 30 },
			"Not responding · retrying",
		],
	] as const)(
		"tags a target that does not answer as usual (%s)",
		(state, answering, label) => {
			const sections = terminalSidebar(
				input({
					targets: [HOST, VM(state)],
					sessions: [
						session({ id: "aaaaaaaaaa", target: "web01", answering }),
						session({ id: "bbbbbbbbbb" }),
					],
				}),
			);
			expect(sections.find((s) => s.title === "web01")?.footer).toBe(label);
			expect(
				sections.find((s) => s.title === "This host")?.footer,
			).toBeUndefined();
		},
	);

	it.each(["available", "unreachable", "stopped"] as const)(
		"names the box that is away under its machine (%s)",
		(state) => {
			const sections = terminalSidebar(
				input({
					targets: [HOST, { ...VM(state), away: "box-2" }],
					sessions: [
						session({
							id: "aaaaaaaaaa",
							target: "web01",
							answering: { state: "silent", retrySeconds: 30 },
						}),
					],
				}),
			);
			expect(sections.find((s) => s.title === "web01")?.footer).toBe(
				"box-2 is away",
			);
		},
	);

	it("puts no tag under a target where only some sessions do not answer", () => {
		const sections = terminalSidebar(
			input({
				targets: [HOST, VM("available")],
				sessions: [
					session({
						id: "aaaaaaaaaa",
						target: "web01",
						answering: { state: "silent", retrySeconds: 30 },
					}),
					session({ id: "bbbbbbbbbb", target: "web01" }),
				],
			}),
		);
		expect(sections.find((s) => s.title === "web01")?.footer).toBeUndefined();
	});
});

describe("terminalSidebar with several windows", () => {
	it("writes every address as the window does and tags the sessions of other windows", () => {
		const sections = terminalSidebar(
			input({
				sessions: [
					session({ id: "aaaaaaaaaa" }),
					session({ id: "bbbbbbbbbb" }),
				],
				href: (path: string) => `${path}?instance=w1`,
				elsewhere: (id: string) => (id === "bbbbbbbbbb" ? 2 : undefined),
			}),
		);
		expect(sections.flatMap((s) => s.items).map((item) => item.href)).toEqual([
			"/terminal/sessions?instance=w1",
			"/terminal/new?instance=w1",
			"/terminal/aaaaaaaaaa?instance=w1",
			"/terminal/bbbbbbbbbb?instance=w1",
		]);
		expect(sections.flatMap((s) => s.items).map((item) => item.tag)).toEqual([
			undefined,
			undefined,
			undefined,
			"Win 2",
		]);
	});
});

describe("saved servers in the sidebar", () => {
	const SERVERS = [
		server(),
		server({ id: "srv-00000002", name: "db-01", last: null }),
	];
	const sections = () =>
		terminalSidebar(
			input({
				sessions: [
					session({ id: "aaaaaaaaaa", name: "build" }),
					session({ id: "bbbbbbbbbb", name: "web", target: "srv-00000001" }),
				],
				servers: SERVERS,
				now: NOW,
			}),
		);

	it("adds a Servers item and lists every server last, with its sessions under it", () => {
		const all = sections();
		expect(all[0]?.items.map((i) => i.label)).toEqual([
			"All sessions",
			"New session",
			"Servers",
		]);
		const last = all.at(-1);
		expect(last?.title).toBe("Servers");
		expect(last?.items.map((i) => [i.label, i.dot, i.href])).toEqual([
			["web-02", "running", "/terminal/servers?server=srv-00000001"],
			["db-01", "neutral", "/terminal/servers?server=srv-00000002"],
			["Add a server…", undefined, "/terminal/servers?add=true"],
		]);
		// indented under their server: a session named after it would else read as the server twice
		expect(
			last?.items.map((i) => i.children?.map((c) => [c.label, c.href])),
		).toEqual([[["web", "/terminal/bbbbbbbbbb"]], undefined, undefined]);
		// the server's sessions are not listed a second time as a group of their own
		expect(all.map((s) => s.id)).toEqual(["head", "target:host", "servers"]);
	});

	it("says nothing of servers while the screens are off", () => {
		expect(
			terminalSidebar(input())[0]?.items.map((i) => i.label),
		).not.toContain("Servers");
	});
});

// what neod knows comes first and each place says one thing: the box, the server's sign-in, then how the target answers
describe("saved servers beside a target that does not answer", () => {
	const silent = { state: "silent", retrySeconds: 30 } as const;
	const sessions = [
		session({
			id: "aaaaaaaaaa",
			target: "srv-00000001",
			answering: silent,
		}),
		session({ id: "bbbbbbbbbb", target: "web01", answering: silent }),
	];
	const sidebar = (over: Parameters<typeof server>[0] = {}) =>
		terminalSidebar(
			input({
				sessions,
				targets: [HOST, { ...VM("unreachable"), away: "box-2" }],
				servers: [server(over)],
				now: NOW,
			}),
		);
	const row = (sections: ReturnType<typeof sidebar>) =>
		sections.find((s) => s.id === "servers")?.items[0];

	it("tags the server, and leaves the machine of a box that is away to the box", () => {
		const sections = sidebar();
		expect(row(sections)?.sub).toBe("Not responding · retrying");
		expect(sections.find((s) => s.id === "target:web01")?.footer).toBe(
			"box-2 is away",
		);
	});

	it.each([
		["none", undefined],
		["slow", { state: "slow", seconds: 9 } as const],
	])(
		"puts no tag on a server whose sessions answer differently (the other: %s)",
		(_how, other) => {
			const sections = terminalSidebar(
				input({
					sessions: [
						session({
							id: "aaaaaaaaaa",
							target: "srv-00000001",
							lastActivityAt: 2,
							answering: silent,
						}),
						session({
							id: "cccccccccc",
							target: "srv-00000001",
							lastActivityAt: 1,
							...(other ? { answering: other } : {}),
						}),
					],
					servers: [server()],
					now: NOW,
				}),
			);
			expect(row(sections)?.sub).toBeUndefined();
		},
	);

	it("says nothing of how a server answers when neod knows of its sign-in", () => {
		const sections = sidebar({
			refused: { at: NOW, reason: "password", by: "dest" },
		});
		expect(row(sections)?.sub).toBeUndefined();
		expect(row(sections)?.dot).toBe("error");
	});
});

describe("terminalSidebar colours", () => {
	const sessions = [
		session({ id: "aaaaaaaaaa", target: "host" }),
		session({ id: "bbbbbbbbbb", target: "web01" }),
		session({ id: "cccccccccc", target: "srv-00000001" }),
	];
	const web02 = server({ id: "srv-00000001", colour: "red" });

	it("marks each group's heading and rows with its colour, a saved server's row and sessions too", () => {
		const sections = terminalSidebar(
			input({
				sessions,
				targets: [
					{ ...HOST, colour: "teal" },
					{ ...VM("available"), colour: "#a1b2c3" },
				],
				servers: [web02],
				now: NOW,
			}),
		);
		const of = (id: string) => sections.find((s) => s.id === id);
		expect(of("target:host")?.colour).toBe("teal");
		expect(of("target:host")?.items[0]?.colour).toBe("teal");
		expect(of("target:web01")?.colour).toBe("#a1b2c3");
		expect(of("target:web01")?.items[0]?.colour).toBe("#a1b2c3");
		const row = of("servers")?.items[0];
		expect(row?.colour).toBe("red");
		expect(row?.children?.[0]?.colour).toBe("red");
		expect(of("servers")?.colour).toBeUndefined();
	});

	it("marks nothing when no target carries a colour", () => {
		const sections = terminalSidebar(
			input({
				sessions: sessions.slice(0, 2),
				targets: [HOST, VM("available")],
			}),
		);
		expect(
			sections.flatMap((s) => [s.colour, ...s.items.map((i) => i.colour)]),
		).toEqual(
			sections.flatMap((s) => [undefined, ...s.items.map(() => undefined)]),
		);
	});
});
