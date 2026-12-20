import { PASTE } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCsrfToken } from "@/lib/session";
import {
	dragHasFiles,
	filesOf,
	labelOf,
	namesFile,
	PasteError,
	pastePaths,
	pasteProblem,
	pathWord,
	uploadPasteFile,
} from "./paste-files";

const file = (name = "image.png", size = 3) =>
	new File([new Uint8Array(size)], name);

describe("pastePaths", () => {
	it("a plain path stays plain, which is what Claude Code recognises as a file", () => {
		expect(
			pathWord(
				"/home/user/.cache/neo/paste/paste-20261107090503-0123456789abcdef.png",
			),
		).toBe(
			"/home/user/.cache/neo/paste/paste-20261107090503-0123456789abcdef.png",
		);
	});
	it("quotes what a shell would split, expand or run", () => {
		expect(pathWord("/home/a b/x.png")).toBe("'/home/a b/x.png'");
		expect(pathWord("/h/$(id)/x")).toBe("'/h/$(id)/x'");
		expect(pathWord("/h/it's/x")).toBe("'/h/it'\\''s/x'");
		expect(pathWord("/h/`x`;rm/x")).toBe("'/h/`x`;rm/x'");
		expect(pathWord("/h/é/x")).toBe("'/h/é/x'");
	});
	it("separates by a space and ends with one, never with a newline", () => {
		expect(pastePaths(["/a/1.png"])).toBe("/a/1.png ");
		expect(pastePaths(["/a/1.png", "/a b/2.pdf"])).toBe(
			"/a/1.png '/a b/2.pdf' ",
		);
	});
});

describe("pasteProblem", () => {
	it("accepts up to 8 files within the size limit", () => {
		expect(pasteProblem([file()])).toBeNull();
		expect(pasteProblem(Array.from({ length: 8 }, () => file()))).toBeNull();
	});
	it("names the first problem", () => {
		expect(pasteProblem(Array.from({ length: 9 }, () => file()))).toMatch(
			/At most 8/,
		);
		expect(pasteProblem([file("e.png", 0)])).toMatch(/e.png is empty/);
		const big = file("big.png");
		Object.defineProperty(big, "size", { value: PASTE.MAX_FILE_BYTES + 1 });
		expect(pasteProblem([big])).toMatch(/big.png is larger than 26 MB/);
	});
});

describe("namesFile", () => {
	it("the name, the name without its extension, or a path ending in the name", () => {
		expect(namesFile("shot.png", "shot.png")).toBe(true);
		expect(namesFile(" shot.png\n", "shot.png")).toBe(true);
		expect(namesFile("shot", "shot.png")).toBe(true);
		expect(namesFile("/Users/user/shot.png", "shot.png")).toBe(true);
		expect(
			namesFile(["", "Users", "a", "shot.png"].join("\\"), "shot.png"),
		).toBe(true);
	});
	it("other text is not a file name", () => {
		expect(namesFile("A1\tB1", "shot.png")).toBe(false);
		expect(namesFile("my shot.png notes", "shot.png")).toBe(false);
		expect(namesFile("", "shot.png")).toBe(false);
		expect(namesFile("x", "")).toBe(false);
	});
});

describe("labelOf", () => {
	it("is short and carries nothing odd", () => {
		expect(labelOf({ name: "Screenshot 1.png" })).toBe("Screenshot 1.png");
		expect(labelOf({ name: "../../x\u202e.png" })).toBe("x_.png");
		expect(labelOf({ name: "a".repeat(100) }).length).toBe(40);
		expect(labelOf({ name: "" })).toBe("file");
	});
});

describe("filesOf and dragHasFiles", () => {
	it("reads files, or the file items where only those are filled", () => {
		const a = file("a.png");
		expect(
			filesOf({ files: [a], items: [] } as unknown as DataTransfer),
		).toEqual([a]);
		const b = file("b.png");
		expect(
			filesOf({
				files: [],
				items: [
					{ kind: "string", getAsFile: () => null },
					{ kind: "file", getAsFile: () => b },
				],
			} as unknown as DataTransfer),
		).toEqual([b]);
		expect(filesOf(null)).toEqual([]);
	});
	it("a drag has files when its types say so", () => {
		expect(dragHasFiles({ types: ["Files"] } as unknown as DataTransfer)).toBe(
			true,
		);
		expect(
			dragHasFiles({ types: ["text/plain"] } as unknown as DataTransfer),
		).toBe(false);
		expect(dragHasFiles(null)).toBe(false);
	});
});

describe("uploadPasteFile", () => {
	let fetchMock: ReturnType<typeof vi.fn>;
	beforeEach(() => {
		fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		setCsrfToken("tok");
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		setCsrfToken(null);
	});
	const input = () => ({
		sessionId: "abcde12345",
		device: "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c",
		file: file("My Shot.png"),
	});
	const json = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status });

	it("posts the file as the body with the CSRF token, naming only the session and the device", async () => {
		fetchMock.mockResolvedValue(
			json(200, { ok: true, path: "/p/x.png", size: 3, name: "My Shot.png" }),
		);
		const request = input();
		await expect(uploadPasteFile(request)).resolves.toMatchObject({
			path: "/p/x.png",
		});
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(
			"/api/terminal/abcde12345/paste?device=3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c&name=My+Shot.png",
		);
		expect(init.method).toBe("POST");
		expect(init.headers).toEqual({
			"content-type": "application/octet-stream",
			"x-neo-csrf": "tok",
		});
		expect(init.body).toBe(request.file);
	});

	it("an error answer carries the server's words and status", async () => {
		fetchMock.mockResolvedValue(
			json(403, { error: "This device only watches the session" }),
		);
		await expect(uploadPasteFile(input())).rejects.toMatchObject({
			name: "PasteError",
			status: 403,
			message: "This device only watches the session",
		});
	});

	it("an answer that is not JSON still says what failed", async () => {
		fetchMock.mockResolvedValue(
			new Response("<html>bad gateway</html>", { status: 502 }),
		);
		await expect(uploadPasteFile(input())).rejects.toMatchObject({
			status: 502,
			message: "The upload failed (502)",
		});
	});

	it("a broken connection is status 0", async () => {
		fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
		const error = await uploadPasteFile(input()).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PasteError);
		expect(error).toMatchObject({
			status: 0,
			message: "The connection broke off",
		});
	});

	it("an answer of another shape is not trusted", async () => {
		fetchMock.mockResolvedValue(json(200, { ok: true }));
		await expect(uploadPasteFile(input())).rejects.toMatchObject({
			message: "The server's answer was not understood",
		});
	});
});
