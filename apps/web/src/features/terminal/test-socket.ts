import type { DeviceInfo, ServerFrame, TerminalSession } from "@neo/shared";

type Handler<T> = ((event: T) => void) | null;

/** A WebSocket the test drives by hand: `open()`, `serverSend()`, `serverClose()`. Install with `vi.stubGlobal`. */
export class FakeWebSocket {
	static instances: FakeWebSocket[] = [];
	static get last() {
		const socket = FakeWebSocket.instances.at(-1);
		if (!socket) throw new Error("no socket was opened");
		return socket;
	}
	static reset() {
		FakeWebSocket.instances = [];
	}

	readyState = 0;
	binaryType = "blob";
	sent: (string | Uint8Array)[] = [];
	closedWith: number | undefined;
	onopen: Handler<unknown> = null;
	onmessage: Handler<{ data: unknown }> = null;
	onclose: Handler<{ code: number; reason?: string }> = null;
	onerror: Handler<unknown> = null;

	constructor(readonly url: string) {
		FakeWebSocket.instances.push(this);
	}

	send(data: string | Uint8Array) {
		this.sent.push(data);
	}

	close(code = 1000) {
		this.closedWith = code;
		this.readyState = 3;
	}

	/** JSON control frames the client sent. */
	get frames(): { t: string; [key: string]: unknown }[] {
		return this.sent.flatMap((data) =>
			typeof data === "string" ? [JSON.parse(data)] : [],
		);
	}

	/** Binary frames (stdin) the client sent, decoded as text. */
	get stdin() {
		return this.sent.flatMap((data) =>
			typeof data === "string" ? [] : [new TextDecoder().decode(data)],
		);
	}

	get query() {
		return new URL(this.url, "http://x").searchParams;
	}

	open() {
		this.readyState = 1;
		this.onopen?.({});
	}

	serverSend(frame: unknown) {
		this.onmessage?.({
			data: typeof frame === "string" ? frame : JSON.stringify(frame),
		});
	}

	serverBytes(text: string) {
		const bytes = new TextEncoder().encode(text);
		this.onmessage?.({ data: bytes.buffer });
	}

	serverClose(code: number, reason = "") {
		this.readyState = 3;
		this.onclose?.({ code, reason });
	}
}

export const DEVICE: DeviceInfo = {
	id: "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c",
	label: "Desktop · Chrome",
	kind: "desktop",
};

export const PHONE: DeviceInfo = {
	id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
	label: "Phone · Safari",
	kind: "phone",
};

export const session = (
	over: Partial<TerminalSession> = {},
): TerminalSession => ({
	id: "abcde12345",
	name: "build",
	target: "host",
	user: "user",
	cwd: "/home/user",
	createdAt: 1_700_000_000_000,
	lastActivityAt: 1_700_000_100_000,
	paneCommand: null,
	scrollbackLines: 5000,
	state: "running",
	controller: { device: DEVICE, attachedAt: 1, lastSeenAt: 2 },
	mirrors: [],
	...over,
});

export const hello = (
	role: "controller" | "mirror" = "controller",
	over: Partial<Extract<ServerFrame, { t: "hello" }>> = {},
): ServerFrame => ({
	t: "hello",
	sessionId: "abcde12345",
	role,
	session: session(),
	replay: { gapMs: null },
	...over,
});
