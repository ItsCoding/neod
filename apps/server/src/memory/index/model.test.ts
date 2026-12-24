import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createModel, MODEL } from "./model.js";

const CONTENT: Record<string, string> = {
	"model.onnx": "M".repeat(1000),
	"tokenizer.json": '{"tokens":true}',
	"tokenizer_config.json": "{}",
};
const FILES = Object.entries(CONTENT).map(([name, content]) => ({
	name,
	bytes: content.length,
	sha256: createHash("sha256").update(content).digest("hex"),
}));
const TOTAL = FILES.reduce((sum, file) => sum + file.bytes, 0);

interface Request {
	url: string;
	range?: string;
}

type Answer = (request: Request, name: string) => Response | undefined;

/** A stand-in for the model's host: the content of the file asked for, with `Range` as a server does it. */
function host(answer?: Answer) {
	const requests: Request[] = [];
	const fetcher = async (input: URL | string, init?: RequestInit) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		const request: Request = {
			url,
			range: headers.get("range") ?? undefined,
		};
		requests.push(request);
		const name = new URL(url).pathname.split("/").pop() as string;
		const own = answer?.(request, name);
		if (own) return own;
		const content = CONTENT[name] as string;
		const from = Number(/bytes=(\d+)-/.exec(request.range ?? "")?.[1] ?? 0);
		if (!from) return new Response(content);
		return new Response(content.slice(from), {
			status: 206,
			headers: {
				"content-range": `bytes ${from}-${content.length - 1}/${content.length}`,
			},
		});
	};
	return { requests, fetch: fetcher as typeof fetch };
}

/** A body that gives `text` and then breaks off. */
const cutOff = (text: string) => {
	let given = false;
	return new Response(
		new ReadableStream({
			pull(controller) {
				if (given) return controller.error(new Error("connection lost"));
				given = true;
				controller.enqueue(new TextEncoder().encode(text));
			},
		}),
	);
};

const redirect = (location: string) =>
	new Response(null, { status: 302, headers: { location } });

let dir: string;
const logged: string[] = [];
const models: { stop(): void }[] = [];

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-model-"));
	logged.length = 0;
});
afterEach(async () => {
	for (const model of models.splice(0)) model.stop();
	await rm(dir, { recursive: true, force: true });
});

function make(
	server: ReturnType<typeof host>,
	more: Partial<Parameters<typeof createModel>[0]> = {},
) {
	const model = createModel({
		dir,
		fetch: server.fetch,
		clock: () => 1000,
		free: async () => 100 * 1024 ** 3,
		log: (message, detail) =>
			logged.push(`${message} ${JSON.stringify(detail)}`),
		retryMs: [],
		files: FILES,
		...more,
	});
	models.push(model);
	return model;
}

const content = (folder: string, name: string) =>
	readFile(join(folder, name), "utf8");

async function complete(folder: string) {
	for (const [name, text] of Object.entries(CONTENT))
		expect(await content(folder, name)).toBe(text);
}

describe("MODEL", () => {
	it("is pinned: a revision, and every file with its size and checksum", () => {
		expect(MODEL.revision).toMatch(/^[0-9a-f]{40}$/);
		expect(MODEL.files.map((f) => f.name)).toEqual(Object.keys(CONTENT));
		for (const file of MODEL.files)
			expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
		const total = MODEL.files.reduce((sum, file) => sum + file.bytes, 0);
		expect(Math.round(total / 1_000_000)).toBe(437);
	});
});

