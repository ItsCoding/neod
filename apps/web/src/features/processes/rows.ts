import type { ProcessRow } from "@neo/shared";

/** The words a scope of `processes.live` is shown with: Home's Top processes tile. */
export const SCOPE_KIND: Record<ProcessRow["scope"]["kind"], string> = {
	container: "Container",
	vm: "Machine",
	unit: "Service",
	user: "User session",
	host: "Host",
};
