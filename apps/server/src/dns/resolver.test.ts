import { createSocket } from "node:dgram";
import { afterEach, describe, expect, test } from "vitest";
import { queryA } from "./resolver.js";

// A tiny DNS server on loopback that answers with the rcode asked for by the first label of the name.
const servers: Array<{ close(): void }> = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.close();
});

function serve(): Promise<number> {
	return new Promise((resolve) => {
		const socket = createSocket("udp4");
		socket.on("message", (msg, rinfo) => {
			const id = msg.subarray(0, 2);
			// the question, copied back
			let end = 12;
			while (msg[end] !== 0) end += (msg[end] ?? 0) + 1;
			const question = msg.subarray(12, end + 5);
			const first = msg.subarray(13, 13 + (msg[12] ?? 0)).toString();
			const rcode = { refused: 5, nx: 3, servfail: 2 }[first] ?? 0;
			const answer =
				first === "ok"
					? Buffer.from([
							0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 1, 2, 3,
						])
					: Buffer.alloc(0);
			const header = Buffer.from([
				id[0] ?? 0,
				id[1] ?? 0,
				0x81,
				0x80 | rcode,
				0,
				1,
				0,
				first === "ok" ? 1 : 0,
				0,
				0,
				0,
				0,
			]);
			socket.send(
				Buffer.concat([header, question, answer]),
				rinfo.port,
				rinfo.address,
			);
		});
		socket.bind(0, "127.0.0.1", () => {
			servers.push({ close: () => socket.close() });
			resolve(socket.address().port);
		});
	});
}

describe("queryA", () => {
	test("an answer has NOERROR and its addresses", async () => {
		const port = await serve();
		expect(await queryA("127.0.0.1", "ok.example", { port })).toEqual({
			rcode: "NOERROR",
			addresses: ["10.1.2.3"],
		});
	});

	test.each([
		["refused.example", "REFUSED"],
		["nx.example", "NXDOMAIN"],
		["servfail.example", "SERVFAIL"],
		["nodata.example", "NODATA"],
	])("%s is %s", async (name, rcode) => {
		const port = await serve();
		expect(await queryA("127.0.0.1", name, { port })).toEqual({
			rcode,
			addresses: [],
		});
	});

	test("a server that does not answer is TIMEOUT", async () => {
		const socket = createSocket("udp4");
		await new Promise<void>((r) => socket.bind(0, "127.0.0.1", () => r()));
		servers.push({ close: () => socket.close() });
		expect(
			await queryA("127.0.0.1", "ok.example", {
				port: socket.address().port,
				timeoutMs: 200,
			}),
		).toEqual({ rcode: "TIMEOUT", addresses: [] });
	});
});
