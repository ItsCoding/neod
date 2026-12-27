import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ANSWER_MS,
	CHUNK_BYTES,
	CONNECT_MS,
	DirectEngine,
	FALLBACK_TEXT,
	HIGH_WATER,
	ICE_SERVERS,
	MAX_DIRECT_BYTES,
	safeName,
} from "./direct";

class FakeChannel {
	readyState = "connecting";
	bufferedAmount = 0;
	bufferedAmountLowThreshold = 0;
	binaryType = "blob";
	sent: (string | ArrayBuffer)[] = [];
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	onbufferedamountlow: (() => void) | null = null;
	closed = false;
	send(data: string | ArrayBuffer) {
		this.sent.push(data);
	}
	close() {
		this.closed = true;
	}
	open() {
		this.readyState = "open";
		this.onopen?.();
	}
}

class FakePeer {
	static all: FakePeer[] = [];
	config: unknown;
	channel?: FakeChannel;
	local?: { type: string; sdp: string };
	remote?: { type: string; sdp: string };
	candidates: unknown[] = [];
	closed = false;
	iceConnectionState = "new";
	onicecandidate: ((e: { candidate: unknown }) => void) | null = null;
	oniceconnectionstatechange: (() => void) | null = null;
	ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null;
	constructor(config?: unknown) {
		this.config = config;
		FakePeer.all.push(this);
	}
	get localDescription() {
		return this.local;
	}
	createDataChannel() {
		this.channel = new FakeChannel();
		return this.channel;
	}
	async createOffer() {
		return { type: "offer", sdp: "v=0 offer" };
	}
	async createAnswer() {
		return { type: "answer", sdp: "v=0 answer" };
	}
	async setLocalDescription(d: { type: string; sdp: string }) {
		this.local = d;
	}
	async setRemoteDescription(d: { type: string; sdp: string }) {
		this.remote = d;
	}
	async addIceCandidate(c: unknown) {
		this.candidates.push(c);
	}
	close() {
		this.closed = true;
	}
}

const fakeFile = (name: string, size: number) =>
	({
		name,
		size,
		slice: (a: number, b: number) => ({
			arrayBuffer: async () => new ArrayBuffer(b - a),
		}),
	}) as unknown as File;

const flush = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};

function setup() {
	const signals: { to: string; wire: Record<string, unknown> }[] = [];
	const announced: unknown[][] = [];
	const uploaded: File[] = [];
	const blobs: Blob[] = [];
	const engine = new DirectEngine({
		signal: (to, data) => signals.push({ to, wire: JSON.parse(data) }),
		announce: (...args) => announced.push(args),
		labelOf: (id) => (id === "m1" ? "Anna" : id === "owner" ? "Owner" : "Ben"),
		upload: (file) => uploaded.push(file),
		createPeer: () => new FakePeer({ iceServers: ICE_SERVERS }) as never,
		createUrl: (blob) => {
			blobs.push(blob);
			return "blob:fake";
		},
		revokeUrl: () => {},
	});
	return { engine, signals, announced, uploaded, blobs };
}

const only = (engine: DirectEngine) => {
	const list = engine.getSnapshot();
	expect(list).toHaveLength(1);
	return list[0] as ReturnType<DirectEngine["getSnapshot"]>[number];
};

