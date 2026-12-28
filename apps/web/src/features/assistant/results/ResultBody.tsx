import type { ToolResultView } from "@neo/shared";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { stackHref } from "@/features/docker/format";
import { panelName, useHostInfo } from "@/lib/host";
import { rowLabel, type ToolView, toolDetail } from "../tools";
import { ChangeLines, FileLines } from "./Code";
import { FoundHits, scopeOf, WebHits } from "./Hits";
import { JobSteps } from "./Job";
import {
	type CommandView,
	commandEnd,
	cutNote,
	duration,
	findCount,
	jobStanding,
	listCount,
	olderCut,
	plural,
} from "./outcome";
import { ResultPairs } from "./Pairs";
import { ResultTable } from "./Table";
import { CommandText, LogText } from "./Terminal";
import { visible, visibleRaw } from "./text";
import "./results.css";

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The name of this server, for a command that ran on it. */
function OnServer() {
	const info = useHostInfo();
	return (
		<span>on {info.data ? visible(panelName(info.data)) : "the server"}</span>
	);
}

/** Where a command ran: the server, or the machine or container its view names. */
function Where({ tool, view }: { tool: ToolView; view: CommandView }) {
	if (view.on === undefined) return <OnServer />;
	const kind =
		tool.name === "machine_exec"
			? "the machine "
			: tool.name === "container_exec"
				? "the container "
				: "";
	return (
		<span>
			in {kind}
			{visible(view.on)}
		</span>
	);
}

/** The line above a result: what it is. */
function Head({
	tool,
	view,
	gone,
}: {
	tool: ToolView;
	view: ToolResultView;
	gone: boolean;
}) {
	const label = rowLabel(tool);
	const target = visible(label.target);
	switch (view.kind) {
		case "command": {
			const end = commandEnd(view);
			return (
				<>
					<Where tool={tool} view={view} />
					<Badge kind={end.failed ? "error" : end.open ? "neutral" : "success"}>
						{capital(end.text)}
					</Badge>
					{view.ms !== undefined ? (
						<span className="asst-res-dim">{duration(view.ms)}</span>
					) : null}
				</>
			);
		}
		case "log":
			return <span>{target ? `Logs of ${target}` : "Logs"}</span>;
		case "read": {
			const from = view.lines[0]?.no;
			const to = view.lines.at(-1)?.no;
			return (
				<>
					<span className="asst-res-mono">{visible(view.path ?? "")}</span>
					{from !== undefined && to !== undefined ? (
						<span className="asst-res-dim">
							lines {from} to {to}
						</span>
					) : null}
				</>
			);
		}
		case "change":
			return (
				<>
					<span className="asst-res-mono">{visible(view.path ?? "")}</span>
					<span className="asst-res-plus">+{view.added}</span>
					<span className="asst-res-minus">-{view.removed}</span>
				</>
			);
		case "web":
			return (
				<span>
					{plural(view.hits.length + (view.cut?.lines ?? 0), "result")}
				</span>
			);
		case "find": {
			const scope = tool.name === "files_grep" ? scopeOf(tool.input).said : "";
			return (
				<span>
					{[findCount(tool.name, view), visible(scope)]
						.filter(Boolean)
						.join(" ")}
				</span>
			);
		}
		case "list":
			return <span>{listCount(tool.name, view)}</span>;
		case "job":
			if (gone) return <Badge kind="neutral">Was running</Badge>;
			return (
				<Badge
					kind={
						view.state === "done"
							? view.warnings?.length
								? "warn"
								: "success"
							: view.state === "failed"
								? "error"
								: view.state === "approval"
									? "warn"
									: view.state === "stopped"
										? "neutral"
										: "info"
					}
				>
					{capital(jobStanding({ ...view, steps: [], ms: undefined }))}
				</Badge>
			);
		case "pairs":
			return <span>{visible(label.verb)}</span>;
	}
}

