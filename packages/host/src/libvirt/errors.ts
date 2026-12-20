import { NeoError } from "@neo/shared";

const BUSY_MESSAGE = "The machine is busy with another operation; try again";
const UNREACHABLE_MESSAGE =
	"libvirt is not reachable (is neo in the libvirt group?)";

/** The first `error:` line of virsh's stderr, without the prefix. */
export function firstErrorLine(stderr: string): string {
	const lines: string[] = [];
	for (const line of stderr.split("\n")) {
		const match = /^error:\s*(.*)$/.exec(line.trim());
		if (match?.[1]) lines.push(match[1]);
	}
	// virsh often starts with a generic line (`Failed to define domain from /dev/stdin`) and puts the cause next.
	const cause = lines.find((l) => !/^Failed to /i.test(l));
	return cause ?? lines[0] ?? stderr.trim().split("\n")[0] ?? "";
}

/** Maps the stderr of a failed virsh command to a NeoError (texts from the spike and libvirt 11.3). */
export function virshError(stderr: string): NeoError {
	const message = firstErrorLine(stderr);
	if (
		/failed to get domain|Domain not found|no domain with matching name|Storage volume not found|no storage vol with matching name|Storage pool not found|no storage pool with matching name|Domain snapshot not found|no domain snapshot with matching name|failed to get (?:vol|pool)/i.test(
			stderr,
		)
	)
		return new NeoError("NOT_FOUND", message || "The machine does not exist");
	if (
		/cannot acquire state change lock|Timed out during operation/i.test(stderr)
	)
		return new NeoError("CONFLICT", BUSY_MESSAGE);
	if (/revert requires force/i.test(stderr))
		return new NeoError(
			"CONFLICT",
			"This snapshot cannot be restored while the machine's hardware or memory differs from it; shut the machine down, or restore it after undoing the change",
		);
	if (
		/domain is already running|domain is not running|Requested operation is not valid/i.test(
			stderr,
		)
	)
		return new NeoError(
			"CONFLICT",
			message || "The machine is in the wrong state",
		);
	if (/already exists|exists already/i.test(stderr))
		return new NeoError("CONFLICT", message || "That name is already taken");
	if (
		/authentication unavailable|Failed to connect socket|no polkit agent/i.test(
			stderr,
		)
	)
		return new NeoError("UNAVAILABLE", UNREACHABLE_MESSAGE);
	return new NeoError("INTERNAL", message || "virsh failed");
}
