// Fixture job for child-runner.test.ts: writes progress twice, then its status. Usage: progress.mjs <root> <id> [pause-ms]
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [root, id, pause = "400"] = process.argv.slice(2);
const dir = join(root, id);
mkdirSync(dir, { recursive: true });

const write = (name, value) => {
	writeFileSync(join(dir, `${name}.tmp`), JSON.stringify(value));
	renameSync(join(dir, `${name}.tmp`), join(dir, name));
};

write("progress", { progress: 50, message: "half way", steps: [] });
await new Promise((done) => setTimeout(done, Number(pause)));
write("progress", { progress: 90, message: "nearly", steps: [] });
await new Promise((done) => setTimeout(done, Number(pause)));
write("status", { state: "succeeded", message: "done", result: null });
