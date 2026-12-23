// One measured step of the run. Its result is a file that is either whole or missing, so a run that stopped half way goes on
// where it was: finished stages are read back, failed and unfinished ones run again.
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

const readResult = (path) => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
		throw error;
	}
};

export async function runStage(name, dir, fn) {
	const results = join(dir, "results");
	const path = join(results, `${name}.json`);
	const stored = readResult(path);
	if (stored && !("failed" in stored)) return stored;
	mkdirSync(results, { recursive: true });
	// A run that is killed now must leave no result, not the one of an earlier try.
	rmSync(path, { force: true });
	let result;
	try {
		result = await fn();
	} catch (error) {
		result = { failed: String(error?.message ?? error) };
	}
	const temporary = `${path}.tmp-${process.pid}`;
	writeFileSync(temporary, `${JSON.stringify(result, null, "\t")}\n`);
	renameSync(temporary, path);
	return result;
}
