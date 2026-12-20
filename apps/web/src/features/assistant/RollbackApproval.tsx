import { Icon } from "@/components/icons";
import "@/features/docker/docker.css";
import { FilesPlan } from "@/features/docker/stack/FilesPlan";

// The approval card of `stack_rollback` with `restoreFiles: true` (final review I-2): such a rollback deletes and replaces files
// of the stack, so it always asks, and the card lists the files like the card of `files_delete` lists its paths. The list is the
// server's dry run (`stacks.filesRestorePlan`), read while the card waits for the answer; after it the files have changed, so
// the card only says what the call did.

export type RollbackCall = { name: string; rev: number };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A `stack_rollback` call that restores the stack's files, or null for anything else (the card then stays as it was). */
export function parseRollbackCall(
	tool: string,
	input: unknown,
): RollbackCall | null {
	if (tool !== "stack_rollback" || !isRecord(input)) return null;
	const { name, rev, restoreFiles } = input;
	if (
		restoreFiles !== true ||
		typeof name !== "string" ||
		typeof rev !== "number" ||
		!Number.isSafeInteger(rev) ||
		rev < 0
	)
		return null;
	return { name, rev };
}

/** The detail block of the card. `waiting`: the card still asks, so the dry run is read and listed. */
export function RollbackApproval({
	call,
	waiting,
}: {
	call: RollbackCall;
	waiting: boolean;
}) {
	return (
		<div className="asst-sh asst-fd">
			<div className="asst-sh-h">
				<Icon name="undo" />
				{`Roll back stack ${call.name} to r${call.rev} and put its files back`}
			</div>
			<div className="asst-fd-body">
				<div className="asst-fd-warn">
					Files made or changed since r{call.rev} are deleted or replaced
				</div>
				{waiting ? (
					<FilesPlan name={call.name} rev={call.rev} />
				) : (
					<div className="asst-fd-meta">
						{`The files go back as they were in r${call.rev}.`}
					</div>
				)}
			</div>
		</div>
	);
}
