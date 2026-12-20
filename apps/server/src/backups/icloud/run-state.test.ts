import { ICloudActive } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerEvent } from "./events.js";
import { cleanLine, RunTracker, stepCursor, Throttled } from "./run-state.js";

const totals = { checked: 0, downloaded: 0, bytes: 0, skipped: 0, items: 0 };
const progress = (over: Record<string, unknown> = {}): WorkerEvent =>
	({
		event: "progress",
		...totals,
		total: null,
		...over,
	}) as WorkerEvent;
const states = (t: RunTracker) =>
	t.snapshot().steps.map((s) => `${s.id}:${s.state}`);

describe("cleanLine", () => {
	it("strips control characters and the ones that reorder text", () => {
		expect(cleanLine("a\u0000b\u001b[31mc‮d​e\r\nf\tg", [])).toBe(
			"ab[31mcde f g",
		);
	});

	it("cuts a long line", () => {
		const line = cleanLine("x ".repeat(500), []);
		expect(line.length).toBeLessThanOrEqual(200);
		expect(line.endsWith("…")).toBe(true);
	});

	it("hides the secrets whatever their case, also when hidden by control characters", () => {
		const out = cleanLine(
			"signing in me@Example.com with hunter22 and h\u0000unter22",
			["me@example.com", "hunter22"],
		);
		expect(out).not.toMatch(/example|hunter/i);
		expect(out).toContain("<redacted>");
	});

	it("hides addresses, long tokens and anything that looks like a verification code", () => {
		const out = cleanLine(
			"GET https://p01-content.icloud.com/x?token=abc failed, session ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 code 123456",
			[],
		);
		expect(out).not.toMatch(/icloud\.com|ABCDEFGHIJ|123456/);
	});

	it("leaves a short secret-like value alone: under three characters is no secret", () => {
		expect(cleanLine("a b", ["a"])).toBe("a b");
	});

	it("never turns text into markup: it stays text, the page renders it as text", () => {
		expect(cleanLine("<img src=x onerror=alert(1)>", [])).toBe(
			"<img src=x onerror=alert(1)>",
		);
	});

	it("is empty for a line of nothing", () => {
		expect(cleanLine("\u0000\u0007  ", [])).toBe("");
	});
});

