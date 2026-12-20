// noVNC ships no types. This is the part of its API (docs/API.md) that the console uses.
declare module "@novnc/novnc" {
	export interface RfbOptions {
		shared?: boolean;
		credentials?: { username?: string; password?: string; target?: string };
		repeaterID?: string;
		wsProtocols?: string[];
	}

	export default class RFB extends EventTarget {
		constructor(
			target: HTMLElement,
			urlOrChannel: string | WebSocket,
			options?: RfbOptions,
		);
		viewOnly: boolean;
		focusOnClick: boolean;
		clipViewport: boolean;
		dragViewport: boolean;
		scaleViewport: boolean;
		resizeSession: boolean;
		showDotCursor: boolean;
		qualityLevel: number;
		compressionLevel: number;
		readonly capabilities: { power: boolean };
		disconnect(): void;
		sendCredentials(credentials: object): void;
		sendKey(keysym: number, code: string | null, down?: boolean): void;
		sendCtrlAltDel(): void;
		focus(options?: FocusOptions): void;
		blur(): void;
		clipboardPasteFrom(text: string): void;
	}
}
