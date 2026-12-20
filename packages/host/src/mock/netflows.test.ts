import { describe, expect, test } from "vitest";
import { createMockFlowSource } from "./netflows.js";

const collect = (stream: NodeJS.ReadableStream, ms: number) =>
	new Promise<Buffer>((resolve) => {
		const parts: Buffer[] = [];
		stream.on("data", (c: Buffer | string) => parts.push(Buffer.from(c)));
		setTimeout(() => {
			(stream as NodeJS.ReadableStream & { destroy(): void }).destroy();
			resolve(Buffer.concat(parts));
		}, ms);
	});

describe("the scripted flow source", () => {
	test("two runs with the same clock give the same conntrack lines", async () => {
		const run = async () => {
			let t = 1_795_398_000_000;
			const source = createMockFlowSource({
				tickMs: 20,
				now: () => (t += 1000),
			});
			return (await collect(source.connect("ct"), 90))
				.toString("utf8")
				.split("\n")
				.slice(0, 4);
		};
		const a = await run();
		const b = await run();
		expect(a.length).toBe(4);
		expect(a[0]).toContain("[NEW]");
		expect(a[1]).toContain("[DESTROY]");
		expect(a).toEqual(b);
	});

	test("a DESTROY line carries counters and the mark, in the format conntrack writes", async () => {
		const source = createMockFlowSource({
			tickMs: 10,
			flows: [
				{
					src: "10.0.0.5",
					dst: "93.184.216.34",
					dport: 443,
					mark: 0x11,
					bytesOrig: 100,
					bytesReply: 900,
				},
			],
		});
		const text = (await collect(source.connect("ct"), 50)).toString("utf8");
		const destroy = text.split("\n").find((l) => l.includes("[DESTROY]")) ?? "";
		expect(destroy).toMatch(
			/ipv4 {5}2 tcp {6}6 118 TIME_WAIT src=10\.0\.0\.5 dst=93\.184\.216\.34 sport=\d+ dport=443 packets=1 bytes=100 /,
		);
		expect(destroy).toContain("bytes=900");
		expect(destroy).toContain("mark=17");
	});

	test("the pcap stream starts with a header, then the DNS query and answer and a ClientHello for each name", async () => {
		const source = createMockFlowSource({
			tickMs: 1000,
			flows: [
				{
					src: "10.0.0.5",
					dst: "93.184.216.34",
					dport: 443,
					name: "example.org",
				},
			],
		});
		const bytes = await collect(source.connect("pcap"), 30);
		expect(bytes.readUInt32LE(0)).toBe(0xa1b2c3d4);
		expect(bytes.includes(Buffer.from("example"))).toBe(true);
		expect(bytes.length).toBeGreaterThan(24 + 3 * 16);
	});

	test("a dump is empty (every scripted flow is over within its tick)", async () => {
		const source = createMockFlowSource();
		const chunks: unknown[] = [];
		for await (const c of await source.dump()) chunks.push(c);
		expect(chunks).toEqual([]);
	});

	test("injectLoss writes the warning to the live ct stream", async () => {
		const source = createMockFlowSource({ tickMs: 1000, flows: [] });
		const stream = source.connect("ct");
		const done = collect(stream, 30);
		source.injectLoss();
		expect((await done).toString()).toContain("ENOBUFS");
	});
});
