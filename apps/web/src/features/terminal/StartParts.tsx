/** The parts of the start screen (card 14, 3.5): where to start, the ended sessions and the quick starts. */
import {
	QUICK_START_NAME_MAX,
	type QuickStart,
	type TerminalSession,
	type TerminalTarget,
} from "@neo/shared";
import clsx from "clsx";
import { type FormEvent, type ReactNode, useState } from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RightClickMenu } from "@/components/ui/context-menu";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { ago } from "@/lib/ago";
import { STOPPED_REASON, visibleCommand } from "./new-session";
import { PLACES, placeOf } from "./places";
import { useTerminalSettings } from "./queries";
import { startHereHref } from "./SessionGroups";
import { STATUS_LABEL } from "./status";
import type { Starter, StartResult } from "./useNewSession";
import { useTerminalWindow } from "./useTerminalWindow";
import "./start.css";

/** Says why nothing was started. */
export function useStartSaid() {
	const toast = useToast();
	return (result: Promise<StartResult>) =>
		void result.then((done) => {
			if (done.kind === "blocked")
				toast(done.reason, { kind: "warn", sub: "No session was started." });
		});
}

/** One press is one session: the second click of a double click does nothing. */
const once =
	(run: () => void) =>
	(event: { detail: number }): void => {
		if (event.detail <= 1) run();
	};

/** A tile for every place a session can be started on; one click starts one. */
export function WhereTiles({
	starter,
	targets,
	showContainers,
}: {
	starter: Starter;
	/** The targets the search lets through. */
	targets: readonly TerminalTarget[];
	/** A search shows the containers that match. */
	showContainers: boolean;
}) {
	const go = useGo();
	const said = useStartSaid();
	const [containersOpen, setContainersOpen] = useState(false);
	const places = PLACES.flatMap((place) =>
		place.kind === "container"
			? []
			: targets.filter((t) => t.kind === place.kind),
	);
	const containers = targets.filter((t) => t.kind === "container");
	const open = containersOpen || showContainers;

	const tile = (target: TerminalTarget) => {
		const reason = starter.blockedOf(target.id);
		// a stopped machine is started on its own page
		const toMachine = reason === STOPPED_REASON && target.kind === "vm";
		return (
			<button
				key={target.id}
				type="button"
				className={clsx(
					"trm-where-t",
					target.kind === "host" && "is-primary",
					reason && "is-off",
				)}
				aria-disabled={reason && !toMachine ? true : undefined}
				aria-label={
					reason
						? `${target.label}: ${reason}`
						: `New session on ${target.label}`
				}
				onClick={once(() => {
					if (toMachine) go(`/machines/${encodeURIComponent(target.id)}`);
					else if (!reason) said(starter.start(target.id));
				})}
				{...colourMark(target.colour)}
			>
				<span className="trm-where-i">
					<Icon name={placeOf(target).icon} />
				</span>
				<span className="trm-where-n">
					<b>{target.label}</b>
					{reason && !starter.viewOnly ? <small>{reason}</small> : null}
					{!reason && target.warning ? <small>{target.warning}</small> : null}
				</span>
			</button>
		);
	};

	if (places.length === 0 && containers.length === 0) return null;
	return (
		<section className="trm-sec" aria-label="Where">
			<h2>Where</h2>
			<div className="trm-where">
				{places.map(tile)}
				{containers.length > 0 ? (
					<button
						type="button"
						className="trm-where-t"
						aria-expanded={open}
						onClick={() => setContainersOpen((was) => !was)}
					>
						<span className="trm-where-i">
							<Icon name="container" />
						</span>
						<span className="trm-where-n">
							<b>Containers</b>
							<small>{containers.length} running</small>
						</span>
					</button>
				) : null}
			</div>
			{open && containers.length > 0 ? (
				<section className="trm-where is-containers" aria-label="Containers">
					{containers.map(tile)}
				</section>
			) : null}
		</section>
	);
}

const SHOWN_ENDED = 5;

/** What "Start again" would do, said on the row: the server keeps no start command. */
export const againSays = (session: TerminalSession, inContainer: boolean) =>
	!inContainer && session.cwd.startsWith("/")
		? `Plain shell in ${session.cwd}`
		: "Plain shell";

export type RecentRow = {
	session: TerminalSession;
	name: string;
	machine: string;
	inContainer: boolean;
	/** Its machine cannot be reached, or nothing may be started there. */
	reason?: string | undefined;
};