describe("RunTracker: signing in", () => {
	const tracker = (mode: "sync" | "test" = "test") => {
		const t = new RunTracker({ secrets: ["me@example.com", "pw-secret"] });
		t.begin(mode);
		return t;
	};

	it("starts with the container", () => {
		expect(states(tracker())).toEqual(["container:running"]);
		expect(tracker().snapshot().steps[0]?.label).toBe(
			"Starting the iCloud container",
		);
	});

	it("goes container, sign-in, code, accepted, then what a test looks at", () => {
		const t = tracker("test");
		t.event({ event: "stage", name: "signin" });
		expect(states(t)).toEqual(["container:done", "signin:running"]);
		t.event({ event: "code", method: "trusted_device", left: 3 });
		expect(states(t)).toEqual([
			"container:done",
			"signin:running",
			"code:running",
		]);
		expect(t.snapshot().steps[2]?.label).toBe(
			"Waiting for your verification code",
		);
		expect(t.snapshot().code).toEqual({
			method: "trusted_device",
			left: 3,
			rejected: false,
			resent: false,
		});
		t.event({ event: "signed-in" });
		expect(states(t)).toEqual(["container:done", "signin:done", "code:done"]);
		expect(t.snapshot().steps[2]?.label).toBe("Verification code accepted");
		expect(t.snapshot().code).toBeNull();
		t.event({ event: "stage", name: "drive" });
		expect(t.snapshot().steps.at(-1)).toEqual({
			id: "drive",
			label: "Listing the Drive folders",
			state: "running",
		});
		expect(t.snapshot().phase).toBe("drive");
		t.event({ event: "done" });
		expect(t.snapshot().steps.every((s) => s.state === "done")).toBe(true);
	});

	it("has no code step when Apple asks for none", () => {
		const t = tracker();
		t.event({ event: "stage", name: "signin" });
		t.event({ event: "signed-in" });
		expect(states(t)).toEqual(["container:done", "signin:done"]);
	});

	it("shows a rejected code and keeps waiting on the same step", () => {
		const t = tracker();
		t.event({ event: "stage", name: "signin" });
		t.event({ event: "code", method: "sms", left: 3 });
		t.event({ event: "code-rejected", resent: true, left: 2 });
		t.event({ event: "code", method: "sms", left: 2 });
		expect(states(t)).toEqual([
			"container:done",
			"signin:running",
			"code:running",
		]);
		expect(t.snapshot().code).toEqual({
			method: "sms",
			left: 2,
			rejected: true,
			resent: true,
		});
		// the form says it; the last messages do not say it a second time
		expect(t.snapshot().lines).toEqual([]);
	});

	it("fails the step it was on: a refused password fails the sign-in", () => {
		const t = tracker();
		t.event({ event: "stage", name: "signin" });
		t.event({ event: "error", code: "invalid_credentials", detail: "x" });
		expect(states(t)).toEqual(["container:done", "signin:failed"]);
		expect(t.snapshot().lines.at(-1)).toMatch(/password/i);
	});

	it("fails the code step and the sign-in when the code runs out", () => {
		const t = tracker();
		t.event({ event: "stage", name: "signin" });
		t.event({ event: "code", method: "sms", left: 1 });
		t.event({ event: "error", code: "mfa_timeout", detail: "" });
		expect(states(t)).toEqual([
			"container:done",
			"signin:failed",
			"code:failed",
		]);
		expect(t.snapshot().code).toBeNull();
	});

	it("fails the container step when the worker says nothing at all", () => {
		const t = tracker();
		t.end("failed");
		expect(states(t)).toEqual(["container:failed"]);
	});

	it("ends a stopped run with no step left running", () => {
		const t = tracker("sync");
		t.event({ event: "stage", name: "signin" });
		t.event({ event: "signed-in" });
		t.event({ event: "stage", name: "library" });
		t.end("failed");
		expect(t.snapshot().steps.some((s) => s.state === "running")).toBe(false);
		expect(t.snapshot().steps.at(-1)?.state).toBe("failed");
	});

	it("ends a good run with every step done", () => {
		const t = tracker("sync");
		t.event({ event: "stage", name: "finish" });
		t.end("ok");
		expect(t.snapshot().steps.every((s) => s.state === "done")).toBe(true);
	});
});

