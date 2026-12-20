import { describe, expect, it } from "vitest";
import {
	ATTACH,
	afterFit,
	attachmentHref,
	canSend,
	filedOf,
	headerName,
	over,
	planFiles,
	refusalText,
	sizeText,
	TOO_MANY,
	type Waiting,
	waitingReducer,
} from "./attach";

const file = (name: string, size: number, type = "text/plain") => {
	const f = new File(["x"], name, { type });
	Object.defineProperty(f, "size", { value: size });
	return f;
};

describe("attachment limits, checked before an upload", () => {
	it("takes up to five files in all and says why when more come", () => {
		const picked = Array.from({ length: 4 }, (_, i) => file(`f${i}.txt`, 10));
		const plan = planFiles(2, picked);
		expect(plan.take.map((f) => f.name)).toEqual([
			"f0.txt",
			"f1.txt",
			"f2.txt",
		]);
		expect(plan.notice).toBe(TOO_MANY);
		expect(planFiles(0, picked).notice).toBeNull();
		expect(planFiles(5, picked).take).toEqual([]);
	});

	it("refuses a file over 10 MB, by name, and keeps the rest", () => {
		const plan = planFiles(0, [
			file("big.log", ATTACH.fileBytes + 1),
			file("ok.log", 100),
		]);
		expect(plan.take.map((f) => f.name)).toEqual(["ok.log"]);
		expect(plan.refused).toEqual([
			{ name: "big.log", reason: "big.log is over 10 MB." },
		]);
	});

	it("lets a large picture through to be shrunk, but not an enormous one", () => {
		expect(
			planFiles(0, [file("a.png", ATTACH.imageBytes * 5, "image/png")]).take,
		).toHaveLength(1);
		expect(
			planFiles(0, [file("b.png", ATTACH.pictureSourceBytes + 1, "image/png")])
				.refused,
		).toHaveLength(1);
	});

	it("refuses a picture that is still over 2 MB after shrinking, and a file over 10 MB", () => {
		const big = new Blob([new Uint8Array(ATTACH.imageBytes + 1)], {
			type: "image/jpeg",
		});
		expect(afterFit("a.jpg", big)).toMatch(/still over 2\.1 MB/);
		const ok = new Blob(["x"], { type: "image/jpeg" });
		expect(afterFit("a.jpg", ok)).toBeNull();
	});

	it("counts the files already waiting", () => {
		const list: Waiting[] = Array.from({ length: 4 }, (_, i) => ({
			key: `k${i}`,
			name: "f",
			bytes: 1,
			state: "uploading" as const,
		}));
		expect(over(list, [1])).toBe(false);
		expect(over(list, [1, 2])).toBe(true);
	});

	it("applies the limits the server serves (assistant.config), not only the built-in ones", () => {
		const limits = { perMessage: 2, imageBytes: 1000, fileBytes: 5000 };
		const picked = Array.from({ length: 3 }, (_, i) => file(`f${i}.txt`, 10));
		const plan = planFiles(0, picked, limits);
		expect(plan.take).toHaveLength(2);
		expect(plan.notice).toBe("A message can hold at most 2 files.");
		expect(
			planFiles(0, [file("big.log", 6000)], limits).refused[0]?.reason,
		).toBe("big.log is over 5 kB.");
		const picture = new Blob([new Uint8Array(1001)], { type: "image/jpeg" });
		expect(afterFit("a.jpg", picture, limits)).toMatch(/still over/);
		expect(afterFit("a.jpg", picture)).toBeNull();
		expect(
			over(
				[{ key: "a", name: "a", bytes: 1, state: "uploading" }],
				[1, 2],
				limits,
			),
		).toBe(true);
	});
});

describe("a refused upload shows the server's reason", () => {
	it("takes the server's own sentence", () => {
		expect(refusalText({ error: "That kind of file is not taken." }, "x")).toBe(
			"That kind of file is not taken.",
		);
	});
	it("falls back to a fixed sentence for anything else", () => {
		expect(refusalText(undefined, "The file could not be sent.")).toBe(
			"The file could not be sent.",
		);
		expect(refusalText({ error: 42 }, "fallback")).toBe("fallback");
		expect(refusalText({ error: "  " }, "fallback")).toBe("fallback");
	});

	it("keeps a refused file on the list with the reason, and does not let a send go", () => {
		let list = waitingReducer([], {
			type: "added",
			items: [{ key: "k1", name: "a.exe", bytes: 3 }],
		});
		expect(canSend(list, "hi")).toBe(false);
		list = waitingReducer(list, {
			type: "failed",
			key: "k1",
			problem: "That kind of file is not taken.",
		});
		expect(list[0]).toMatchObject({
			state: "failed",
			problem: "That kind of file is not taken.",
		});
		expect(canSend(list, "hi")).toBe(false);
		list = waitingReducer(list, { type: "removed", key: "k1" });
		expect(canSend(list, "hi")).toBe(true);
	});
});

describe("the waiting list", () => {
	const filed = { id: "id", name: "a.txt", kind: "text", bytes: 4 } as const;
	it("lets a send go only when every file is uploaded", () => {
		let list = waitingReducer([], {
			type: "added",
			items: [{ key: "k", name: "a.txt", bytes: 4 }],
		});
		expect(canSend(list, "")).toBe(false);
		list = waitingReducer(list, { type: "uploaded", key: "k", file: filed });
		expect(canSend(list, "")).toBe(true);
		expect(filedOf(list)).toEqual([filed]);
		expect(canSend([], "  ")).toBe(false);
		expect(canSend([], "hello")).toBe(true);
	});
	it("ignores an action on a key it does not hold", () => {
		const list = waitingReducer([], {
			type: "added",
			items: [{ key: "k", name: "a", bytes: 1 }],
		});
		expect(
			waitingReducer(list, { type: "failed", key: "other", problem: "x" }),
		).toEqual(list);
	});
});

describe("names and addresses", () => {
	it("builds an attachment address from a UUID only", () => {
		expect(attachmentHref("3f2c9a1e-8b7d-4c1a-9e2f-0a1b2c3d4e5f")).toBe(
			"/api/assistant/attachments/3f2c9a1e-8b7d-4c1a-9e2f-0a1b2c3d4e5f",
		);
		expect(attachmentHref("../../etc/passwd")).toBeUndefined();
		expect(attachmentHref("x?y=1")).toBeUndefined();
	});
	it("cuts and encodes the name header", () => {
		expect(headerName("a b.txt")).toBe("a%20b.txt");
		expect(headerName("")).toBe("file");
		expect(headerName("ä".repeat(500)).length).toBeLessThanOrEqual(400);
	});
	it("writes sizes", () => {
		expect(sizeText(100)).toBe("100 B");
		expect(sizeText(1536)).toBe("1.5 kB");
		expect(sizeText(3 * 1024 * 1024)).toBe("3.1 MB");
	});
});
