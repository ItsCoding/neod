import type { ReactNode } from "react";
import { type AnyPageDef, definePage } from "@/page-def";
import { DropSettingsPage } from "./DropSettings";
import { HistoryPage } from "./HistoryList";
import { LinksPage } from "./LinksTab";
import { RoomsPage } from "./RoomsTab";

const row = (path: string, render: () => ReactNode, parent?: string) =>
	definePage({
		path,
		app: "drop",
		windowKey: () => "drop",
		title: () => "Drop",
		...(parent ? { parent: () => parent } : {}),
		render,
	});

// Drop: one window; the section is the second segment (`/drop/settings`).
export const dropPages: AnyPageDef[] = [
	row("/drop", () => <HistoryPage />),
	row("/drop/links", () => <LinksPage />, "/drop"),
	row("/drop/rooms", () => <RoomsPage />, "/drop"),
	row("/drop/settings", () => <DropSettingsPage />, "/drop"),
];
