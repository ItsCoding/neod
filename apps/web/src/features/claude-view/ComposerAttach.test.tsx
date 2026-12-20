import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerAttach } from "./ComposerAttach";

const ID = "abcdefghij";
const DEVICE = "00000000-0000-4000-8000-000000000001";
const file = (name: string, size = 3) => new File([new Uint8Array(size)], name);
const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	fetchMock = vi.fn();
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const choose = async (files: File[]) =>
	userEvent.upload(screen.getByTestId("attach-input"), files);

describe("ComposerAttach", () => {
	it("uploads a picked file and inserts its quoted path", async () => {
		fetchMock.mockResolvedValue(
			json(200, {
				ok: true,
				path: "/home/a/.cache/neo/paste/x y.png",
				name: "x y.png",
				size: 3,
			}),
		);
		const onPath = vi.fn();
		render(<ComposerAttach sessionId={ID} device={DEVICE} onPath={onPath} />);
		await choose([file("x y.png")]);
		await waitFor(() =>
			expect(onPath).toHaveBeenCalledWith(
				"'/home/a/.cache/neo/paste/x y.png' ",
			),
		);
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toContain(`/api/terminal/${ID}/paste?`);
		expect(url).toContain(`device=${DEVICE}`);
		expect(init.method).toBe("POST");
	});

	it("a plain path stays a plain word, and several files give several words in order", async () => {
		fetchMock
			.mockResolvedValueOnce(
				json(200, { ok: true, path: "/p/1.png", name: "1.png", size: 3 }),
			)
			.mockResolvedValueOnce(
				json(200, { ok: true, path: "/p/2.png", name: "2.png", size: 3 }),
			);
		const onPath = vi.fn();
		render(<ComposerAttach sessionId={ID} device={DEVICE} onPath={onPath} />);
		await choose([file("1.png"), file("2.png")]);
		await waitFor(() => expect(onPath).toHaveBeenCalledTimes(2));
		expect(onPath.mock.calls).toEqual([["/p/1.png "], ["/p/2.png "]]);
	});

	it("refuses too many or too big files before uploading", async () => {
		const onPath = vi.fn();
		render(<ComposerAttach sessionId={ID} device={DEVICE} onPath={onPath} />);
		await choose(Array.from({ length: 9 }, (_, i) => file(`f${i}.png`)));
		expect(await screen.findByText(/At most 8 files at a time/)).toBeTruthy();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(onPath).not.toHaveBeenCalled();
	});

	it("shows the route's refusal and inserts nothing", async () => {
		fetchMock.mockResolvedValue(
			json(403, {
				error:
					"This device only watches the session (or another device took it over); take it over to paste files",
			}),
		);
		const onPath = vi.fn();
		render(<ComposerAttach sessionId={ID} device={DEVICE} onPath={onPath} />);
		await choose([file("a.png")]);
		expect(
			await screen.findByText(/This device only watches the session/),
		).toBeTruthy();
		expect(onPath).not.toHaveBeenCalled();
	});

	it("stops at the first failure and keeps the paths of the files that went through", async () => {
		fetchMock
			.mockResolvedValueOnce(
				json(200, { ok: true, path: "/p/1.png", name: "1.png", size: 3 }),
			)
			.mockResolvedValueOnce(json(500, { error: "The disk is full" }));
		const onPath = vi.fn();
		render(<ComposerAttach sessionId={ID} device={DEVICE} onPath={onPath} />);
		await choose([file("1.png"), file("2.png"), file("3.png")]);
		expect(await screen.findByText("The disk is full")).toBeTruthy();
		expect(onPath.mock.calls).toEqual([["/p/1.png "]]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("is off while the composer is", () => {
		render(
			<ComposerAttach
				sessionId={ID}
				device={DEVICE}
				onPath={() => {}}
				disabled
			/>,
		);
		expect(
			(screen.getByRole("button", { name: "Attach file" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});
});
