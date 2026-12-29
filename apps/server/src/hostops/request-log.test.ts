import fastify from "fastify";
import { describe, expect, test } from "vitest";
import { quietHostLogReads, readsHostLog } from "./request-log.js";

describe("requests for the system's log", () => {
	test.each([
		["GET", "/trpc/ops.journal.read?batch=1&input=x", true],
		["GET", "/trpc/ops.journal.read,ops.journal.boots?batch=1", true],
		["GET", "/trpc/ops.journal.boots", true],
		["POST", "/trpc/ops.journal.read", false],
		["GET", "/trpc/ops.journal.read,settings.get?batch=1", false],
		["GET", "/trpc/settings.get,ops.journal.read?batch=1", false],
		["GET", "/trpc/settings.get?x=/trpc/ops.journal.read", false],
		["GET", "/trpc/ops.journal.read/../settings.get", false],
		["GET", "/x/trpc/ops.journal.read", false],
	])("%s %s: %s", (method, url, quiet) => {
		expect(readsHostLog({ method, url })).toBe(quiet);
	});

	test("write no line, every other request does", async () => {
		const lines: string[] = [];
		const app = fastify({
			logger: { stream: { write: (line: string) => void lines.push(line) } },
			logController: quietHostLogReads(),
		});
		app.get("/trpc/:names", async () => "ok");
		await app.inject("/trpc/ops.journal.read?input=x");
		expect(lines).toEqual([]);
		await app.inject("/trpc/settings.get");
		expect(lines).toHaveLength(2);
		await app.close();
	});
});
