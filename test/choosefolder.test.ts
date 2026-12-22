// The system's folder dialog: stand-ins for the command, so no dialog opens.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseFolder, chooserCommand, fromProject } from "../src/choosefolder.ts";

describe("choose a folder", () => {
	test("each system's own dialog, starting in the project", () => {
		const mac = chooserCommand('/a "b"', "darwin")!;
		expect([mac[0], mac.at(-1)]).toEqual(["osascript", '/a "b"']);
		expect(chooserCommand("C:\\p'; x", "win32")!.join(" ")).not.toContain("C:\\p");
		expect(chooserCommand("/p", "linux", (n) => n === "zenity")).toContain("--filename=/p/");
		expect(chooserCommand("/p", "linux", (n) => n === "kdialog")![0]).toBe("kdialog");
		expect(chooserCommand("/p", "linux", () => false)).toBeUndefined();
	});

	test.if(process.platform === "darwin")("the macOS script compiles", () => {
		const dir = mkdtempSync(join(tmpdir(), "quench-choose-"));
		const { exitCode, stderr } = Bun.spawnSync(["osacompile", "-o", join(dir, "x.scpt"), "-e", chooserCommand("/p", "darwin")![2]!]);
		rmSync(dir, { recursive: true });
		expect([exitCode, stderr.toString()]).toEqual([0, ""]);
	});

	test("the path, a cancel, a failure, and a page that went away", async () => {
		const sh = (script: string) => ["sh", "-c", script];
		expect(await chooseFolder("/p", undefined, sh("echo '/some folder/x/'"))).toBe("/some folder/x/");
		expect(await chooseFolder("/p", undefined, sh("echo grumble >&2; exit 1"))).toBeNull();
		await expect(chooseFolder("/p", undefined, sh("echo no display >&2; exit 5"))).rejects.toThrow("the folder dialog failed: no display");
		const gone = new AbortController();
		const asked = chooseFolder("/p", gone.signal, ["sleep", "30"]);
		gone.abort();
		expect(await asked).toBeNull();
	});

	test("relative inside the project, whole outside it", () => {
		const root = mkdtempSync(join(tmpdir(), "quench-choose-"));
		mkdirSync(join(root, "p", "deployments"), { recursive: true });
		expect(fromProject(join(root, "p"), join(root, "p", "deployments"))).toBe("deployments");
		expect(fromProject(join(root, "p"), root)).toBe(root);
		rmSync(root, { recursive: true });
	});
});
