// A loose model name ("opus", "gpt 6.1", "claude-opus-4-5") -> one exact
// provider/id out of the models pi can run right now.

/**
 * The newest id matching `query`. An exact id (with or without provider) wins
 * outright. Otherwise every word of the query must start a part of the id, so
 * "4" finds claude-opus-4-5 but "pus" finds nothing. "." and "-" are
 * interchangeable: "4.6" finds claude-opus-4-6. Throws when nothing matches or
 * when the newest version has several variants.
 */
export function pickModel(ids: string[], query: string): string {
	const normalize = (text: string) => text.toLowerCase().replace(/\./g, "-");
	const q = normalize(query.trim());
	const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const words = q.split(/\s+/).filter(Boolean).map((word) => new RegExp(`(^|[-/])${escape(word)}`));
	const exact = ids.filter((id) => normalize(id) === q || normalize(id).endsWith(`/${q}`));
	const matches = exact.length ? exact : ids.filter((id) => words.every((word) => word.test(normalize(id))));
	if (!matches.length) throw new Error(`No available model matches "${query}". Available: ${ids.join(", ")}`);
	return newest(matches, query);
}

/** The first word of the id: anthropic/claude-opus-5-5 -> claude. */
export function family(id: string): string {
	return id.slice(id.lastIndexOf("/") + 1).split("-")[0];
}

/**
 * Highest version wins, numbers compared left to right; numbers of 4+ digits
 * are dates, not versions. Among equal versions an alias wins over the ids it
 * prefixes (claude-opus-4-5 over claude-opus-4-5-20251101); other ties are ambiguous.
 */
function newest(ids: string[], query: string): string {
	const version = (id: string) => (id.match(/\d+/g) ?? []).filter((n) => n.length < 4).map(Number);
	const compare = (a: string, b: string) => {
		const [va, vb] = [version(a), version(b)];
		for (let i = 0; i < Math.max(va.length, vb.length); i++) {
			const diff = (vb[i] ?? -1) - (va[i] ?? -1);
			if (diff) return diff;
		}
		return 0;
	};
	const sorted = [...ids].sort(compare);
	const tied = sorted.filter((id) => compare(id, sorted[0]) === 0);
	const alias = tied.find((id) => tied.every((other) => other.startsWith(id)));
	if (alias) return alias;
	throw new Error(`"${query}" is ambiguous: ${tied.join(", ")}; name one of them`);
}
