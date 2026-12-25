import { z } from "zod";

export const FeatureId = z.enum([
	"home",
	"machines",
	"machines.backups",
	"machines.export",
	"machines.iso-url",
	"machines.iso-nas",
	"machines.memory-snapshots",
	"machines.qemu-log",
	"terminal",
	"terminal.vms",
	// Saved ssh servers: the Terminal's Servers page and their place in the list of targets (needs "terminal").
	"terminal.servers",
	"docker",
	"docker.git",
	"docker.tunnel",
	"docker.nas",
	"docker.backups",
	"settings",
	"settings.network",
	"gateway",
	"gateway.lan-dns",
	"machines.web-address",
	"settings.storage",
	"settings.backups",
	// The Desktop view (route /desktop) and its service windows (needs "gateway"). Part of the installer default (M7 decision).
	"desktop",
	"desktop.services",
	// "Open in VS Code" in a terminal session (needs "terminal"; the in-neo editor also needs the gateway and the Desktop
	// view's services). Off by default: the owner adds it to NEO_FEATURES.
	"vscode",
	// The Notes app (live-collaborative rich-text notes); on by default like the desktop features.
	"notes",
	// Settings > Updates: apt packages, automatic security updates, Docker image update policy (needs neo-helper; the
	// images card also needs "docker"). On by default.
	"updates",
	// The Activity app: what uses the host (VMs, containers, stacks, services) with saved history; on by default.
	// The Activity app (resource use, connectivity monitor); on by default like the desktop features.
	"activity",
	// The Assistant: a chat that runs the host, VMs, Docker, notes and settings for the owner (spec 2); on by default once built.
	"assistant",
	// Sign in to apps with neod: apps behind the gateway ask neod who is there, guests get accounts of their own (needs
	// "gateway"). Off by default: the owner adds it to NEO_FEATURES.
	"app-login",
	// Sign in to apps from outside: neod as the identity provider on a public name of its own, for apps and Cloudflare Access
	// (needs "app-login"). Off by default.
	"app-login.provider",
	// Memory: sessions of Claude Code from the owner's computers, stored and searched on neod. Off by default.
	"memory",
]);

export type FeatureId = z.infer<typeof FeatureId>;
