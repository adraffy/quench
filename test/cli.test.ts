import { expect, test } from "bun:test";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function quench(...args: string[]) {
	const p = Bun.spawnSync([process.execPath, CLI, ...args], { env: { ...process.env, NO_COLOR: "1" } });
	return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test("unknown commands get a suggestion, not the script-mode message", () => {
	const r = quench("update");
	expect(r.code).toBe(1);
	expect(r.err).toContain('unknown command "update"');
	expect(r.err).toContain("did you mean quench upgrade?");
	expect(r.err).not.toContain("script");
	expect(quench("upgrad").err).toContain("did you mean quench upgrade?");
	expect(quench("frobnicate").err).not.toContain("did you mean");
});

test("a .ts argument is a script; a missing one is a clear error", () => {
	const r = quench("deploy/nope.ts", "--dry");
	expect(r.code).toBe(1);
	expect(r.err).toContain("no such script: deploy/nope.ts");
});

test("script options without a script are an error", () => {
	const r = quench("--dry");
	expect(r.code).toBe(1);
	expect(r.err).toContain("--dry, --json, --from and --set are for scripts");
});

test("unknown options point at --help", () => {
	const r = quench("--bogus");
	expect(r.code).toBe(1);
	expect(r.err).toContain("--bogus");
	expect(r.err).toContain("quench --help");
});

test("commands take no extra arguments", () => {
	expect(quench("upgrade", "now").err).toContain("`quench upgrade` takes no arguments");
});

test("version / --version", () => {
	for (const arg of ["version", "--version"]) {
		const r = quench(arg);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(/^quench \d+\.\d+\.\d+ .*git checkout/);
	}
});

test("upgrade from a checkout says to git pull", () => {
	const r = quench("upgrade");
	expect(r.code).toBe(0);
	expect(r.out).toContain("git pull");
});
