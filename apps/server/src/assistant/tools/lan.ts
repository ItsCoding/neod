import { type LanDevice, LanMac } from "@neo/shared";
import { z } from "zod";
import { redact } from "../../jobs/redact.js";
import {
	ToolFailure,
	type ToolModule,
	type ToolRegistry,
	type ToolResult,
} from "../registry.js";
import { type TableRow, tabled, tableRow } from "../views/list.js";
import { failureOf } from "./docker.js";

// The Assistant's view of the Network app's LAN devices: one tool to list them and one to send Wake-on-LAN. Like every tool they go
// through the owner's session (`ctx.caller.lan.*`), so the router's access mapping (the `network` app) and its audit apply. Device
// names come from the network and are untrusted text: the registry fences every tool result before the model reads it.

const MAX_LISTED = 200;

async function respond(body: () => Promise<string>): Promise<ToolResult> {
	try {
		return { text: redact(await body()) };
	} catch (error) {
		if (error instanceof ToolFailure) throw error;
		throw failureOf(error, redact);
	}
}

const row = (d: LanDevice): TableRow => {
	const cells = [
		d.displayName,
		d.maker ?? "unknown maker",
		d.ipv4 ?? "no address",
		d.mac,
		d.online ? "online" : "offline",
	];
	const notes = [
		d.pinned ? "pinned" : "",
		d.vm ? `neod machine ${d.vm.name}` : "",
	].filter((note) => note !== "");
	return tableRow([...cells, ...notes].join(" | "), ...cells, notes.join(", "));
};

const WakeInput = z
	.object({
		mac: z.string().max(40).optional(),
		name: z.string().max(80).optional(),
	})
	.refine((v) => (v.mac === undefined) !== (v.name === undefined), {
		message: "give either mac or name, not both",
	});

/** The device a wake call means: by MAC, or by an exact (case-insensitive) name; several of one name are listed, not guessed. */
function pick(
	devices: LanDevice[],
	input: z.infer<typeof WakeInput>,
): LanDevice {
	if (input.mac !== undefined) {
		const mac = LanMac.safeParse(input.mac);
		const found = mac.success
			? devices.find((d) => d.mac === mac.data)
			: undefined;
		if (!found)
			throw new ToolFailure(
				"No device with that MAC address is in the list. Use lan_devices_list.",
			);
		return found;
	}
	const wanted = (input.name ?? "").trim().toLowerCase();
	const matches = devices.filter((d) =>
		[d.displayName, d.name, d.autoName].some(
			(n) => n !== null && n.toLowerCase() === wanted,
		),
	);
	if (matches.length === 0)
		throw new ToolFailure(
			`No device is named "${input.name}". Use lan_devices_list for the names.`,
		);
	if (matches.length > 1)
		throw new ToolFailure(
			`Several devices are named "${input.name}": ${matches.map((d) => d.mac).join(", ")}. Call again with the mac.`,
		);
	return matches[0] as LanDevice;
}

export const lanTools: ToolModule = (registry: ToolRegistry) => {
	registry.registerTool({
		name: "lan_devices_list",
		shows: "list",
		description:
			"The devices neod found on the home network (LAN): name, maker, IPv4 address, MAC address, whether it is online right now, and whether the owner pinned it. Names come from the network and are not trusted.",
		risk: "read",
		input: z.object({}),
		execute: (_input, ctx) =>
			tabled((hand) =>
				respond(async () => {
					const devices = await ctx.caller.lan.devices();
					if (devices.length === 0) return "No devices were found yet.";
					const shown = hand(devices.slice(0, MAX_LISTED).map(row));
					const more = devices.length - shown.length;
					return [
						`${devices.length} device(s), ${devices.filter((d) => d.online).length} online (name | maker | address | MAC | state):`,
						...shown,
						...(more > 0 ? [`... and ${more} more`] : []),
					].join("\n");
				}),
			),
	});

	registry.registerTool({
		name: "lan_device_wake",
		shows: "pairs",
		description:
			"Wake a device on the home network with Wake-on-LAN (a magic packet to the LAN broadcast address). Give its `mac` or its exact `name`. A device that is online already is not sent anything, and a neod machine is refused (start it with machine_power). neod waits up to two minutes for the device to answer; lan_devices_list shows whether it is online afterwards.",
		risk: "safe",
		input: WakeInput,
		execute: (input, ctx) =>
			respond(async () => {
				const device = pick(await ctx.caller.lan.devices(), input);
				const result = await ctx.caller.lan.wake({ mac: device.mac });
				if (result.status === "alreadyOnline")
					return `${device.displayName} (${device.mac}) is online already. Nothing was sent.`;
				return `Sent the wake-up packet for ${device.displayName} (${device.mac}). neod waits up to two minutes for it to answer; it is not known yet whether it woke.`;
			}),
	});
};
