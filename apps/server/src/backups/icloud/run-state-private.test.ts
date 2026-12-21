import { ICloudActive } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { cleanLine, containerLog, RunTracker } from "./run-state.js";

const SECRETS = ["me@example.com", "hunter22-secret"];
// What a cut or a scan of megabytes may take. These cases run in 40-100 ms on an idle host and a quadratic cut of 4 MB takes
// seconds, so a budget of 3 s still catches it and no longer trips on a loaded CI runner.
const MEGABYTE_BUDGET_MS = 3000;

/** The best of three runs, in ms: one slow run of a loaded runner does not count. */
const bestOf3 = (run: () => void): number => {
	let best = Number.POSITIVE_INFINITY;
	for (let i = 0; i < 3; i += 1) {
		const started = performance.now();
		run();
		best = Math.min(best, performance.now() - started);
	}
	return best;
};

/**
 * Proves that cleanLine cuts a long line before the patterns see it. Without that cut the patterns scan every megabyte too (about
 * 200 ms for 8 MB, 1 s for 4 MB of one token, against 0-4 ms with it), which a fixed budget that survives a loaded runner cannot
 * tell apart. So the check is relative: the best of 3 runs of cleanLine must stay below 3x the best of 3 runs of the whitespace
 * and control clean-up that cleanLine already runs over the whole line (with the cut it takes about 2x that, without it 15-75x),
 * both measured here the same way on the same text. A loaded runner slows both alike. MEGABYTE_BUDGET_MS stays the outer limit.
 */
const expectCutBeforePatterns = (
	lines: readonly string[],
	secrets: readonly string[],
	max: number,
): void => {
	const clean = () => {
		for (const line of lines) cleanLine(line, secrets, max);
	};
	const whitespace = () => {
		for (const line of lines)
			line
				.replace(/[\t\r\n]+/g, " ")
				.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
				.replace(/[^\S ]+/g, " ")
				.replace(/ {2,}/g, " ");
	};
	clean(); // warm up
	whitespace();
	const baseline = bestOf3(whitespace);
	const took = bestOf3(clean);
	expect(took).toBeLessThan(MEGABYTE_BUDGET_MS);
	// at least 1 ms of baseline, so a timer that rounds a fast run down cannot make the limit zero
	expect(took).toBeLessThan(3 * Math.max(baseline, 1));
};

describe("cleanLine hides what identifies the owner", () => {
	it.each([
		[
			"the Apple ID in another case",
			"warning for ME@EXAMPLE.COM: slow",
			/example/i,
		],
		[
			"another e-mail address",
			"cc other.person+tag@mail.example.org sent",
			/other\.person|mail\.example/,
		],
		[
			"a URL with a dsid",
			"GET https://p55-setup.icloud.com/setup/ws/1/login?dsid=1234567890&x=1 failed",
			/dsid|1234567890|icloud\.com/,
		],
		["an IPv4 address", "connect to 17.253.144.10 timed out", /17\.253/],
		["an IPv6 address", "connect to 2620:149:af0:1::10 timed out", /2620:149/],
		["scnt", "headers scnt=AAAA1234 and more", /AAAA1234/],
		[
			"an Apple cookie value",
			'cookie X-APPLE-WEBAUTH-USER="v=1:s=0:d=1234" kept',
			/WEBAUTH-USER="v=1|d=1234/,
		],
		["a code with a space", "the code 123 456 was refused", /123 456/],
		["a code without", "the code 123456 was refused", /123456/],
		["the password", "login with hunter22-secret failed", /hunter22/],
	])("%s", (_name, text, leak) => {
		const out = cleanLine(text, SECRETS, 300);
		expect(out).not.toMatch(leak);
		expect(out.length).toBeGreaterThan(0);
	});

	it("leaves a month and an ordinary count alone", () => {
		expect(cleanLine("2026-03", SECRETS)).toBe("2026-03");
		expect(cleanLine("12 files, 3 new", SECRETS)).toBe("12 files, 3 new");
	});

	it("cuts a multi-megabyte line before the patterns see it", () => {
		const text = `${"a b ".repeat(2_000_000)}me@example.com`;
		expect(cleanLine(text, SECRETS, 300).length).toBeLessThanOrEqual(300);
		expectCutBeforePatterns([text], SECRETS, 300);
	});

	it("never lets a secret through whatever its place in a long line", () => {
		const out = cleanLine(`${"x ".repeat(300)}me@example.com`, SECRETS, 5000);
		expect(out).not.toContain("example");
	});
});

