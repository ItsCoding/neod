import type { Color, Disk } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import {
	Fragment,
	type KeyboardEvent,
	useContext,
	useEffect,
	useRef,
} from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/features/machines/format";
import { MachineBoxChip, machineColours } from "@/features/machines/MachineBox";
import {
	type MachineBoxes,
	useMachineBoxes,
} from "@/features/machines/useMachineBoxes";
import { moveFocusOnArrows } from "@/features/native/AppSidebar";
import { errorText } from "@/features/settings/format";
import { useWindow } from "@/lib/window";
import { GroupHead } from "../GroupHead";
import { useOpenGroups } from "../groups";
import { useHeardChanges } from "../server-heard";
import { useFilesTarget } from "../target";
import { MachinesPlaceContext } from "./context";
import {
	dropRowFocus,
	isSilent,
	type MachineRow,
	offWord,
	takeRowFocus,
	useMachineDisks,
	useMachineRows,
	useMachinesOn,
	useMachineUsers,
	useUnfoldedDisks,
} from "./queries";
import "@/components/box-chip.css";
import "../files.css";

/** What the owner calls the server a machine is on. */
export const boxNameOf = (boxes: MachineBoxes, box: string) =>
	boxes.byId.get(box)?.name ?? "The other server";

export const disksAwayText = (server: string) =>
	`Its disks are shown again when ${server} is back.`;

/**
 * The group "Machines" of the places: every machine, its disks folded under it; in the sidebar, or with `screen` as a
 * section of the phone's list. The rows come from neod's own list: nothing is asked of any machine until one is clicked. It
 * is not there where there is no machine to list.
 */
export function MachinesNav({
	screen = false,
	onCurrent,
}: {
	screen?: boolean;
	/** A click on the machine whose files are on screen; without it the machine is opened again. */
	onCurrent?: () => void;
}) {
	const where = useContext(MachinesPlaceContext);
	const on = useMachinesOn();
	const { rows } = useMachineRows(where !== null && on === true);
	if (!where || !on || !rows || rows.length === 0) return null;
	return <Group rows={rows} screen={screen} onCurrent={onCurrent} />;
}

interface Marks {
	colour: Color | undefined;
	off: "Off" | "Paused" | undefined;
	silent: boolean;
}

function Group({
	rows,
	screen,
	onCurrent,
}: {
	rows: MachineRow[];
	screen: boolean;
	onCurrent: (() => void) | undefined;
}) {
	const where = useContext(MachinesPlaceContext);
	const target = useFilesTarget();
	const client = useQueryClient();
	const groups = useOpenGroups();
	const boxes = useMachineBoxes(true, false);
	const disks = useUnfoldedDisks();
	useHeardChanges();
	const nav = useRef<HTMLElement>(null);
	const windowId = useWindow()?.id ?? "";
	// after the rows had their turn (their effects run first)
	useEffect(() => dropRowFocus(windowId));
	if (!where) return null;
	const colourOf = machineColours(boxes, rows);
	const marks = (row: MachineRow): Marks => {
		const off = offWord(row);
		return {
			colour: colourOf({ box: row.box, color: row.color }),
			off,
			silent: !off && isSilent(client, row),
		};
	};
	// the machine whose files (or whose state) are on screen; on a disk's page the disk's row is the marked one
	const current =
		where.disk !== undefined
			? undefined
			: target?.kind === "machine"
				? target.machineId
				: rows.find((row) => row.name === where.name)?.id;
	const open = (row: MachineRow) => {
		if (row.id === current && onCurrent) onCurrent();
		// The address already says this name, and the files on screen are another machine's: opening it by its name alone
		// would change nothing.
		else if (
			target?.kind === "machine" &&
			row.id !== current &&
			row.name === where.name
		)
			where.again(row.name);
		else where.open(row.name);
	};
	const head = (
		<div className="nv-h">
			<GroupHead
				id="machines"
				title="Machines"
				open={groups.open.machines}
				onToggle={groups.set}
			/>
			<span className="fg-count">{rows.length}</span>
		</div>
	);

	if (screen)
		return (
			<section className="fg-sec">
				{head}
				{groups.open.machines ? (
					<PhoneRows
						rows={rows}
						marks={marks}
						boxes={boxes}
						disks={disks}
						onOpen={open}
					/>
				) : null}
			</section>
		);

	// Up and Down go from row to row (the arrow before one is a Tab stop, not one of these); Right unfolds the disks, Left
	// folds them, and Left on a disk goes to its machine.
	const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		// with a modifier the key is the browser's (Back, Forward) or the desktop's
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		const at = event.target as HTMLElement;
		const { machine, disk } = at.dataset;
		if (event.key === "ArrowRight" && machine !== undefined && !disk) {
			event.preventDefault();
			disks.set(machine, true);
		} else if (event.key === "ArrowLeft" && machine !== undefined) {
			event.preventDefault();
			if (disk)
				nav.current
					?.querySelector<HTMLElement>(
						`[data-machine="${machine}"]:not([data-disk])`,
					)
					?.focus();
			else disks.set(machine, false);
		} else moveFocusOnArrows(nav.current, event);
	};

	return (
		<nav
			ref={nav}
			className="nx-nav fb-places fb-machines"
			aria-label="Machines"
			onKeyDown={onKeyDown}
		>
			<div className="nv-sec">
				{head}
				{groups.open.machines
					? rows.map((row) => {
							const unfolded = disks.open.has(row.id);
							return (
								<Fragment key={row.id}>
									<div className="fg-row fg-machine">
										<button
											type="button"
											className="fg-twist"
											aria-expanded={unfolded}
											aria-label={`Disks of ${row.name}`}
											title={`Disks of ${row.name}`}
											onClick={() => disks.set(row.id, !unfolded)}
										>
											<Icon
												name={unfolded ? "chevron-down" : "chevron-right"}
												size="xs"
											/>
										</button>
										<SidebarRow
											row={row}
											marks={marks(row)}
											boxes={boxes}
											on={row.id === current}
											onOpen={() => open(row)}
										/>
									</div>
									{unfolded ? <SidebarDisks row={row} boxes={boxes} /> : null}
								</Fragment>
							);
						})
					: null}
			</div>
		</nav>
	);
}

