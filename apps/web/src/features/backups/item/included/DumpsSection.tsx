import type { StackDumpConfig } from "@neo/shared";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/fields";
import { useConfigChange, useItem, useItemConfig } from "../../queries";
import { DumpRestoreSheet, ENGINE_NAME } from "../../restore/DumpRestoreSheet";
import { useBackupBlocker } from "../../shell/BackupsFrame";
import { formatBytes, formatDateTime, useZone } from "../../shell/format";

/** B5 fills this slot (database dumps of a stack): shown for a stack whose backups can hold them. */
export const available = true;

/** What the last dump of a service did, in the owner's words. */
export function lastDumpWords(
	dump: StackDumpConfig,
	zone: string | undefined,
): string {
	if (dump.lastAt != null && dump.lastBytes != null)
		return `Last dump: ${formatBytes(dump.lastBytes)}, ${formatDateTime(dump.lastAt, zone)}`;
	return "No dump yet";
}

/**
 * "Database dumps": the Postgres, MySQL and MariaDB services of the stack, each with a switch. A switched-on dump is taken inside
 * the database's container before the files are copied, so the copy of the database is consistent. Credentials are read inside the
 * container by the dump itself: neo never sees them and they are not shown here.
 */
export function DumpsSection({ itemId }: { itemId: string }) {
	const config = useItemConfig(itemId);
	const item = useItem(itemId);
	const change = useConfigChange(itemId);
	const blocker = useBackupBlocker();
	const zone = useZone();
	const [restoring, setRestoring] = useState<StackDumpConfig | null>(null);
	if (
		config.data?.kind !== "stack" &&
		config.data?.kind !== "server-project" &&
		config.data?.kind !== "server-container"
	)
		return null;
	const c = config.data;
	const dumps = c.dumps ?? [];
	const set = (service: string, enabled: boolean) =>
		change.mutate({
			...c,
			dumps: dumps.map((d) => (d.service === service ? { ...d, enabled } : d)),
		});
	return (
		<>
			<Card
				title="Database dumps"
				subtitle="A dump is taken inside the database's container before the files are copied, so the copy of the database is consistent. The container's own login is used: neod never sees a password."
			>
				{dumps.length === 0 ? (
					<p className="bk-p dim">
						{c.kind === "server-container"
							? "This container is not a Postgres, MySQL or MariaDB database."
							: `No Postgres, MySQL or MariaDB service found in this ${c.kind === "stack" ? "stack" : "project"}.`}
					</p>
				) : (
					<div className="lst bk-sws" data-testid="bk-dumps">
						{dumps.map((dump) => (
							<div className="bk-ir" key={dump.service}>
								<span className="r-main">
									<b className="mono">{dump.service}</b>
									<i>
										{ENGINE_NAME[dump.engine]} · {lastDumpWords(dump, zone)}
										{dump.running === false ? " · not running now" : ""}
									</i>
									{dump.lastError ? (
										<i className="bad-t">{dump.lastError}</i>
									) : null}
								</span>
								<Button
									size="sm"
									aria-label={`Restore the dump of ${dump.service}`}
									{...(blocker ? { disabledReason: blocker } : {})}
									disabled={item.data === undefined}
									onClick={() => setRestoring(dump)}
								>
									Restore…
								</Button>
								<Switch
									aria-label={`Dump the database of ${dump.service}`}
									checked={dump.enabled}
									disabled={change.isPending}
									onChange={(event) => set(dump.service, event.target.checked)}
								/>
							</div>
						))}
					</div>
				)}
			</Card>
			{restoring && item.data ? (
				<DumpRestoreSheet
					item={item.data}
					service={restoring.service}
					engine={restoring.engine}
					onClose={() => setRestoring(null)}
				/>
			) : null}
		</>
	);
}