/** The ended sessions, newest first: the list keeps them until they are removed. */
export function RecentList({
	rows,
	starter,
	now,
	menuOf,
	onRemove,
	head,
}: {
	rows: readonly RecentRow[];
	starter: Starter;
	now: number;
	menuOf: (session: TerminalSession) => MenuItem[];
	onRemove: (session: TerminalSession) => void;
	/** "Clear all ended" and its menu. */
	head: ReactNode;
}) {
	const win = useTerminalWindow();
	const go = useGo();
	const said = useStartSaid();
	const [all, setAll] = useState(false);
	if (rows.length === 0) return null;
	const shown = all ? rows : rows.slice(0, SHOWN_ENDED);
	return (
		<section className="trm-sec" aria-label="Recent">
			<div className="trm-sec-h">
				<h2>Recent</h2>
				<span className="grow" />
				{head}
			</div>
			<ul className="trm-recent">
				{shown.map(({ session, name, machine, inContainer, reason }) => {
					const says = againSays(session, inContainer);
					const menu: MenuItem[] = [
						{
							label: "New session with options here…",
							onSelect: () => go(win.href(startHereHref(session))),
						},
						...menuOf(session),
					];
					return (
						<RightClickMenu key={session.id} items={menu}>
							<li className="trm-rec">
								<div className="trm-rec-main">
									<span className="trm-rec-n">
										<NavLink
											href={win.href(`/terminal/${session.id}`)}
											className="trm-row-name"
										>
											{name}
										</NavLink>
										<Badge kind="stopped">{STATUS_LABEL.ended}</Badge>
									</span>
									<span className="trm-rec-d">
										{machine} · {ago(session.lastActivityAt, now)}
									</span>
									<span className="trm-rec-d">{reason ?? says}</span>
								</div>
								<div className="trm-rec-a">
									{reason ? null : (
										<Button
											size="sm"
											icon="play"
											aria-label={`Start again: ${name}`}
											title={says}
											onClick={once(() => said(starter.startAgain(session)))}
										>
											Start again
										</Button>
									)}
									<Button
										size="sm"
										variant="ghost"
										icon="trash"
										aria-label={`Remove ${name}`}
										onClick={() => onRemove(session)}
									>
										Remove
									</Button>
									<Kebab items={menu} label={`More actions for ${name}`} />
								</div>
							</li>
						</RightClickMenu>
					);
				})}
			</ul>
			{rows.length > SHOWN_ENDED ? (
				<Button size="sm" variant="ghost" onClick={() => setAll((was) => !was)}>
					{all ? "Show fewer" : `Show all (${rows.length})`}
				</Button>
			) : null}
		</section>
	);
}

/** The quick starts as chips: a click runs one, its menu renames or removes it. */
export function QuickStarts({
	starter,
	shown,
}: {
	starter: Starter;
	/** The quick starts the search lets through. */
	shown: readonly QuickStart[];
}) {
	const said = useStartSaid();
	const { settings, update } = useTerminalSettings();
	const [renaming, setRenaming] = useState<QuickStart>();
	const [removing, setRemoving] = useState<QuickStart>();
	if (shown.length === 0 && !renaming && !removing) return null;
	return (
		<section className="trm-sec" aria-label="Quick starts">
			<h2>Quick starts</h2>
			<ul className="trm-qs">
				{shown.map((quick) => {
					const known = starter.targets?.some((t) => t.id === quick.target);
					const reason =
						starter.targets && !known
							? "Machine not available"
							: starter.blockedOf(quick.target);
					const menu: MenuItem[] = [
						{ label: "Rename…", onSelect: () => setRenaming(quick) },
						{ divider: true },
						{
							label: "Remove…",
							danger: true,
							onSelect: () => setRemoving(quick),
						},
					];
					const what = quick.command ?? quick.cwd;
					return (
						<RightClickMenu key={quick.id} items={menu}>
							<li className={clsx("trm-qs-i", reason && "is-off")}>
								<button
									type="button"
									className="trm-qs-b"
									aria-disabled={reason ? true : undefined}
									title={
										quick.command ? visibleCommand(quick.command) : undefined
									}
									onClick={once(() => {
										if (!reason) said(starter.runQuickStart(quick));
									})}
								>
									<Icon name="zap" size="sm" />
									<span className="trm-qs-t">
										<b>{quick.name}</b>
										<small>
											{[starter.labelOf(quick.target), what]
												.filter(Boolean)
												.join(" · ")}
										</small>
										{reason && !starter.viewOnly ? (
											<small>{reason}</small>
										) : null}
									</span>
								</button>
								<Kebab items={menu} label={`More actions for ${quick.name}`} />
							</li>
						</RightClickMenu>
					);
				})}
			</ul>
			{renaming ? (
				<RenameQuickStart
					quick={renaming}
					onClose={() => setRenaming(undefined)}
					onSave={(name) =>
						update({
							templates: settings.templates.map((q) =>
								q.id === renaming.id ? { ...q, name } : q,
							),
						})
					}
				/>
			) : null}
			{removing ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => {
						if (!open) setRemoving(undefined);
					}}
					title={`Remove “${removing.name}”?`}
					message="The quick start goes. Sessions it started keep running."
					confirmLabel="Remove quick start"
					danger
					onConfirm={() => {
						update({
							templates: settings.templates.filter((q) => q.id !== removing.id),
						});
						setRemoving(undefined);
					}}
				/>
			) : null}
		</section>
	);
}

function RenameQuickStart({
	quick,
	onClose,
	onSave,
}: {
	quick: QuickStart;
	onClose: () => void;
	onSave: (name: string) => void;
}) {
	const [name, setName] = useState(quick.name);
	const [error, setError] = useState<string>();
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const next = name.trim();
		if (!next) return setError("Give the quick start a name.");
		if (next.length > QUICK_START_NAME_MAX)
			return setError(`Use at most ${QUICK_START_NAME_MAX} characters.`);
		onClose();
		if (next !== quick.name) onSave(next);
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Rename quick start"
			icon="zap"
			size="sm"
			footer={
				<>
					<Button variant="ghost" onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" type="submit" form="rename-quick-form">
						Rename
					</Button>
				</>
			}
		>
			<form id="rename-quick-form" onSubmit={submit} noValidate>
				<Field label="Name" htmlFor="trm-qs-name" error={error}>
					<Input
						id="trm-qs-name"
						value={name}
						invalid={!!error}
						onChange={(event) => {
							setName(event.target.value);
							setError(undefined);
						}}
					/>
				</Field>
			</form>
		</Dialog>
	);
}