function Body({
	tool,
	view,
	hideCommand,
	gone,
	older,
}: {
	tool: ToolView;
	view: ToolResultView;
	hideCommand: boolean;
	gone: boolean;
	/** The note of the older lines a box of output leaves out. */
	older: string | null;
}): ReactNode {
	switch (view.kind) {
		case "command":
			return (
				<CommandText view={view} hideCommand={hideCommand} older={older} />
			);
		case "log":
			return <LogText lines={view.lines} older={older} />;
		case "read":
			return <FileLines view={view} />;
		case "change":
			return <ChangeLines view={view} />;
		case "web":
			return <WebHits tool={tool} view={view} />;
		case "find":
			return <FoundHits tool={tool} view={view} />;
		case "list":
			return <ResultTable view={view} />;
		case "job": {
			const { verb, target } = rowLabel(tool);
			return (
				<JobSteps
					view={view}
					title={visible(`${verb} ${target}`.trim())}
					still={gone}
				/>
			);
		}
		case "pairs":
			return <ResultPairs pairs={view.pairs} />;
	}
}

/** An address as a link only where it is one of the web. */
const isWebAddress = (address: string) => {
	try {
		return ["http:", "https:"].includes(new URL(address).protocol);
	} catch {
		return false;
	}
};

/**
 * Under a change or a job only what neod says to a person: its short sentences, what is to be looked at, and links. The
 * sentences the tool wrote for the model are under "Show raw". Under any other result the sentences beside its table or
 * lines.
 */
function Sentences({ view }: { view: ToolResultView }) {
	if (view.kind !== "change" && view.kind !== "job") {
		if (!view.notes || view.notes.length === 0) return null;
		return (
			<div className="asst-res-notes">
				{view.notes.map((note, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: the notes of one stored result; they do not move
					<div key={i}>{visible(note)}</div>
				))}
			</div>
		);
	}
	const address =
		view.kind === "job" && view.address && isWebAddress(view.address)
			? view.address
			: null;
	const { said = [], warnings = [], stack } = view;
	if (said.length === 0 && warnings.length === 0 && !stack && !address)
		return null;
	return (
		<div className="asst-res-told">
			{said.map((sentence, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the sentences of one stored result; they do not move
				<div key={i}>{visible(sentence)}</div>
			))}
			{warnings.map((warning, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: as above
				<div key={i} className="asst-res-warn">
					{visible(warning)}
				</div>
			))}
			{address ? (
				<a
					className="asst-res-joblink"
					href={address}
					target="_blank"
					rel="noopener noreferrer"
				>
					{visible(address)}
				</a>
			) : null}
			{stack ? (
				<NavLink href={stackHref(stack)} className="asst-res-joblink">
					Open the stack <Icon name="arrow-up-right" />
				</NavLink>
			) : null}
		</div>
	);
}

/**
 * The open part of a tool row, one frame for every kind: what it is, "Show raw" at its right end, then the result, the
 * sentences that are not part of it, and what was left out.
 */
export function ResultBody({
	tool,
	view,
	hideCommand = false,
	gone = false,
}: {
	tool: ToolView;
	view: ToolResultView;
	/** The card around it shows the command already. */
	hideCommand?: boolean;
	/** The job of this view is not there any more: nothing in it moves. */
	gone?: boolean;
}) {
	const [raw, setRaw] = useState(false);
	const cut = cutNote(view);
	const older = olderCut(view) ? cut : null;
	return (
		<div className="asst-res">
			<div className="asst-res-h">
				<span className="asst-res-m">
					<Head tool={tool} view={view} gone={gone} />
				</span>
				<button
					type="button"
					className="asst-res-btn"
					onClick={() => setRaw((value) => !value)}
				>
					{raw ? "Show result" : "Show raw"}
				</button>
			</div>
			{raw ? (
				<pre className="asst-res-raw">{visibleRaw(toolDetail(tool))}</pre>
			) : (
				<>
					<Body
						tool={tool}
						view={view}
						hideCommand={hideCommand}
						gone={gone}
						older={older}
					/>
					<Sentences view={view} />
					{cut && !older ? <div className="asst-res-cut">{cut}</div> : null}
				</>
			)}
		</div>
	);
}