describe("RunTracker: copying", () => {
	const syncing = () => {
		const t = new RunTracker({ secrets: [] });
		t.begin("sync");
		t.event({ event: "archive", initialised: true });
		t.event({ event: "stage", name: "signin" });
		t.event({ event: "signed-in" });
		return t;
	};

	it("names the phases of a copy", () => {
		const t = syncing();
		for (const [name, label] of [
			["drive", "Copying iCloud Drive"],
			["counting", "Counting the photos"],
			["library", "Copying photos"],
			["shared-library", "Copying the Shared Photo Library"],
			["hidden", "Copying hidden photos"],
			["shared-albums", "Copying shared albums"],
			["albums", "Saving the albums"],
			["finish", "Finishing"],
		] as const) {
			t.event({ event: "stage", name });
			expect(t.snapshot().steps.at(-1)).toEqual({
				id: name,
				label,
				state: "running",
			});
			expect(
				t.snapshot().steps.filter((s) => s.state === "running"),
			).toHaveLength(1);
		}
	});

	it("is one step for a stage the worker names again (every shared album)", () => {
		const t = syncing();
		for (let i = 0; i < 40; i += 1)
			t.event({ event: "stage", name: "shared-albums" });
		expect(
			t.snapshot().steps.filter((s) => s.id === "shared-albums"),
		).toHaveLength(1);
		expect(t.snapshot().phase).toBe("shared-albums");
	});

	it("shows a determinate bar only for the photo library, where the total is known", () => {
		const t = syncing();
		t.event({ event: "stage", name: "drive" });
		t.event(progress({ checked: 40, items: 0, total: 8512 }));
		expect(t.snapshot().percent).toBeNull();
		t.event({ event: "stage", name: "library" });
		t.event(progress({ checked: 1300, items: 1240, total: 8512 }));
		expect(t.snapshot().percent).toBeCloseTo(14.57, 1);
		expect(t.words()).toBe("Copying photos: 1,240 of 8,512 photos");
		t.event({ event: "stage", name: "shared-library" });
		t.event(progress({ checked: 9000, items: 8512, total: 8512 }));
		expect(t.snapshot().percent).toBeNull();
	});

	it("never says 100 percent before the run is over", () => {
		const t = syncing();
		t.event({ event: "stage", name: "library" });
		t.event(progress({ items: 10, total: 10 }));
		expect(t.snapshot().percent).toBe(99);
	});

	it("makes no percent up where no total is known, and says the running count", () => {
		const t = syncing();
		t.event({ event: "stage", name: "drive" });
		t.event(
			progress({
				checked: 1234,
				downloaded: 12,
				bytes: 3_400_000_000,
				skipped: 2,
				where: "Documents",
			}),
		);
		expect(t.snapshot().percent).toBeNull();
		expect(t.snapshot().progress?.where).toBe("Documents");
		expect(t.words()).toBe(
			"Copying iCloud Drive: 1,234 files checked, 12 new (3.4 GB), 2 could not be saved",
		);
	});

	it("takes a zero total as unknown", () => {
		const t = syncing();
		t.event({ event: "stage", name: "library" });
		t.event(progress({ items: 0, total: 0 }));
		expect(t.snapshot().percent).toBeNull();
	});

	it("cleans the place the worker says it is at", () => {
		const t = syncing();
		t.event({ event: "stage", name: "drive" });
		t.event(progress({ where: "Docs\u0000‮" }));
		expect(t.snapshot().progress?.where).toBe("Docs");
	});

	it("keeps only the last lines, cleaned, and not the counts or the skipped items", () => {
		const t = new RunTracker({ secrets: ["me@example.com"] });
		t.begin("sync");
		for (let i = 0; i < 30; i += 1)
			t.event({ event: "log", message: `line ${i} for me@example.com` });
		t.event({
			event: "skipped",
			path: "Drive/secret name",
			reason: "internal",
		});
		t.event(progress({ checked: 5 }));
		const lines = t.snapshot().lines;
		expect(lines.length).toBe(8);
		expect(lines.at(-1)).toBe("line 29 for <redacted>");
		expect(lines.join()).not.toMatch(/secret name|checked/);
	});

	it("takes lines of the container that are not events, as data", () => {
		const t = new RunTracker({ secrets: [] });
		t.begin("sync");
		t.line("Traceback (most recent call last):\u001b[1m");
		expect(t.snapshot().lines).toEqual([
			"Traceback (most recent call last):[1m",
		]);
	});

	it("produces a view the browser accepts", () => {
		const t = syncing();
		t.event({ event: "stage", name: "library" });
		t.event(progress({ items: 1, total: 4, where: "2026-03" }));
		const snapshot = t.snapshot();
		expect(
			ICloudActive.safeParse({ jobId: "j", kind: "sync", ...snapshot }).success,
		).toBe(true);
	});
});

describe("RunTracker: Immich after the copy", () => {
	it("keeps what was done and adds its own steps", () => {
		const t = new RunTracker({ secrets: [] });
		t.begin("sync");
		t.event({ event: "stage", name: "finish" });
		t.event({ event: "done" });
		t.begin("immich");
		t.event({ event: "stage", name: "immich" });
		expect(states(t).at(-2)).toBe("immich-container:done");
		expect(t.snapshot().steps.at(-1)).toEqual({
			id: "immich",
			label: "Updating Immich",
			state: "running",
		});
		expect(t.snapshot().steps[0]?.state).toBe("done");
	});

	it("says checking, not updating, for a test", () => {
		const t = new RunTracker({ secrets: [] });
		t.begin("immich-test");
		t.event({ event: "stage", name: "immich" });
		expect(t.snapshot().steps.at(-1)?.label).toBe("Checking Immich");
	});

	it("starts again for another try of the copy", () => {
		const t = new RunTracker({ secrets: [] });
		t.begin("sync");
		t.event({ event: "error", code: "network", detail: "" });
		t.begin("sync");
		expect(states(t)).toEqual(["container:running"]);
	});
});