beforeEach(() => {
	FakePeer.all = [];
	vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("the owner sends a file directly", () => {
	it("offers it with a name, a size and a description of the connection, and no byte of the file", async () => {
		const { engine, signals } = setup();
		engine.send("m1", fakeFile("movie.mkv", 3 * CHUNK_BYTES));
		await flush();
		expect(signals).toHaveLength(1);
		expect(signals[0]?.to).toBe("m1");
		expect(signals[0]?.wire).toMatchObject({
			t: "offer",
			name: "movie.mkv",
			size: 3 * CHUNK_BYTES,
			sdp: "v=0 offer",
		});
		expect(only(engine)).toMatchObject({ state: "waiting", peerLabel: "Anna" });
		// STUN only: no TURN, so no server of ours or anybody else's carries the file
		expect(FakePeer.all[0]?.config).toEqual({
			iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
		});
	});

	it("sends 64 KiB messages after the answer, then done; on ok it tells the room a name and a size only", async () => {
		const { engine, signals, announced } = setup();
		engine.send("m1", fakeFile("movie.mkv", 2 * CHUNK_BYTES + 10));
		await flush();
		const id = idOf(signals);
		engine.handleSignal(
			"m1",
			JSON.stringify({ t: "answer", id, sdp: "v=0 answer" }),
		);
		await flush();
		const peer = FakePeer.all[0] as FakePeer;
		expect(peer.remote).toEqual({ type: "answer", sdp: "v=0 answer" });
		expect(only(engine).state).toBe("connecting");
		// a candidate from the other side is added
		engine.handleSignal(
			"m1",
			JSON.stringify({ t: "ice", id, c: { candidate: "x" } }),
		);
		expect(peer.candidates).toEqual([{ candidate: "x" }]);
		(peer.channel as FakeChannel).open();
		await flush();
		const sent = (peer.channel as FakeChannel).sent;
		expect(sent.map((s) => (typeof s === "string" ? s : s.byteLength))).toEqual(
			[CHUNK_BYTES, CHUNK_BYTES, 10, "done"],
		);
		expect(only(engine).state).toBe("transferring");
		(peer.channel as FakeChannel).onmessage?.({ data: "ok" });
		expect(only(engine).state).toBe("done");
		// the entry for the feed: who it went to, the name and the size; nothing else, no id of a stored file
		expect(announced).toEqual([["m1", "movie.mkv", 2 * CHUNK_BYTES + 10]]);
		expect(peer.closed).toBe(true);
	});

	it("waits while the channel holds too much, and goes on when it has room", async () => {
		const { engine, signals } = setup();
		engine.send("m1", fakeFile("big.bin", 10 * CHUNK_BYTES));
		await flush();
		const id = idOf(signals);
		engine.handleSignal("m1", JSON.stringify({ t: "answer", id, sdp: "s" }));
		await flush();
		const channel = (FakePeer.all[0] as FakePeer).channel as FakeChannel;
		expect(channel.bufferedAmountLowThreshold).toBeGreaterThan(0);
		channel.open();
		await flush();
		expect(channel.sent).toHaveLength(10 + 1);
		// a second transfer, with a full buffer after the second chunk
		const second = setup();
		second.engine.send("m1", fakeFile("big.bin", 10 * CHUNK_BYTES));
		await flush();
		const id2 = idOf(second.signals);
		second.engine.handleSignal(
			"m1",
			JSON.stringify({ t: "answer", id: id2, sdp: "s" }),
		);
		await flush();
		const ch = (FakePeer.all[1] as FakePeer).channel as FakeChannel;
		const original = ch.send.bind(ch);
		ch.send = (data) => {
			original(data);
			if (ch.sent.length === 2) ch.bufferedAmount = HIGH_WATER + 1;
		};
		ch.open();
		await flush();
		expect(ch.sent).toHaveLength(2);
		expect(ch.onbufferedamountlow).toBeTypeOf("function");
		await flush();
		expect(ch.sent).toHaveLength(2);
		ch.bufferedAmount = 0;
		ch.onbufferedamountlow?.();
		await flush();
		expect(ch.sent).toHaveLength(10 + 1);
		expect(ch.sent.at(-1)).toBe("done");
	});

	it("asks about the host when the channel does not open within 15 seconds of the answer; Send through the host uploads the file", async () => {
		const { engine, signals, uploaded } = setup();
		const file = fakeFile("a.bin", 100);
		engine.send("m1", file);
		await flush();
		const id = idOf(signals);
		engine.handleSignal("m1", JSON.stringify({ t: "answer", id, sdp: "s" }));
		await flush();
		vi.advanceTimersByTime(CONNECT_MS - 1);
		expect(only(engine).state).toBe("connecting");
		vi.advanceTimersByTime(2);
		expect(only(engine)).toMatchObject({
			state: "fallback",
			error: "Direct connection not possible. Send through the host instead?",
		});
		expect(FALLBACK_TEXT).toBe(
			"Direct connection not possible. Send through the host instead?",
		);
		// the other side is told to drop the offer
		expect(signals.at(-1)?.wire).toEqual({ t: "decline", id });
		expect((FakePeer.all[0] as FakePeer).closed).toBe(true);
		engine.fallback(id);
		expect(uploaded).toEqual([file]);
		expect(engine.getSnapshot()).toEqual([]);
	});

	it("Cancel on the prompt sends nothing; an ICE failure gives the same prompt; no answer at all gives it too", async () => {
		const { engine, signals, uploaded } = setup();
		engine.send("m1", fakeFile("a.bin", 100));
		await flush();
		const peer = FakePeer.all[0] as FakePeer;
		peer.iceConnectionState = "failed";
		peer.oniceconnectionstatechange?.();
		expect(only(engine).state).toBe("fallback");
		engine.dismiss(only(engine).id);
		expect(engine.getSnapshot()).toEqual([]);
		expect(uploaded).toEqual([]);

		engine.send("m1", fakeFile("b.bin", 100));
		await flush();
		vi.advanceTimersByTime(ANSWER_MS + 1);
		expect(only(engine).state).toBe("fallback");
		expect(signals.filter((s) => s.wire.t === "decline")).toHaveLength(2);
	});

	it("a decline from the receiver ends it without the host prompt; a file over the limit is refused at once", async () => {
		const { engine, signals } = setup();
		engine.send("m1", fakeFile("a.bin", 100));
		await flush();
		const id = idOf(signals);
		engine.handleSignal("m1", JSON.stringify({ t: "decline", id }));
		expect(only(engine).state).toBe("declined");
		const refused = engine.send(
			"m1",
			fakeFile("huge.bin", MAX_DIRECT_BYTES + 1),
		);
		expect(refused).toMatch(/too large/);
		expect(engine.getSnapshot()).toHaveLength(1);
	});

	it("ignores a message about a session from anybody but its peer", async () => {
		const { engine, signals } = setup();
		engine.send("m1", fakeFile("a.bin", 100));
		await flush();
		const id = idOf(signals);
		engine.handleSignal("m2", JSON.stringify({ t: "answer", id, sdp: "evil" }));
		engine.handleSignal("m2", JSON.stringify({ t: "decline", id }));
		expect(only(engine).state).toBe("waiting");
		expect((FakePeer.all[0] as FakePeer).remote).toBeUndefined();
	});
});

describe("the owner receives a file directly", () => {
	const offer = (over: Record<string, unknown> = {}) =>
		JSON.stringify({
			t: "offer",
			id: "t1",
			name: "pic.jpg",
			size: 6,
			sdp: "v=0 offer",
			...over,
		});

	it("shows the offer first; nothing connects until the owner accepts", () => {
		const { engine } = setup();
		engine.handleSignal("m1", offer());
		expect(only(engine)).toMatchObject({
			state: "offered",
			role: "receive",
			name: "pic.jpg",
			peerLabel: "Anna",
		});
		expect(FakePeer.all).toHaveLength(0);
	});

	it("accepting answers; the chunks make one Blob with a download address, and ok goes back", async () => {
		const { engine, signals, announced, blobs } = setup();
		engine.handleSignal("m1", offer());
		engine.handleSignal(
			"m1",
			JSON.stringify({ t: "ice", id: "t1", c: { candidate: "early" } }),
		);
		engine.accept("t1");
		await flush();
		const peer = FakePeer.all[0] as FakePeer;
		expect(peer.remote).toEqual({ type: "offer", sdp: "v=0 offer" });
		expect(peer.candidates).toEqual([{ candidate: "early" }]);
		expect(signals.at(-1)).toEqual({
			to: "m1",
			wire: { t: "answer", id: "t1", sdp: "v=0 answer" },
		});
		const channel = new FakeChannel();
		peer.ondatachannel?.({ channel });
		channel.open();
		expect(only(engine).state).toBe("transferring");
		channel.onmessage?.({ data: new ArrayBuffer(4) });
		channel.onmessage?.({ data: new ArrayBuffer(2) });
		expect(only(engine).bytes).toBe(6);
		channel.onmessage?.({ data: "done" });
		expect(only(engine)).toMatchObject({ state: "done", url: "blob:fake" });
		// a received file has no type of its own: opened in a tab it is not taken for a page
		expect(blobs).toHaveLength(1);
		expect(blobs[0]?.type).toBe("application/octet-stream");
		expect(blobs[0]?.size).toBe(6);
		expect(channel.sent).toEqual(["ok"]);
		// the receiver announces nothing: the sender does
		expect(announced).toEqual([]);
	});

	it("a file that arrives short, or longer than offered, fails", async () => {
		const { engine } = setup();
		engine.handleSignal("m1", offer());
		engine.accept("t1");
		await flush();
		const peer = FakePeer.all[0] as FakePeer;
		const channel = new FakeChannel();
		peer.ondatachannel?.({ channel });
		channel.open();
		channel.onmessage?.({ data: new ArrayBuffer(3) });
		channel.onmessage?.({ data: "done" });
		expect(only(engine)).toMatchObject({ state: "failed" });
		expect(channel.sent).toEqual([]);

		const more = setup();
		more.engine.handleSignal("m1", offer({ id: "t2" }));
		more.engine.accept("t2");
		await flush();
		const ch = new FakeChannel();
		(FakePeer.all[1] as FakePeer).ondatachannel?.({ channel: ch });
		ch.open();
		ch.onmessage?.({ data: new ArrayBuffer(7) });
		expect(only(more.engine).state).toBe("failed");
	});

	it("declining tells the sender and removes the entry; a name is cleaned of paths; too large or too many offers are declined at once", () => {
		const { engine, signals } = setup();
		engine.handleSignal("m1", offer({ name: "../../etc/pass\u0000wd" }));
		expect(only(engine).name).toBe(".._.._etc_pass_wd");
		expect(safeName("a\\b/c")).toBe("a_b_c");
		expect(safeName(`a${String.fromCodePoint(0x2067)}b`)).toBe("a\ufffdb");
		engine.decline("t1");
		expect(signals.at(-1)).toEqual({
			to: "m1",
			wire: { t: "decline", id: "t1" },
		});
		expect(engine.getSnapshot()).toEqual([]);

		engine.handleSignal("m1", offer({ id: "big", size: MAX_DIRECT_BYTES + 1 }));
		expect(signals.at(-1)?.wire).toEqual({ t: "decline", id: "big" });
		expect(engine.getSnapshot()).toEqual([]);

		for (let i = 0; i < 7; i++)
			engine.handleSignal("m1", offer({ id: `s${i}` }));
		expect(engine.getSnapshot()).toHaveLength(5);
		expect(
			signals.filter((s) => s.wire.t === "decline" && s.wire.id === "s6"),
		).toHaveLength(1);
	});

	it("ignores garbage", () => {
		const { engine } = setup();
		for (const junk of [
			"",
			"not json",
			"[]",
			"null",
			'{"t":"offer"}',
			'{"t":"offer","id":"x","name":1,"sdp":"s","size":1}',
			'{"t":"zzz","id":"x"}',
		]) {
			engine.handleSignal("m1", junk);
		}
		expect(engine.getSnapshot()).toEqual([]);
	});

	it("dispose closes connections and tells the peers", async () => {
		const { engine, signals } = setup();
		engine.send("m1", fakeFile("a.bin", 1));
		await flush();
		engine.dispose();
		expect((FakePeer.all[0] as FakePeer).closed).toBe(true);
		expect(signals.at(-1)?.wire.t).toBe("decline");
	});
});

function idOf(signals: { wire: Record<string, unknown> }[]): string {
	return String(signals[0]?.wire.id);
}

describe("a received file the owner took", () => {
	it("says so in the list", () => {
		const { engine } = setup();
		engine.handleSignal(
			"m1",
			JSON.stringify({
				t: "offer",
				id: "a1",
				name: "scan.pdf",
				size: 3,
				sdp: "s",
			}),
		);
		expect(only(engine).saved).toBeUndefined();
		engine.saved("a1");
		expect(only(engine).saved).toBe(true);
	});
});
