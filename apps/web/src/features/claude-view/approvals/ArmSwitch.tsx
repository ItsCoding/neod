import type { ArmView } from "@neo/server";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/format";

/** Modes in which Claude Code asks little or nothing, so few dialogs can reach neo. */
const QUIET_MODES: Record<string, string> = {
	auto: "Claude Code decides most tools itself in auto mode, so few dialogs will reach neod.",
	bypassPermissions:
		"Claude Code does not ask at all in bypass mode, so no dialogs will reach neod.",
	acceptEdits:
		"File edits are allowed without asking in this mode, so those dialogs will not reach neod.",
};

/**
 * "Answer dialogs from neo" per session: off or on (24 hours at most), for all tools or the read-only ones. It says honestly when neo cannot see the dialogs (the machine's link, an old plugin, a mode in
 * which Claude Code hardly asks).
 */
export function ArmSwitch({
	arm,
	permissionMode,
	onArm,
	onDisarm,
}: {
	arm: ArmView | null;
	permissionMode?: string | undefined;
	onArm(scope: "all" | "read-only"): void;
	onDisarm(): void;
}) {
	const [scope, setScope] = useState<"all" | "read-only">("all");
	const quiet = permissionMode ? QUIET_MODES[permissionMode] : undefined;
	return (
		<div className={`cv-armswitch${arm ? " is-on" : ""}`}>
			{arm === null ? (
				<div className="cv-armswitch-row">
					<span className="grow">Answer dialogs from neod: off</span>
					<select
						className="input"
						aria-label="Which tools neod may answer for"
						value={scope}
						onChange={(e) =>
							setScope(e.target.value === "read-only" ? "read-only" : "all")
						}
					>
						<option value="all">All tools</option>
						<option value="read-only">Read-only tools</option>
					</select>
					<Button size="sm" variant="secondary" onClick={() => onArm(scope)}>
						Switch on
					</Button>
				</div>
			) : (
				<>
					<div className="cv-armswitch-row">
						<span className="grow">
							{`Answer dialogs from neod: on until ${formatDateTime(arm.expiresAt)} (${arm.scope === "all" ? "all tools" : "read-only tools"})`}
						</span>
						<Button size="sm" variant="ghost" onClick={onDisarm}>
							Switch off
						</Button>
					</div>
					{arm.claudeSession === null ? (
						<div className="cv-warn">
							Claude Code is not running in this session right now.
						</div>
					) : null}
					{arm.socket === "down" ? (
						<div className="cv-warn">
							neod cannot reach this {arm.server ? "server" : "machine"} right
							now: dialogs appear in the terminal.
						</div>
					) : null}
					{arm.hook === "outdated" ? (
						<div className="cv-warn">
							neod's plugin on this {arm.server ? "server" : "machine"} is out
							of date and cannot ask neod. Update it in{" "}
							{arm.server ? "the server's details" : "Settings"}.
						</div>
					) : null}
				</>
			)}
			{quiet ? <div className="cv-cap">{quiet}</div> : null}
		</div>
	);
}