describe("RunTracker keeps the run's secrets out of everything it holds", () => {
	const make = () => {
		const t = new RunTracker({ secrets: SECRETS });
		t.begin("sync");
		return t;
	};

	it("an unknown stage name", () => {
		const t = make();
		t.event({ event: "stage", name: "ME@example.com" });
		expect(JSON.stringify(t.snapshot())).not.toMatch(/example/i);
		expect(t.label("ME@example.com")).not.toMatch(/example/i);
	});

	it("a text a job wants to log", () => {
		expect(make().clean("Traceback for ME@EXAMPLE.COM", 300)).not.toMatch(
			/example/i,
		);
	});

	it("never has more steps than the page accepts, whatever the worker names", () => {
		const t = make();
		for (let i = 0; i < 60; i += 1)
			t.event({ event: "stage", name: `odd-stage-${i}` });
		const snapshot = t.snapshot();
		expect(snapshot.steps.length).toBeLessThanOrEqual(30);
		expect(snapshot.steps.at(-1)?.id).toBe("odd-stage-59");
		expect(
			ICloudActive.safeParse({ jobId: "j", kind: "sync", ...snapshot }).success,
		).toBe(true);
	});

	it("says it waits to try again, with the time, and the steps of the failed try stay failed", () => {
		const t = make();
		t.event({ event: "stage", name: "signin" });
		t.event({ event: "error", code: "network", detail: "" });
		t.end("failed");
		t.waiting(Date.UTC(2026, 11, 17, 14, 35));
		const steps = t.snapshot().steps;
		expect(steps.at(-1)).toEqual({
			id: "retry",
			label: "Waiting to try again",
			state: "running",
		});
		expect(steps[1]?.state).toBe("failed");
		expect(t.words()).toBe("Waiting to try again");
		// the Jobs view gets the time too, in the host's zone; an unknown zone gives no time
		expect(t.words("UTC")).toBe("Waiting to try again at 14:35");
		expect(t.words("Europe/Berlin")).toBe("Waiting to try again at 15:35");
		expect(t.words("Not/A_Zone")).toBe("Waiting to try again");
		expect(t.snapshot().retryAt).toBe(Date.UTC(2026, 11, 17, 14, 35));
		t.begin("sync");
		expect(t.snapshot().steps.map((s) => s.id)).toEqual(["container"]);
		expect(t.snapshot().retryAt).toBeNull();
	});
});

describe("cleanLine at the cut", () => {
	const SECRET = "hunter22-secret";
	const ID = "me@example.com";

	it.each([4000, 4086, 4090, 4094, 4096, 4100, 16370, 16380, 16384, 20000])(
		"never shows a part of a secret that sits at character %i",
		(at) => {
			for (const secret of [SECRET, ID]) {
				for (const filler of [" ", "x "]) {
					const text = filler
						.repeat(Math.ceil(at / filler.length))
						.slice(0, at);
					const out = cleanLine(`${text}${secret}`, [SECRET, ID], 100_000);
					expect(out).not.toMatch(/hunter|me@|example|secret/i);
				}
			}
		},
	);

	it("a long string of cookie-like text before the Apple ID does not reveal its tail", () => {
		const text = `${"a=1; ".repeat(1000)}${ID}`;
		expect(cleanLine(text, [SECRET, ID], 100_000)).not.toMatch(/example|me@/);
	});

	it("drops a partial word at the cut: no half e-mail address and no half token", () => {
		const filler = "a ".repeat(8190);
		expect(cleanLine(`${filler}bob@example.org`, [], 100_000)).not.toMatch(
			/bob/,
		);
		expect(cleanLine(`${filler}${"A".repeat(40)}`, [], 100_000)).not.toMatch(
			/AAAA/,
		);
		expect(
			cleanLine(
				`${filler}https://host.example/${"p/".repeat(50)}`,
				[],
				100_000,
			),
		).not.toMatch(/host|p\/p/);
	});

	it("stays fast on 4 MB", () => {
		expectCutBeforePatterns(
			["a b ".repeat(1_000_000), "A".repeat(4_000_000)],
			[SECRET, ID],
			300,
		);
	});

	it.each([
		[
			"22 KB of JSON and then text",
			`Response ${'{"id":"a1","n":2,"ok":true},'.repeat(450)}${" z".repeat(4500)}`,
		],
		["an 8 KB accented run", `${"é".repeat(8192)}${" z".repeat(5000)}`],
		["16 K of '#'", `${"#".repeat(16_000)}${" z".repeat(1000)}`],
		["4 MB", `${"#".repeat(10_000)}${" z".repeat(2_000_000)}`],
	])("cuts %s in linear time", (_name, text) => {
		cleanLine("warm up", [SECRET, ID]);
		let best = Number.POSITIVE_INFINITY;
		for (let i = 0; i < 3; i += 1) {
			const started = performance.now();
			cleanLine(text, [SECRET, ID]);
			best = Math.min(best, performance.now() - started);
		}
		// generous for loaded CI runners; a quadratic cut of 4 MB takes seconds
		expect(best).toBeLessThan(
			text.length > 1_000_000 ? MEGABYTE_BUDGET_MS : 250,
		);
	});

	it("keeps the head of a long line without spaces (an Apple JSON error), marked as cut", () => {
		const json = `{"error":"ACCESS_DENIED","detail":"${"a,".repeat(9000)}"}`;
		const out = cleanLine(json, [SECRET, ID], 300);
		expect(out.startsWith('{"error":"ACCESS_DENIED"')).toBe(true);
		expect(out.endsWith("…")).toBe(true);
		const whole = cleanLine(json, [SECRET, ID], 100_000);
		expect(whole.length).toBeGreaterThan(16_000);
		expect(whole.endsWith("…")).toBe(true);
	});

	it("drops a partial address at the cut of a line without spaces too", () => {
		const filler = "x,".repeat(8190);
		expect(cleanLine(`${filler}bob@example.org`, [], 100_000)).not.toMatch(
			/bob/,
		);
		expect(cleanLine(`${filler}"17.253.144.100"`, [], 100_000)).not.toMatch(
			/17\.25/,
		);
	});
});

