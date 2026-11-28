import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectInstall, githubRepo, installedVersion, upgradeSpec } from "../src/upgrade.ts";

function fakeGlobal(spec: string, lockEntry: string) {
	const bun = mkdtempSync(join(tmpdir(), "quench-bun-"));
	const global = join(bun, "install", "global");
	const pkg = join(global, "node_modules", "@adraffy", "quench");
	mkdirSync(pkg, { recursive: true });
	writeFileSync(join(global, "package.json"), JSON.stringify({ dependencies: { "@adraffy/quench": spec } }));
	writeFileSync(join(global, "bun.lock"), `{\n  "packages": {\n    "@adraffy/quench": ["${lockEntry}", {}],\n  }\n}\n`);
	return { global, pkg };
}

test("detects a GitHub global install and its commit", () => {
	const { global, pkg } = fakeGlobal("github:adraffy/quench", "@adraffy/quench@github:adraffy/quench#b4c2f09");
	expect(detectInstall(pkg)).toEqual({ kind: "bun-global", globalDir: global, spec: "github:adraffy/quench" });
	expect(installedVersion(global)).toBe("b4c2f09");
});

test("detects an npm global install and its version", () => {
	const { global, pkg } = fakeGlobal("^0.1.0", "@adraffy/quench@0.1.3");
	expect(detectInstall(pkg)).toMatchObject({ kind: "bun-global", spec: "^0.1.0" });
	expect(installedVersion(global)).toBe("0.1.3");
});

test("a git checkout is not upgraded in place", () => {
	expect(detectInstall(join(import.meta.dir, ".."))).toMatchObject({ kind: "checkout" });
	expect(detectInstall(mkdtempSync(join(tmpdir(), "quench-x-")))).toMatchObject({ kind: "unknown" });
});

test("upgradeSpec: latest main for GitHub (dropping a pinned commit), latest for npm", () => {
	expect(upgradeSpec("github:adraffy/quench")).toBe("@adraffy/quench@github:adraffy/quench");
	expect(upgradeSpec("github:adraffy/quench#db356ff")).toBe("@adraffy/quench@github:adraffy/quench");
	expect(upgradeSpec("^0.1.0")).toBe("@adraffy/quench@latest");
	expect(upgradeSpec("")).toBe("@adraffy/quench@latest");
});

test("githubRepo", () => {
	expect(githubRepo("github:adraffy/quench")).toBe("adraffy/quench");
	expect(githubRepo("github:adraffy/quench#db356ff")).toBe("adraffy/quench");
	expect(githubRepo("github:adraffy/quench.git")).toBe("adraffy/quench");
	expect(githubRepo("^0.1.0")).toBeUndefined();
});
