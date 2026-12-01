// Spellings of an agent's name, and the rename that turns the starter templates into a new agent.
// The templates use one token, `starter`, in several spellings (spec "Names").

export interface Names {
  kebab: string;
  camel: string;
  pascal: string;
  screaming: string;
  title: string;
}

const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

export function namesOf(name: string, title?: string): Names {
  const words = name.split("-");
  return {
    kebab: name,
    camel: words.map((w, i) => (i === 0 ? w : cap(w))).join(""),
    pascal: words.map(cap).join(""),
    screaming: words.join("_").toUpperCase(),
    title: title ?? words.map(cap).join(" "),
  };
}

/**
 * Replaces every spelling of `starter`, in this order: STARTER, the quoted "Starter" title,
 * Starter (Pascal in code, the title in markdown), starter before a capital (camel), then starter (kebab).
 * Replacements go through functions so `$` in a name or title is never read as a replacement pattern.
 */
export function rename(text: string, n: Names, kind: "code" | "markdown"): string {
  return text
    .replace(/STARTER/g, () => n.screaming)
    .replace(/"Starter"/g, () => JSON.stringify(n.title))
    .replace(/Starter/g, () => (kind === "code" ? n.pascal : n.title))
    .replace(/starter(?=[A-Z])/g, () => n.camel)
    .replace(/starter/g, () => n.kebab);
}

/** Paths only ever carry the kebab spelling. */
export function renamePath(path: string, n: Names): string {
  return path.replace(/starter/g, () => n.kebab);
}
