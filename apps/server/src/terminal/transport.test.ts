import { afterEach, describe, expect, test, vi } from "vitest";
import {
	clientIpOf,
	createOutputPump,
	HIGH_WATER,
	isTunnelListener,
	LOW_WATER,
	transportAllowed,
} from "./transport.js";

describe("transportAllowed", () => {
	test.each([
		["127.0.0.1", undefined],
		["127.5.6.7", undefined],
		["::1", undefined],
		["::ffff:127.0.0.1", undefined],
		["100.64.0.1", undefined],
		["100.100.100.100", undefined],
		["100.127.255.254", undefined],
		["::ffff:100.101.102.103", undefined],
		["fd7a:115c:a1e0::1", undefined],
		["127.0.0.1", "https"],
		["127.0.0.1", "https, https"],
	])("%s (forwarded %s) is allowed", (peer, proto) => {
		expect(
			transportAllowed({ peer, forwardedProto: proto, mode: "interim" }),
		).toBe(true);
	});

	test.each([
		["192.168.1.20", undefined],
		["10.0.0.5", undefined],
		["8.8.8.8", undefined],
		["100.63.255.255", undefined],
		["100.128.0.1", undefined],
		["172.16.0.1", undefined],
		["fe80::1", undefined],
		["2001:db8::1", undefined],
		[undefined, undefined],
		["", undefined],
		["127.0.0.1.evil", undefined],
		// X-Forwarded-Proto counts for nothing from a peer that is not loopback.
		["192.168.1.20", "https"],
		["8.8.8.8", "https"],
		// A local proxy that says the client used plain HTTP.
		["127.0.0.1", "http"],
		["127.0.0.1", "https, http"],
		["127.0.0.1", ["https", "http"]],
		["127.0.0.1", ""],
	])("%s (forwarded %s) is refused", (peer, proto) => {
		expect(
			transportAllowed({ peer, forwardedProto: proto, mode: "interim" }),
		).toBe(false);
	});

	test("a request that names the tunnel listener is refused in both modes", () => {
		for (const mode of ["interim", "gateway"] as const) {
			expect(
				transportAllowed({
					peer: "127.0.0.1",
					forwardedProto: "https",
					listener: "tunnel",
					mode,
				}),
			).toBe(false);
		}
	});

	test.each(["Tunnel", " tunnel ", "tunnel, tunnel", "internal,TUNNEL"])(
		"the tunnel listener written %j is refused in both modes",
		(listener) => {
			for (const mode of ["interim", "gateway"] as const)
				expect(
					transportAllowed({
						peer: "127.0.0.1",
						forwardedProto: "https",
						listener,
						mode,
					}),
				).toBe(false);
		},
	);
});

describe("isTunnelListener", () => {
	test("any spelling, repeat or list that holds the tunnel counts; absent and internal do not", () => {
		for (const value of ["tunnel", "Tunnel", " TUNNEL\t", "a, tunnel", ["x"]])
			expect(isTunnelListener(value), String(value)).toBe(true);
		for (const value of [undefined, "internal", "", "tunnels", "not-tunnel"])
			expect(isTunnelListener(value), String(value)).toBe(false);
	});
});

describe("transportAllowed in gateway mode (S7)", () => {
	const allow = (input: Parameters<typeof transportAllowed>[0]) =>
		transportAllowed(input);

	test("Caddy's internal listener over https from loopback is allowed", () => {
		expect(
			allow({
				peer: "127.0.0.1",
				forwardedProto: "https",
				listener: "internal",
				mode: "gateway",
			}),
		).toBe(true);
		expect(
			allow({
				peer: "::ffff:127.0.0.1",
				forwardedProto: "https",
				listener: "internal",
				mode: "gateway",
			}),
		).toBe(true);
	});

	test("ssh -L (no forwarding headers) from loopback is allowed", () => {
		expect(allow({ peer: "127.0.0.1", mode: "gateway" })).toBe(true);
		expect(allow({ peer: "::1", mode: "gateway" })).toBe(true);
	});

	test.each([
		// Tailscale peers are not served by the panel in gateway mode: only Caddy and ssh -L reach it.
		["100.64.0.1", undefined, undefined],
		["192.168.1.20", "https", "internal"],
		[undefined, "https", "internal"],
		// Half a header pair is not Caddy.
		["127.0.0.1", "https", undefined],
		["127.0.0.1", undefined, "internal"],
		// Plain HTTP or an unknown listener.
		["127.0.0.1", "http", "internal"],
		["127.0.0.1", "https, http", "internal"],
		["127.0.0.1", "https", "lan"],
		["127.0.0.1", "https", ""],
		["127.0.0.1", ["https", "https"], "internal"],
	])("%s (proto %s, listener %s) is refused", (peer, proto, listener) => {
		expect(
			allow({
				peer,
				forwardedProto: proto,
				listener,
				mode: "gateway",
			}),
		).toBe(false);
	});
});

