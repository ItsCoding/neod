import { useQuery } from "@tanstack/react-query";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Select } from "@/components/ui/fields";
import {
	browseShare,
	isOnline,
	type NasShare,
	shareLabel,
	useDockerShares,
} from "@/features/docker/nas";

/** The relative path a subfolder choice stands for: segments joined, no leading slash. */
export const relOf = (parts: string[]) => parts.join("/");

/** A relative path split into the folder it sits in and its last part: "neo-host/docker/webapp" is "neo-host/docker" and "webapp". */
function splitRel(rel: string): { parent: string; leaf: string } {
	const parts = rel.split("/");
	return {
		parent: parts.slice(0, -1).join("/"),
		leaf: parts[parts.length - 1] ?? "",
	};
}

/**
 * Picks a folder below a NAS share. A container gets a subfolder; the share root itself only with `wholeShare` (a NAS
 * folder mount) and only when the share is read-only in neo and the mount is read-only too (the server enforces the same
 * rule). `onChange` gets the share name and the relative path ("" while nothing is chosen, or the whole share).
 */
export function NasPathPicker({
	value,
	onChange,
	wholeShare,
	suggestion,
}: {
	value: { share: string; rel: string };
	onChange: (value: { share: string; rel: string }) => void;
	wholeShare?: { readOnly: boolean } | undefined;
	/** The folder the stack's data suggests on neod's share; offered while nothing is chosen on that share. */
	suggestion?: { share: string; rel: string } | null;
}) {
	const shares = useDockerShares(true);
	const list: NasShare[] = shares.data ?? [];
	const share = list.find((s) => s.spec.name === value.share) ?? list[0];
	const parts = value.rel ? value.rel.split("/") : [];
	const entries = useQuery({
		queryKey: ["docker", "nas-browse", share?.spec.name, value.rel],
		queryFn: () => browseShare(share?.spec.name ?? "", value.rel),
		enabled: share !== undefined && isOnline(share),
		retry: false,
	});
	// The suggested folder exists only when its parent lists it; a parent that does not answer means it is not there yet.
	const suggested =
		suggestion && suggestion.share === share?.spec.name ? suggestion : null;
	const suggestedSplit = splitRel(suggested?.rel ?? "");
	const suggestedParent = useQuery({
		queryKey: ["docker", "nas-browse", suggested?.share, suggestedSplit.parent],
		queryFn: () => browseShare(suggested?.share ?? "", suggestedSplit.parent),
		enabled: suggested !== null && share !== undefined && isOnline(share),
		retry: false,
	});
	const suggestionMissing =
		suggested !== null &&
		(suggestedParent.isError ||
			(suggestedParent.isSuccess &&
				!suggestedParent.data.some(
					(e) => e.dir && e.name === suggestedSplit.leaf,
				)));
	if (shares.isError) {
		return (
			<Banner kind="warn" title="NAS shares are not available">
				This host does not offer NAS mounts yet.
			</Banner>
		);
	}
	if (!share) {
		return (
			<Banner kind="info" title="No share is set up for Docker">
				Add a NAS share with the purpose Docker under Disk, NAS shares.
			</Banner>
		);
	}
	return (
		<div className="stack-12">
			<Field label="Share" htmlFor="nas-share">
				<Select
					id="nas-share"
					value={share.spec.name}
					options={list.map((s) => ({
						value: s.spec.name,
						label: `${shareLabel(s)}${isOnline(s) ? "" : " (offline)"}`,
					}))}
					onChange={(e) => onChange({ share: e.target.value, rel: "" })}
				/>
			</Field>
			{!isOnline(share) ? (
				<Banner kind="error" title="This share is not mounted">
					A stack would start with an empty folder. Reconnect it under Settings,
					Storage.
				</Banner>
			) : (
				<div>
					<nav className="dkr-crumbs" aria-label="Folder">
						<button
							type="button"
							onClick={() => onChange({ share: share.spec.name, rel: "" })}
						>
							/mnt/neo/{share.spec.name}
						</button>
						{parts.map((p, i) => (
							<button
								// biome-ignore lint/suspicious/noArrayIndexKey: a path can repeat a name
								key={`${i}:${p}`}
								type="button"
								onClick={() =>
									onChange({
										share: share.spec.name,
										rel: relOf(parts.slice(0, i + 1)),
									})
								}
							>
								/{p}
							</button>
						))}
					</nav>
					<div className="card tbl-card mt12">
						<div className="list dkr-fslist">
							{(entries.data ?? [])
								.filter((e) => e.dir)
								.map((e) => (
									<button
										type="button"
										key={e.name}
										className="lrow dkr-fsrow"
										onClick={() =>
											onChange({
												share: share.spec.name,
												rel: relOf([...parts, e.name]),
											})
										}
									>
										<Icon name="folder" size="sm" />
										<div className="name-2">
											<b>{e.name}</b>
										</div>
									</button>
								))}
							{entries.isPending ? (
								<div className="dkr-fsempty">Reading the folder…</div>
							) : null}
							{entries.isSuccess &&
							entries.data.filter((e) => e.dir).length === 0 ? (
								<div className="dkr-fsempty">No subfolders here.</div>
							) : null}
						</div>
					</div>
					{suggested && value.rel === "" ? (
						<>
							<p className="help">
								Suggested for neod's share:{" "}
								<span className="mono">
									/mnt/neo/{suggested.share}/{suggested.rel}
								</span>{" "}
								<Button size="sm" onClick={() => onChange(suggested)}>
									Use it
								</Button>
							</p>
							{suggestionMissing ? (
								<p className="help">
									This folder is not there yet. Create it on the share first: if
									the stack starts before that, Docker creates it as root.
								</p>
							) : null}
						</>
					) : null}
					{value.rel === "" && wholeShare && share.spec.readOnly ? (
						wholeShare.readOnly ? (
							<p className="help">
								The whole share, read-only, at{" "}
								<span className="mono">/mnt/neo/{share.spec.name}</span>. Or
								choose a subfolder.
							</p>
						) : (
							<p className="err" role="alert">
								This share is read-only. Turn on Read-only to mount the whole
								share, or choose a subfolder.
							</p>
						)
					) : value.rel === "" ? (
						<p className="err" role="alert">
							Choose a subfolder; the share root cannot be mounted.
						</p>
					) : (
						<p className="help">
							Mounted at{" "}
							<span className="mono">
								/mnt/neo/{share.spec.name}/{value.rel}
							</span>
						</p>
					)}
				</div>
			)}
		</div>
	);
}
