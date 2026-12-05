// "Show file": reveal one of the project's files in the system file manager. Only for a page on the
// machine quench runs on (a loopback request, and quench isn't running over SSH, where a tunnel makes
// a remote browser look local), and only for files under the project, its records or quench's settings.

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** The file manager's name, for the button's tooltip ("Show in Finder"). */
export function fileManager(platform = process.platform): string {
	return platform === "darwin" ? "Finder" : platform === "win32" ? "Explorer" : "the file manager";
}

/** Whether a request from `ip` comes from this machine's user: quench can show them files. */
export function isLocalClient(ip: string | undefined, env: Record<string, string | undefined> = process.env, platform = process.platform): boolean {
	if (!ip) return false;
	const addr = ip.replace(/^::ffff:/, "");
	if (addr !== "::1" && !addr.startsWith("127.")) return false;
	// over SSH, a tunnelled browser on another machine also arrives from loopback
	if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
	return platform === "darwin" || platform === "win32" || !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** The command that reveals `path` (selected, in its folder where the platform can). */
export function revealCommand(path: string, platform = process.platform): string[] {
	if (platform === "darwin") return ["open", "-R", path];
	if (platform === "win32") return ["explorer.exe", `/select,${path}`];
	return ["xdg-open", dirname(path)];
}

/** `path` (relative to `root`, absolute, or "~/…") resolved, if it exists inside one of `allowed`; else undefined. */
export function allowedPath(path: string, root: string, allowed: readonly string[], home = homedir()): string | undefined {
	const full = resolve(root, path.startsWith("~/") ? join(home, path.slice(2)) : path);
	if (!existsSync(full)) return undefined;
	let real: string;
	try {
		real = realpathSync(full);
	} catch {
		return undefined;
	}
	const inside = (dir: string) => {
		let base: string;
		try {
			base = realpathSync(dir);
		} catch {
			return false;
		}
		const rel = relative(base, real);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	};
	return allowed.some(inside) ? real : undefined;
}

export function reveal(path: string) {
	Bun.spawn(revealCommand(path), { stdout: "ignore", stderr: "ignore" }).unref();
}
