// The interop test runs the web app's DirectEngine, which uses the browser's WebRTC types.
/// <reference lib="dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DirectEngine } from "../../../../web/src/features/drop/direct.js";
import { DIRECT_SCRIPT } from "./assets-direct.js";
import { roomPage } from "./pages.js";

// The guest page's direct-mode script, run against a small fake page and a fake RTCPeerConnection. The same protocol is
// tested for the owner's end in apps/web/src/features/drop/direct.test.ts; the two must agree.

class El extends EventTarget {
	children: El[] = [];
	className = "";
	hidden = false;
	value = "";
	disabled = false;
	files: unknown[] | null = null;
	href = "";
	download = "";
	type = "";
	max = 0;
	private text = "";
	constructor(readonly tag: string) {
		super();
	}
	get textContent() {
		return this.text;
	}
	set textContent(value: string) {
		this.text = value;
		if (value === "") this.children = [];
	}
	appendChild(child: El) {
		this.children.push(child);
		return child;
	}
	setAttribute() {}
	click() {
		this.dispatchEvent(new Event("click"));
	}
	all(): El[] {
		return [this, ...this.children.flatMap((c) => c.all())];
	}
	/** All text below, for what a user would read. */
	read(): string {
		return [this.text, ...this.children.map((c) => c.read())].join(" ");
	}
}

class FakeChannel {
	bufferedAmount = 0;
	bufferedAmountLowThreshold = 0;
	binaryType = "";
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
}

