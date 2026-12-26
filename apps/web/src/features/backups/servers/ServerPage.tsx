import type { ServerTestResult } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { DONE, useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CodeBlock } from "@/components/ui/code-block";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { Progress } from "@/components/ui/progress";
import { ListRow } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { HeroCard } from "@/features/native/HeroCard";
import { errorText } from "@/features/settings/format";
import { neoCode } from "@/lib/errors";
import { useItems } from "../queries";
import { BackupsFrame } from "../shell/BackupsFrame";
import { timeAgo } from "../shell/format";
import { spaceWords } from "../shell/model";
import { itemHref } from "../shell/nav";
import { LoadError, StateBadge } from "../shell/parts";
import {
	childLabel,
	diskPercent,
	diskWords,
	RSYNC_MISSING_HERE,
	rightsWarnings,
	rightsWords,
	SERVER_SPACE_HINT,
	serverTotals,
	totalWords,
	VAULT_COMMAND,
	VAULT_OFF,
} from "./model";
import {
	usePublicKey,
	useServer,
	useServerActions,
	useServerStats,
	useServers,
} from "./queries";
import { ScanSection } from "./ScanSection";

/** The server pages (`/backups/server/<id>`) exist. Buttons that open one check `available`. */
export const available = true;

/**
 * `/backups/server/<id>`: one server of Other servers. The connection (name, address, test), what the server's disks say, the
 * items it has with their state and size, "Add backup targets" (what a scan found that is not backed up) and the key.
 */