describe("cleanLine hides every secret whole", () => {
	it("a password that holds the Apple ID is hidden whole, whatever the order", () => {
		for (const secrets of [
			["me@example.com", "me@example.com2026"],
			["me@example.com2026", "me@example.com"],
		])
			expect(cleanLine("login me@example.com2026 failed", secrets)).toBe(
				"login <redacted> failed",
			);
	});

	it("two secrets that overlap leave nothing of either", () => {
		expect(cleanLine("x abcdefxyz y", ["abcdef", "defxyz"])).toBe(
			"x <redacted> y",
		);
	});

	it("a secret that overlaps itself", () => {
		expect(cleanLine("x ababab y", ["abab"])).toBe("x <redacted> y");
	});

	it.each([
		["passσ1", "login PASSΣ1 failed"],
		["PASSΣ1", "login passς1 failed"],
		["passς1", "login PASSΣ1 failed"],
		["grüße-42", "login GRÜẞE-42 failed"],
		["İstanbul-9", "login İSTANBUL-9 failed"],
	])("the secret %s in another case", (secret, text) => {
		const out = cleanLine(text, [secret]);
		expect(out).toMatch(/^login <redacted>/);
		expect(out).not.toMatch(/PASS|pass|STANBUL|GRÜ/);
	});

	it.each([
		["the secret repeated", "PASSΣ1".repeat(700_000)],
		["the secret between words", "x PASSΣ1 ".repeat(450_000)],
		["İ", "İ".repeat(4_000_000)],
	])(
		"stays linear on 4 MB of a secret with letters of other alphabets: %s",
		(_name, text) => {
			const started = performance.now();
			const out = cleanLine(text, ["passσ1", "me@example.com"], 300);
			expect(performance.now() - started).toBeLessThan(MEGABYTE_BUDGET_MS);
			expect(out).not.toMatch(/PASS/);
		},
	);

	it("stays linear on 4 MB of an ASCII secret, also one that overlaps itself", () => {
		for (const [text, secret] of [
			["Hunter22-Secret".repeat(270_000), "hunter22-secret"],
			["a".repeat(4_000_000), "aaaaaa"],
		] as const) {
			const started = performance.now();
			const out = cleanLine(text, [secret], 300);
			expect(performance.now() - started).toBeLessThan(MEGABYTE_BUDGET_MS);
			expect(out).toBe("<redacted>");
		}
	});
});

