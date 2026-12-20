import { vi } from "vitest";

/** A WebSocket the console tests drive by hand (the console hook uses `addEventListener("close")`). */
export class FakeVncSocket extends EventTarget {
	static instances: FakeVncSocket[] = [];
	static get last() {
		const socket = FakeVncSocket.instances.at(-1);
		if (!socket) throw new Error("no socket was opened");
		return socket;
	}
	static reset() {
		FakeVncSocket.instances = [];
	}
	readyState = 0;
	binaryType = "blob";
	closedWith: number | undefined;
	constructor(
		readonly url: string,
		readonly protocols?: string | string[],
	) {
		super();
		FakeVncSocket.instances.push(this);
	}
	send() {}
	close(code = 1000) {
		this.closedWith = code;
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.dispatchEvent(new Event("open"));
	}
	serverClose(code: number, reason = "") {
		this.readyState = 3;
		const event = new Event("close") as Event & {
			code: number;
			reason: string;
		};
		event.code = code;
		event.reason = reason;
		this.dispatchEvent(event);
	}
}

/** The part of noVNC's RFB the console uses, recording what it is told. */
export class FakeRfb extends EventTarget {
	static instances: FakeRfb[] = [];
	static get last() {
		const rfb = FakeRfb.instances.at(-1);
		if (!rfb) throw new Error("no RFB was created");
		return rfb;
	}
	static reset() {
		FakeRfb.instances = [];
	}
	viewOnly = false;
	scaleViewport = false;
	resizeSession = true;
	qualityLevel = 0;
	keys: [number, string | null | undefined, boolean | undefined][] = [];
	pasted: string[] = [];
	ctrlAltDel = 0;
	disconnected = false;
	focused = 0;
	constructor(
		readonly target: HTMLElement,
		readonly channel: unknown,
		readonly options: unknown,
	) {
		super();
		FakeRfb.instances.push(this);
	}
	sendKey(keysym: number, code: string | null, down?: boolean) {
		this.keys.push([keysym, code, down]);
	}
	sendCtrlAltDel() {
		this.ctrlAltDel += 1;
	}
	clipboardPasteFrom(text: string) {
		this.pasted.push(text);
	}
	disconnect() {
		this.disconnected = true;
	}
	focus() {
		this.focused += 1;
	}
	connect() {
		this.dispatchEvent(new Event("connect"));
	}
	serverClipboard(text: string) {
		this.dispatchEvent(new CustomEvent("clipboard", { detail: { text } }));
	}
}

export const rfbModule = () => ({ default: FakeRfb });
export const stubSocket = () => vi.stubGlobal("WebSocket", FakeVncSocket);
