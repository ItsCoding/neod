import { Command } from "cmdk";
import { useId, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { offsetLabel } from "./zones";

/** What a zone is searched by: its name, the city in words, and its offset. */
const words = (zone: string, offset: string) =>
	`${zone} ${zone.replaceAll("_", " ")} ${offset}`.toLowerCase();

const region = (zone: string) =>
	zone.includes("/") ? zone.slice(0, zone.indexOf("/")) : "Other";

/**
 * The zone as a button that opens the host's own list, grouped by region and searched by typing: a city, a region or an
 * offset. The list of a host has some hundred entries, too many to scroll through on a phone.
 */
export function ZonePicker({
	value,
	zones,
	at,
	disabled,
	onChange,
	labelledBy,
}: {
	value: string;
	zones: readonly string[];
	/** The moment the offsets are of. */
	at: number;
	disabled?: boolean;
	onChange: (zone: string) => void;
	/** The id of the field's label. */
	labelledBy: string;
}) {
	const id = useId();
	const [open, setOpen] = useState(false);
	// offsets change with summer time only, so the hour is near enough
	const hour = Math.floor(at / 3_600_000) * 3_600_000;
	const groups = useMemo(() => {
		if (!open) return [];
		const by = new Map<string, { zone: string; offset: string }[]>();
		for (const zone of zones) {
			const list = by.get(region(zone)) ?? [];
			list.push({ zone, offset: offsetLabel(zone, hour) });
			by.set(region(zone), list);
		}
		return [...by];
	}, [open, zones, hour]);
	const offset = offsetLabel(value, at);
	return (
		<>
			<button
				type="button"
				id={id}
				className="control dt-zone"
				disabled={disabled}
				aria-haspopup="dialog"
				aria-labelledby={`${labelledBy} ${id}`}
				onClick={() => setOpen(true)}
			>
				<span>
					{value} {offset ? <small>{offset}</small> : null}
				</span>
				<Icon name="chevron-down" size="sm" />
			</button>
			<Dialog
				open={open}
				onOpenChange={setOpen}
				title="Choose a time zone"
				size="sm"
				flush
			>
				<Command
					className="dt-cmd"
					label="Search the time zones"
					filter={(item, search, keywords) => {
						const text = keywords?.[0] ?? item.toLowerCase();
						return search
							.toLowerCase()
							.split(/\s+/)
							.every((word) => text.includes(word))
							? 1
							: 0;
					}}
				>
					<div className="dt-cmd-search">
						<Icon name="search" size="sm" />
						<Command.Input placeholder="City, region or UTC+1" />
					</div>
					<Command.List className="dt-cmd-list">
						<Command.Empty className="dt-cmd-empty">
							No time zone of the host matches.
						</Command.Empty>
						{groups.map(([name, list]) => (
							<Command.Group key={name} heading={name}>
								{list.map(({ zone, offset }) => (
									<Command.Item
										key={zone}
										value={zone}
										keywords={[words(zone, offset)]}
										onSelect={() => {
											onChange(zone);
											setOpen(false);
										}}
									>
										<span>{zone}</span>
										<small>{offset}</small>
										{zone === value ? (
											<Icon name="check" size="sm" label="Current choice" />
										) : null}
									</Command.Item>
								))}
							</Command.Group>
						))}
					</Command.List>
				</Command>
			</Dialog>
		</>
	);
}
