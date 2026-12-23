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
