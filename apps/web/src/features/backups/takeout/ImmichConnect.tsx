import type { TakeoutView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CopyField, Field, Input, Select } from "@/components/ui/fields";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";
import { takeoutKey, useTakeoutCall } from "./queries";

/**
 * A connection made here is still stored (with its key in the vault) while the iCloud item's Immich is the one in use: it would
 * become the one in use again if the iCloud connection were removed, so it can be forgotten.
 */
export function StoredConnection() {
	const disconnect = useTakeoutCall(
		() => trpcClient.backups.takeout.repair.immichDisconnect.mutate(),
		"Forget the Immich connection of the repair and its API key",
	);
	return (
		<div className="row between wrap-f g8">
			<p className="bk-help">
				A connection made here earlier is kept (with its key). It is not used
				while the iCloud item has one.
			</p>
			<Button
				size="sm"
				loading={disconnect.isPending}
				onClick={() => disconnect.mutate(undefined)}
			>
				Forget it
			</Button>
		</div>
	);
}

/**
 * The Immich the repair talks to when the iCloud item has none (D14): the container, its port and an administrator's API key, once.
 * The key goes to neo's vault and is never shown again; the page keeps it only while it is typed.
 */
export function ImmichConnect({ view }: { view: TakeoutView }) {
	const [container, setContainer] = useState("");
	const [port, setPort] = useState("2283");
	const [key, setKey] = useState("");
	useKeepMounted(key !== "");
	const own = view.immich.source === "takeout";
	const targets = useQuery({
		queryKey: [...takeoutKey, "immich-targets"],
		enabled: !own,
		queryFn: () => trpcClient.backups.takeout.repair.immichTargets.query(),
	});
	const connect = useTakeoutCall(
		(input: { container: string; port: number; key: string }) =>
			trpcClient.backups.takeout.repair.immichConnect.mutate({
				...input,
				library: "",
			}),
		"Connect Immich and keep its API key in neod's vault",
	);
	const disconnect = useTakeoutCall(
		() => trpcClient.backups.takeout.repair.immichDisconnect.mutate(),
		"Forget the Immich connection of the repair and its API key",
	);
	const chosen = targets.data?.find((t) => t.container === container);
	const portNumber = Number(port);
	const ready =
		container !== "" &&
		key !== "" &&
		Number.isInteger(portNumber) &&
		portNumber >= 1 &&
		portNumber <= 65535;

	if (own)
		return (
			<Card
				title="Immich"
				subtitle="The connection of the repair. Its API key is kept in neod's vault."
				actions={
					<Button
						size="sm"
						loading={disconnect.isPending}
						onClick={() => disconnect.mutate(undefined)}
					>
						Disconnect
					</Button>
				}
			>
				<p className="bk-help">
					{`The repair also updates Immich (${view.immich.container}): favourites, albums and the new dates.`}
				</p>
				{disconnect.problem ? (
					<Banner kind="error" title="Not disconnected">
						{disconnect.problem}
					</Banner>
				) : null}
			</Card>
		);

	return (
		<Card
			title="Connect Immich"
			subtitle="Optional. With it the repair also sets favourites and albums and has Immich read the new dates now; without it only the files change."
		>
			<form
				className="stack-12"
				onSubmit={(event) => {
					event.preventDefault();
					if (!ready) return;
					connect.mutate(
						{ container, port: portNumber, key },
						{ onSuccess: () => setKey("") },
					);
				}}
			>
				<p className="bk-help">
					Only an Immich that runs in a container on this host. neod does not
					open its Docker firewall for an Immich elsewhere on the network.
				</p>
				{targets.data?.length === 0 ? (
					<Banner kind="warn" title="No Immich server found on this host">
						Install Immich as a stack in Docker first, or leave this off.
					</Banner>
				) : null}
				<Field label="Immich server container" htmlFor="tk-immich">
					<Select
						id="tk-immich"
						value={container}
						onChange={(event) => setContainer(event.target.value)}
						options={[
							{ value: "", label: "Choose a container", disabled: true },
							...(targets.data ?? []).map((t) => ({
								value: t.container,
								label: `${t.container} (${t.image})`,
							})),
						]}
					/>
				</Field>
				{chosen && chosen.importPath === null ? (
					<Banner kind="warn" title="Immich cannot see the iCloud archive yet">
						Add this line to the volumes of its server in the compose file, then
						deploy the stack again.
						<CopyField value={chosen.volumeLine} />
					</Banner>
				) : null}
				<div className="grid grid-2">
					<Field label="Port inside the container" htmlFor="tk-immich-port">
						<Input
							id="tk-immich-port"
							inputMode="numeric"
							value={port}
							onChange={(event) =>
								setPort(event.target.value.replace(/\D/g, ""))
							}
						/>
					</Field>
					<Field
						label="Immich API key"
						htmlFor="tk-immich-key"
						help="Of an administrator. neod keeps it sealed and never shows it again."
					>
						<Input
							id="tk-immich-key"
							type="password"
							autoComplete="new-password"
							value={key}
							onChange={(event) => setKey(event.target.value)}
						/>
					</Field>
				</div>
				{connect.problem ? (
					<Banner kind="error" title="Not connected">
						{connect.problem}
					</Banner>
				) : null}
				<div>
					<Button
						type="submit"
						variant="primary"
						loading={connect.isPending}
						disabled={!ready}
					>
						Connect Immich
					</Button>
				</div>
			</form>
		</Card>
	);
}