class FakePeer {
	static all: FakePeer[] = [];
	static configs: unknown[] = [];
	channel?: FakeChannel;
	local?: { sdp: string };
	remote?: { type: string; sdp: string };
	candidates: unknown[] = [];
	closed = false;
	iceConnectionState = "new";
	onicecandidate: ((e: { candidate: unknown }) => void) | null = null;
	oniceconnectionstatechange: (() => void) | null = null;
	ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null;
	constructor(config: unknown) {
		FakePeer.all.push(this);
		FakePeer.configs.push(config);
	}
	get localDescription() {
		return this.local;
	}
	createDataChannel() {
		this.channel = new FakeChannel();
		return this.channel;
	}
	async createOffer() {
		return { sdp: "v=0 offer" };
	}
	async createAnswer() {
		return { sdp: "v=0 answer" };
	}
	async setLocalDescription(d: { sdp: string }) {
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

const CHUNK = 64 * 1024;
const flush = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};
const fakeFile = (name: string, size: number) => ({
	name,
	size,
	slice: (a: number, b: number) => ({
		arrayBuffer: async () => new ArrayBuffer(b - a),
	}),
});

interface Sent {
	type: string;
	[key: string]: unknown;
}

function page(withDirect = true, Peer: unknown = FakePeer) {
	const els: Record<string, El> = {};
	for (const id of [
		"room",
		"room-direct",
		"room-direct-to",
		"room-direct-file",
		"room-direct-send",
		"room-direct-status",
		"room-direct-list",
	]) {
		els[id] = new El(id.startsWith("room-direct-to") ? "select" : "div");
	}
	if (!withDirect) delete els["room-direct"];
	const documentLike = {
		getElementById: (id: string) => els[id] ?? null,
		createElement: (tag: string) => new El(tag),
	};
	const windowLike = Object.assign(new EventTarget(), {
		dropAdd: vi.fn(),
	});
	const sent: Sent[] = [];
	(els.room as El).addEventListener("room:send", (e) =>
		sent.push((e as CustomEvent).detail as Sent),
	);
	new Function("document", "window", "RTCPeerConnection", DIRECT_SCRIPT)(
		documentLike,
		windowLike,
		Peer,
	);
	const root = els.room as El;
	const emit = (name: string, detail: unknown) =>
		root.dispatchEvent(new CustomEvent(name, { detail }));
	return {
		els,
		sent,
		window: windowLike,
		state: (members: { id: string; label: string }[], self = "m1") =>
			emit("room:state", { self, members }),
		signal: (from: string, wire: unknown) =>
			emit("room:signal", { from, data: JSON.stringify(wire) }),
		choose: (file: unknown) => {
			(els["room-direct-file"] as El).files = [file];
			(els["room-direct-file"] as El).dispatchEvent(new Event("change"));
		},
		buttons: () =>
			(els["room-direct-list"] as El).all().filter((e) => e.tag === "button"),
		list: () => (els["room-direct-list"] as El).read(),
	};
}

const MEMBERS = [
	{ id: "m1", label: "Me" },
	{ id: "m2", label: "Ben" },
];

beforeEach(() => {
	FakePeer.all = [];
	FakePeer.configs = [];
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the room page's direct mode", () => {
	it("is in the page, with its script, only when the room allows it", () => {
		const view = {
			kind: "room" as const,
			title: "Trip",
			expiresAt: Date.now() + 1000,
			remainingBytes: 1000,
			directAllowed: true,
		};
		const on = roomPage("en", "/r/T", view);
		expect(on).toContain('id="room-direct"');
		expect(on).toContain("/assets/drop-direct.js");
		// what direct mode gives away is said where it is offered
		expect(on).toContain("Each of you sees the other's internet address.");
		const off = roomPage("en", "/r/T", { ...view, directAllowed: false });
		expect(off).not.toContain("room-direct");
		expect(off).not.toContain("drop-direct.js");
	});

	it("does nothing on a page without its block", () => {
		const p = page(false);
		p.state(MEMBERS);
		expect(p.sent).toEqual([]);
	});

	it("ends what is running and goes away when the room's direct mode is turned off", async () => {
		const p = page();
		p.state(MEMBERS);
		(p.els["room-direct-to"] as El).value = "m2";
		p.choose(fakeFile("a.bin", 10));
		await flush();
		(p.els.room as El).dispatchEvent(new CustomEvent("room:direct-off"));
		expect((FakePeer.all[0] as FakePeer).closed).toBe(true);
		expect((p.els["room-direct"] as El).hidden).toBe(true);
		(p.els.room as El).dispatchEvent(new CustomEvent("room:direct-on"));
		expect((p.els["room-direct"] as El).hidden).toBe(false);
	});

	it("offers the other members, not oneself, and cannot send when alone", () => {
		const p = page();
		p.state(MEMBERS);
		const select = p.els["room-direct-to"] as El;
		expect(select.children.map((c) => c.read().trim())).toEqual(["Ben"]);
		expect((p.els["room-direct-send"] as El).disabled).toBe(false);
		p.state([{ id: "m1", label: "Me" }]);
		expect((p.els["room-direct-send"] as El).disabled).toBe(true);
	});

	it("sends: an offer with a name and a size, STUN only, 64 KiB chunks after the answer, and a name and a size to the room at the end", async () => {
		const p = page();
		p.state(MEMBERS);
		(p.els["room-direct-to"] as El).value = "m2";
		p.choose(fakeFile("movie.mkv", 2 * CHUNK + 5));
		await flush();
		expect(FakePeer.configs).toEqual([
			{ iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] },
		]);
		expect(p.sent).toHaveLength(1);
		const offer = JSON.parse(p.sent[0]?.data as string);
		expect(p.sent[0]).toMatchObject({ type: "signal", to: "m2" });
		expect(offer).toMatchObject({
			t: "offer",
			name: "movie.mkv",
			size: 2 * CHUNK + 5,
			sdp: "v=0 offer",
		});
		p.signal("m2", { t: "answer", id: offer.id, sdp: "v=0 answer" });
		await flush();
		const peer = FakePeer.all[0] as FakePeer;
		expect(peer.remote).toEqual({ type: "answer", sdp: "v=0 answer" });
		p.signal("m2", { t: "ice", id: offer.id, c: { candidate: "c1" } });
		expect(peer.candidates).toEqual([{ candidate: "c1" }]);
		const channel = peer.channel as FakeChannel;
		expect(channel.bufferedAmountLowThreshold).toBeGreaterThan(0);
		channel.onopen?.();
		await flush();
		expect(
			channel.sent.map((s) => (typeof s === "string" ? s : s.byteLength)),
		).toEqual([CHUNK, CHUNK, 5, "done"]);
		channel.onmessage?.({ data: "ok" });
		// what the room is told: who, a name, a size. No bytes, no reference to a stored file.
		expect(p.sent.at(-1)).toEqual({
			type: "direct",
			to: "m2",
			name: "movie.mkv",
			size: 2 * CHUNK + 5,
		});
		expect(p.list()).toContain("Sent directly");
	});

	it("waits while the channel holds too much and goes on when it has room", async () => {
		const p = page();
		p.state(MEMBERS);
		(p.els["room-direct-to"] as El).value = "m2";
		p.choose(fakeFile("big.bin", 10 * CHUNK));
		await flush();
		const id = JSON.parse(p.sent[0]?.data as string).id;
		p.signal("m2", { t: "answer", id, sdp: "s" });
		await flush();
		const channel = (FakePeer.all[0] as FakePeer).channel as FakeChannel;
		const original = channel.send.bind(channel);
		channel.send = (data) => {
			original(data);
			if (channel.sent.length === 3) channel.bufferedAmount = 2 * 1024 * 1024;
		};
		channel.onopen?.();
		await flush();
		expect(channel.sent).toHaveLength(3);
		expect(channel.onbufferedamountlow).toBeTypeOf("function");
		channel.bufferedAmount = 0;
		channel.onbufferedamountlow?.();
		await flush();
		expect(channel.sent).toHaveLength(11);
		expect(channel.sent.at(-1)).toBe("done");
	});

	it("asks about the room when the channel is not open 15 seconds after the answer; Send through the room adds the file to the normal upload", async () => {
		const p = page();
		p.state(MEMBERS);
		(p.els["room-direct-to"] as El).value = "m2";
		const file = fakeFile("a.bin", 100);
		p.choose(file);
		await flush();
		const id = JSON.parse(p.sent[0]?.data as string).id;
		p.signal("m2", { t: "answer", id, sdp: "s" });
		await flush();
		vi.advanceTimersByTime(14_000);
		expect(p.list()).not.toContain("Direct connection not possible");
		vi.advanceTimersByTime(2000);
		expect(p.list()).toContain(
			"Direct connection not possible. Send it through the room instead?",
		);
		expect(p.sent.at(-1)).toMatchObject({ type: "signal", to: "m2" });
		expect(JSON.parse(p.sent.at(-1)?.data as string)).toEqual({
			t: "decline",
			id,
		});
		expect((FakePeer.all[0] as FakePeer).closed).toBe(true);
		const labels = p.buttons().map((b) => b.read().trim());
		expect(labels).toEqual(["Send through the room", "Cancel"]);
		p.buttons()[0]?.click();
		expect(p.window.dropAdd).toHaveBeenCalledWith([file]);
		expect(p.list()).toBe("");
	});

	it("Cancel on the prompt sends nothing anywhere", async () => {
		const p = page();
		p.state(MEMBERS);
		(p.els["room-direct-to"] as El).value = "m2";
		p.choose(fakeFile("a.bin", 100));
		await flush();
		const peer = FakePeer.all[0] as FakePeer;
		peer.iceConnectionState = "failed";
		peer.oniceconnectionstatechange?.();
		expect(p.list()).toContain("Direct connection not possible");
		p.buttons()[1]?.click();
		expect(p.window.dropAdd).not.toHaveBeenCalled();
		expect(p.list()).toBe("");
	});

	it("receives: the offer waits for Accept; the chunks become a download with a clean name; ok goes back", async () => {
		const made: Blob[] = [];
		const create = URL.createObjectURL.bind(URL);
		vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
			made.push(blob as Blob);
			return create(blob as Blob);
		});
		const p = page();
		p.state(MEMBERS);
		p.signal("m2", {
			t: "offer",
			id: "t1",
			name: "../pic.jpg",
			size: 6,
			sdp: "v=0 offer",
		});
		expect(p.list()).toContain(".._pic.jpg");
		expect(p.list()).toContain("from Ben");
		expect(FakePeer.all).toHaveLength(0);
		expect(p.sent).toEqual([]);
		p.signal("m2", { t: "ice", id: "t1", c: { candidate: "early" } });
		p.buttons()[0]?.click();
		await flush();
		const peer = FakePeer.all[0] as FakePeer;
		expect(peer.remote).toEqual({ type: "offer", sdp: "v=0 offer" });
		expect(peer.candidates).toEqual([{ candidate: "early" }]);
		expect(JSON.parse(p.sent.at(-1)?.data as string)).toEqual({
			t: "answer",
			id: "t1",
			sdp: "v=0 answer",
		});
		const channel = new FakeChannel();
		peer.ondatachannel?.({ channel });
		channel.onopen?.();
		channel.onmessage?.({ data: new ArrayBuffer(4) });
		channel.onmessage?.({ data: new ArrayBuffer(2) });
		channel.onmessage?.({ data: "done" });
		expect(channel.sent).toEqual(["ok"]);
		const link = (p.els["room-direct-list"] as El)
			.all()
			.find((e) => e.tag === "a");
		expect(link?.download).toBe(".._pic.jpg");
		expect(link?.href).toMatch(/^blob:/);
		// a received file has no type of its own: opened in a tab it is not taken for a page
		expect(made.at(-1)?.type).toBe("application/octet-stream");
		// the receiver announces nothing; the sender does
		expect(p.sent.some((m) => m.type === "direct")).toBe(false);
	});

	it("shows a character that turns the reading direction in an offered name as a mark", () => {
		const p = page();
		p.state(MEMBERS);
		p.signal("m2", {
			t: "offer",
			id: "t1",
			name: `holiday${String.fromCodePoint(0x202e)}gpj.exe`,
			size: 1,
			sdp: "v=0 offer",
		});
		expect(p.list()).toContain("holiday\ufffdgpj.exe");
	});

	it("Decline tells the sender; an offer over the limit is declined without asking; a file that arrives short fails", async () => {
		const p = page();
		p.state(MEMBERS);
		p.signal("m2", { t: "offer", id: "a", name: "x", size: 5, sdp: "s" });
		p.buttons()[1]?.click();
		expect(JSON.parse(p.sent.at(-1)?.data as string)).toEqual({
			t: "decline",
			id: "a",
		});
		expect(p.list()).toBe("");
		p.signal("m2", {
			t: "offer",
			id: "b",
			name: "x",
			size: 2 * 1024 * 1024 * 1024,
			sdp: "s",
		});
		expect(JSON.parse(p.sent.at(-1)?.data as string)).toEqual({
			t: "decline",
			id: "b",
		});
		expect(p.list()).toBe("");
		p.signal("m2", { t: "offer", id: "c", name: "x", size: 9, sdp: "s" });
		p.buttons()[0]?.click();
		await flush();
		const channel = new FakeChannel();
		(FakePeer.all[0] as FakePeer).ondatachannel?.({ channel });
		channel.onopen?.();
		channel.onmessage?.({ data: new ArrayBuffer(3) });
		channel.onmessage?.({ data: "done" });
		expect(p.list()).toContain("Failed");
		expect(channel.sent).toEqual([]);
	});

	it("ignores a message about a session from anybody but its peer, and garbage", async () => {
		const p = page();
		p.state([...MEMBERS, { id: "m3", label: "Cleo" }]);
		(p.els["room-direct-to"] as El).value = "m2";
		p.choose(fakeFile("a.bin", 100));
		await flush();
		const id = JSON.parse(p.sent[0]?.data as string).id;
		p.signal("m3", { t: "answer", id, sdp: "evil" });
		p.signal("m3", { t: "decline", id });
		expect((FakePeer.all[0] as FakePeer).remote).toBeUndefined();
		expect(p.list()).toContain("Waiting for an answer");
		for (const junk of ["", "x", "[]", "null", { t: "zzz", id: "q" }]) {
			(p.els.room as El).dispatchEvent(
				new CustomEvent("room:signal", {
					detail: {
						from: "m2",
						data: typeof junk === "string" ? junk : JSON.stringify(junk),
					},
				}),
			);
		}
		expect(p.list()).toContain("Waiting for an answer");
	});
});

