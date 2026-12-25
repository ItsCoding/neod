// The page's one feed asks neod only while the page is in front and online, and not after it is gone.
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotesApiContext, trpcNotesApi } from "../queries";
import { ThingsProvider, useThing } from "./react";

vi.mock("@/components/shell/nav", () => ({ useGo: () => vi.fn() }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function Watch() {
	useThing({ kind: "machine", id: "m1" });
	return null;
}
const run = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it("asks while online and in front, stops offline and when the page is gone", async () => {
	const status = vi.fn(async () => ({
		things: [{ kind: "machine", id: "m1", name: "vm", state: "running" }],
	}));
	const things = { ...trpcNotesApi.things, status } as never;
	const api = { ...trpcNotesApi, things };
	const page = (online: boolean) => (
		<NotesApiContext.Provider value={api}>
			<ThingsProvider online={online}>
				<Watch />
			</ThingsProvider>
		</NotesApiContext.Provider>
	);
	const view = render(page(false));
	await run(30_000);
	expect(status).not.toHaveBeenCalled();
	view.rerender(page(true));
	await run(100);
	expect(status).toHaveBeenCalledTimes(1);
	view.rerender(page(false));
	await run(30_000);
	expect(status).toHaveBeenCalledTimes(1);
	view.rerender(page(true));
	await run(100);
	expect(status).toHaveBeenCalledTimes(2);
	view.unmount();
	await run(30_000);
	expect(status).toHaveBeenCalledTimes(2);
});