describe("transportAllowed on the tunnel ingress (S7, 3.12)", () => {
	const tunnel = { ingress: "tunnel" as const, listener: "tunnel" };

	test("main ingress with listener tunnel is refused, in both modes (unchanged S7)", () => {
		for (const mode of ["interim", "gateway"] as const)
			expect(
				transportAllowed({
					peer: "127.0.0.1",
					listener: "tunnel",
					mode,
					// a request on the main port that claims a passed gate is still on the main port
					gatePassed: true,
				}),
			).toBe(false);
	});

	test("tunnel ingress without a passed gate is refused", () => {
		expect(
			transportAllowed({ peer: "127.0.0.1", mode: "gateway", ...tunnel }),
		).toBe(false);
		expect(
			transportAllowed({
				peer: "127.0.0.1",
				mode: "gateway",
				...tunnel,
				gatePassed: false,
			}),
		).toBe(false);
	});

	test("tunnel ingress with a passed gate is allowed for the terminal", () => {
		for (const mode of ["interim", "gateway"] as const)
			expect(
				transportAllowed({
					peer: "127.0.0.1",
					mode,
					...tunnel,
					gatePassed: true,
				}),
			).toBe(true);
		expect(
			transportAllowed({
				peer: "::ffff:127.0.0.1",
				mode: "gateway",
				...tunnel,
				gatePassed: true,
			}),
		).toBe(true);
	});

	test("a non-loopback peer on the tunnel ingress is refused, and so is a listener header that is not exactly tunnel", () => {
		for (const peer of ["192.168.1.20", "100.64.0.9", "8.8.8.8", undefined])
			expect(
				transportAllowed({
					peer,
					mode: "gateway",
					...tunnel,
					gatePassed: true,
				}),
			).toBe(false);
		for (const listener of [
			undefined,
			"internal",
			"Tunnel",
			"tunnel, internal",
		])
			expect(
				transportAllowed({
					peer: "127.0.0.1",
					mode: "gateway",
					ingress: "tunnel",
					listener,
					gatePassed: true,
				}),
			).toBe(false);
	});
});

describe("clientIpOf", () => {
	test("behind the gateway the client is Caddy's X-Forwarded-For", () => {
		expect(clientIpOf("127.0.0.1", "192.168.1.20", true)).toBe("192.168.1.20");
		expect(clientIpOf("::ffff:127.0.0.1", " 2001:db8::5 ", true)).toBe(
			"2001:db8::5",
		);
		expect(clientIpOf("::1", "::ffff:10.0.0.9", true)).toBe("10.0.0.9");
	});

	test("without a configured gateway, or from a peer that is not loopback, the header counts for nothing", () => {
		expect(clientIpOf("127.0.0.1", "192.168.1.20", false)).toBe("127.0.0.1");
		expect(clientIpOf("192.168.1.30", "10.9.9.9", true)).toBe("192.168.1.30");
		expect(clientIpOf("100.64.0.1", "10.9.9.9", true)).toBe("100.64.0.1");
	});

	test.each([
		undefined,
		"",
		"not-an-ip",
		"1.2.3.4, 5.6.7.8",
		"1.2.3.4:80",
		["1.2.3.4", "5.6.7.8"],
	])("a header that is not exactly one address (%j) is ignored", (header) => {
		expect(clientIpOf("127.0.0.1", header, true)).toBe("127.0.0.1");
	});

	test("no peer is unknown", () => {
		expect(clientIpOf(undefined, undefined, true)).toBe("unknown");
	});
});

describe("createOutputPump", () => {
	afterEach(() => vi.useRealTimers());

	function slowSocket() {
		const callbacks: Array<() => void> = [];
		const socket = {
			bufferedAmount: 0,
			sent: [] as Uint8Array[],
			send(
				chunk: Uint8Array,
				_options: { binary: true },
				cb: (error?: Error) => void,
			) {
				this.sent.push(chunk);
				callbacks.push(() => cb());
			},
			flush() {
				for (const cb of callbacks.splice(0)) cb();
			},
		};
		const source = { pause: vi.fn(), resume: vi.fn() };
		return { socket, source };
	}

	test("sends chunks as binary frames", () => {
		const { socket, source } = slowSocket();
		const pump = createOutputPump(socket, source);
		pump.push(new Uint8Array([1, 2]));
		expect(socket.sent).toEqual([new Uint8Array([1, 2])]);
		expect(source.pause).not.toHaveBeenCalled();
	});

	test("pauses above 1 MiB buffered and resumes only at 256 KiB", () => {
		vi.useFakeTimers();
		const { socket, source } = slowSocket();
		const pump = createOutputPump(socket, source);

		socket.bufferedAmount = HIGH_WATER;
		pump.push(new Uint8Array(1));
		expect(source.pause).not.toHaveBeenCalled();

		socket.bufferedAmount = HIGH_WATER + 1;
		pump.push(new Uint8Array(1));
		expect(source.pause).toHaveBeenCalledTimes(1);

		// More chunks while paused do not pause twice.
		pump.push(new Uint8Array(1));
		expect(source.pause).toHaveBeenCalledTimes(1);

		// Draining part of the way is not enough.
		socket.bufferedAmount = LOW_WATER + 1;
		socket.flush();
		vi.advanceTimersByTime(1000);
		expect(source.resume).not.toHaveBeenCalled();

		socket.bufferedAmount = LOW_WATER;
		vi.advanceTimersByTime(1000);
		expect(source.resume).toHaveBeenCalledTimes(1);

		// And it can pause again.
		socket.bufferedAmount = HIGH_WATER + 10;
		pump.push(new Uint8Array(1));
		expect(source.pause).toHaveBeenCalledTimes(2);
	});

	test("resumes from the send callback too", () => {
		const { socket, source } = slowSocket();
		const pump = createOutputPump(socket, source);
		socket.bufferedAmount = HIGH_WATER + 1;
		pump.push(new Uint8Array(1));
		socket.bufferedAmount = 0;
		socket.flush();
		expect(source.resume).toHaveBeenCalledTimes(1);
		pump.stop();
	});

	test("stop ends the polling and sends nothing more", () => {
		vi.useFakeTimers();
		const { socket, source } = slowSocket();
		const pump = createOutputPump(socket, source);
		socket.bufferedAmount = HIGH_WATER + 1;
		pump.push(new Uint8Array(1));
		pump.stop();
		socket.bufferedAmount = 0;
		vi.advanceTimersByTime(1000);
		expect(source.resume).not.toHaveBeenCalled();
		pump.push(new Uint8Array(1));
		expect(socket.sent).toHaveLength(1);
	});
});