/** The colour of the machine as a dot; a plain machine icon while machines have no colours. */
function MachineMark({ colour }: { colour: Color | undefined }) {
	return colour ? (
		<i className="bx-dot" {...colourMark(colour)} aria-hidden="true" />
	) : (
		<Icon name="monitor" />
	);
}

/** The triangle of a machine neod tried and got no answer from. */
function Silent() {
	return (
		<span className="fg-warn" title="Not responding">
			<Icon name="alert-triangle" size="xs" />
			<span className="sr-only"> Not responding</span>
		</span>
	);
}

function SidebarRow({
	row,
	marks: { colour, off, silent },
	boxes,
	on,
	onOpen,
}: {
	row: MachineRow;
	marks: Marks;
	boxes: MachineBoxes;
	on: boolean;
	onOpen: () => void;
}) {
	const button = useRef<HTMLButtonElement>(null);
	const windowId = useWindow()?.id ?? "";
	// after "Back to your files" from this machine the focus comes back to its row, once the row is there
	useEffect(() => {
		if (takeRowFocus(windowId, row.id)) button.current?.focus();
	});
	return (
		<button
			ref={button}
			type="button"
			className={clsx("nv-i", on && "on")}
			aria-current={on ? "true" : undefined}
			data-machine={row.id}
			data-nx-focus
			onClick={onOpen}
		>
			<span className="nv-l">
				<MachineMark colour={colour} />
			</span>
			<span className="nv-t">{row.name}</span>
			{row.box === "local" ? null : (
				<MachineBoxChip machine={row} boxes={boxes} />
			)}
			{off ? <span className="fg-off">{off}</span> : null}
			{silent ? <Silent /> : null}
		</button>
	);
}

/** The disks of an unfolded machine, or what stands in their place. Read only now that it is unfolded. */
function useDisks(row: MachineRow, boxes: MachineBoxes) {
	const detail = useMachineDisks(row.name, !row.offline);
	let note: string | undefined;
	if (row.offline) note = disksAwayText(boxNameOf(boxes, row.box));
	else if (detail.data && detail.data.disks.length === 0)
		note = "This machine has no disk.";
	else if (!detail.data && detail.isError) note = errorText(detail.error);
	return {
		disks: row.offline ? undefined : detail.data?.disks,
		note,
		loading: !row.offline && detail.isPending,
		retry:
			!row.offline && !detail.data && detail.isError
				? () => void detail.refetch()
				: undefined,
	};
}

function DiskNote({
	loading,
	note,
	retry,
}: ReturnType<typeof useDisks>): React.ReactNode {
	if (loading)
		return (
			<p className="fg-trouble fg-disk-note" role="status">
				Reading the disks…
			</p>
		);
	if (!note) return null;
	return (
		<div className="fg-trouble fg-disk-note">
			<p role="status">{note}</p>
			{retry ? (
				<Button size="sm" onClick={retry}>
					Try again
				</Button>
			) : null}
		</div>
	);
}