describe("RunTracker: the heads-up before a scheduled run", () => {
	it("shows 'Starts in 1 minute' while it waits and keeps the step when the container starts", () => {
		const t = new RunTracker({ secrets: [] });
		t.announce();
		expect(states(t)).toEqual(["announce:running"]);
		expect(t.snapshot().steps[0]?.label).toBe("Starts in 1 minute");
		expect(t.words()).toBe("Starts in 1 minute");
		t.announced("told");
		expect(t.snapshot().steps[0]).toMatchObject({
			state: "done",
			label: "Told you one minute ahead",
		});
		t.begin("sync");
		expect(states(t)).toEqual(["announce:done", "container:running"]);
		// a try again after a failure starts the steps over, the heads-up included (it was for the first try)
		t.event({ event: "error", code: "network", detail: "" });
		t.begin("sync");
		expect(states(t)).toEqual(["container:running"]);
	});

	it("says so when nobody could be told", () => {
		const t = new RunTracker({ secrets: [] });
		t.announce();
		t.announced("none");
		expect(t.snapshot().steps[0]).toMatchObject({
			state: "done",
			label: "No notification could be sent",
		});
	});

	it("a Stop during the wait leaves the step failed", () => {
		const t = new RunTracker({ secrets: [] });
		t.announce();
		t.end("failed");
		expect(states(t)).toEqual(["announce:failed"]);
	});

	it("passes the schema of the page", () => {
		const t = new RunTracker({ secrets: [] });
		t.announce();
		expect(ICloudActive.shape.steps.safeParse(t.snapshot().steps).success).toBe(
			true,
		);
	});
});

describe("stepCursor", () => {
	const make = () => {
		const calls: string[] = [];
		const cursor = stepCursor((i, s) => calls.push(`${i}:${s}`));
		return { calls, cursor };
	};

	it("fails the step that was running, once", () => {
		const { calls, cursor } = make();
		cursor.run(0);
		cursor.done(0);
		cursor.run(1);
		cursor.fail();
		cursor.fail();
		expect(calls).toEqual(["0:running", "0:done", "1:running", "1:failed"]);
	});

	it("does not fail a step that is done", () => {
		const { calls, cursor } = make();
		cursor.run(2);
		cursor.done(2);
		cursor.fail();
		expect(calls).toEqual(["2:running", "2:done"]);
	});

	it("moves from one step to the next", () => {
		const { calls, cursor } = make();
		cursor.run(2);
		cursor.next(3);
		expect(calls).toEqual(["2:running", "2:done", "3:running"]);
	});

	it("sets a step back for another try", () => {
		const { calls, cursor } = make();
		cursor.run(3);
		cursor.reset(3);
		cursor.fail();
		expect(calls).toEqual(["3:running", "3:pending"]);
	});
});

describe("Throttled", () => {
	afterEach(() => vi.useRealTimers());

	const make = (every = 1000) => {
		vi.useFakeTimers();
		const publish = vi.fn();
		const throttled = new Throttled(publish, Date.now, every);
		return { publish, throttled };
	};

	it("writes the first change at once and then at most once per interval", () => {
		const { publish, throttled } = make();
		throttled.touch();
		expect(publish).toHaveBeenCalledTimes(1);
		for (let i = 0; i < 500; i += 1) throttled.touch();
		expect(publish).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(999);
		expect(publish).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(2);
		expect(publish).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(10_000);
		expect(publish).toHaveBeenCalledTimes(2);
	});

	it("writes an urgent change at once, also inside the interval", () => {
		const { publish, throttled } = make();
		throttled.touch();
		throttled.touch(true);
		expect(publish).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(5000);
		expect(publish).toHaveBeenCalledTimes(2);
	});

	it("flush writes what is waiting, once, and leaves no timer behind", () => {
		const { publish, throttled } = make();
		throttled.touch();
		throttled.touch();
		throttled.flush();
		expect(publish).toHaveBeenCalledTimes(2);
		throttled.flush();
		expect(publish).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not write after a flush when nothing changed since", () => {
		const { publish, throttled } = make();
		throttled.touch();
		throttled.flush();
		vi.advanceTimersByTime(5000);
		expect(publish).toHaveBeenCalledTimes(1);
	});
});
