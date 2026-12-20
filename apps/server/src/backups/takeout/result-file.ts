import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { TakeoutSurvey, type TakeoutSurveyCounts } from "@neo/shared";
import { MAX_RESULT_BYTES } from "./events.js";

// Files the worker can write into, which neo reads: never through a link, never past a size cap. The worker parses untrusted
// archives, so what it leaves in its folders is data from outside too.

/**
 * The folder of the state directory the worker sees as `/state` (the index, nothing else): what neo itself keeps next to it, the
 * survey with the owner's names, is not there to be replaced by a link or a pipe.
 */
export const indexDir = (stateDir: string) => join(stateDir, "index");
export const indexFile = (stateDir: string) =>
	join(indexDir(stateDir), "index.sqlite");

/**
 * The text of a regular file, not reached through a link, of at most `max` bytes; null when it is none of that. A pipe in its
 * place is not waited for (`O_NONBLOCK`), and what is not a regular file is refused after the open, by its descriptor.
 */
export async function readCapped(
	path: string,
	max = MAX_RESULT_BYTES,
): Promise<string | null> {
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		const info = await handle.stat();
		if (!info.isFile() || info.size > max) return null;
		return await handle.readFile("utf8");
	} catch {
		return null;
	} finally {
		await handle?.close();
	}
}

export const parseJson = (text: string | null): unknown => {
	if (text === null) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
};

const SURVEY_FILE = "survey.json";

/** What the panel's parts table reads: the survey with names. Replaced, never truncated. */
export async function saveSurvey(
	stateDir: string,
	survey: TakeoutSurvey,
): Promise<void> {
	const file = join(stateDir, SURVEY_FILE);
	// a name that is new each time, created exclusively and never through a link, in a folder only neo writes in
	const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
	const handle = await open(
		temp,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		0o600,
	);
	try {
		await handle.writeFile(JSON.stringify(survey));
	} catch (error) {
		await handle.close();
		await rm(temp, { force: true });
		throw error;
	}
	await handle.close();
	await rename(temp, file);
}

export async function readSurvey(
	stateDir: string,
): Promise<TakeoutSurvey | null> {
	const parsed = TakeoutSurvey.safeParse(
		parseJson(await readCapped(join(stateDir, SURVEY_FILE))),
	);
	return parsed.success ? parsed.data : null;
}

/** What the page and an API token may see of a survey: counts, no names. */
export function surveyCounts(survey: TakeoutSurvey): TakeoutSurveyCounts {
	const count = (status: string) =>
		survey.parts.filter((p) => p.status === status).length;
	return {
		at: survey.at,
		parts: survey.parts.filter(
			(p) => p.status !== "not-a-part" && p.status !== "downloading",
		).length,
		newParts: count("new"),
		importedParts: count("imported"),
		damagedParts: count("damaged") + count("incomplete"),
		missingParts: survey.missing.reduce((n, m) => n + m.numbers.length, 0),
		downloading: count("downloading"),
		unpacked: survey.unpacked,
		estimateBytes: survey.estimateBytes,
	};
}
