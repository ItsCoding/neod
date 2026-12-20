import { NeoSelfStagingId } from "@neo/shared";
import { swapIn } from "./swap.js";
import { realSwapDeps } from "./system.js";

// The program of the transient unit `neo-self-restore` that `neo.self.restore` of neo-helper starts, as root and outside neo.service
// (neo.service stops in the middle of it): `node swap-main.js <staging id>`. The unit has neo's environment file, so the targets
// are those root's neo.env names. The result is a file (`neo-self-restore.json` in the restored folder) that the next neo reports;
// the exit code is 0 when the restore went through and 1 when it was refused or undone.

const log = (line: string) => console.log(`neo-self-restore: ${line}`);

async function main(): Promise<number> {
	const [stagingId, ...extra] = process.argv.slice(2);
	if (
		!stagingId ||
		extra.length > 0 ||
		!NeoSelfStagingId.safeParse(stagingId).success
	) {
		console.error("usage: swap-main <staging id>");
		return 2;
	}
	const result = await swapIn(stagingId, await realSwapDeps(process.env, log));
	log(result.message);
	return result.ok ? 0 : 1;
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error) => {
		console.error(
			`neo-self-restore: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	},
);
