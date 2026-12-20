import { describe, expect, test } from "vitest";
import {
	bytesWords,
	cleanRemote,
	durationWords,
	parseRsyncProgress,
	rsyncLogger,
} from "./run-log.js";

describe("words for a log", () => {
	test("durations", () => {
		expect(durationWords(400)).toBe("0.4 s");
		expect(durationWords(12_000)).toBe("12 s");
		expect(durationWords(185_000)).toBe("3 min 5 s");
		expect(durationWords(3_720_000)).toBe("1 h 2 min");
		expect(durationWords(-5)).toBe("0 s");
	});

	test("sizes", () => {
		expect(bytesWords(0)).toBe("0 B");
		expect(bytesWords(1536)).toBe("1.5 KB");
		expect(bytesWords(5 * 1024 ** 3)).toBe("5.0 GB");
	});

	test("text from a server: printable only, cut", () => {
		expect(cleanRemote("a\u001b[31mb\tc")).toBe("a?[31mb?c");
		expect(cleanRemote("x".repeat(600))).toHaveLength(300);
	});
});

describe("rsync's progress line", () => {
	test("is read", () => {
		expect(
			parseRsyncProgress(
				"  1,234,567  45%   12.34MB/s    0:00:12 (xfr#5, to-chk=10/100)",
			),
		).toEqual({ bytes: 1234567, percent: 45, speed: "12.34MB/s" });
		expect(parseRsyncProgress("Number of files: 3")).toBeNull();
		expect(parseRsyncProgress("sent 1,234 bytes  received 5 bytes")).toBeNull();
	});
});

describe("the log of an rsync run", () => {
	function rig() {
		const now = { value: 1_000_000 };
		const logged: string[] = [];
		const percents: number[] = [];
		const logger = rsyncLogger({
			clock: () => now.value,
			log: (line) => logged.push(line),
			progress: (percent) => percents.push(percent),
		});
		return { now, logged, percents, logger };
	}
	const progress = (bytes: string, percent: number) =>
		`  ${bytes}  ${percent}%   10.00MB/s    0:00:12 (xfr#5, to-chk=10/100)`;

	test("progress is logged at most every 5 seconds, as one line", () => {
		const { now, logged, logger } = rig();
		logger.onLine(progress("1,000,000", 10));
		now.value += 1000;
		logger.onLine(progress("2,000,000", 20));
		now.value += 3000;
		logger.onLine(progress("3,000,000", 30));
		expect(logged).toEqual(["copied 976.6 KB (10%), 10.00MB/s"]);
		now.value += 1000;
		logger.onLine(progress("4,000,000", 40));
		expect(logged).toHaveLength(2);
		expect(logged[1]).toBe("copied 3.8 MB (40%), 10.00MB/s");
	});

	test("the bar follows the percent, but not more than once a second", () => {
		const { now, percents, logger } = rig();
		logger.onLine(progress("1", 10));
		now.value += 200;
		logger.onLine(progress("2", 20));
		now.value += 900;
		logger.onLine(progress("3", 30));
		expect(percents).toEqual([10, 30]);
	});

	test("the other lines (the statistics) are logged as they come, cleaned, and kept", () => {
		const { logged, logger } = rig();
		logger.onLine("Number of files: 3 (reg: 2, dir: 1)");
		logger.onLine(
			'rsync: [sender] opendir "/a\u001b" failed: Permission denied (13)',
		);
		expect(logged).toEqual([
			"Number of files: 3 (reg: 2, dir: 1)",
			'rsync: [sender] opendir "/a?" failed: Permission denied (13)',
		]);
		expect(logger.lines()).toEqual(logged);
	});

	test("a flood of complaints is cut: the first thousand lines are logged, the first ones kept for the words of the failure", () => {
		const { logged, logger } = rig();
		for (let i = 0; i < 1500; i++)
			logger.onLine(
				`rsync: [sender] opendir "/d${i}" failed: Permission denied (13)`,
			);
		expect(logged).toHaveLength(1001);
		expect(logged[1000]).toBe("(more lines of rsync are not logged)");
		expect(logger.lines()[0]).toContain("/d0");
	});
});
