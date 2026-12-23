import { describe, expect, test } from "vitest";
import { createRealActivity } from "./activity.js";
import { parseSs, TCP_SOCKETS_MAX } from "./tcp-sockets.js";

// Lines of `ss -tinHOe` as the dev target printed them in the run that proved this source (Debian 13, iproute2 6.15),
// with other addresses and a shorter cgroup, and without the timing words in the middle.
const SENDER =
	"ESTAB 0      0       127.0.0.1:53992       127.0.0.1:43777 ino:318528 sk:1003 cgroup:/system.slice/one.service <-> ts sack cubic wscale:10,10 cwnd:10 bytes_sent:8388608 bytes_acked:8388609 segs_out:144 segs_in:106 data_segs_out:142 rcv_space:65495                  ";
const RECEIVER =
	"ESTAB 0      0       127.0.0.1:43777       127.0.0.1:53992 ino:317932 sk:1005 cgroup:/system.slice/two.service <-> ts sack cubic wscale:10,10 cwnd:10 bytes_received:8388608 segs_out:105 segs_in:144 data_segs_in:142";
const NFS =
	"ESTAB 0      0      192.168.1.20:837        192.168.1.10:2049  timer:(keepalive,53sec,0) ino:307811 sk:1004 cgroup:/ <-> ts sack cubic cwnd:10 bytes_sent:384 bytes_acked:385 bytes_received:352 segs_out:11";

const nas = new Set(["192.168.1.10", "fd00::10"]);
const parse = (...lines: string[]) => parseSs(`${lines.join("\n")}\n`, nas);

describe("parseSs", () => {
	test("gives each socket's number and byte counts, and of the peer only whether it is the NAS", () => {
		expect(parse(SENDER, RECEIVER, NFS)).toEqual({
			sockets: [
				{ inode: 318528, sent: 8388609, received: 0, nas: false },
				{ inode: 317932, sent: 0, received: 8388608, nas: false },
				{ inode: 307811, sent: 385, received: 352, nas: true },
			],
			truncated: false,
		});
	});

	test.each([
		["IPv6", "[fd00::20]:700 [fd00::10]:2049", true],
		[
			"IPv4 in an IPv6 socket",
			"[::ffff:192.168.1.20]:700 [::ffff:192.168.1.10]:2049",
			true,
		],
		[
			"a device after the address",
			"192.168.1.20%eth0:700 192.168.1.10%eth0:2049",
			true,
		],
		["another port of the NAS", "192.168.1.20:700 192.168.1.10:445", false],
		["the port of NFS elsewhere", "192.168.1.20:700 192.168.1.11:2049", false],
		["the NAS as the local side", "192.168.1.10:2049 192.168.1.30:700", false],
	])("knows the NAS by address and port: %s", (_, addresses, expected) => {
		const out = parse(`ESTAB 0 0 ${addresses} uid:105 ino:5 sk:1 <-> cubic`);
		expect(out.sockets).toEqual([
			{ inode: 5, sent: 0, received: 0, nas: expected },
		]);
	});

	test("leaves out a line without a socket number: nothing could say whose it is", () => {
		expect(
			parse(
				"ESTAB 0 0 127.0.0.1:1 127.0.0.1:2 sk:1 <-> cubic bytes_acked:5",
				"FIN-WAIT-2 0 0 127.0.0.1:1 127.0.0.1:2 ino:0 sk:2",
				"ino:7",
				"",
				"something went wrong",
				"ESTAB 0 0 127.0.0.1:1 127.0.0.1:2 ino:99999999999 sk:3",
			).sockets,
		).toEqual([]);
	});

	test("is not told a count by the name of a control group", () => {
		const out = parse(
			"ESTAB 0 0 127.0.0.1:1 127.0.0.1:2 ino:5 sk:1 cgroup:/a ino:6 bytes_received:999999 <-> cubic bytes_received:10",
		);
		expect(out.sockets).toEqual([
			{ inode: 5, sent: 0, received: 10, nas: false },
		]);
	});

	test("keeps a bounded number of sockets and says when there were more", () => {
		const lines = Array.from(
			{ length: TCP_SOCKETS_MAX + 1 },
			(_, i) => `ESTAB 0 0 127.0.0.1:1 127.0.0.1:2 ino:${i + 1} sk:1`,
		);
		const out = parse(...lines);
		expect(out.sockets).toHaveLength(TCP_SOCKETS_MAX);
		expect(out.truncated).toBe(true);
		expect(parse(...lines.slice(1)).truncated).toBe(false);
	});

	test("reads 2,000 sockets in no time worth counting", () => {
		const lines = Array.from(
			{ length: 2000 },
			(_, i) => `${SENDER.replace("318528", String(i + 1))}`,
		);
		const text = `${lines.join("\n")}\n`;
		const before = process.cpuUsage();
		for (let i = 0; i < 10; i += 1)
			expect(parseSs(text, nas).sockets).toHaveLength(2000);
		const { user, system } = process.cpuUsage(before);
		// ten looks; 20 ms of CPU for one would be 0.2 % of a core at one every 10 s
		expect((user + system) / 10_000).toBeLessThan(100);
	});
});

describe("the real driver's tcpSockets", () => {
	test("runs ss with its fixed arguments and reads what it printed", async () => {
		const calls: unknown[] = [];
		const activity = createRealActivity({
			exec: async (file, args, opts) => {
				calls.push([file, args, opts?.timeoutMs]);
				return { code: 0, stdout: `${NFS}\n`, stderr: "" };
			},
		});
		expect(await activity.tcpSockets(["192.168.1.10"])).toEqual({
			sockets: [{ inode: 307811, sent: 385, received: 352, nas: true }],
			truncated: false,
		});
		expect(calls).toEqual([["/usr/bin/ss", ["-tinHOe"], 5000]]);
	});

	test("says nothing of what ss wrote when it fails", async () => {
		const activity = createRealActivity({
			exec: async () => ({
				code: 1,
				stdout: NFS,
				stderr: "192.168.1.10: no",
			}),
		});
		await expect(activity.tcpSockets([])).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The TCP sockets could not be listed",
		});
	});
});