// The guest page's script and the owner's DirectEngine (apps/web/src/features/drop/direct.ts) are two copies of one protocol. Each
// is tested against its own mocks above and in the web tests; here they talk to each other through a pair of linked fake peers
// and a shared signal bus, in both directions.

/** One end of a fake data channel; what it sends arrives at the other end (in a microtask, like a real channel's events). */
class LinkedChannel {
	bufferedAmount = 0;
	bufferedAmountLowThreshold = 0;
	binaryType = "";
	other?: LinkedChannel;
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	onbufferedamountlow: (() => void) | null = null;
	send(data: unknown) {
		const to = this.other;
		void Promise.resolve().then(() => to?.onmessage?.({ data }));
	}
	close() {}
}

/** A fake RTCPeerConnection that finds its other end through the text of the offer and the answer, like two browsers do. */
class LinkedPeer {
	static byId = new Map<string, LinkedPeer>();
	static count = 0;
	readonly id = `p${++LinkedPeer.count}`;
	channel?: LinkedChannel;
	local?: { sdp: string };
	candidates: unknown[] = [];
	iceConnectionState = "new";
	onicecandidate: ((e: { candidate: unknown }) => void) | null = null;
	oniceconnectionstatechange: (() => void) | null = null;
	ondatachannel: ((e: { channel: LinkedChannel }) => void) | null = null;
	constructor() {
		LinkedPeer.byId.set(this.id, this);
	}
	get localDescription() {
		return this.local;
	}
	createDataChannel() {
		this.channel = new LinkedChannel();
		return this.channel;
	}
	async createOffer() {
		return { sdp: `offer:${this.id}` };
	}
	async createAnswer() {
		return { sdp: `answer:${this.id}` };
	}
	async setLocalDescription(d: { sdp: string }) {
		this.local = d;
		// the answerer's candidate follows its answer; the offerer's is gathered by `candidate()` once the offer is out
		if (d.sdp.startsWith("answer:"))
			void Promise.resolve().then(() => this.candidate());
	}
	candidate() {
		this.onicecandidate?.({ candidate: { candidate: `cand:${this.id}` } });
	}
	async setRemoteDescription(d: { type: string; sdp: string }) {
		if (d.type !== "answer") return;
		// the offerer heard the answer: the channel reaches the answerer, and both open
		const answerer = LinkedPeer.byId.get(d.sdp.slice("answer:".length));
		const mine = this.channel;
		if (!answerer || !mine) return;
		const theirs = new LinkedChannel();
		mine.other = theirs;
		theirs.other = mine;
		answerer.ondatachannel?.({ channel: theirs });
		void Promise.resolve().then(() => {
			theirs.onopen?.();
			mine.onopen?.();
		});
	}
	async addIceCandidate(c: unknown) {
		this.candidates.push(c);
	}
	close() {}
}

