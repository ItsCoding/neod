import { groupVolumePlaces, type VolumeGroup } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { useContext } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { GroupHead } from "../GroupHead";
import { useOpenGroups } from "../groups";
import { VolumesPlaceContext } from "./context";
import {
	placesTrouble,
	readOldVolumePlaces,
	useVolumePlaces,
	useVolumesOn,
} from "./queries";

export const GROUP_ICONS: Record<VolumeGroup["kind"], IconName> = {
	stack: "layers",
	project: "layers",
	container: "container",
	unused: "archive",
};

export const volumeCount = (n: number) =>
	`${n} ${n === 1 ? "volume" : "volumes"}`;

/**
 * The group "Volumes" of the places, one row per app: in the sidebar, or with `screen` as a section of the phone's list.
 * It is not there where there is nothing to list, and what goes wrong stays inside it.
 */
export function VolumesNav({ screen = false }: { screen?: boolean }) {
	const where = useContext(VolumesPlaceContext);
	const on = useVolumesOn();
	const places = useVolumePlaces();
	const groups = useOpenGroups();
	const queryClient = useQueryClient();
	if (!where || !on) return null;
	const list = groupVolumePlaces(places.data ?? []);
	const failed = places.isError && !places.data;
	if (!failed && list.length === 0) return null;
	const open = groups.open.volumes;
	const head = (
		<div className="nv-h">
			<GroupHead
				id="volumes"
				title="Volumes"
				open={open}
				onToggle={(id, on) => {
					groups.set(id, on);
					if (on) readOldVolumePlaces(queryClient);
				}}
			/>
			{places.data ? (
				<span className="fg-count">{places.data.length}</span>
			) : null}
		</div>
	);
	const trouble = failed ? (
		<div className="fg-trouble">
			<p>{placesTrouble(places.error).title}</p>
			<Button size="sm" onClick={() => void places.refetch()}>
				Try again
			</Button>
		</div>
	) : null;
	if (screen)
		return (
			<section className="fg-sec">
				{head}
				{open
					? (trouble ?? (
							<ul className="fb-places-list" aria-label="Volumes">
								{list.map((group) => (
									<li key={group.id} className="fg-prow">
										<a
											className="fb-place-row"
											href={where.hrefOf(group.id)}
											onClick={(event) => {
												event.preventDefault();
												where.open(group.id);
											}}
										>
											<span className="fb-place-ico">
												<Icon name={GROUP_ICONS[group.kind]} />
											</span>
											<span className="fb-place-text">
												<b>{group.name}</b>
												<small>{volumeCount(group.volumes.length)}</small>
											</span>
										</a>
									</li>
								))}
							</ul>
						))
					: null}
			</section>
		);
	return (
		<div className="nv-sec">
			{head}
			{open
				? (trouble ??
					list.map((group) => (
						<div key={group.id} className="fg-row">
							<button
								type="button"
								className={clsx("nv-i", group.id === where.group && "on")}
								aria-current={group.id === where.group ? "true" : undefined}
								data-nx-focus
								onClick={() => where.open(group.id)}
							>
								<span className="nv-l">
									<Icon name={GROUP_ICONS[group.kind]} />
								</span>
								<span className="nv-t">{group.name}</span>
								<span className="fg-count">{group.volumes.length}</span>
							</button>
						</div>
					)))
				: null}
		</div>
	);
}
