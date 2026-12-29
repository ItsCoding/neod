import type { ReactNode } from "react";
import { type AnyPageDef, definePage } from "@/page-def";
import { DropListPage } from "./DropList";
import { DropSettingsPage } from "./DropSettings";

const row = (path: string, render: () => ReactNode, parent?: string) =>
	definePage({
		path,
		app: "drop",
		windowKey: () => "drop",
		title: () => "Drop",
		...(parent ? { parent: () => parent } : {}),
		render,
	});

// Drop: one window. `/drop/links` and `/drop/rooms` are the list with their chip pressed.
export const dropPages: AnyPageDef[] = [
	row("/drop", () => <DropListPage />),
	row("/drop/links", () => <DropListPage filter="links" />, "/drop"),
	row("/drop/rooms", () => <DropListPage filter="rooms" />, "/drop"),
	row("/drop/settings", () => <DropSettingsPage />, "/drop"),
];
