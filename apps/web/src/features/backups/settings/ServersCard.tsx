import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { ListRow } from "@/components/ui/table";
import { AddServerSheet } from "../servers/AddServerSheet";
import { RSYNC_MISSING_HERE } from "../servers/model";
import { useServers } from "../servers/queries";
import { timeAgo } from "../shell/format";
import { serverHref } from "../shell/nav";
import { LoadError } from "../shell/parts";

/** The card of Settings that lists the servers and adds one (B6). Nothing is drawn while `available` is false. */
export const available = true;

/** Other servers: address, whether the last test worked, Details… (the server's page) and Add a server…. */
export function ServersCard() {
	const go = useGo();
	const servers = useServers();
	const [adding, setAdding] = useState(false);
	return (
		<section aria-label="Other servers">
			<Card
				title="Other servers"
				subtitle="Servers are reached over SSH with neod's own key. Their folders and compose projects are backed up as their own items."
				actions={
					<Button size="sm" icon="plus" onClick={() => setAdding(true)}>
						Add a server…
					</Button>
				}
				flush
			>
				{servers.isError ? (
					<LoadError
						title="Could not load the servers"
						error={servers.error}
						onRetry={() => void servers.refetch()}
					/>
				) : !servers.data ? (
					<Skeleton kind="rows" lines={2} />
				) : (
					<>
						{servers.data.localRsync === false ? (
							<Banner kind="warn" title="rsync is missing on this host">
								{RSYNC_MISSING_HERE}
							</Banner>
						) : null}
						{servers.data.servers.length === 0 ? (
							<p className="bk-p dim bk-pad" data-testid="bk-no-servers">
								No other server is backed up. Add one to back up its folders and
								Docker compose projects, with database dumps.
							</p>
						) : (
							servers.data.servers.map((server) => (
								<ListRow
									key={server.id}
									title={server.name}
									sub={`${server.user}@${server.address}:${server.port}${
										server.lastTest
											? ` · tested ${timeAgo(server.lastTest.at)}`
											: " · not tested yet"
									}`}
									chevron={false}
									trail={
										<>
											{server.lastTest ? (
												<Badge kind={server.lastTest.ok ? "success" : "error"}>
													{server.lastTest.ok ? "Reachable" : "Failed"}
												</Badge>
											) : null}
											<Button
												size="sm"
												aria-label={`Details of ${server.name}`}
												onClick={() => go(serverHref(server.id))}
											>
												Details…
											</Button>
										</>
									}
								/>
							))
						)}
					</>
				)}
			</Card>
			<AddServerSheet open={adding} onOpenChange={setAdding} />
		</section>
	);
}
