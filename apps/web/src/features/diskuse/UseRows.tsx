import { formatWritten } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { Fragment, type ReactNode, useId } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Select } from "@/components/ui/fields";
import { fetchMachines, machinesKey } from "@/features/machines/queries";
import { useFeatures } from "@/lib/features";
import { type Listed, type Order, type OrderKey, PANEL_PARTS } from "./listed";

/** neod cannot look inside a machine: the way there, while the machine is there and terminals reach machines. */
function MachineInside({ name, box }: { name: string; box: string }) {
	const features = useFeatures();
	const on =
		features?.includes("machines") === true &&
		features.includes("terminal.vms");
	const machines = useQuery({
		queryKey: machinesKey,
		queryFn: fetchMachines,
		enabled: on,
		retry: false,
	});
	const there = machines.data?.some((m) => m.name === name && m.box === box);
	return (
		<div className="use-inside">
			<p>
				neod sees a machine only as a whole. To find the program that writes,
				look inside the machine.
			</p>
			{on && there ? (
				<NavLink
					className="btn btn-secondary btn-sm"
					href={`/terminal/new?target=${encodeURIComponent(name)}`}
				>
					<Icon name="terminal" />
					<span className="use-cut">{`Open terminal of ${name}`}</span>
				</NavLink>
			) : null}
		</div>
	);
}

