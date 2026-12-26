import { describe, expect, test } from "vitest";
import {
	BOX_ACTIVITY_LIMITS,
	BOX_TCP_SOCKETS_MAX,
	BoxActivityArgs,
	BoxActivityReading,
	BoxProcSample,
	BoxTcpSockets,
} from "./box-activity.js";

const reading = (): BoxActivityReading => ({
	at: 1_000_000,
	monotonicMs: 5000,
	uptimeSeconds: 100,
	threads: 4,
	host: null,
	scopes: null,
	hardware: null,
	power: null,
	powerIssue: null,
	dockerOff: false,
	containers: null,
	stats: null,
	vmOff: false,
	machines: null,
	domains: null,
});

const container = (name: string) => ({
	id: "abcdef123456",
	name,
	stack: null,
	project: null,
	service: null,
	state: "running" as const,
	networkMode: null,
});

describe("BoxActivityReading", () => {
	test("a reading with every part missing is accepted", () => {
		expect(BoxActivityReading.parse(reading())).toEqual(reading());
	});

	test("unknown keys are dropped, so nothing else travels on", () => {
		const out = BoxActivityReading.parse({
			...reading(),
			containers: [{ ...container("a"), labels: { token: "x" } }],
		});
		expect(out.containers?.[0]).toEqual(container("a"));
	});

	test("a list longer than its limit is refused", () => {
		const many = Array.from(
			{ length: BOX_ACTIVITY_LIMITS.containers + 1 },
			(_, i) => container(`c${i}`),
		);
		expect(
			BoxActivityReading.safeParse({ ...reading(), containers: many }).success,
		).toBe(false);
	});

	test.each([
		["a name that is too long", "a".repeat(201)],
		["a control character in a name", "a\nb"],
		["an escape in a name", "a\u001b[31m"],
		["an empty name", ""],
	])("%s is refused", (_what, name) => {
		expect(
			BoxActivityReading.safeParse({
				...reading(),
				containers: [container(name)],
			}).success,
		).toBe(false);
	});

	test.each([
		["infinity", Number.POSITIVE_INFINITY],
		["not a number", Number.NaN],
		["a negative uptime", -1],
	])("%s is refused", (_what, uptimeSeconds) => {
		expect(
			BoxActivityReading.safeParse({ ...reading(), uptimeSeconds }).success,
		).toBe(false);
	});

	test("more source names than the limit are refused", () => {
		const sources = Object.fromEntries(
			Array.from({ length: BOX_ACTIVITY_LIMITS.sources + 1 }, (_, i) => [
				`s${i}`,
				{ ok: true, reason: null },
			]),
		);
		const hardware = {
			at: 1,
			threads: [],
			temps: [],
			gpu: null,
			memory: {
				swapInPages: null,
				swapOutPages: null,
				majFaults: null,
				oomKills: null,
				dirtyBytes: null,
			},
			disks: [],
			nfs: [],
			network: {
				tcpRetrans: null,
				tcpInErrs: null,
				established: null,
				conntrack: null,
				conntrackMax: null,
				openFiles: null,
			},
			sources,
		};
		expect(
			BoxActivityReading.safeParse({ ...reading(), hardware }).success,
		).toBe(false);
		expect(
			BoxActivityReading.safeParse({
				...reading(),
				hardware: { ...hardware, sources: {} },
			}).success,
		).toBe(true);
	});

	test("the arguments are only whether the facts are wanted", () => {
		expect(BoxActivityArgs.safeParse({ facts: true }).success).toBe(true);
		expect(
			BoxActivityArgs.safeParse({ facts: true, path: "/etc" }).success,
		).toBe(false);
		expect(BoxActivityArgs.safeParse({}).success).toBe(false);
	});
});

describe("the processes of a box", () => {
	const sample = (command: string) => ({
		sampledAt: 1,
		monotonicMs: 1,
		cpuCount: 1,
		memTotalBytes: 1,
		totalProcesses: 1,
		truncated: false,
		processes: [],
		details: [
			{
				pid: 1,
				startTime: 1,
				user: "root",
				command,
				brief: "a",
				scope: { kind: "host" as const, name: "host" },
			},
		],
	});

	test("a command with control characters or one that is too long is refused", () => {
		expect(BoxProcSample.safeParse(sample("rsync /srv")).success).toBe(true);
		expect(BoxProcSample.safeParse(sample("a\u001b[2J")).success).toBe(false);
		expect(BoxProcSample.safeParse(sample("a".repeat(201))).success).toBe(
			false,
		);
	});

	test("more sockets than the limit are refused", () => {
		const sockets = Array.from({ length: BOX_TCP_SOCKETS_MAX + 1 }, () => ({
			inode: 1,
			sent: 1,
			received: 1,
			nas: false,
		}));
		expect(BoxTcpSockets.safeParse({ sockets, truncated: true }).success).toBe(
			false,
		);
	});
});
