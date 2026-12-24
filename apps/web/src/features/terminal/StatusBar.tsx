import type { Color, DeviceInfo, TerminalSession } from "@neo/shared";
import { ColourDot } from "@/components/ColourDot";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { StatusDot } from "@/components/ui/status-dot";
import { SessionAnswerTag } from "./AnswerTag";
import { STATUS_LABEL } from "./status";
import type { TerminalSocket } from "./useTerminalSocket";

type Tone = "ok" | "warn" | "bad" | "info" | "wait";

export function connection(
	socket: TerminalSocket,
	/** A tmux session neod stopped listing: it has not ended as far as anybody knows. */
	unlisted = false,
): {
	tone: Tone;
	text: string;
} {
	const ms = socket.latencyMs === null ? "" : ` · ${socket.latencyMs} ms`;
	switch (socket.state) {
		case "connecting":
			return { tone: "wait", text: "Connecting…" };
		case "reconnecting":
			return { tone: "warn", text: "Reconnecting…" };
		case "expired":
			return { tone: "bad", text: "Signed out" };
		case "forbidden":
			return {
				tone: "bad",
				text: socket.heldForServer ? "Not connected" : "Not allowed",
			};
		case "ended":
			return {
				tone: "bad",
				text: unlisted ? "Not connected" : "Process exited",
			};
		case "missing":
			return { tone: "bad", text: "No such session" };
		case "detached":
			return { tone: "wait", text: STATUS_LABEL.detached };
		case "replaced":
			return { tone: "warn", text: "Open in another tab" };
		case "unreachable":
			return { tone: "bad", text: "Cannot connect" };
		case "live":
			return socket.role === "mirror"
				? { tone: "info", text: `Mirroring · read-only${ms}` }
				: { tone: "ok", text: `Connected${ms}` };
	}
}

/**
 * "Connected" is about the way to neod only: beside the tag of a target that does not answer as usual it would say the opposite,
 * so the tag takes its place. Every other state of the connection is still told.
 */
export const tagTakesPlace = (
	tone: Tone,
	session: TerminalSession | null | undefined,
): boolean => tone === "ok" && Boolean(session?.answering);

/** Connection and latency, the tmux session, `user@target`, terminal size, role and who controls the session. */
export function StatusBar({
	socket,
	name,
	session,
	device,
	size,
	server,
	unlisted,
	colour,
}: {
	/** The colour of the session's target, as on its tab. */
	colour?: Color | undefined;
	unlisted?: boolean;
	/** The saved server the session is on: its name is shown, not its id. */
	server?: { name: string; kept: boolean } | undefined;
	socket: TerminalSocket;
	name: string;
	/** The freshest copy of the session: the list, else the last `hello`. */
	session: TerminalSession | null | undefined;
	device: DeviceInfo;
	size: { cols: number; rows: number };
}) {
	const { tone, text } = connection(socket, unlisted);
	const controller = session?.controller?.device;
	return (
		<div className="trm-status">
			{tagTakesPlace(tone, session) ? null : (
				<span className={`trm-conn is-${tone}`}>
					{tone === "ok" ? <StatusDot kind="running" /> : null}
					{tone === "wait" || tone === "warn" ? (
						<Icon name="loader" size="xs" spin />
					) : null}
					{text}
				</span>
			)}
			<SessionAnswerTag session={session} />
			<span className="trm-st-i trm-tmux">
				<span className="trm-tmux-w">
					{server?.kept ? "in neod" : "tmux session"}
				</span>
				<b>“{name}”</b>
			</span>
			<span className="grow" />
			{session ? (
				<span className="trm-st-i mono" title="Target and user">
					<ColourDot color={colour} />
					{session.user}@{server?.name ?? session.target}
				</span>
			) : null}
			<span className="trm-st-i mono trm-hide-m" title="Columns × rows">
				{size.cols}×{size.rows}
			</span>
			{socket.role ? (
				<Badge
					kind={socket.role === "controller" ? "success" : "info"}
					className={socket.role === "controller" ? "trm-role-own" : undefined}
					sq
				>
					{socket.role === "controller" ? "Controller" : "Mirror"}
				</Badge>
			) : null}
			<span className="trm-st-i trm-ctl" title={`This device: ${device.label}`}>
				<Icon name="monitor" size="xs" />
				{controller
					? `${controller.id === device.id ? "Controlling" : "Controlled by"}: ${controller.label}`
					: "No controller"}
			</span>
		</div>
	);
}
