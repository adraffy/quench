import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "../src/app.ts";
import { resolveProfile } from "../src/project.ts";
import { tempProject } from "./helpers.ts";

function tomlDir(toml: string) {
	const dir = mkdtempSync(join(tmpdir(), "quench-prof-"));
	writeFileSync(join(dir, "foundry.toml"), toml);
	return dir;
}

const withQuench = tomlDir('[profile.default]\nsrc = "src"\n\n[profile.quench]\nsolc = "0.8.39"\n');
const plain = tomlDir('[profile.default]\nsrc = "src"\n');

test("[profile.quench] is used automatically", () => {
	expect(resolveProfile(withQuench, undefined, {})).toEqual({ name: "quench", source: "auto" });
	expect(resolveProfile(plain, undefined, {})).toEqual({ name: "default", source: "default" });
});

test("--profile beats FOUNDRY_PROFILE beats [profile.quench]", () => {
	expect(resolveProfile(withQuench, "default", { FOUNDRY_PROFILE: "quench" })).toEqual({ name: "default", source: "flag" });
	expect(resolveProfile(withQuench, undefined, { FOUNDRY_PROFILE: "default" })).toEqual({ name: "default", source: "env" });
});

test("unknown profiles are an error (forge would silently use the default)", () => {
	expect(() => resolveProfile(plain, "quench", {})).toThrow(/profile "quench" \(from --profile\) isn't in foundry.toml; profiles: default/);
	expect(() => resolveProfile(plain, undefined, { FOUNDRY_PROFILE: "ci" })).toThrow(/from FOUNDRY_PROFILE/);
});

const project = tempProject();
afterAll(() => project.cleanup());

test("forge builds with the profile: [profile.quench] settings reach the artifacts", async () => {
	const toml = join(project.dir, "foundry.toml");
	writeFileSync(toml, readFileSync(toml, "utf8") + "\n[profile.quench]\noptimizer_runs = 777\n");
	const ctx = await createContext({ cwd: project.dir, anvil: true, quiet: true });
	try {
		expect(ctx.project.profile).toEqual({ name: "quench", source: "auto" });
		expect((ctx.project.config as unknown as { optimizer_runs: number }).optimizer_runs).toBe(777);
		expect(ctx.contracts.find((c) => c.name === "A")!.compiler.optimizer.runs).toBe(777);
	} finally {
		ctx.cleanup();
	}
}, 60_000);
