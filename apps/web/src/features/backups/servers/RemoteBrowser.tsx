import { RemoteBackupPath, type ServerRef } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Input } from "@/components/ui/fields";
import { parentOf } from "@/features/files/paths";
import { errorText } from "@/features/settings/format";
import { useRemoteListing } from "./queries";

/** What is wrong with a path typed for a server, in words; null when it is fine (the server checks it again). */
export function remotePathProblem(path: string): string | null {
	const parsed = RemoteBackupPath.safeParse(path);
	return parsed.success
		? null
		: (parsed.error.issues[0]?.message ?? "is not a path");
}

/**
 * The folders of a server, one level at a time (listed over SSH by the server; neo only ever reads). Folders are ticked to be
 * backed up; a path can also be typed. `taken` are folders the item has already: listed, but not offered again.
 */
export function RemoteBrowser({
	remote,
	selected,
	onChange,
	taken = [],
}: {
	remote: ServerRef;
	selected: readonly string[];
	onChange: (paths: string[]) => void;
	taken?: readonly string[];
}) {
	const [dir, setDir] = useState<string>();
	const [typed, setTyped] = useState("");
	const listing = useRemoteListing(remote, dir);
	const shown = listing.data?.path ?? dir ?? "";
	const toggle = (path: string, on: boolean) =>
		onChange(
			on
				? selected.includes(path)
					? [...selected]
					: [...selected, path]
				: selected.filter((p) => p !== path),
		);
	const typedProblem = typed.trim() ? remotePathProblem(typed.trim()) : null;
	return (
		<div className="stack-12" data-testid="bk-remote-browser">
			<div className="row between wrap-f g8">
				<code className="mono bk-help" data-testid="bk-remote-dir">
					{shown || "…"}
				</code>
				{listing.data?.parent ? (
					<Button
						size="sm"
						onClick={() => setDir(listing.data?.parent ?? parentOf(shown))}
					>
						Up
					</Button>
				) : null}
			</div>
			{listing.isError ? (
				<Banner kind="warn" title="Cannot list this folder">
					{errorText(listing.error)} You can still type a path below.
				</Banner>
			) : (
				<div className="bk-pl">
					{listing.isPending ? (
						<div className="bk-f-empty">Reading the folder…</div>
					) : listing.data.folders.length === 0 ? (
						<div className="bk-f-empty">There are no folders in here.</div>
					) : (
						listing.data.folders.map((folder) => {
							const was = taken.includes(folder.path);
							const problem = remotePathProblem(folder.path);
							return (
								<div className="bk-pl-row" key={folder.path}>
									<Checkbox
										label=""
										aria-label={`Back up ${folder.path}`}
										checked={was || selected.includes(folder.path)}
										disabled={was || problem !== null}
										title={
											was
												? "The item has this folder already."
												: (problem ?? undefined)
										}
										onChange={(event) =>
											toggle(folder.path, event.target.checked)
										}
									/>
									<button
										type="button"
										className="bk-pl-open"
										disabled={!folder.readable}
										onClick={() => setDir(folder.path)}
									>
										<Icon name="folder" size="sm" />
										<span className={folder.readable ? undefined : "dim"}>
											{folder.name}
											{folder.readable ? "" : " (not readable)"}
										</span>
									</button>
								</div>
							);
						})
					)}
				</div>
			)}
			{listing.data?.truncated ? (
				<p className="bk-help">
					The folder has more folders than are listed here. Type the path of the
					one you want below.
				</p>
			) : null}
			<form
				className="row g8 bk-addrow"
				onSubmit={(event) => {
					event.preventDefault();
					const path = typed.trim();
					if (!path || typedProblem || taken.includes(path)) return;
					toggle(path, true);
					setTyped("");
				}}
			>
				<Field
					label="Or type a folder"
					htmlFor="bk-remote-typed"
					{...(typedProblem ? { error: `The path ${typedProblem}` } : {})}
				>
					<Input
						id="bk-remote-typed"
						mono
						placeholder="/srv/data"
						value={typed}
						onChange={(event) => setTyped(event.target.value)}
					/>
				</Field>
				<Button
					type="submit"
					icon="plus"
					disabled={!typed.trim() || typedProblem !== null}
				>
					Add
				</Button>
			</form>
			{selected.length > 0 ? (
				<div className="lst bk-sws" data-testid="bk-remote-selected">
					{selected.map((path) => (
						<div className="bk-ir" key={path}>
							<span className="r-main">
								<b className="mono">{path}</b>
							</span>
							<Button
								size="sm"
								variant="ghost"
								icon="trash"
								aria-label={`Do not back up ${path}`}
								onClick={() => toggle(path, false)}
							>
								Remove
							</Button>
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}
