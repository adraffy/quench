/** localStorage, namespaced, never throwing (private windows, blocked storage). */
export const storage = {
	get<T>(key: string): T | undefined {
		try {
			const s = localStorage.getItem(`quench:${key}`);
			return s ? JSON.parse(s) : undefined;
		} catch {
			return undefined;
		}
	},
	set(key: string, value: unknown) {
		try {
			if (value === undefined || value === null) localStorage.removeItem(`quench:${key}`);
			else localStorage.setItem(`quench:${key}`, JSON.stringify(value));
		} catch {}
	},
};
