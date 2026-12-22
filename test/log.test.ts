import { expect, test } from "bun:test";
import { clock } from "../src/log.ts";

test("lines printed while quench runs start with the local time", () => {
	expect(clock(new Date(2026, 0, 2, 9, 5, 7))).toBe("09:05:07");
	const p = Bun.spawnSync([process.execPath, "-e", `import { logWarn, logError } from ${JSON.stringify(`${import.meta.dir}/../src/log.ts`)}; logWarn("rebuilt"); logError(new Error("boom"));`], { env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" });
	const out = Bun.stripANSI(p.stderr.toString()); // Bun colors a printed error
	expect(out).toMatch(/^\d\d:\d\d:\d\d rebuilt\n\d\d:\d\d:\d\d /);
	expect(out).toContain("boom");
});