function SidebarDisks({
	row,
	boxes,
}: {
	row: MachineRow;
	boxes: MachineBoxes;
}) {
	const where = useContext(MachinesPlaceContext);
	const state = useDisks(row, boxes);
	if (!where) return null;
	return (
		<>
			{state.disks?.map((disk: Disk) => {
				const on = where.name === row.name && where.disk === disk.target;
				return (
					<div key={disk.target} className="fg-row">
						<button
							type="button"
							className={clsx("nv-i fg-disk", on && "on")}
							aria-current={on ? "true" : undefined}
							data-machine={row.id}
							data-disk={disk.target}
							data-nx-focus
							onClick={() => where.open(row.name, disk.target)}
						>
							<span className="nv-l">
								<Icon name="hard-drive" />
							</span>
							<span className="nv-t">{disk.target}</span>
							<span className="fg-count">
								{formatBytes(disk.capacityBytes)}
							</span>
						</button>
					</div>
				);
			})}
			<DiskNote {...state} />
		</>
	);
}

function PhoneRows({
	rows,
	marks,
	boxes,
	disks,
	onOpen,
}: {
	rows: MachineRow[];
	marks: (row: MachineRow) => Marks;
	boxes: MachineBoxes;
	disks: ReturnType<typeof useUnfoldedDisks>;
	onOpen: (row: MachineRow) => void;
}) {
	const where = useContext(MachinesPlaceContext);
	const users = useMachineUsers(rows.map((row) => row.name));
	const list = useRef<HTMLUListElement>(null);
	const windowId = useWindow()?.id ?? "";
	useEffect(() => {
		for (const row of rows)
			if (takeRowFocus(windowId, row.id))
				list.current
					?.querySelector<HTMLElement>(`[data-machine="${row.id}"]`)
					?.focus();
	});
	if (!where) return null;
	return (
		<ul ref={list} className="fb-places-list" aria-label="Machines">
			{rows.map((row) => {
				const { colour, off, silent } = marks(row);
				const user = users.get(row.name);
				const unfolded = disks.open.has(row.id);
				const second =
					off ??
					(silent
						? "Not responding"
						: !row.ip
							? "No address yet"
							: user
								? `${user}@${row.ip}`
								: row.ip);
				return (
					<Fragment key={row.id}>
						<li className="fg-prow">
							<a
								className="fb-place-row"
								href={where.hrefOf(row.name)}
								data-machine={row.id}
								onClick={(event) => {
									event.preventDefault();
									onOpen(row);
								}}
							>
								<span className="fb-place-ico">
									<MachineMark colour={colour} />
								</span>
								<span className="fb-place-text">
									<b>{row.name}</b>
									<small>{second}</small>
								</span>
								{row.box === "local" ? null : (
									<MachineBoxChip machine={row} boxes={boxes} />
								)}
							</a>
							<button
								type="button"
								className="fg-act is-always"
								aria-expanded={unfolded}
								aria-label={`Disks of ${row.name}`}
								onClick={() => disks.set(row.id, !unfolded)}
							>
								<Icon name="hard-drive" size="sm" />
							</button>
						</li>
						{unfolded ? <PhoneDisks row={row} boxes={boxes} /> : null}
					</Fragment>
				);
			})}
		</ul>
	);
}

function PhoneDisks({ row, boxes }: { row: MachineRow; boxes: MachineBoxes }) {
	const where = useContext(MachinesPlaceContext);
	const state = useDisks(row, boxes);
	if (!where) return null;
	return (
		<>
			{state.disks?.map((disk: Disk) => (
				<li key={disk.target} className="fg-prow is-sub">
					<a
						className="fb-place-row"
						href={where.hrefOf(row.name, disk.target)}
						onClick={(event) => {
							event.preventDefault();
							where.open(row.name, disk.target);
						}}
					>
						<span className="fb-place-ico">
							<Icon name="hard-drive" />
						</span>
						<span className="fb-place-text">
							<b>{`${disk.target} · ${formatBytes(disk.capacityBytes)}`}</b>
							<small>disk of {row.name}</small>
						</span>
					</a>
				</li>
			))}
			{state.loading || state.note ? (
				<li className="fg-prow is-sub">
					<DiskNote {...state} />
				</li>
			) : null}
		</>
	);
}
