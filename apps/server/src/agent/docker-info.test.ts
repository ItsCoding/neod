import { describe, expect, test } from "vitest";
import { readDockerVersions } from "./docker-info.js";

const answers =
	(version: string | Error, compose: string | Error) =>
	async (args: string[]): Promise<string> => {
		const answer = args[0] === "compose" ? compose : version;
		if (answer instanceof Error) throw answer;
		return answer;
	};

describe("the Docker versions of a box", () => {
	test("asks the daemon for its version and the plugin for Compose's", async () => {
		const asked: string[][] = [];
		const got = await readDockerVersions(async (args) => {
			asked.push(args);
			return args[0] === "compose" ? "v2.40.0\n" : "28.5.1\n";
		});
		expect(got).toEqual({ version: "28.5.1", compose: "2.40.0" });
		expect(asked.sort()).toEqual([
			["compose", "version", "--short"],
			["version", "--format", "{{.Server.Version}}"],
		]);
	});

	test.each([
		["no daemon", new Error("permission denied"), "2.40.0"],
		["no Compose", "28.5.1", new Error("unknown command")],
		["an empty answer", "\n", "2.40.0"],
		["something that is no version", "Cannot connect", "2.40.0"],
		["a version that is too long", `1${"0".repeat(80)}`, "2.40.0"],
	])("is null with %s", async (_name, version, compose) => {
		expect(await readDockerVersions(answers(version, compose))).toBeNull();
	});
});