describe("createModel", () => {
	it("downloads all three from the pinned revision and is ready", async () => {
		const server = host();
		const model = make(server);
		expect(model.folder).toBe(join(dir, "granite-107m-d6cffd33"));
		expect(model.state()).toEqual({
			state: "missing",
			doneBytes: 0,
			totalBytes: TOTAL,
		});
		await model.ensure();
		expect(model.state()).toEqual({
			state: "ready",
			doneBytes: TOTAL,
			totalBytes: TOTAL,
		});
		await complete(model.folder);
		expect(server.requests.map((r) => r.url)).toEqual(
			FILES.map(
				(f) =>
					`https://huggingface.co/ibm-granite/granite-embedding-107m-multilingual/resolve/${MODEL.revision}/${f.name}`,
			),
		);
		const verified = JSON.parse(await content(model.folder, "verified.json"));
		expect(verified.files).toEqual(
			FILES.map((f) => ({
				name: f.name,
				size: f.bytes,
				mtime: expect.any(Number),
				sha256: f.sha256,
			})),
		);
		const notice = await content(model.folder, "NOTICE");
		for (const part of [MODEL.revision, "Apache-2.0", "huggingface.co/ibm-"])
			expect(notice).toContain(part);
		expect((await stat(model.folder)).mode & 0o777).toBe(0o700);
		for (const name of await readdir(model.folder))
			expect((await stat(join(model.folder, name))).mode & 0o777, name).toBe(
				0o600,
			);
	});

	it("goes on where it was cut", async () => {
		let first = true;
		const server = host(() => {
			if (!first) return undefined;
			first = false;
			return cutOff(CONTENT["model.onnx"]?.slice(0, 400) as string);
		});
		const model = make(server);
		await model.ensure();
		expect(model.state()).toMatchObject({
			state: "failed",
			reason: "network",
			doneBytes: 400,
		});
		await model.ensure();
		expect(server.requests[1]?.range).toBe("bytes=400-");
		expect(model.state().state).toBe("ready");
		await complete(model.folder);
	});

	it("starts over when the server ignores Range", async () => {
		const server = host((_, name) => new Response(CONTENT[name]));
		const model = make(server);
		await mkdir(model.folder, { recursive: true });
		await writeFile(join(model.folder, "model.onnx.part"), "x".repeat(400));
		await model.ensure();
		expect(server.requests[0]?.range).toBe("bytes=400-");
		expect(model.state().state).toBe("ready");
		await complete(model.folder);
	});

	it("never renames a file with a wrong checksum", async () => {
		const server = host(() => new Response("W".repeat(1000)));
		const model = make(server);
		await model.ensure();
		expect(model.state()).toMatchObject({
			state: "failed",
			reason: "checksum",
			doneBytes: 0,
		});
		expect(await readdir(model.folder)).toEqual([]);
	});

	it("gives up a file that grows past its size", async () => {
		const server = host(() => new Response("W".repeat(5000)));
		const model = make(server);
		await model.ensure();
		expect(model.state().reason).toBe("checksum");
		expect(await readdir(model.folder)).toEqual([]);
	});

	it("follows a redirect to the model's own hosts", async () => {
		const server = host((request, name) =>
			request.url.startsWith("https://huggingface.co/")
				? redirect(`https://cdn-lfs.hf.co/files/${name}?sig=abc`)
				: undefined,
		);
		const model = make(server);
		await model.ensure();
		expect(model.state().state).toBe("ready");
	});

	it("refuses a redirect elsewhere", async () => {
		for (const location of [
			"https://files.example.com/model.onnx",
			"https://hf.co.example.com/model.onnx",
			"https://evilhf.co/model.onnx",
			"http://cdn-lfs.hf.co/model.onnx",
			"https://user@cdn-lfs.hf.co/model.onnx",
			"https://cdn-lfs.hf.co:8443/model.onnx",
		]) {
			const server = host(() => redirect(location));
			const model = make(server);
			await model.ensure();
			expect(model.state(), location).toMatchObject({
				state: "failed",
				reason: "network",
			});
			expect(server.requests, location).toHaveLength(1);
		}
	});

	it("does not start on a full disk", async () => {
		const server = host();
		const model = make(server, {
			free: async () => 2 * 1024 ** 3 + TOTAL - 1,
		});
		await model.ensure();
		expect(model.state()).toMatchObject({
			state: "failed",
			reason: "disk-full",
		});
		expect(server.requests).toEqual([]);
	});

	it("uses files put there by hand without a request", async () => {
		const server = host();
		const model = make(server, { free: async () => 0 });
		await mkdir(model.folder, { recursive: true });
		for (const [name, text] of Object.entries(CONTENT))
			await writeFile(join(model.folder, name), text);
		await model.ensure();
		expect(model.state().state).toBe("ready");
		expect(server.requests).toEqual([]);
		expect(await content(model.folder, "verified.json")).toContain(
			FILES[0]?.sha256,
		);
	});

	it("checks a changed file again", async () => {
		const server = host();
		const model = make(server);
		await model.ensure();
		await model.ensure();
		expect(server.requests).toHaveLength(3);
		const changed = join(model.folder, "model.onnx");
		await writeFile(changed, "W".repeat(1000));
		await utimes(changed, new Date(5000), new Date(5000));
		await model.ensure();
		expect(server.requests).toHaveLength(4);
		expect(model.state().state).toBe("ready");
		await complete(model.folder);
	});

	it("takes the mark of checked files away when one no longer holds", async () => {
		const model = make(host());
		await model.ensure();
		await writeFile(join(model.folder, "model.onnx"), "short");
		const offline = make(host(() => new Response(null, { status: 503 })));
		await offline.ensure();
		expect(offline.state().reason).toBe("network");
		expect(await readdir(offline.folder)).not.toContain("verified.json");
	});

	it("tries again by itself", async () => {
		let failures = 2;
		const server = host(() =>
			failures-- > 0 ? new Response(null, { status: 500 }) : undefined,
		);
		const model = make(server, { retryMs: [1] });
		await model.ensure();
		expect(model.state().state).toBe("failed");
		await expect.poll(() => model.state().state).toBe("ready");
	});

	it("stops trying after three wrong checksums", async () => {
		const server = host(() => new Response("W".repeat(1000)));
		const model = make(server, { retryMs: [1] });
		await model.ensure();
		await expect.poll(() => server.requests.length).toBe(3);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(server.requests).toHaveLength(3);
	});

	it("gives up a download that stands still", async () => {
		const server = host(
			() =>
				new Response(new ReadableStream({ pull: () => new Promise(() => {}) })),
		);
		const model = make(server, { stallMs: 20 });
		await model.ensure();
		expect(model.state()).toMatchObject({
			state: "failed",
			reason: "network",
		});
	});

	it("ends a download on stop and does nothing after it", async () => {
		const server = host(
			() =>
				new Response(new ReadableStream({ pull: () => new Promise(() => {}) })),
		);
		const model = make(server, { retryMs: [1] });
		const running = model.ensure();
		await expect.poll(() => server.requests.length).toBe(1);
		model.stop();
		await running;
		await model.ensure();
		expect(server.requests).toHaveLength(1);
		expect(model.state().state).toBe("missing");
		expect(logged).toEqual([]);
	});

	it("starts no request when stopped while it looked for room", async () => {
		const server = host();
		const model = make(server, {
			free: async () => {
				model.stop();
				return 100 * 1024 ** 3;
			},
		});
		await model.ensure();
		expect(server.requests).toEqual([]);
		expect(model.state().state).toBe("missing");
	});

	it("logs no address, no query and no body", async () => {
		const server = host((request) =>
			request.url.startsWith("https://huggingface.co/")
				? redirect("https://cdn-lfs.hf.co/x/model.onnx?signature=s3cretsig")
				: new Response("body-that-stays-out", { status: 403 }),
		);
		const model = make(server);
		await model.ensure();
		const throwing = make({
			requests: [],
			fetch: async (input) => {
				throw new Error(`fetch failed for ${input}?signature=s3cretsig`);
			},
		});
		await throwing.ensure();
		expect(logged.length).toBe(2);
		for (const line of logged)
			expect(line).not.toMatch(/https?:|s3cretsig|hf\.co|body-that/);
	});
});