const settle = async () => {
	for (let i = 0; i < 300; i++) await Promise.resolve();
};

describe("the guest script and the owner's engine, against each other", () => {
	/** A guest page and an owner engine joined by a signal bus. */
	function pair() {
		LinkedPeer.byId.clear();
		const p = page(true, LinkedPeer);
		const root = p.els.room as El;
		const announced: { to: string; name: string; size: number }[] = [];
		const urls: Blob[] = [];
		const engine = new DirectEngine({
			signal: (to, data) => {
				expect(to).toBe("g1");
				root.dispatchEvent(
					new CustomEvent("room:signal", {
						detail: { from: "owner", data },
					}),
				);
			},
			announce: (to, name, size) => announced.push({ to, name, size }),
			labelOf: (id) => (id === "owner" ? "Owner" : "Anna"),
			upload: () => {},
			createPeer: () => new LinkedPeer() as unknown as RTCPeerConnection,
			createUrl: (blob) => {
				urls.push(blob);
				return "blob:owner";
			},
		});
		// what the guest page sends to the room goes to the engine as the room would deliver it
		root.addEventListener("room:send", (e) => {
			const detail = (e as CustomEvent).detail as Sent;
			if (detail.type === "signal") {
				engine.handleSignal("g1", detail.data as string);
			}
		});
		p.state(
			[
				{ id: "g1", label: "Anna" },
				{ id: "owner", label: "Owner" },
			],
			"g1",
		);
		return { p, engine, announced, urls };
	}

	const file = (name: string, size: number) =>
		fakeFile(name, size) as unknown as File;

	it("the owner sends and the guest accepts: every byte arrives, both ends say done, the room is told", async () => {
		const made: Blob[] = [];
		const create = URL.createObjectURL.bind(URL);
		vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
			made.push(blob as Blob);
			return create(blob as Blob);
		});
		const { p, engine, announced } = pair();
		const size = 3 * CHUNK + 11;
		expect(engine.send("g1", file("plan.pdf", size))).toBeUndefined();
		await settle();
		// the guest sees the offer and has to accept it
		expect(p.list()).toContain("plan.pdf");
		expect(p.list()).toContain("from Owner");
		expect(engine.getSnapshot()[0]?.state).toBe("waiting");
		// the owner's browser finds a candidate once the offer is out
		[...LinkedPeer.byId.values()][0]?.candidate();
		p.buttons()[0]?.click();
		await settle();
		expect(engine.getSnapshot()[0]).toMatchObject({
			state: "done",
			bytes: size,
		});
		expect(announced).toEqual([{ to: "g1", name: "plan.pdf", size }]);
		const link = (p.els["room-direct-list"] as El)
			.all()
			.find((e) => e.tag === "a");
		expect(link?.download).toBe("plan.pdf");
		expect(made.at(-1)?.size).toBe(size);
		expect(made.at(-1)?.type).toBe("application/octet-stream");
		// candidates went both ways
		const peers = [...LinkedPeer.byId.values()];
		expect(peers).toHaveLength(2);
		for (const peer of peers) expect(peer.candidates).toHaveLength(1);
	});

	it("the guest sends and the owner accepts: every byte arrives, the guest says Sent directly and tells the room", async () => {
		const { p, engine, urls } = pair();
		const size = 2 * CHUNK + 5;
		(p.els["room-direct-to"] as El).value = "owner";
		p.choose(fakeFile("movie.mkv", size));
		await settle();
		const offered = engine.getSnapshot()[0];
		expect(offered).toMatchObject({
			state: "offered",
			role: "receive",
			name: "movie.mkv",
			size,
			peerLabel: "Anna",
		});
		engine.accept(offered?.id ?? "");
		await settle();
		expect(engine.getSnapshot()[0]).toMatchObject({
			state: "done",
			bytes: size,
			url: "blob:owner",
		});
		expect(urls.at(-1)?.size).toBe(size);
		expect(urls.at(-1)?.type).toBe("application/octet-stream");
		expect(p.list()).toContain("Sent directly");
		expect(p.sent.at(-1)).toEqual({
			type: "direct",
			to: "owner",
			name: "movie.mkv",
			size,
		});
	});

	it("a decline from either end stops the other", async () => {
		const { p, engine } = pair();
		(p.els["room-direct-to"] as El).value = "owner";
		p.choose(fakeFile("a.bin", 10));
		await settle();
		engine.decline(engine.getSnapshot()[0]?.id ?? "");
		await settle();
		expect(p.list()).toContain("Declined");
	});
});