export function ServerPage({ serverId }: { serverId: string }) {
	const go = useGo();
	const toast = useToast();
	const server = useServer(serverId);
	const servers = useServers();
	const items = useItems();
	const key = usePublicKey();
	const stats = useServerStats(serverId, server.isSuccess);
	const { test, trustHostKey, remove } = useServerActions();
	const [removing, setRemoving] = useState(false);
	const [result, setResult] = useState<ServerTestResult | null>(null);
	const [error, setError] = useState<string>();
	const view = server.data;

	// a read that fails again later leaves the page, and what is typed on it
	if (server.isError && (!view || neoCode(server.error) === "NOT_FOUND")) {
		return (
			<BackupsFrame title="Server">
				{neoCode(server.error) === "NOT_FOUND" ? (
					<Card>
						<Empty
							icon="server"
							title="No such server"
							text="It may be removed, or the link is old."
							actions={
								<Button
									variant="primary"
									icon="arrow-left"
									onClick={() => go("/backups")}
								>
									Overview
								</Button>
							}
						/>
					</Card>
				) : (
					<LoadError
						title="Could not load the server"
						error={server.error}
						loading={server.isFetching}
						onRetry={() => void server.refetch()}
					/>
				)}
			</BackupsFrame>
		);
	}
	if (!view) {
		return (
			<BackupsFrame title="Server">
				<Card>
					<Skeleton kind="rows" lines={4} />
				</Card>
			</BackupsFrame>
		);
	}

	const own = (items.data ?? []).filter(
		(i) => i.group === `server:${serverId}`,
	);
	const totals = serverTotals(own);
	const names = own.map((i) => i.name);
	// a changed key is only known from a test: the saved test says it, and so does the one just made
	const changed = result?.hostKey?.state === "changed" ? result.hostKey : null;
	const last = result ?? null;

	const run = async () => {
		setError(undefined);
		try {
			setResult(await test.mutateAsync({ id: serverId as never }));
		} catch (cause) {
			setError(errorText(cause));
		}
	};

	return (
		<BackupsFrame title={view.name}>
			<HeroCard
				back={{ label: "Overview", href: "/backups" }}
				tile={
					<span className="tile tile-lg">
						<Icon name="server" />
					</span>
				}
				title={view.name}
				badges={connectionBadge(view.lastTest, last)}
				sub={
					view.system ?? "Another server, reached over SSH with neod's own key"
				}
				facts={[
					{
						label: "Docker",
						value: view.rights
							? view.rights.docker
								? "On"
								: "Off"
							: "Not known yet",
					},
					{ label: "Items", value: String(totals.count) },
					{
						label: "Space used",
						value: (
							<span data-testid="bk-server-space" title={SERVER_SPACE_HINT}>
								{totalWords(totals)}
							</span>
						),
					},
					{
						label: "Last backup",
						value: totals.lastBackupAt
							? timeAgo(totals.lastBackupAt)
							: totals.count > 0
								? "Never"
								: "—",
					},
				]}
				actions={
					<Button
						variant="primary"
						icon="plug"
						loading={test.isPending}
						onClick={() => void run()}
					>
						Test the connection
					</Button>
				}
			/>
			<div className="stack-12" data-testid="bk-server-details">
				{servers.data?.localRsync === false ? (
					<Banner kind="error" title="rsync is missing on this host">
						{RSYNC_MISSING_HERE}
					</Banner>
				) : null}
				{result?.ok ? (
					<Banner kind="success" title="Connected">
						{rightsWords(result.rights, result.system).join(" · ")}
					</Banner>
				) : null}
				{view.lastTest && !view.lastTest.ok && !result ? (
					<Banner kind="error" title="The last test failed">
						{view.lastTest.error ?? "The server did not answer."}
					</Banner>
				) : null}
				{result && !result.ok && !changed ? (
					<Banner kind="error" title="Could not connect">
						{result.error ?? "The server did not accept neod's key."}
					</Banner>
				) : null}
				{changed ? (
					<Banner
						kind="error"
						title="The server's host key changed"
						action={
							<Button
								size="sm"
								variant="danger"
								loading={trustHostKey.isPending}
								onClick={() =>
									void trustHostKey
										.mutateAsync({
											id: serverId,
											fingerprint: changed.fingerprint,
										})
										.then(() => {
											toast("The new host key is trusted", { kind: "success" });
											return run();
										})
										.catch((cause) => setError(errorText(cause)))
								}
							>
								Replace the host key
							</Button>
						}
					>
						neod refused to log in: the key this server offers now (
						<span className="mono">{changed.fingerprint}</span>) is not the one
						neod remembers (<span className="mono">{changed.stored}</span>).
						That happens when the server was reinstalled, and it is also what a
						man-in-the-middle looks like. Replace it only if you know why it
						changed.
					</Banner>
				) : null}
				{last
					? rightsWarnings(last).map((w) => (
							<Banner kind="warn" key={w}>
								{w}
							</Banner>
						))
					: null}
				{error ? (
					<Banner kind="error" title="That did not work">
						{error}
					</Banner>
				) : null}

				<Card
					title="Disks"
					subtitle="The file systems of this server that hold what neod backs up"
				>
					{stats.isError ? (
						<p className="bk-p dim">The disks could not be read.</p>
					) : !stats.data ? (
						<Skeleton lines={2} />
					) : (
						<div className="stack-12">
							{stats.data.error ? (
								<Banner kind="warn" title="Could not read the disks">
									{stats.data.error}
								</Banner>
							) : null}
							{stats.data.disks.length === 0 && !stats.data.error ? (
								<p className="bk-p dim">The server told no disk sizes.</p>
							) : null}
							{stats.data.disks.map((disk) => {
								const percent = diskPercent(disk);
								return (
									<Progress
										key={disk.mount}
										label={disk.mount}
										right={diskWords(disk)}
										value={percent}
										kind={percent >= 90 ? "warn" : "ok"}
										ariaLabel={`${disk.mount}: ${diskWords(disk)}`}
										thin
									/>
								);
							})}
							{stats.data.disks.length > 0 ? (
								<p className="bk-p dim">
									{stats.data.error ? "Last read " : "Read "}
									{timeAgo(stats.data.at)} (at most once a minute).
								</p>
							) : null}
						</div>
					)}
				</Card>

				<Card title="Backs up" subtitle="The items of this server" flush>
					{items.isPending ? (
						<Skeleton kind="rows" lines={2} />
					) : own.length === 0 ? (
						<p className="bk-p dim bk-pad">
							Nothing is backed up from this server yet. Scan it below to see
							what it has.
						</p>
					) : (
						own.map((item) => (
							<ListRow
								key={item.id}
								title={childLabel(item.name, view.name)}
								sub={`${item.newest ? `Last backup ${timeAgo(item.newest.at)}` : "No backup yet"} · Space used ${spaceWords(item.repoBytes)}`}
								href={itemHref(item.id)}
								trail={<StateBadge state={item.state} />}
							/>
						))
					)}
				</Card>

				<Card
					title="Add backup targets"
					subtitle="What neod finds on this server that is not backed up yet"
				>
					<ScanSection server={view} onError={setError} />
				</Card>

				<Card title="Connection">
					<Kv
						items={[
							{
								k: "Address",
								value: `${view.user}@${view.address}:${view.port}`,
								mono: true,
							},
							{
								k: "System",
								value: view.system ?? "Not known yet: test the connection",
							},
							{
								k: "Connection",
								value: connectionDetail(view.lastTest, last),
							},
							{
								k: "What neod may do",
								value:
									rightsWords(last?.rights ?? view.rights, null).join(" · ") ||
									"Not known yet",
							},
							{
								k: "Backs up",
								value: names.length > 0 ? names.join(", ") : "Nothing",
							},
							{
								k: "Host key",
								value: view.hostKey
									? `${view.hostKey.fingerprint} (${view.hostKey.type})`
									: "Not trusted yet",
								mono: true,
							},
							{ k: "Key", value: "neod's own key (no password stored)" },
						]}
					/>
					<p className="bk-q">neod's public key</p>
					{key.data?.available && key.data.publicKey ? (
						<CodeBlock
							lang="sh"
							title="neod's public key"
							code={key.data.publicKey}
						/>
					) : key.data ? (
						<Banner kind="warn" title="neod has no key yet">
							{VAULT_OFF}
							<code className="mono"> {VAULT_COMMAND}</code>
						</Banner>
					) : (
						<Skeleton lines={2} />
					)}
				</Card>

				<div>
					<Button
						variant="danger"
						icon="trash"
						onClick={() => setRemoving(true)}
					>
						Remove server…
					</Button>
				</div>
			</div>
			<ConfirmDialog
				open={removing}
				onOpenChange={setRemoving}
				danger
				title={`Remove ${view.name}?`}
				confirmLabel="Remove server"
				confirmText={view.name}
				message={
					<>
						{names.length} {names.length === 1 ? "item" : "items"} of this
						server
						{names.length > 0 ? ` (${names.join(", ")})` : ""} stop being backed
						up. They stay in the list, switched off and marked &quot;server
						removed&quot;, with their backups, until you delete them from their
						own pages (that forgets the backups). Nothing on {view.name} is
						changed: remove neod's key from its authorized_keys yourself.
					</>
				}
				onConfirm={async () => {
					await remove.mutateAsync({ id: serverId, confirm: view.name });
					toast(`${view.name} is removed; its backups stay in the repository`, {
						kind: "success",
					});
					go("/backups", DONE);
				}}
			/>
		</BackupsFrame>
	);
}

/** The badge in the hero: how the last connection test went. */
function connectionBadge(
	saved: { at: number; ok: boolean; error: string | null } | null,
	fresh: ServerTestResult | null,
) {
	const ok = fresh ? fresh.ok : saved?.ok;
	if (ok === undefined) return <Badge kind="outline">Not tested yet</Badge>;
	return (
		<Badge kind={ok ? "success" : "error"} dot>
			{ok ? "Reachable" : "Failed"}
		</Badge>
	);
}

function connectionDetail(
	saved: { at: number; ok: boolean; error: string | null } | null,
	fresh: ServerTestResult | null,
) {
	if (fresh)
		return (
			<>
				<Badge kind={fresh.ok ? "success" : "error"}>
					{fresh.ok ? "Reachable" : "Failed"}
				</Badge>{" "}
				<span className="dim">tested just now</span>
			</>
		);
	if (!saved) return <span className="dim">Not tested yet</span>;
	return (
		<>
			<Badge kind={saved.ok ? "success" : "error"}>
				{saved.ok ? "Reachable" : "Failed"}
			</Badge>{" "}
			<span className="dim">tested {timeAgo(saved.at)}</span>
		</>
	);
}
