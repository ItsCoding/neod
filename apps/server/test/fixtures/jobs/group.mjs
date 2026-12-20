// Fixture job for child-runner.test.ts: starts a grandchild in the same process group and waits.
// Usage: group.mjs <file for the grandchild's pid>
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const grandchild = spawn(
	process.execPath,
	["-e", "setTimeout(() => {}, 60000)"],
	{
		stdio: "ignore",
	},
);
writeFileSync(process.argv[2], String(grandchild.pid));
await new Promise((done) => setTimeout(done, 60_000));
