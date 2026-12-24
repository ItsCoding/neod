import { NOTE_COPY } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPictureStore, drawPicture } from "./picture-store";

/** A served picture: `bytes` long, with its Content-Length, and a spy for reading its body. */
function served(bytes: number) {
	const blob = vi.fn(
		async () => new Blob([new Uint8Array(bytes)], { type: "image/png" }),
	);
	const cancel = vi.fn(async () => {});
	return {
		ok: true,
		headers: new Headers({ "content-length": String(bytes) }),
		body: { cancel },
		blob,
	};
}

/** Waits for what has to happen: reading and encoding 11 MB takes seconds on a busy computer. */
const until = (check: () => void) =>
	vi.waitFor(check, { timeout: 30_000, interval: 20 });

afterEach(() => vi.unstubAllGlobals());

describe("the pictures fetched ahead of a copy", { timeout: 60_000 }, () => {
	it("keeps the bytes of a selected picture, and drops them when it is not selected", async () => {
		const fetch = vi.fn(async () => served(3));
		vi.stubGlobal("fetch", fetch);
		const store = createPictureStore();
		store.want(["/a"]);
		await until(() =>
			expect(store.get("/a")?.src).toMatch(/^data:image\/png;base64,/),
		);
		store.want([]);
		expect(store.get("/a")).toBeUndefined();
	});

	it("does not read a picture whose Content-Length is over the limit, nor ask for it again", async () => {
		const big = served(3);
		big.headers.set("content-length", String(NOTE_COPY.MAX_BYTES + 1));
		const fetch = vi.fn(async () => big);
		vi.stubGlobal("fetch", fetch);
		const store = createPictureStore();
		store.want(["/big"]);
		await until(() => expect(store.get("/big")).toBeDefined());
		expect(big.blob).not.toHaveBeenCalled();
		expect(big.body.cancel).toHaveBeenCalled();
		expect(store.get("/big")).toEqual({ bytes: NOTE_COPY.MAX_BYTES + 1 });
		store.want([]);
		store.want(["/big"]);
		// a fetch would have been made at once
		expect(fetch).toHaveBeenCalledTimes(1);
		// a copy still knows that it is too large
		expect(store.get("/big")).toEqual({ bytes: NOTE_COPY.MAX_BYTES + 1 });
	});

	it("keeps no bytes beyond the limit of one copy, in the order of the selection", async () => {
		const size = 11 * 1024 * 1024;
		const second = served(size);
		const answers: Record<string, ReturnType<typeof served>> = {
			"/1": served(size),
			"/2": second,
			"/3": served(5),
		};
		const fetch = vi.fn(async (url: string) => answers[url]);
		vi.stubGlobal("fetch", fetch);
		const store = createPictureStore();
		store.want(["/1", "/2", "/3"]);
		// taken in order: the last one comes after the others
		await until(() => expect(store.get("/3")?.src).toBeTruthy());
		expect(store.get("/1")?.src).toBeTruthy();
		expect(store.get("/2")).toEqual({ bytes: size });
		expect(second.blob).not.toHaveBeenCalled();

		// alone it fits, and is fetched then
		store.want(["/2"]);
		await until(() => expect(store.get("/2")?.src).toBeTruthy());
	});

	it("does not ask again for a picture that does not fit beside the others, on a new selection", async () => {
		const size = 11 * 1024 * 1024;
		const fetch = vi.fn(async (_url: string) => served(size));
		vi.stubGlobal("fetch", fetch);
		const store = createPictureStore();
		const asked = (url: string) =>
			fetch.mock.calls.filter(([at]) => at === url).length;
		const settledBoth = () =>
			until(() => {
				expect(store.get("/1")?.src).toBeTruthy();
				expect(store.get("/2")).toBeDefined();
			});
		store.want(["/1", "/2"]);
		await settledBoth();
		for (let i = 0; i < 2; i++) {
			store.want([]);
			store.want(["/1", "/2"]);
			await settledBoth();
		}
		expect(asked("/1")).toBe(3);
		expect(asked("/2")).toBe(1);
		// the other way round the one that is kept stays, and the other one is not asked for
		// a fetch would have been made at once
		store.want(["/2", "/1"]);
		expect(asked("/2")).toBe(1);
		store.want(["/2"]);
		expect(asked("/2")).toBe(2);
		await until(() => expect(store.get("/2")?.src).toBeTruthy());
	});

	it("forgets a picture that could not be fetched, so that it is tried again", async () => {
		const fetch = vi.fn(async () => Promise.reject(new TypeError("offline")));
		vi.stubGlobal("fetch", fetch);
		const store = createPictureStore();
		store.want(["/a"]);
		// asked again only once the failed fetch is forgotten
		await until(() => {
			store.want(["/a"]);
			expect(fetch).toHaveBeenCalledTimes(2);
		});
		expect(store.get("/a")).toBeUndefined();
	});
});

describe("a picture drawn at copy time", () => {
	const drawn = (width: number, height: number) => {
		const calls: string[] = [];
		const context = {
			fillStyle: "",
			fillRect: () => calls.push(`fill ${context.fillStyle}`),
			drawImage: () => calls.push("draw"),
		};
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
			context as unknown as CanvasRenderingContext2D,
		);
		vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(
			(type) => `data:${type};base64,AAAA`,
		);
		const img = { complete: true, naturalWidth: width, naturalHeight: height };
		return { made: drawPicture(img as HTMLImageElement), calls };
	};

	afterEach(() => vi.restoreAllMocks());

	it("stays a PNG with its transparency up to 2 megapixels", () => {
		const { made, calls } = drawn(1000, 1000);
		expect(made?.src).toMatch(/^data:image\/png/);
		expect(calls).toEqual(["draw"]);
	});

	it("becomes a JPEG above, on white so that what is transparent is not black", () => {
		const { made, calls } = drawn(2000, 1001);
		expect(made?.src).toMatch(/^data:image\/jpeg/);
		expect(calls).toEqual(["fill #fff", "draw"]);
	});

	it("is nothing while the picture has not loaded", () => {
		expect(drawPicture(null)).toBeNull();
		expect(
			drawPicture({ complete: false, naturalWidth: 0 } as HTMLImageElement),
		).toBeNull();
	});
});