function noteOf(row: Listed): string {
	if (row.folded) {
		const { names, count } = row.folded;
		const more = count - names.length;
		return `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
	}
	switch (row.kind) {
		case "ended":
			return "Containers and image builds that have finished. neod still knows what they wrote, but no longer which was which.";
		case "system":
			return "The file system’s own notes and other writes that no single app caused.";
		case "host":
			return "Programs of the host that have no counter of their own on this computer, counted together.";
		case "container":
			return "This is one container that belongs to no stack. There is nothing more inside.";
		default:
			if (row.name === "Signed-in users")
				return "Everything that people signed in to this computer run, terminals included.";
			if (row.name === "Short-lived tasks")
				return "Short commands that systemd starts and that end again, counted together.";
			return "This is one program. There is nothing more inside.";
	}
}

/** What an opened row without parts shows. */
function Inside({ row, box }: { row: Listed; box: string }) {
	return row.kind === "machine" ? (
		<MachineInside name={row.name} box={box} />
	) : (
		<div className="use-inside">
			<p>{noteOf(row)}</p>
		</div>
	);
}

/** Rows with something to see get the arrow; the others still open to say so. */
const hasInside = (row: Listed) =>
	row.parts.length > 0 ||
	["machine", "ended", "host", "system", "small"].includes(row.kind);

function Arrow({ row, open }: { row: Listed; open: boolean }) {
	return (
		<span className="use-exp" aria-hidden="true">
			{hasInside(row) ? (open ? "▾" : "▸") : ""}
		</span>
	);
}

function Name({
	name,
	sub,
	mono,
}: {
	name: string;
	sub?: string;
	mono?: true;
}) {
	return (
		<span className="name-2">
			<b className={mono && "mono"}>{name}</b>
			{sub ? <span>{sub}</span> : null}
		</span>
	);
}

const partDetail = (row: Listed, part: string) =>
	row.kind === "panel" ? PANEL_PARTS[part] : undefined;

function Share({
	bytes,
	total,
	spoken,
}: {
	bytes: number;
	total: number;
	/** Says what the number is a share of, where no column head does. */
	spoken?: true;
}) {
	const share = total > 0 ? (bytes / total) * 100 : 0;
	const shown = Math.round(share);
	const text = `${bytes > 0 && shown === 0 ? "<1" : shown} %`;
	return (
		<span className="use-share">
			<span className="use-track" aria-hidden="true">
				<i style={{ width: `${bytes > 0 ? Math.max(1.5, share) : 0}%` }} />
			</span>
			<span className="num" aria-hidden={spoken}>
				{text}
			</span>
			{spoken ? (
				<span className="sr-only">{`${text} of all writes`}</span>
			) : null}
		</span>
	);
}

export interface RowsProps {
	rows: Listed[];
	box: string;
	readBytes: number;
	writtenBytes: number;
	order: Order;
	onOrder(key: OrderKey): void;
	open: ReadonlySet<string>;
	onToggle(id: string): void;
}

const LABEL = "Disk use by app";

export function UseTable(props: RowsProps) {
	const { rows, order, open, onToggle, writtenBytes } = props;
	const head = (key: OrderKey, label: string, right?: true): ReactNode => (
		<th
			scope="col"
			className={clsx(right && "r")}
			aria-sort={
				order.key === key
					? order.dir === "asc"
						? "ascending"
						: "descending"
					: undefined
			}
		>
			<button type="button" className="sort" onClick={() => props.onOrder(key)}>
				{label}
				{order.key === key ? (
					<Icon name={order.dir === "asc" ? "arrow-up" : "arrow-down"} />
				) : null}
			</button>
		</th>
	);
	return (
		<div className="card tbl-card">
			<div className="tbl-scroll">
				<table className="tbl use-tbl" aria-label={LABEL}>
					<colgroup>
						<col />
						<col className="use-c-share" />
						<col className="use-c-n" />
						<col className="use-c-n" />
					</colgroup>
					<thead>
						<tr>
							{head("name", "App")}
							{head("share", "Share of all writes")}
							{head("written", "Written", true)}
							{head("read", "Read", true)}
						</tr>
					</thead>
					<tbody>
						{rows.map((row) => {
							const is = open.has(row.id);
							return (
								<Fragment key={row.id}>
									{/* the button in the row is the keyboard's way; its click arrives here */}
									<tr
										className={clsx("use-row", is && "is-selected")}
										data-row={row.id}
										onClick={() => onToggle(row.id)}
									>
										<th scope="row">
											<button
												type="button"
												className="use-open"
												aria-expanded={is}
											>
												<Arrow row={row} open={is} />
												<Name name={row.name} sub={row.label} />
											</button>
										</th>
										<td>
											<Share bytes={row.writtenBytes} total={writtenBytes} />
										</td>
										<td className="r num">{formatWritten(row.writtenBytes)}</td>
										<td className="r num">{formatWritten(row.readBytes)}</td>
									</tr>
									{!is ? null : row.parts.length > 0 ? (
										row.parts.map((part) => (
											<tr className="use-kid" key={part.name}>
												<th scope="row">
													<Name
														name={part.name}
														sub={partDetail(row, part.name)}
														mono
													/>
												</th>
												<td />
												<td className="r num">
													{formatWritten(part.writtenBytes)}
												</td>
												<td className="r num">
													{formatWritten(part.readBytes)}
												</td>
											</tr>
										))
									) : (
										<tr className="use-note">
											<td colSpan={4}>
												<Inside row={row} box={props.box} />
											</td>
										</tr>
									)}
								</Fragment>
							);
						})}
					</tbody>
					<tfoot>
						<tr>
							<th scope="row">All together</th>
							<td />
							<td className="r num">{formatWritten(writtenBytes)}</td>
							<td className="r num">{formatWritten(props.readBytes)}</td>
						</tr>
					</tfoot>
				</table>
			</div>
		</div>
	);
}

const ORDERS = [
	{ value: "written", label: "Written" },
	{ value: "read", label: "Read" },
	{ value: "name", label: "Name" },
];

function Amounts({ written, read }: { written: number; read: number }) {
	return (
		<span className="use-nums">
			<b className="num">
				{formatWritten(written)} <small>written</small>
			</b>
			<span className="num">{formatWritten(read)} read</span>
		</span>
	);
}

/** The phone's list: the same rows, ordered from a menu. */
export function UseList(props: RowsProps) {
	const { rows, open, onToggle, writtenBytes } = props;
	const id = useId();
	return (
		<>
			<label className="use-order" htmlFor={id}>
				Order by
				<Select
					id={id}
					value={props.order.key === "share" ? "written" : props.order.key}
					options={ORDERS}
					onChange={(e) => props.onOrder(e.target.value as OrderKey)}
				/>
			</label>
			<ul className="card use-list" aria-label={LABEL}>
				{rows.map((row) => {
					const is = open.has(row.id);
					return (
						<li key={row.id} data-row={row.id}>
							<button
								type="button"
								className="use-li"
								aria-expanded={is}
								onClick={() => onToggle(row.id)}
							>
								<Name name={row.name} sub={row.label} />
								<Amounts written={row.writtenBytes} read={row.readBytes} />
								<Share bytes={row.writtenBytes} total={writtenBytes} spoken />
							</button>
							{!is ? null : row.parts.length > 0 ? (
								<ul className="use-kids">
									{row.parts.map((part) => (
										<li key={part.name}>
											<Name
												name={part.name}
												sub={partDetail(row, part.name)}
												mono
											/>
											<span className="use-nums">
												<span className="num">
													{formatWritten(part.writtenBytes)} written
												</span>
												<span className="num">
													{formatWritten(part.readBytes)} read
												</span>
											</span>
										</li>
									))}
								</ul>
							) : (
								<Inside row={row} box={props.box} />
							)}
						</li>
					);
				})}
				<li className="use-total">
					<b>All together</b>
					<Amounts written={writtenBytes} read={props.readBytes} />
				</li>
			</ul>
		</>
	);
}
