import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { finishAfterOpen } from "./finish.js";
import { type OpenerDeps, startOpener } from "./opener.js";

const SECRET = "correct horse battery staple";

const deps = (dir: string): OpenerDeps => ({
	device: "/dev/disk/by-partuuid/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
	mapper: "neo-root",
	cryptsetup: async (_args, stdin) => (stdin === SECRET ? 0 : 2),
	appendAttempt: async () => {},
	now: () => Date.now(),
	isReencrypting: async () => false,
	writeResumeKey: async () => {},
	global: { max: 20, windowMs: 900_000 },
	socketPath: join(dir, "open.sock"),
});

describe("finishAfterOpen", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "neo-finish-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("the page process is stopped only after it has the opened answer, and not at once", async () => {
		const started = startOpener(deps(dir));
		const pair = join(dir, "pair.sock");
		let serverSide: Socket | undefined;
		const helper = createServer((sock) => {
			serverSide = sock;
			started.attach(sock);
		});
		await new Promise<void>((r) => helper.listen(pair, r));
		const page = connect(pair);
		page.setEncoding("utf8");
		const events: { what: string; at: number }[] = [];
		const mark = (what: string) => events.push({ what, at: Date.now() });
		page.on("data", (d: string) => {
			if (d.includes('"opened"')) mark("page got the answer");
		});
		await new Promise((r) => page.once("connect", r));

		// pages.close stands for SIGTERM to the page process: it cannot read anything afterwards.
		const finished = finishAfterOpen({
			started,
			pages: {
				close: () => {
					mark("pages stopped");
					page.destroy();
				},
			},
			stopConsole: () => mark("console stopped"),
			graceMs: 80,
		});
		page.write(
			`${JSON.stringify({ op: "open", secret: SECRET, source: "192.168.1.20", id: 1 })}\n`,
		);
		await finished;

		expect(events.map((e) => e.what)).toEqual([
			"page got the answer",
			"pages stopped",
			"console stopped",
		]);
		const [got, stopped] = events as [
			(typeof events)[number],
			(typeof events)[number],
		];
		// the grace is for the page to put the answer on the wire to the browser
		expect(stopped.at - got.at).toBeGreaterThanOrEqual(60);

		serverSide?.destroy();
		helper.close();
	});

	test("an unlock from the console or ssh does not wait for a page process", async () => {
		const started = startOpener(deps(dir));
		await new Promise((r) => started.server.once("listening", r));
		await new Promise((r) => setTimeout(r, 50));
		const c = connect(join(dir, "open.sock"));
		c.setEncoding("utf8");
		await new Promise((r) => c.once("connect", r));
		c.write(
			`${JSON.stringify({ op: "open", secret: SECRET, source: "console" })}\n`,
		);
		const t0 = Date.now();
		await finishAfterOpen({
			started,
			pages: { close: () => {} },
			// the console prompt ends its connection when it is told to stop; the server's close waits for it
			stopConsole: () => c.destroy(),
			graceMs: 2000,
		});
		expect(Date.now() - t0).toBeLessThan(1000);
	});
});
