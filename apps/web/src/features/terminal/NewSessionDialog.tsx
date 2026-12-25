import {
	CreateSessionInput,
	MAX_QUICK_STARTS,
	QUICK_START_NAME_MAX,
	type QuickStart,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { useAppHost } from "@/features/native/app-host";
import { errorText, isTransportRefused } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { nameError } from "./names";
import {
	blockedReason,
	markSeen,
	NO_NETWORK_REASON,
	readLastTarget,
	rememberTarget,
	STOPPED_REASON,
	startInput,
} from "./new-session";
import { PLACES } from "./places";
import { sessionsKey, settingsKey, targetsKey } from "./queries";
import { SetUpAccessList } from "./SetUpAccessList";
import { useServers, useServersFeature } from "./servers/queries";
import { serverState } from "./servers/server-state";
import { addressOf } from "./servers/words";
import "./start.css";

export { targetsKey };

/** The target list is grouped by the kind of place; a search field shows from this many targets on. */
const SEARCH_FROM = 6;

type FieldName = "target" | "name" | "cwd" | "command";

const MESSAGES: Record<string, string> = {
	target: "Choose a target.",
	cwd: "Use an absolute path, such as /srv/app.",
	command: "Use at most 500 characters, without NUL.",
};

const blankToUndefined = (value: string) => {
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
};

const newId = () =>
	[...crypto.getRandomValues(new Uint8Array(8))]
		.map((n) => (n % 36).toString(36))
		.join("");

/**
 * "New session with options": a session on one of the targets from `terminal.targets.list`, with a name, a start folder and a
 * start command (card 14, 3.5). Success opens the session. `panel`: at the side of the start screen; else a dialog, which on
 * the phone is the new-session sheet with the quick starts (3.9).
 */
export function NewSessionDialog({
	open,
	onOpenChange,
	initialTarget,
	initialCwd,
	initialCommand,
	sessionHref = (id) => `/terminal/${id}`,
	addServerHref = "/terminal/servers?add=true",
	panel = false,
	quickStarts,
}: {
	/** Where "Add a server…" leads. */
	addServerHref?: string;
	/** Where a new session opens: the address as the page's Terminal window writes it. */
	sessionHref?: (id: string) => string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The target to start on (`?target=` of the route), when it exists and can be used. */
	initialTarget?: string;
	/** `?cwd=` and `?command=` of the route: "Open in Terminal" of a stack and the shell of a container. */
	initialCwd?: string;
	initialCommand?: string;
	panel?: boolean;
	/** The quick starts as large rows: each starts at once. */
	quickStarts?: ReactNode;
}) {
	const go = useGo();
	const host = useAppHost();
	const phone = host?.kind === "phone";
	const toast = useToast();
	const queryClient = useQueryClient();
	const levels = useAccess()?.levels;
	const targets = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
		enabled: open,
	});
	const [picked, setPicked] = useState<string>();
	const [filter, setFilter] = useState("");
	const [name, setName] = useState("");
	const [cwd, setCwd] = useState(initialCwd ?? "");
	const [command, setCommand] = useState(initialCommand ?? "");
	const [keep, setKeep] = useState(false);
	// the phone's sheet shows the folder and the command when asked, or when a link filled them in
	const [more, setMore] = useState(!!(initialCwd || initialCommand));
	const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
	const [failure, setFailure] = useState<string>();
	const [pending, setPending] = useState(false);
	/** Set at once on a submit: a second Enter may come before the next render. */
	const sent = useRef(false);
	// the panel takes the keyboard as a dialog would
	useEffect(() => {
		if (panel && open && !phone)
			document.getElementById("trm-new-name")?.focus();
	}, [panel, open, phone]);
	const serversOn = useServersFeature();
	const servers = useServers(open && serversOn).data ?? [];
	const serverOf = (id: string) => servers.find((s) => s.id === id);
	/** A server that neod starts nothing for is greyed like a stopped machine; the reason is under its name. */
	const stateOf = (id: string) => {
		const server = serverOf(id);
		return server ? serverState(server, servers, Date.now()) : undefined;
	};
	const all = targets.data ?? [];
	const forbidden = (id: string) =>
		blockedReason({ id, targets: all, levels }) === NO_NETWORK_REASON;
	const unusable = (option: { id: string; state?: string }) =>
		option.state === "stopped" ||
		!!stateOf(option.id)?.blocked ||
		forbidden(option.id);
	const usable = (id: string | undefined) =>
		all.find((option) => option.id === id && !unusable(option));
	const target =
		picked ??
		usable(initialTarget)?.id ??
		usable(readLastTarget())?.id ??
		all.find((option) => !unusable(option))?.id ??
		all[0]?.id;
	const query = filter.trim().toLowerCase();
	// the picked target stays in the list while a search hides the others
	const shown = all.filter(
		(option) =>
			option.id === target ||
			query === "" ||
			`${option.label} ${"stack" in option ? (option.stack ?? "") : ""}`
				.toLowerCase()
				.includes(query),
	);
	// A shell in a container is `docker exec -it`: no tmux, so no start directory and no start command.
	const picking = all.find((option) => option.id === target);
	const inContainer = picking?.kind === "container";
	const onServer = target ? serverOf(target) : undefined;
	const kept = onServer?.keep === "neod" || onServer?.tmux === false;
	const viewOnly = !!picking && forbidden(picking.id);
	/** What the session is called when nothing is typed; the list in hand may be behind, the server numbers them anyway. */
	const madeUp = picking
		? startInput(picking, queryClient.getQueryData(sessionsKey) ?? [], {}).name
		: undefined;

	/** The quick start as its box says; said as a toast when it is not saved, the session is open either way. */
	const saveQuickStart = async (quick: QuickStart) => {
		try {
			const current = await queryClient.fetchQuery({
				queryKey: settingsKey,
				queryFn: () => trpcClient.terminal.settings.get.query(),
				staleTime: 0,
			});
			const saved = await trpcClient.terminal.settings.set.mutate({
				templates: [...current.templates, quick],
			});
			queryClient.setQueryData(settingsKey, saved);
			markSeen(quick);
		} catch (error) {
			toast(errorText(error, "The request failed."), {
				kind: "error",
				sub: "The quick start was not saved.",
			});
		}
	};

	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (sent.current || (picking && unusable(picking))) return;
		const typed = blankToUndefined(name);
		let nameProblem = typed === undefined ? undefined : nameError(typed);
		if (!nameProblem && keep && typed && typed.length > QUICK_START_NAME_MAX)
			nameProblem = `A quick start's name takes at most ${QUICK_START_NAME_MAX} characters.`;
		const parsed = CreateSessionInput.safeParse({
			target,
			name: typed ?? madeUp,
			// a typed name stays; the one made up here gives way to what runs there
			...(typed ? { named: true } : madeUp ? { named: false } : {}),
			cwd: inContainer ? undefined : blankToUndefined(cwd),
			command: inContainer ? undefined : blankToUndefined(command),
		});
		const found: Partial<Record<FieldName, string>> = {};
		if (nameProblem) found.name = nameProblem;
		if (!parsed.success) {
			for (const issue of parsed.error.issues) {
				const field = String(issue.path[0]) as FieldName;
				if (field !== "name") found[field] ??= MESSAGES[field];
			}
		}
		setErrors(found);
		if (found.cwd || found.command) setMore(true);
		if (nameProblem || !parsed.success) return;
		setFailure(undefined);
		setPending(true);
		sent.current = true;
		const input = parsed.data;
		trpcClient.terminal.sessions.create
			.mutate(input)
			.then(async (session) => {
				rememberTarget(input.target);
				if (keep)
					await saveQuickStart({
						id: newId(),
						name: (typed ?? input.name ?? input.target).slice(
							0,
							QUICK_START_NAME_MAX,
						),
						target: input.target,
						...(input.cwd ? { cwd: input.cwd } : {}),
						...(input.command ? { command: input.command } : {}),
					});
				go(sessionHref(session.id));
			})
			.catch((error: unknown) => {
				sent.current = false;
				setPending(false);
				setFailure(
					isTransportRefused(error)
						? "The terminal needs HTTPS, Tailscale or a local connection. Open neod over one of those and try again."
						: error instanceof Error
							? error.message
							: "The session could not be created.",
				);
			});
	};

	const subtitle = inContainer
		? "A shell inside the container. It ends when you leave the shell."
		: kept
			? "Kept in neod for this server: it ends if the connection drops or neod restarts."
			: "Runs in tmux on the target. Close the tab any time, it keeps going.";
	const footer = (
		<>
			<Button variant="ghost" onClick={() => onOpenChange(false)}>
				Cancel
			</Button>
			<Button
				variant="primary"
				type="submit"
				form="new-session-form"
				icon={pending ? undefined : "terminal"}
				loading={pending}
				disabled={pending || (!!picking && unusable(picking))}
			>
				{pending ? "Connecting…" : phone ? "Start session" : "Create session"}
			</Button>
		</>
	);

	const startFields = inContainer ? null : (
		<>
			<Field
				label="Start directory"
				htmlFor="trm-new-cwd"
				optional
				error={errors.cwd}
			>
				<Input
					id="trm-new-cwd"
					mono
					placeholder="Default: the login user's home"
					value={cwd}
					invalid={!!errors.cwd}
					onChange={(event) => setCwd(event.target.value)}
				/>
			</Field>
			<Field
				label="Start command"
				htmlFor="trm-new-command"
				optional
				error={errors.command}
				help={
					keep
						? "Stored with the quick start, readable for neod. Think twice before you type a password here."
						: "Runs when the session starts. Leave it empty for a shell."
				}
			>
				<Input
					id="trm-new-command"
					mono
					placeholder="docker compose logs -f"
					value={command}
					invalid={!!errors.command}
					onChange={(event) => setCommand(event.target.value)}
				/>
			</Field>
		</>
	);

	const saved = queryClient.getQueryData<{ templates?: QuickStart[] }>(
		settingsKey,
	)?.templates;
	const full = (saved?.length ?? 0) >= MAX_QUICK_STARTS;
	const keepBox = (
		<label className="trm-keep">
			<input
				type="checkbox"
				checked={keep && !full}
				disabled={full}
				onChange={(event) => setKeep(event.target.checked)}
			/>
			<span>
				<b>Keep as a quick start</b>
				{full ? (
					<small>
						You have {MAX_QUICK_STARTS}, the most there can be. Remove one
						first.
					</small>
				) : null}
			</span>
		</label>
	);

	const nameField = (
		<Field
			label="Session name"
			htmlFor="trm-new-name"
			optional
			error={errors.name}
			help={
				inContainer
					? "Becomes the tab name. Default: the container's name."
					: kept
						? "Becomes the tab name."
						: "Becomes the tmux session label and the tab name."
			}
		>
			<Input
				id="trm-new-name"
				value={name}
				placeholder={madeUp}
				invalid={!!errors.name}
				onChange={(event) => setName(event.target.value)}
			/>
		</Field>
	);

	const targetList = (
		<fieldset className="trm-nd-l">
			<legend>Target</legend>
			{all.length > SEARCH_FROM ? (
				<Input
					type="search"
					icon="search"
					aria-label="Search targets"
					placeholder="Search targets…"
					value={filter}
					onChange={(event) => setFilter(event.target.value)}
				/>
			) : null}
			{PLACES.map((group) => {
				const options = shown.filter((o) => o.kind === group.kind);
				const addHere = group.kind === "server" && serversOn && !filter;
				if (options.length === 0 && !addHere) return null;
				return (
					<fieldset key={group.kind} className="trm-tg-grp">
						<legend className="trm-tg-h">{group.title}</legend>
						<div className="trm-tgs">
							{options.map((option) => (
								<label
									{...colourMark(option.colour)}
									key={option.id}
									className={`trm-tg${option.id === target ? " is-on" : ""}`}
								>
									<input
										type="radio"
										name="target"
										value={option.id}
										checked={option.id === target}
										disabled={unusable(option)}
										onChange={() => setPicked(option.id)}
									/>
									<Tile icon={group.icon} />
									<span className="trm-tg-t">
										<b>
											{option.colour ? <i className="bx-dot" /> : null}
											{option.label}
										</b>
										{option.kind === "server" ? (
											<small>
												{stateOf(option.id)?.blocked
													? stateOf(option.id)?.line
													: (() => {
															const server = serverOf(option.id);
															return server ? addressOf(server) : null;
														})()}
											</small>
										) : null}
										{option.kind === "container" && option.stack ? (
											<small>Stack {option.stack}</small>
										) : null}
										{option.warning ? <small>{option.warning}</small> : null}
										{option.state === "stopped" ? (
											<small>{STOPPED_REASON}</small>
										) : option.away ? (
											<small>
												{option.away} is away. Sessions in it are kept.
											</small>
										) : option.kind !== "server" &&
											option.state === "unreachable" ? (
											<small>
												Not reachable over ssh right now. Sessions in it are
												kept.
											</small>
										) : null}
									</span>
									<span className="trm-tg-c">
										<Icon name="check" size="sm" />
									</span>
								</label>
							))}
							{addHere ? (
								<NavLink href={addServerHref} className="trm-tg is-add">
									<Tile icon="plus" />
									<span className="trm-tg-t">
										<b>Add a server…</b>
										<small>Save another computer you reach over ssh</small>
									</span>
								</NavLink>
							) : null}
						</div>
					</fieldset>
				);
			})}
			<SetUpAccessList
				targets={targets.data}
				query={query}
				onLeave={() => onOpenChange(false)}
			/>
			{filter && shown.length === 0 ? (
				<p className="dim">Nothing matches “{filter.trim()}”.</p>
			) : null}
			{errors.target ? <p className="err">{errors.target}</p> : null}
		</fieldset>
	);

	const form = (
		<form id="new-session-form" className="trm-nd" onSubmit={submit} noValidate>
			{failure ? (
				<Banner kind="error" title="Session not created">
					{failure}
				</Banner>
			) : null}
			{viewOnly ? <p className="trm-nd-off">{NO_NETWORK_REASON}</p> : null}
			{phone ? (
				// The sheet: where first, then the quick starts and the name; the rest on request.
				<>
					{targetList}
					{quickStarts}
					<div className="trm-nd-g">{nameField}</div>
					{inContainer ? null : (
						<details
							className="trm-more"
							open={more}
							onToggle={(event) => setMore(event.currentTarget.open)}
						>
							<summary>Start directory and command</summary>
							<div className="trm-nd-g">{startFields}</div>
						</details>
					)}
					{keepBox}
				</>
			) : (
				// The options come first: with many targets the list is long and would push them below the fold.
				<>
					<div className="trm-nd-g">
						{nameField}
						{startFields}
					</div>
					{keepBox}
					{targetList}
				</>
			)}
		</form>
	);

	if (panel && !phone) {
		if (!open) return null;
		return (
			<div
				className="trm-panel"
				role="dialog"
				aria-labelledby="trm-panel-title"
				onKeyDown={(event) => {
					if (event.key !== "Escape" || event.defaultPrevented) return;
					event.preventDefault();
					event.stopPropagation();
					onOpenChange(false);
				}}
			>
				<div className="trm-panel-h">
					<div>
						<h2 id="trm-panel-title">New terminal session</h2>
						<p>{subtitle}</p>
					</div>
					<Button
						variant="ghost"
						iconOnly
						icon="x"
						aria-label="Close"
						onClick={() => onOpenChange(false)}
					/>
				</div>
				<div className="trm-panel-b">{form}</div>
				<div className="trm-panel-f">{footer}</div>
			</div>
		);
	}

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="New terminal session"
			subtitle={subtitle}
			icon="terminal"
			size="md"
			phone={phone ? "sheet" : "full"}
			footer={footer}
		>
			{form}
		</Dialog>
	);
}
