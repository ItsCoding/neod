import type { ContainerId, LogLine, StackName } from "@neo/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { isPlainClick } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { downloadText } from "@/features/docker/StackMenu";
import { useLogStream } from "@/features/docker/useLogStream";
import { formatTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { useWindowVisible } from "@/lib/window";

type Level = "all" | "warn" | "error";

const LEVEL_TEXT = {
	debug: "DEBUG",
	info: "INFO",
	warn: "WARN",
	error: "ERROR",
} as const;

const clock = (at: number, timeZone?: string) => formatTime(at, timeZone, true);

const passes = (l: LogLine, level: Level) =>
	level === "all" ||
	(level === "warn" && (l.level === "warn" || l.level === "error")) ||
	(level === "error" && l.level === "error");

/** The text with the search term marked (case-insensitive, every occurrence). */
export function Highlight({ text, term }: { text: string; term: string }) {
	if (!term) return <>{text}</>;
	const lower = text.toLowerCase();
	const needle = term.toLowerCase();
	const out: React.ReactNode[] = [];
	let from = 0;
	for (;;) {
		const at = lower.indexOf(needle, from);
		if (at < 0) break;
		if (at > from) out.push(text.slice(from, at));
		out.push(<mark key={at}>{text.slice(at, at + term.length)}</mark>);
		from = at + term.length;
	}
	out.push(text.slice(from));
	return <>{out}</>;
}

/** Where the lines come from: a stack (its containers, including the ones a redeploy starts) or named containers. */
export type LogSource = { stack: StackName } | { containers: ContainerId[] };

/** What the chips need of a container: its id, name, compose service and state. */
export type LogContainer = {
	id: string;
	name: string;
	service: string | null;
	state: string;
};

/** A stopped or crash-looping stack says so in the header; a container view has no such status. */
export type LogStatus = "stopped" | "crash loop";

/** The header status of a stack's logs (none while the stack runs). */
export const stackLogStatus = (stack: {
	state: string;
}): LogStatus | undefined =>
	stack.state === "stopped"
		? "stopped"
		: stack.state === "crashloop"
			? "crash loop"
			: undefined;

/**
 * The log view of the Docker stack tab, the container logs page and the stack's own window. Lines come from one
 * subscription; the chips filter them on the client, one per container (`hidden` holds the names switched off).
 * Hidden windows pause the stream.
 */
export function LogView({
	source,
	containers,
	title,
	status,
}: {
	source: LogSource;
	containers: LogContainer[];
	title: string;
	status?: LogStatus;
}) {
	const timeZone = useHostInfo().data?.timeZone;
	const visible = useWindowVisible();
	// Colours follow the name order, so a container keeps its colour across reconnects and list refreshes.
	const ordered = useMemo(
		() => [...containers].sort((a, b) => a.name.localeCompare(b.name)),
		[containers],
	);
	const colours = useMemo(
		() => new Map(ordered.map((c, i) => [c.name, i % 6])),
		[ordered],
	);
	const colourOf = (name: string) => colours.get(name) ?? 0;

	const [hidden, setHidden] = useState<string[]>([]);
	// Set by a modifier click ("only this one"): the names that may show. A container that is not in the list (yet), like a
	// replica a scale-up adds after the click, stays out, which a list of hidden names alone cannot say.
	const [only, setOnly] = useState<string[] | null>(null);
	// Set by "Stream only the selected containers": the subscription names these containers instead of the source.
	const [narrow, setNarrow] = useState<ContainerId[] | null>(null);
	const [level, setLevel] = useState<Level>("all");
	const [query, setQuery] = useState("");
	const [follow, setFollow] = useState(true);
	const [wrap, setWrap] = useState(false);
	const [time, setTime] = useState(true);
	const body = useRef<HTMLDivElement>(null);

	const streamed: LogSource = narrow ? { containers: narrow } : source;
	const { lines, skipped, link, problems } = useLogStream({
		...("stack" in streamed
			? { stack: streamed.stack }
			: { containers: streamed.containers }),
		tail: 500,
		enabled: visible,
	});

	/** A container shows unless it is switched off or an "only" selection leaves it out. */
	const isShown = (name: string) =>
		!hidden.includes(name) && (only === null || only.includes(name));
	const shownNames = ordered.filter((c) => isShown(c.name)).map((c) => c.name);
	const shown = useMemo(
		() =>
			lines.filter(
				(l) =>
					!hidden.includes(l.name) &&
					(only === null || only.includes(l.name)) &&
					passes(l, level) &&
					(!query ||
						`${l.text} ${l.name}`.toLowerCase().includes(query.toLowerCase())),
			),
		[lines, hidden, only, level, query],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scroll when lines arrive
	useEffect(() => {
		const el = body.current;
		if (follow && el) el.scrollTop = el.scrollHeight;
	}, [follow, shown]);

	const showAll = () => {
		setHidden([]);
		setOnly(null);
		setNarrow(null);
	};
	/** A plain click toggles one container; a modifier click keeps only that one. */
	const pick = (name: string, keepOnly: boolean) => {
		if (keepOnly) {
			setHidden(ordered.filter((c) => c.name !== name).map((c) => c.name));
			setOnly([name]);
			return;
		}
		const nextHidden = isShown(name)
			? [...hidden, name]
			: hidden.filter((n) => n !== name);
		setHidden(nextHidden);
		// Every chip on again is "All": nothing is held back any more, new containers included.
		if (nextHidden.length === 0) setOnly(null);
		else if (only && !isShown(name)) setOnly([...only, name]);
	};
	// Offered only with a selection that still shows something: an empty id list would mean "every container".
	const offerNarrow =
		skipped > 0 &&
		narrow === null &&
		(hidden.length > 0 || only !== null) &&
		shownNames.length > 0;
	const streamOnlyShown = () =>
		setNarrow(ordered.filter((c) => isShown(c.name)).map((c) => c.id));

	return (
		<div className="dkr-logwrap">
			<fieldset className="dkr-lchips">
				<legend className="sr-only">Containers</legend>
				<button
					type="button"
					className="chip"
					aria-pressed={hidden.length === 0 && only === null}
					onClick={showAll}
				>
					All
				</button>
				{ordered.map((c) => (
					<button
						type="button"
						key={c.id}
						className="chip"
						aria-pressed={isShown(c.name)}
						title={`${c.name}, ${c.state}`}
						onClick={(e) => pick(c.name, !isPlainClick(e))}
					>
						<i
							aria-hidden="true"
							className={`dkr-cdot c${colourOf(c.name)}${c.state === "running" ? "" : " is-down"}`}
						/>
						{c.name}
					</button>
				))}
			</fieldset>
			{problems.length > 0 ? (
				<Banner kind="warn" title="Some logs are missing">
					{problems.join(" · ")}
				</Banner>
			) : null}
			{narrow ? (
				<Banner
					kind="info"
					action={
						<Button size="sm" onClick={showAll}>
							Stream all containers
						</Button>
					}
				>
					Only the selected containers are streamed. Lines of the others are not
					kept while this lasts.
				</Banner>
			) : null}
			{offerNarrow ? (
				<Banner
					kind="warn"
					action={
						<Button size="sm" onClick={streamOnlyShown}>
							Stream only the selected containers
						</Button>
					}
				>
					The server skipped {skipped} line{skipped === 1 ? "" : "s"}. A noisy
					container can crowd out the others.
				</Banner>
			) : null}
			<div className="dkr-ltools">
				<div className="dkr-search">
					<Input
						type="search"
						icon="search"
						value={query}
						placeholder="Search logs…"
						aria-label="Search logs"
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				<Segmented
					label="Level"
					value={level}
					onValueChange={(v) => setLevel(v as Level)}
					options={[
						{ value: "all", label: "All" },
						{ value: "warn", label: "Warn+" },
						{ value: "error", label: "Errors" },
					]}
				/>
				<div className="dkr-ltog">
					<Button
						size="sm"
						icon="arrow-down"
						className="dkr-tg"
						aria-pressed={follow}
						onClick={() => setFollow(!follow)}
					>
						Follow
					</Button>
					<Button
						size="sm"
						icon="list"
						className="dkr-tg"
						aria-pressed={wrap}
						onClick={() => setWrap(!wrap)}
					>
						Wrap
					</Button>
					<Button
						size="sm"
						icon="clock"
						className="dkr-tg"
						aria-pressed={time}
						onClick={() => setTime(!time)}
					>
						Time
					</Button>
					<Button
						size="sm"
						icon="download"
						onClick={() =>
							downloadText(
								`${title}-logs.txt`,
								`${shown
									.map(
										(l) =>
											`${clock(l.at, timeZone)} ${l.name} ${LEVEL_TEXT[l.level ?? "info"]} ${l.text}`,
									)
									.join("\n")}\n`,
							)
						}
					>
						Download
					</Button>
				</div>
			</div>
			<div
				className={`dkr-logs${wrap ? " is-wrap" : ""}${time ? "" : " no-ts"}`}
			>
				<div className="dkr-logs-h">
					<b>{title}</b>
					<span className="dim">
						{shown.length} of {lines.length} lines
					</span>
					<span className="grow" />
					{link === "reconnecting" ? (
						<span className="dkr-live is-bad" role="status">
							<i />
							reconnecting
						</span>
					) : status === "stopped" ? (
						<span className="dkr-live is-off">stopped</span>
					) : status === "crash loop" ? (
						<span className="dkr-live is-bad">
							<i />
							crash loop
						</span>
					) : (
						<span className="dkr-live">
							<i />
							live
						</span>
					)}
				</div>
				<div
					className="dkr-logs-b scroll-thin"
					ref={body}
					role="log"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable log must be reachable by keyboard
					tabIndex={0}
					aria-label="Log output"
					aria-live="off"
				>
					{link === "connecting" && lines.length === 0 ? (
						<div className="dkr-logskel">
							<em>Attaching to {containers.length} containers…</em>
						</div>
					) : shown.length === 0 ? (
						<div className="dkr-logempty">
							<Icon name="search" size="lg" />
							{lines.length === 0 && problems.length > 0 ? (
								<>
									<b>The log was not read</b>
									<span>That does not mean that it is empty.</span>
								</>
							) : (
								<>
									<b>No lines match</b>
									<span>Adjust the container, level or search filter.</span>
								</>
							)}
						</div>
					) : (
						<>
							{skipped > 0 ? (
								<div className="dkr-ll is-skipped" role="status">
									<span className="m">
										{skipped} line{skipped === 1 ? "" : "s"} skipped
									</span>
								</div>
							) : null}
							{shown.map((l) => (
								<div
									key={`${l.container}:${l.seq}`}
									className={`dkr-ll${l.level === "error" ? " is-error" : ""}`}
								>
									<span className="t">{clock(l.at, timeZone)}</span>
									<span className={`c c${colourOf(l.name)}`}>{l.name}</span>
									<span className={`lv lv-${LEVEL_TEXT[l.level ?? "info"]}`}>
										{LEVEL_TEXT[l.level ?? "info"]}
									</span>
									<span className="m">
										<Highlight text={l.text} term={query} />
									</span>
								</div>
							))}
						</>
					)}
				</div>
			</div>
		</div>
	);
}
