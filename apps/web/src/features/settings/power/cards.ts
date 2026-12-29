import type { ComponentType } from "react";
import type { SettingsBox } from "../boxes/useSettingsBox";
import { PowerCard } from "./PowerCard";
import { AlsoHereCard, ServicesCard } from "./ServicesCard";

/** The cards of Settings > Power & services, top to bottom, all about the computer the switch shows. */
export const POWER_CARDS: {
	id: string;
	Component: ComponentType<{ box: SettingsBox }>;
}[] = [
	{ id: "power", Component: PowerCard },
	{ id: "services", Component: ServicesCard },
	{ id: "also", Component: AlsoHereCard },
];
