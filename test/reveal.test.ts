// "Show file": only for a browser on quench's own machine, and only for files under the project,
// its records or quench's settings.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedPath, fileManager, isLocalClient, revealCommand } from "../src/reveal.ts";

describe("show file", () => {
	test("a local client: loopback, not over SSH, with a desktop to show it on", () => {
		const desktop = { DISPLAY: ":0" };
		expect(isLocalClient("127.0.0.1", {}, "darwin")).toBe(true);
		expect(isLocalClient("::1", {}, "win32")).toBe(true);
		expect(isLocalClient("::ffff:127.0.0.1", desktop, "linux")).toBe(true);
		expect(isLocalClient("192.168.1.20", {}, "darwin")).toBe(false);
		expect(isLocalClient(undefined, {}, "darwin")).toBe(false);
		// a browser tunnelled over SSH arrives from loopback too
		expect(isLocalClient("127.0.0.1", { SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22" }, "darwin")).toBe(false);
		expect(isLocalClient("127.0.0.1", {}, "linux")).toBe(false);
	});

	test("each platform's file manager, with the file selected where it can be", () => {
		expect(revealCommand("/p/src/A.sol", "darwin")).toEqual(["open", "-R", "/p/src/A.sol"]);
		expect(revealCommand("C:\\\\p\\\\A.sol", "win32")).toEqual(["explorer.exe", "/select,C:\\\\p\\\\A.sol"]);
		expect(revealCommand("/p/src/A.sol", "linux")).toEqual(["xdg-open", "/p/src"]);
		expect(fileManager("darwin")).toBe("Finder");
	});

	test("only existing files inside the allowed folders", () => {
		const base = mkdtempSync(join(tmpdir(), "quench-reveal-"));
		try {
			const root = join(base, "project");
			const config = join(base, "home", ".config", "quench");
			mkdirSync(join(root, "src"), { recursive: true });
			mkdirSync(config, { recursive: true });
			writeFileSync(join(root, "src", "A.sol"), "");
			writeFileSync(join(base, "secret"), "");
			symlinkSync(join(base, "secret"), join(root, "link"));
			const allowed = [root, config];
			expect(allowedPath("src/A.sol", root, allowed)).toEndWith(join("project", "src", "A.sol"));
			expect(allowedPath(root, root, allowed)).toEndWith("project");
			expect(allowedPath("~/.config/quench", root, allowed, join(base, "home"))).toEndWith(join(".config", "quench"));
			expect(allowedPath("src/Missing.sol", root, allowed)).toBeUndefined();
			expect(allowedPath("../secret", root, allowed)).toBeUndefined();
			// a link inside the project to a file outside it doesn't count
			expect(allowedPath("link", root, allowed)).toBeUndefined();
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});
