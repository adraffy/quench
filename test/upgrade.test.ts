import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectInstall, docsUrl, githubRepo, installedVersion, isWanted, latestVersion, upgradeSpec } from "../src/upgrade.ts";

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

test("the docs of the installed version: its commit, its release's tag, or main", () => {
	const install = (spec: string) => ({ kind: "bun-global", globalDir: "/x", spec }) as const;
	const ref = (...args: Parameters<typeof docsUrl>) => docsUrl(...args).match(/^https:\/\/github\.com\/adraffy\/quench\/blob\/(.+)\/$/)?.[1];
	expect(ref(install("github:adraffy/quench"), "b4c2f09")).toBe("b4c2f09");
	expect(ref(install("^0.1.0"), "0.1.3")).toBe("v0.1.3");
	expect(ref(install("^0.1.0"), undefined)).toBe("main");
	expect(ref({ kind: "checkout", dir: "/x" }, undefined)).toBe("main");
});

test("upgradeSpec: latest main for GitHub (dropping a pinned commit), latest for npm", () => {
	expect(upgradeSpec("github:adraffy/quench")).toBe("@adraffy/quench@github:adraffy/quench");
	expect(upgradeSpec("github:adraffy/quench#db356ff")).toBe("@adraffy/quench@github:adraffy/quench");
	expect(upgradeSpec("^0.1.0")).toBe("@adraffy/quench@latest");
	expect(upgradeSpec("")).toBe("@adraffy/quench@latest");
});

test("already on the latest: an npm version exactly, a GitHub commit by its abbreviation", () => {
	expect(isWanted("0.1.0", "0.1.0", false)).toBe(true);
	expect(isWanted("0.1.1", "0.1.10", false)).toBe(false);
	expect(isWanted("b4c2f09", "b4c2f09aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", true)).toBe(true);
	expect(isWanted(undefined, "0.1.0", false)).toBe(false);
});

test("latestVersion: npm's latest tag, or undefined when the registry can't say", async () => {
	const paths: string[] = [];
	let published = true;
	const registry = Bun.serve({
		port: 0,
		fetch(req) {
			paths.push(new URL(req.url).pathname);
			return published ? Response.json({ version: "0.2.0" }) : Response.json({ error: "Not found" }, { status: 404 });
		},
	});
	const url = `http://127.0.0.1:${registry.port}`;
	try {
		expect(await latestVersion(url)).toBe("0.2.0");
		expect(paths).toEqual(["/@adraffy%2fquench/latest"]);
		published = false;
		expect(await latestVersion(url)).toBeUndefined();
	} finally {
		await registry.stop(true);
	}
	expect(await latestVersion(url)).toBeUndefined();
});

test("githubRepo", () => {
	expect(githubRepo("github:adraffy/quench")).toBe("adraffy/quench");
	expect(githubRepo("github:adraffy/quench#db356ff")).toBe("adraffy/quench");
	expect(githubRepo("github:adraffy/quench.git")).toBe("adraffy/quench");
	expect(githubRepo("^0.1.0")).toBeUndefined();
});
