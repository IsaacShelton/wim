// Abbreviations for unicode characters: while typing in Insert or Replace
// mode, an abbreviation (as configured) is replaced by the symbol it
// stands for, e.g. `\alpha` → α.

/** One abbreviation: the text typed, and the symbol it is replaced with. */
export interface Abbreviation {
    /** The abbreviation as typed, e.g. `\alpha`. */
    abbr: string;
    /** The symbol the abbreviation is substituted with, e.g. `α`. */
    symbol: string;
}

/** The default abbreviations: `\forall` → ∀, `\exists` → ∃, `\to` → →,
 * `\and` → ∧, `\or` → ∨, `\ne` → ≠, `\alpha` → α and `\lambda` → λ. */
export const DEFAULT_ABBREVIATIONS: Abbreviation[] = [
    { abbr: '\\forall', symbol: '∀' },
    { abbr: '\\exists', symbol: '∃' },
    { abbr: '\\to', symbol: '→' },
    { abbr: '\\and', symbol: '∧' },
    { abbr: '\\or', symbol: '∨' },
    { abbr: '\\ne', symbol: '≠' },
    { abbr: '\\alpha', symbol: 'α' },
    { abbr: '\\lambda', symbol: 'λ' },
];

/** A matching abbreviation, with the column it starts at. */
export interface AbbreviationMatch {
    /** The abbreviation. */
    abbr: Abbreviation;
    /** The column the abbreviation starts at in the line. */
    start: number;
}

/** The abbreviation that the characters just before `col` of `line` spell,
 * if any. The match starts at `col - abbr.abbr.length`. */
export function findAbbreviation(line: readonly string[], col: number, list: Abbreviation[]): AbbreviationMatch | undefined {
    let best: AbbreviationMatch | undefined;
    for (const abbr of list) {
        const start = col - abbr.abbr.length;
        if (start < 0) continue;
        if (line.slice(start, col).join('') !== abbr.abbr) continue;
        if (best === undefined || abbr.abbr.length > best.abbr.abbr.length) best = { abbr, start };
    }
    return best;
}
