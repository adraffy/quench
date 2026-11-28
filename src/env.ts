import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Parse a .env file: `KEY=value`, `export KEY=value`, quotes, `#` comments. No interpolation. */
export function parseEnv(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!m) continue;
		let value = m[2]!;
		const q = value[0];
		if ((q === '"' || q === "'") && value.lastIndexOf(q) > 0) {
			value = value.slice(1, value.lastIndexOf(q));
			if (q === '"') value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"');
		} else {
			value = value.replace(/\s+#.*$/, "").trim();
		}
		out[m[1]!] = value;
	}
	return out;
}

/** quench's global config folder: $QUENCH_CONFIG_DIR, else $XDG_CONFIG_HOME/quench, else ~/.config/quench. */
export function globalConfigDir(env = process.env) {
	return env.QUENCH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "quench");
}

export function globalEnvFile(env = process.env) {
	return join(globalConfigDir(env), ".env");
}

/**
 * Fill in unset environment variables from the project's .env, then quench's global
 * .env. Never overrides what's already set, so: shell > project .env > global .env.
 * Returns which file each newly set variable came from.
 */
export function loadEnvFiles(root: string, env: Record<string, string | undefined> = process.env) {
	const sources: Record<string, string> = {};
	for (const file of [join(root, ".env"), globalEnvFile(env as NodeJS.ProcessEnv)]) {
		if (!existsSync(file)) continue;
		let vars: Record<string, string>;
		try {
			vars = parseEnv(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		for (const [k, v] of Object.entries(vars)) {
			if (env[k] === undefined) {
				env[k] = v;
				sources[k] = file;
			}
		}
	}
	return sources;
}
