import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { probeFile, runRm } from "./run.js";
import { fakeDocker } from "./test-support.js";

const REAL = readFileSync(
	join(
		fileURLToPath(new URL(".", import.meta.url)),
		"fixtures",
		"ffprobe-real-output.txt",
	),
	"utf8",
);

const base = (docker: ReturnType<typeof fakeDocker>["docker"]) => ({
	docker,
	image: "jellyfin/jellyfin@sha256:aaaa",
	user: "1000:1000",
	jobId: "job1",
});

describe("probeFile", () => {
	test("parses ffprobe's real multi-line output (json=compact=1 prints one line per section)", async () => {
		// the fixture is what the Mac's ffprobe printed for a generated MKV (a BPS tag on the video stream)
		const lines = REAL.split("\n").filter((l) => l !== "");
		expect(lines.length).toBeGreaterThan(5);
		const fd = fakeDocker(() => ({ lines }));
		const probe = await probeFile(base(fd.docker), "/nas/movies", "Movie.mkv");
		expect(probe.video).toMatchObject({ codec: "h264", width: 320 });
		expect(probe.audio).toHaveLength(1);
		expect(probe.audio[0]).toMatchObject({ codec: "aac" });
	});

	test("ignores ffprobe's log lines that arrive in between (stderr is merged into the same lines)", async () => {
		const lines = REAL.split("\n").filter((l) => l !== "");
		lines.splice(3, 0, "[matroska,webm @ 0x1234] Unknown-sized element");
		lines.unshift("[h264 @ 0x55] some warning");
		const fd = fakeDocker(() => ({ lines }));
		const probe = await probeFile(base(fd.docker), "/nas/movies", "Movie.mkv");
		expect(probe.video?.codec).toBe("h264");
	});

	test("a single-line document still works", async () => {
		const one = JSON.stringify(JSON.parse(REAL));
		const fd = fakeDocker(() => ({ lines: [one] }));
		const probe = await probeFile(base(fd.docker), "/nas/movies", "Movie.mkv");
		expect(probe.video?.codec).toBe("h264");
	});

	test("no JSON at all is an error", async () => {
		const fd = fakeDocker(() => ({ lines: ["hello"] }));
		await expect(
			probeFile(base(fd.docker), "/nas/movies", "Movie.mkv"),
		).rejects.toThrow(/no result/);
	});
});

describe("runRm", () => {
	test("rm -f with a /work path", async () => {
		const fd = fakeDocker();
		await runRm(base(fd.docker), "/nas/movies", ".X - TV.mkv.part");
		expect(fd.calls[0]?.args).toEqual(["-f", "--", "/work/.X - TV.mkv.part"]);
	});
});
