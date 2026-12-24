import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import { useEffect, useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendUpload } from "@/features/files/upload";
import { useUploads } from "@/features/files/useUploads";
import { DEVICE, FakeWebSocket, hello } from "@/features/terminal/test-socket";
import { useTerminalSocket } from "@/features/terminal/useTerminalSocket";
import { mockViewport } from "@/test/media";
import { DesktopShell } from "./DesktopShell";
import type { WindowContentProps } from "./registry";
import { PLACEHOLDER_APPS } from "./test-apps";
import { renderDesktop, testController } from "./test-utils";

// A window on another desktop stays mounted: what runs in it goes on. The real terminal socket and upload queue, in the
// real shell.

vi.mock("@/features/files/client", () => {
	// One object, as the real hook memoises it: a new one per render would add the upload again and again.
	const api = {
		where: undefined,
		upload: (input: Parameters<typeof sendUpload>[0]) => sendUpload(input),
		refusals: () => 0,
		refusedSince: () => undefined,
		refused: () => false,
		// The name is free.
		stat: () =>
			Promise.reject(
				Object.assign(new TRPCClientError("no such file"), {
					data: { neoCode: "NOT_FOUND" },
				}),
			),
	};
	return { useFilesApi: () => api };
});

class Xhr {
	static last: Xhr | undefined;
	upload: { onprogress?: (event: { loaded: number }) => void } = {};
	status = 200;
	responseText = "";
	aborted = false;
	onload?: () => void;
	onabort?: () => void;
	constructor() {
		Xhr.last = this;
	}
	open() {}
	setRequestHeader() {}
	send() {}
	abort() {
		this.aborted = true;
		this.onabort?.();
	}
}

const output: string[] = [];

function Terminal() {
	const io = useMemo(
		() => ({
			onData: (bytes: Uint8Array) =>
				output.push(new TextDecoder().decode(bytes)),
			onReset: () => {},
			getSize: () => ({ cols: 80, rows: 24 }),
		}),
		[],
	);
	const { state } = useTerminalSocket("abcde12345", "controller", io);
	return <output aria-label="terminal">{state}</output>;
}

function Upload() {
	const { items, add } = useUploads({});
	useEffect(() => {
		add([new File(["0123456789"], "big.bin")], "/home/user");
	}, [add]);
	return (
		<output aria-label="upload">
			{items.map((item) => `${item.state} ${item.loaded}`).join(",")}
		</output>
	);
}

beforeEach(() => {
	FakeWebSocket.reset();
	Xhr.last = undefined;
	output.length = 0;
	vi.stubGlobal("WebSocket", FakeWebSocket);
	vi.stubGlobal("XMLHttpRequest", Xhr);
	mockViewport(true);
	localStorage.setItem("neo-device-id", DEVICE.id);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	localStorage.clear();
});

describe("windows on another desktop", () => {
	it("keeps a terminal's socket open and a running upload going", async () => {
		const controller = testController({ pins: ["counter", "list"] });
		renderDesktop(
			<QueryClientProvider client={new QueryClient()}>
				<DesktopShell
					apps={PLACEHOLDER_APPS}
					controller={controller}
					renderWindow={({ app }: WindowContentProps) =>
						app === "counter" ? <Terminal /> : <Upload />
					}
				/>
			</QueryClientProvider>,
			controller,
		);
		const dock = within(screen.getByRole("toolbar", { name: "Dock" }));
		fireEvent.click(dock.getByRole("button", { name: "Counter" }));
		act(() => {
			FakeWebSocket.last.open();
			FakeWebSocket.last.serverSend(hello());
		});
		fireEvent.click(dock.getByRole("button", { name: "Long list" }));
		await vi.waitFor(() => expect(Xhr.last).toBeDefined());
		const socket = FakeWebSocket.last;
		const xhr = Xhr.last as Xhr;

		vi.useFakeTimers();
		const ids = Object.keys(controller.store.getState().windows);
		act(() =>
			controller.store.dispatch({ type: "moveToDesk", ids, desk: "new" }),
		);
		expect(controller.store.getState().desk).toBe(1);
		for (const frame of document.querySelectorAll(".wm-win"))
			expect(frame.classList).toContain("is-away");

		// Both go on while nobody sees them.
		act(() => xhr.upload.onprogress?.({ loaded: 7 }));
		expect(screen.getByLabelText("upload").textContent).toBe("uploading 7");
		await act(async () => xhr.onload?.());
		expect(screen.getByLabelText("upload").textContent).toBe("done 10");
		expect(xhr.aborted).toBe(false);
		// Hidden like a minimized terminal: the socket stays, what arrives is left to the repaint.
		// (The socket stops writing after a grace of ten seconds.)
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(socket.closedWith).toBeUndefined();
		act(() => vi.advanceTimersByTime(10_010));
		expect(socket.closedWith).toBeUndefined();
		act(() => socket.serverBytes("while away"));
		expect(output).toEqual([]);
		act(() => controller.store.dispatch({ type: "gotoDesk", desk: 2 }));
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(socket.frames.some((frame) => frame.t === "redraw")).toBe(true);
		expect(screen.getByLabelText("terminal").textContent).toBe("live");
	});
});