describe("cleanLine hides the right things", () => {
	it.each([
		['{"dsid": "12345678901", "x": 1}', /12345678901/],
		["{'dsid': '12345678901'}", /12345678901/],
		["dsid 12345678901 expired", /12345678901/],
		["dsid=12345678901", /12345678901/],
		["from 10.0.12.7 port 22", /10\.0\.12\.7/],
		["from 2620:149:af0:1::10 up", /2620/],
		["from ::1 up", /::1\b/],
		["mail bob@2x.io now", /bob|2x\.io/],
		["mail bob@3x.com now", /bob|3x\.com/],
		["mail bob@2x.png.example now", /bob|example/],
	])("%s", (text, leak) => {
		expect(cleanLine(text, [])).not.toMatch(leak);
	});

	it.each([
		"icon@2x.png is saved",
		"photo@3x.jpg is saved",
		"Icon@2X.PNG is saved",
		"banner@2x.webp and logo@1x.svg are saved",
		"version 1.0.0.1 is installed",
		"pyicloud v2026.12.3.1 loaded",
		"1 234 567 bytes",
		"12 345 678 bytes",
		"mac 10:20:30:40 seen",
		"a 999.1.1.1 value",
		"1.2.3.4.5 is a path",
		"2026-03",
		"error 404 for 12 items",
	])("leaves %s alone", (text) => {
		expect(cleanLine(text, [])).toBe(text);
	});
});

describe("containerLog keeps the job log in order", () => {
	const make = () => {
		const log: string[] = [];
		return { log, c: containerLog((line) => log.push(line)) };
	};

	it("writes the first 250 lines at once and nothing else while it is short", () => {
		const { log, c } = make();
		for (let i = 0; i < 250; i += 1) c.say(`n${i}`);
		expect(log.length).toBe(250);
		c.entry("Counting the photos");
		c.end();
		expect(log.at(-1)).toBe("Counting the photos");
		expect(log.length).toBe(251);
	});

	it("writes the kept lines before an entry, says how many were left out, in the right number", () => {
		const { log, c } = make();
		for (let i = 0; i < 300; i += 1) c.say(`n${i}`);
		c.entry("Counting the photos");
		for (let i = 0; i < 51; i += 1) c.say(`m${i}`);
		c.entry("The worker failed", true);
		c.end();
		expect(log.slice(248, 252)).toEqual(["n248", "n249", "n250", "n251"]);
		expect(log[300]).toBe("Counting the photos");
		expect(log[301]).toBe("(1 line left out)");
		expect(log.slice(302, 352)).toEqual(
			Array.from({ length: 50 }, (_, i) => `m${i + 1}`),
		);
		expect(log.at(-1)).toBe("The worker failed");
	});

	it("says 'lines' for more than one and writes the last ones when the container is over", () => {
		const { log, c } = make();
		for (let i = 0; i < 400; i += 1) c.say(`n${i}`);
		c.end();
		expect(log[250]).toBe("(100 lines left out)");
		expect(log.at(-1)).toBe("n399");
		expect(log.length).toBe(301);
	});

	it("keeps its cap when a line and an entry take turns for ever, and stays in order", () => {
		const { log, c } = make();
		for (let i = 0; i < 2000; i += 1) {
			c.say(`n${i}`);
			c.entry(`e${i}`);
		}
		for (let i = 0; i < 60; i += 1) c.say(`t${i}`);
		c.end();
		const lines = log.filter((l) => /^[nt]\d/.test(l));
		expect(lines.length).toBeLessThanOrEqual(250 + 250 + 50);
		expect(log.filter((l) => /^e\d/.test(l)).length).toBe(2000);
		// every line still comes before the entry that followed it
		const at = (s: string) => log.indexOf(s);
		for (const n of lines.filter((l) => l.startsWith("n")))
			expect(at(n)).toBeLessThan(at(`e${n.slice(1)}`));
		expect(log.at(-1)).toBe("t59");
		// once the budget is used up the lines in between are only counted, in one note before the last lines
		expect(log.filter((l) => l.includes("left out"))).toEqual([
			"(1510 lines left out)",
		]);
	});
});

describe("cleanLine counts what the page counts", () => {
	it("a limit in UTF-16 units: more than 100 emoji still fit the page's 100", () => {
		const out = cleanLine("😀".repeat(150), [], 100);
		expect(out.length).toBeLessThanOrEqual(100);
		expect(out.endsWith("…")).toBe(true);
		expect(out).not.toMatch(/[\ud800-\udbff]…$/);
	});

	it("a step id of 40 astral characters still makes a state the page accepts", () => {
		const t = new RunTracker({ secrets: [] });
		t.begin("sync");
		t.event({ event: "stage", name: "😀".repeat(40) });
		t.event({
			event: "progress",
			checked: 1,
			downloaded: 0,
			bytes: 0,
			skipped: 0,
			items: 0,
			total: null,
			where: "😀".repeat(150),
		});
		const snapshot = t.snapshot();
		expect(
			ICloudActive.safeParse({ jobId: "j", kind: "sync", ...snapshot }).success,
		).toBe(true);
	});
});
