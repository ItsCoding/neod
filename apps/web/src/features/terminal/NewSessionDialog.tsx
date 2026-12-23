import { type Color, CreateSessionInput } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { Tile } from "@/components/ui/table";
import { useAppHost } from "@/features/native/app-host";
import { isTransportRefused } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { nameError } from "./names";
import { PLACES } from "./places";
import { targetsKey } from "./queries";
import { SetUpAccessList } from "./SetUpAccessList";
import { useServers, useServersFeature } from "./servers/queries";
import { serverState } from "./servers/server-state";
import { addressOf } from "./servers/words";

export { targetsKey };

/** The target list is grouped by the kind of place; a search field shows from this many targets on. */
const SEARCH_FROM = 6;

type FieldName = "target" | "name" | "cwd" | "command";

const MESSAGES: Record<string, string> = {
	target: "Choose a target.",
	cwd: "Use an absolute path, such as /srv/app.",
	command: "Use at most 500 characters, without NUL.",
};

/** The colour a target is shown with here: a saved server's. The other kinds carry one too, which this list does not show yet. */
const colourOf = (option: { kind: string; colour?: Color }) =>
	option.kind === "server" ? option.colour : undefined;

const blankToUndefined = (value: string) => {
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
};

/** Create a session on one of the targets from `terminal.targets.list`. Success opens the session. */
export function NewSessionDialog({
	open,
	onOpenChange,
	initialTarget,
	initialCwd,
	initialCommand,
	sessionHref = (id) => `/terminal/${id}`,
	addServerHref = "/terminal/servers?add=true",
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
}) {
	const go = useGo();
	const host = useAppHost();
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
	const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
	const [failure, setFailure] = useState<string>();
	const [pending, setPending] = useState(false);
	const serversOn = useServersFeature();
	const servers = useServers(open && serversOn).data ?? [];
	const serverOf = (id: string) => servers.find((s) => s.id === id);
	/** A server that neod starts nothing for is greyed like a stopped machine; the reason is under its name. */
	const stateOf = (id: string) => {
		const server = serverOf(id);
		return server ? serverState(server, servers, Date.now()) : undefined;
	};
	const unusable = (option: { id: string; state?: string }) =>
		option.state === "stopped" || !!stateOf(option.id)?.blocked;
	const usable = targets.data?.find(
		(option) => option.id === initialTarget && !unusable(option),
	);
	const target = picked ?? usable?.id ?? targets.data?.[0]?.id;
	const all = targets.data ?? [];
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
	const picking = targets.data?.find((option) => option.id === target);
	const inContainer = picking?.kind === "container";
	const onServer = target ? serverOf(target) : undefined;
	const kept = onServer?.keep === "neod" || onServer?.tmux === false;

	const submit = (event: FormEvent) => {
		event.preventDefault();
		const trimmedName = name.trim();
		const nameProblem = trimmedName === "" ? undefined : nameError(trimmedName);
		// a shell in a container and a session on a saved server are named after where they run
		const typed = blankToUndefined(name);
		const filled =
			inContainer || picking?.kind === "server"
				? picking?.label.slice(0, 60)
				: undefined;
		const parsed = CreateSessionInput.safeParse({
			target,
			name: typed ?? filled,
			// a typed name stays; the one filled in here gives way to what runs there
			...(typed ? { named: true } : filled ? { named: false } : {}),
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
		if (nameProblem || !parsed.success) return;
		setFailure(undefined);
		setPending(true);
		trpcClient.terminal.sessions.create
			.mutate(parsed.data)
			.then((session) => go(sessionHref(session.id)))
			.catch((error: unknown) => {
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

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="New terminal session"
			subtitle={
				inContainer
					? "A shell inside the container. It ends when you leave the shell."
					: kept
						? "Kept in neod for this server: it ends if the connection drops or neod restarts."
						: "Runs in tmux on the target. Close the tab any time, it keeps going."
			}
			icon="terminal"
			size="md"
			phone={host?.kind === "phone" ? "sheet" : "full"}
			footer={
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
						{pending ? "Connecting…" : "Create session"}
					</Button>
				</>
			}
		>
			<form
				id="new-session-form"
				className="trm-nd"
				onSubmit={submit}
				noValidate
			>
				{failure ? (
					<Banner kind="error" title="Session not created">
						{failure}
					</Banner>
				) : null}
				<div className="trm-nd-g">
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
							invalid={!!errors.name}
							onChange={(event) => setName(event.target.value)}
						/>
					</Field>
					{inContainer ? null : (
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
					)}
				</div>
				{inContainer ? null : (
					<Field
						label="Start command"
						htmlFor="trm-new-command"
						optional
						error={errors.command}
						help="Runs when the session starts. Leave it empty for a shell."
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
				)}
				{/* The options come first: with many targets the list is long and would push them below the fold. */}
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
											{...colourMark(colourOf(option))}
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
													{colourOf(option) ? <i className="bx-dot" /> : null}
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
												{option.warning ? (
													<small>{option.warning}</small>
												) : null}
												{option.state === "stopped" ? (
													<small>Stopped. Start it to open a terminal.</small>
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
			</form>
		</Dialog>
	);
}
