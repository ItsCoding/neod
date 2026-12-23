import type { TerminalTarget } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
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
