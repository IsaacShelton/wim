// A small, line-oriented syntax highlighter. It understands comments,
// strings, numbers, keywords and a few naming conventions for a handful of
// common languages, carrying block-comment and string state across lines.
// Markdown has its own: block and inline markup, with fenced code
// highlighted in the fence's language.

import * as path from 'node:path';

export type Token =
    | 'Normal'
    | 'Keyword'
    | 'Type'
    /** Types built into the language (`f32`, `usize`). */
    | 'BuiltinType'
    /** Rust's `Self`. */
    | 'SelfType'
    /** ALL_CAPS names. */
    | 'Constant'
    /** Constants built into the language (`true`, `None`). */
    | 'BuiltinConstant'
    | 'String'
    | 'Comment'
    | 'Number'
    | 'Function'
    | 'Macro'
    /** Rust lifetimes (`'a`). */
    | 'Lifetime'
    /** A path's leading modules (`std::`). */
    | 'Module'
    /** Attribute names (`#[derive]`), and the language's own (`#[inline]`). */
    | 'Attribute'
    | 'BuiltinAttribute'
    | 'Operator'
    /** `;` `,` `.` `::` `->` */
    | 'Delimiter'
    | 'Bracket'
    /** From a language server only: parameters and fields. */
    | 'Parameter'
    | 'Property'
    // Markdown.
    | 'Heading'
    /** `**strong**` */
    | 'Strong'
    /** `*emphasis*` */
    | 'Emphasis'
    /** `~~strikethrough~~` */
    | 'Strike'
    /** A link's text. */
    | 'Link'
    | 'Url'
    /** Inline code, and code blocks in no known language. */
    | 'Raw'
    | 'Quote'
    /** List bullets and numbers, and task boxes. */
    | 'ListMarker'
    /** The punctuation of markup: `#`, `**`, `` ` ``, `](`... */
    | 'Markup';

export interface Language {
    name: string;
    keywords: readonly string[];
    types: readonly string[];
    constants: readonly string[];
    lineComments: readonly string[];
    blockComment?: [string, string];
    quotes: readonly string[];
    /** The quotes whose strings may go on past the end of a line (Rust's
     * `"`, JavaScript's `` ` ``). Others close there unless the line ends in
     * a backslash, so a stray quote can't color the rest of the file. */
    multilineQuotes: readonly string[];
    tripleQuotes: boolean;
    /** JavaScript: `/.../flags` where a value can start is a regex. */
    regexLiterals: boolean;
    /** Rust: `'a` is a lifetime unless it closes like a char literal. */
    lifetimes: boolean;
    /** Rust: `name!` is a macro invocation. */
    bangMacros: boolean;
    /** Rust: attributes built into the language, as opposed to `derive`. */
    attributes: readonly string[];
}

export type State =
    | { t: 'Normal' }
    | { t: 'BlockComment' }
    | { t: 'Str'; q: string }
    | { t: 'TripleStr'; q: string }
    /** Markdown: in a code block opened by `marker` (three or more
     * backticks or tildes), with the state of its language's highlighter. */
    | { t: 'Fence'; marker: string; lang: Language | undefined; inner: State }
    /** HTML: inside a tag's `<name ...>`, maybe in an attribute's quotes `q`. */
    | { t: 'Tag'; name: string; closing: boolean; q: string }
    /** HTML: in a `<style>` or `<script>`, with the state of its language. */
    | { t: 'Embed'; name: string; inner: State }
    /** CSS: `depth` blocks deep, in a declaration's value, or in a comment. */
    | { t: 'Css'; depth: number; value: boolean; comment: boolean };

export const NORMAL: State = { t: 'Normal' };

export type Span = [start: number, end: number, token: Token];

const BASE = {
    types: [],
    constants: [],
    lineComments: [],
    multilineQuotes: [],
    tripleQuotes: false,
    regexLiterals: false,
    lifetimes: false,
    bangMacros: false,
    attributes: [],
};

const words = (s: string): string[] => s.split(/\s+/).filter((w) => w !== '');

export const RUST: Language = {
    ...BASE,
    name: 'rust',
    keywords: words(`as async await break const continue crate dyn else enum extern fn for if impl in let loop
        match mod move mut pub ref return self Self static struct super trait type unsafe use where while yield`),
    types: words('i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str'),
    constants: words('true false None Some Ok Err'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'"],
    multilineQuotes: ['"'],
    lifetimes: true,
    bangMacros: true,
    attributes: words(`allow warn deny forbid expect cfg cfg_attr test inline cold must_use deprecated doc path
        repr non_exhaustive no_mangle export_name link link_name used macro_export macro_use proc_macro
        proc_macro_derive proc_macro_attribute global_allocator track_caller automatically_derived ignore
        should_panic bench no_std no_main recursion_limit feature crate_type crate_name windows_subsystem`),
};

export const C: Language = {
    ...BASE,
    name: 'c',
    keywords: words(`auto break case class const constexpr continue default delete do else enum explicit extern
        for friend goto if inline namespace new operator private protected public register return sizeof static
        struct switch template this throw try catch typedef typename union using virtual volatile while
        #include #define #ifdef #ifndef #endif #if #else #pragma`),
    types: words(`void char short int long float double signed unsigned bool size_t uint8_t uint16_t uint32_t
        uint64_t int8_t int16_t int32_t int64_t auto`),
    constants: words('true false NULL nullptr'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'"],
};

export const JS: Language = {
    ...BASE,
    name: 'javascript',
    keywords: words(`async await break case catch class const continue debugger default delete do else export
        extends finally for from function if import in instanceof let new of return static super switch this
        throw try typeof var void while with yield interface type enum implements private public protected
        readonly as`),
    types: words('string number boolean any unknown never object symbol bigint'),
    constants: words('true false null undefined NaN Infinity'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'", '`'],
    multilineQuotes: ['`'],
    regexLiterals: true,
};

export const PYTHON: Language = {
    ...BASE,
    name: 'python',
    keywords: words(`and as assert async await break class continue def del elif else except finally for from
        global if import in is lambda nonlocal not or pass raise return try while with yield match case self`),
    types: words('int float str bool list dict set tuple bytes object'),
    constants: words('True False None'),
    lineComments: ['#'],
    quotes: ['"', "'"],
    tripleQuotes: true,
};

export const GDSCRIPT: Language = {
    ...BASE,
    name: 'gdscript',
    keywords: words(`and as assert await break class class_name const extends enum export func if elif else in is match
        namespace not or pass preload return self signal static super trait var while yield`),
    types: words(`Array Dictionary bool Callable Color float int Node Object PackedByteArray PackedFloat32Array
        PackedFloat64Array PackedInt32Array PackedInt64Array PackedStringArray PackedVector2Array PackedVector3Array
        RID Signal String StringName Variant Vector2 Vector2i Vector3 Vector3i void`),
    constants: words('true false null PI TAU INF NAN'),
    lineComments: ['#'],
    quotes: ['"', "'"],
    tripleQuotes: true,
};

export const GO: Language = {
    ...BASE,
    name: 'go',
    keywords: words(`break case chan const continue default defer else fallthrough for func go goto if import
        interface map package range return select struct switch type var`),
    types: words(`bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint
        uint8 uint16 uint32 uint64 uintptr any`),
    constants: words('true false nil iota'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'", '`'],
    multilineQuotes: ['`'],
};

export const JAVA: Language = {
    ...BASE,
    name: 'java',
    keywords: words(`abstract assert break case catch class continue default do else enum extends final finally
        for if implements import instanceof interface native new package private protected public return static
        super switch synchronized this throw throws try var volatile while fun val when object override`),
    types: words('boolean byte char double float int long short void'),
    constants: words('true false null'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'"],
};

export const SHELL: Language = {
    ...BASE,
    name: 'sh',
    keywords: words(`if then else elif fi for while until do done case esac in function return local export echo
        exit source set unset`),
    constants: words('true false'),
    lineComments: ['#'],
    quotes: ['"', "'"],
    multilineQuotes: ['"'],
};

export const CONFIG: Language = {
    ...BASE,
    name: 'conf',
    keywords: [],
    constants: words('true false null yes no on off'),
    lineComments: ['#'],
    quotes: ['"', "'"],
};

export const JSON_LANG: Language = {
    ...BASE,
    name: 'json',
    keywords: [],
    constants: words('true false null'),
    quotes: ['"'],
};

export const LUA: Language = {
    ...BASE,
    name: 'lua',
    keywords: words(`and break do else elseif end for function goto if in local not or repeat return then until
        while`),
    constants: words('true false nil'),
    lineComments: ['--'],
    blockComment: ['--[[', ']]'],
    quotes: ['"', "'"],
};

export const ACE: Language = {
    ...BASE,
    name: 'ace',
    keywords: words('fn λ proc Fn return if else match inductive enum struct mod private import embed typeof extern ∀'),
    // The prelude's types, with their unicode aliases (`ℕ` is `Nat`).
    types: words('Nat Bool Void Never String Type Prop Impure Sort ℕ 𝔹 ⊤ ⊥'),
    constants: words('true false void refl'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"'],
};

/** Adept 2.x syntax. Its declarations and type system differ from Adept 3. */
export const ADEPT2: Language = {
    ...BASE,
    name: 'adept2',
    keywords: words(`POD alias and as at break case cast continue def default defer delete each else enum
        external fallthrough for foreign func funcptr global if import in inout new or out packed private
        public repeat return sizeof static stdcall struct switch typeinfo unless until while va_start va_end
        va_copy va_arg verbatim void union exhaustive const define namespace using implicit pragma elif
        llvm_asm embed typenameof alignof record constructor class virtual override volatile`),
    types: words(`bool byte ubyte short ushort int uint long ulong usize successful float double ptr String
        List Array VariadicArray InitializerList Vector2f Vector3f Matrix4f AABB TypeInfo FILE va_list`),
    constants: words('true false null undef this it idx'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'"],
};

/** Adept 3 syntax, also used by the historical `.adept` file extension. */
export const ADEPT3: Language = {
    ...BASE,
    name: 'adept3',
    keywords: words(`fn Fn struct enum return if else unless for while until continue goto linkset func typealias
        union define when pragma pub trait given is impl interface namespace mod mut match asto`),
    types: words(`Type Void Nat SNat Fin Bool Char UChar SChar Short UShort Int UInt Long ULong U8 U16 U32 U64
        I8 I16 I32 I64 Ptr PtrConst Ref RefMut Double Float USize SSize SideEffect bool char uchar schar
        short ushort int uint long ulong longlong ulonglong float double void u8 u16 u32 u64 i8 i16 i32 i64
        f32 f64 ptr ptr_const ptr_mut deref deref_const deref_mut refer`),
    constants: words('true false null undef this it idx Pure Hang Io zeroed'),
    lineComments: ['//'],
    blockComment: ['/*', '*/'],
    quotes: ['"', "'"],
};

export const HTML: Language = {
    ...BASE,
    name: 'html',
    keywords: [],
    quotes: [],
};

export const CSS: Language = {
    ...BASE,
    name: 'css',
    keywords: [],
    quotes: [],
};

export const MARKDOWN: Language = {
    ...BASE,
    name: 'markdown',
    keywords: [],
    blockComment: ['<!--', '-->'],
    quotes: [],
};

const BY_EXTENSION = new Map<string, Language>();
for (const [lang, exts] of [
    [RUST, 'rs'],
    [C, 'c h cc cpp cxx hpp hh m mm'],
    [JS, 'js jsx ts tsx mjs cjs'],
    [PYTHON, 'py pyi'],
    [GDSCRIPT, 'gd'],
    [GO, 'go'],
    [JAVA, 'java kt kts scala cs swift dart'],
    [SHELL, 'sh bash zsh fish'],
    [CONFIG, 'toml yaml yml ini cfg conf'],
    [JSON_LANG, 'json'],
    [LUA, 'lua'],
    [MARKDOWN, 'md markdown mdx'],
    [ACE, 'ace'],
    [ADEPT2, 'adept adept2'],
    [ADEPT3, 'adept3'],
    [HTML, 'html htm xhtml'],
    [CSS, 'css'],
] as const) {
    for (const ext of words(exts)) BY_EXTENSION.set(ext, lang);
}

export function detect(p: string | undefined, adeptMode: 'adept2' | 'adept3' = 'adept2'): Language | undefined {
    if (p === undefined) return undefined;
    const name = path.basename(p).toLowerCase();
    if (['makefile', 'dockerfile', '.bashrc', '.zshrc', '.profile'].includes(name)) return SHELL;
    if (name.endsWith('.adept')) return adeptMode === 'adept2' ? ADEPT2 : ADEPT3;
    const dot = name.lastIndexOf('.');
    return dot > 0 ? BY_EXTENSION.get(name.slice(dot + 1)) : undefined;
}

/** File extensions for the names Markdown code blocks give languages, to
 * find a highlighter; other names are tried as extensions. */
const FENCE_EXTENSIONS: Record<string, string> = {
    rust: 'rs',
    typescript: 'ts',
    javascript: 'js',
    typescriptreact: 'tsx',
    javascriptreact: 'jsx',
    python: 'py',
    gdscript: 'gd',
    shell: 'sh',
    bash: 'sh',
    console: 'sh',
    shellsession: 'sh',
    cpp: 'cpp',
    'c++': 'cpp',
    golang: 'go',
    kotlin: 'kt',
    jsonc: 'json',
    json5: 'json',
};

/** The highlighter for a Markdown code block's language name (`rust`, `ts`). */
export function fenceLanguage(name: string): Language | undefined {
    if (name === '') return undefined;
    const lower = name.toLowerCase();
    return detect(`x.${FENCE_EXTENSIONS[lower] ?? lower}`);
}

function startsWith(line: readonly string[], at: number, pat: string): boolean {
    let i = at;
    for (const c of pat) {
        if (line[i] !== c) return false;
        i++;
    }
    return true;
}

function find(line: readonly string[], from: number, pat: string): number | undefined {
    for (let i = from; i < line.length; i++) if (startsWith(line, i, pat)) return i;
    return undefined;
}

/** The end of the regex literal whose `/` is at `at`, after its flags, if
 * it closes on the line. A `/` in a class (`[/]`) doesn't close it. */
function regexEnd(line: readonly string[], at: number): number | undefined {
    let inClass = false;
    for (let j = at + 1; j < line.length; j++) {
        const c = line[j];
        if (c === '\\') j++;
        else if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
            let e = j + 1;
            while (e < line.length && /^[a-z]$/.test(line[e])) e++;
            return e;
        }
    }
    return undefined;
}

function isIdent(c: string): boolean {
    return /^[\p{L}\p{N}_]$/u.test(c);
}

function isUpper(c: string): boolean {
    return /^\p{Uppercase}$/u.test(c);
}

function isAsciiDigit(c: string | undefined): boolean {
    return c !== undefined && c >= '0' && c <= '9';
}

/** Keywords that a function's name follows. */
const DEFINERS = ['fn', 'function', 'def', 'func'];

/** Highlight one line given the state at its start. Returns the spans
 * `[start, end, token]` in char columns and the state at the line's end. */
export function highlightLine(lang: Language, line: readonly string[], state: State): [Span[], State] {
    if (lang.name === 'markdown') return highlightMarkdown(line, state);
    if (lang.name === 'html') return highlightHtml(line, state);
    if (lang.name === 'css') return highlightCss(line, state);
    if (lang.name === 'ace') return highlightAce(line, state);
    const n = line.length;
    const spans: Span[] = [];
    let i = 0;
    let seg = 0;
    /** The last word, for names after `fn`. */
    let prevWord = '';
    /** Just after `#[` (Rust): the attribute's name comes next. */
    let attributeNext = false;
    /** Just after a value (a name, number, string, `)` or `]`), where `/`
     * divides rather than starting a regex. */
    let afterValue = false;
    // In a Rust `use`, capitalized names are types, even all in capitals.
    const inUse = lang.name === 'rust' && /^\s*(pub(\([^)]*\))?\s+)?use\s/.test(line.join(''));
    while (i < n) {
        if (state.t === 'BlockComment') {
            const end = lang.blockComment?.[1] ?? '*/';
            const j = find(line, i, end);
            if (j !== undefined) {
                const e = j + Array.from(end).length;
                spans.push([seg, e, 'Comment']);
                i = e;
                state = NORMAL;
            } else {
                spans.push([seg, n, 'Comment']);
                i = n;
            }
        } else if (state.t === 'Str') {
            const q = state.q;
            let j = i;
            let closed: number | undefined;
            let continued = false;
            while (j < n) {
                if (line[j] === '\\') {
                    continued = j === n - 1;
                    j += 2;
                    continue;
                }
                if (line[j] === q) {
                    closed = j + 1;
                    break;
                }
                j++;
            }
            const end = closed ?? n;
            spans.push([seg, end, 'String']);
            i = end;
            afterValue = true;
            if (closed !== undefined || !(continued || lang.multilineQuotes.includes(q))) state = NORMAL;
        } else if (state.t === 'TripleStr') {
            const j = find(line, i, state.q.repeat(3));
            if (j !== undefined) {
                spans.push([seg, j + 3, 'String']);
                i = j + 3;
                afterValue = true;
                state = NORMAL;
            } else {
                spans.push([seg, n, 'String']);
                i = n;
            }
        } else {
            const c = line[i];
            seg = i;
            const block = lang.blockComment;
            const blockStart = block && startsWith(line, i, block[0]);
            if (lang.lineComments.some((p) => startsWith(line, i, p))) {
                if (blockStart) {
                    i += Array.from(block[0]).length;
                    state = { t: 'BlockComment' };
                    continue;
                }
                spans.push([i, n, 'Comment']);
                break;
            }
            if (blockStart) {
                i += Array.from(block[0]).length;
                state = { t: 'BlockComment' };
                // The line ends at the marker, so the branch above never runs
                // to color it.
                if (i >= n) spans.push([seg, n, 'Comment']);
                continue;
            }
            // Not after `<`: that's a closing JSX tag (`</div>`).
            if (c === '/' && lang.regexLiterals && !afterValue && line[i - 1] !== '<') {
                const end = regexEnd(line, i);
                if (end !== undefined) {
                    spans.push([i, end, 'String']);
                    i = end;
                    afterValue = true;
                    continue;
                }
            }
            if (lang.quotes.includes(c)) {
                if (lang.tripleQuotes && startsWith(line, i, c.repeat(3))) {
                    i += 3;
                    state = { t: 'TripleStr', q: c };
                    if (i >= n) spans.push([seg, n, 'String']);
                    continue;
                }
                if (c === "'" && lang.lifetimes) {
                    const isChar = line[i + 1] === '\\' || line[i + 2] === "'";
                    if (!isChar) {
                        let j = i + 1;
                        while (j < n && isIdent(line[j])) j++;
                        const end = Math.max(j, i + 1);
                        spans.push([i, end, 'Lifetime']);
                        i = end;
                        continue;
                    }
                }
                i++;
                state = { t: 'Str', q: c };
                if (i >= n) spans.push([seg, n, 'String']);
                continue;
            }
            if (isAsciiDigit(c) && (i === 0 || !isIdent(line[i - 1]))) {
                let j = i + 1;
                // `self.0`: a tuple field, not a number.
                const field = line[i - 1] === '.' && (isIdent(line[i - 2] ?? ' ') || line[i - 2] === ')');
                while (j < n && (isIdent(line[j]) || (!field && line[j] === '.' && isAsciiDigit(line[j + 1])))) j++;
                spans.push([i, j, field ? 'Property' : 'Number']);
                i = j;
                afterValue = true;
                continue;
            }
            // A Rust attribute: `#[...]` or `#![...]`.
            if (c === '#' && lang.attributes.length > 0 && (line[i + 1] === '[' || (line[i + 1] === '!' && line[i + 2] === '['))) {
                spans.push([i, i + 1, 'Operator']);
                attributeNext = true;
                i++;
                continue;
            }
            if (isIdent(c) || (c === '#' && lang.name === 'c') || (c === '@' && lang.name !== 'c')) {
                let j = i + 1;
                while (j < n && isIdent(line[j])) j++;
                const word = line.slice(i, j).join('');
                const next = line.slice(j).find((x) => !/^\s$/u.test(x));
                let token: Token;
                if (attributeNext) {
                    token = lang.attributes.includes(word) ? 'BuiltinAttribute' : 'Attribute';
                } else if (word === 'Self' && lang.name === 'rust') {
                    token = 'SelfType';
                } else if (lang.keywords.includes(word)) {
                    token = 'Keyword';
                } else if (lang.constants.includes(word)) {
                    token = 'BuiltinConstant';
                } else if (c === '@' || (lang.bangMacros && line[j] === '!')) {
                    token = 'Macro';
                } else if (lang.types.includes(word)) {
                    token = 'BuiltinType';
                } else if (isUpper(c)) {
                    const allCaps = Array.from(word).every((x) => isUpper(x) || isAsciiDigit(x) || x === '_');
                    token = word.length > 1 && allCaps && !inUse ? 'Constant' : 'Type';
                } else if (next === '(' || DEFINERS.includes(prevWord)) {
                    token = 'Function';
                } else if (line[j] === ':' && line[j + 1] === ':') {
                    token = 'Module';
                } else {
                    token = 'Normal';
                }
                attributeNext = false;
                prevWord = word;
                // `return /re/`, but `this / 2`.
                afterValue = token !== 'Keyword' || word === 'this' || word === 'super';
                const end = token === 'Macro' && line[j] === '!' ? j + 1 : j;
                spans.push([i, end, token]);
                i = end;
                continue;
            }
            const two = c + (line[i + 1] ?? '');
            if (two === '->' || two === '::') {
                spans.push([i, i + 2, 'Delimiter']);
                i += 2;
                afterValue = false;
                continue;
            }
            if ('()[]{}'.includes(c)) spans.push([i, i + 1, 'Bracket']);
            else if (';,.:'.includes(c)) spans.push([i, i + 1, 'Delimiter']);
            else if ('=+-*/%<>!&|^~?'.includes(c)) spans.push([i, i + 1, 'Operator']);
            if (!/^\s$/u.test(c)) afterValue = c === ')' || c === ']';
            i++;
        }
    }
    return [spans, state];
}

const isNameChar = (c: string | undefined): boolean => c !== undefined && /^[\p{L}\p{N}_-]$/u.test(c);

function highlightHtml(line: readonly string[], state: State): [Span[], State] {
    const n = line.length;
    const spans: Span[] = [];
    let i = 0;
    while (i < n) {
        if (state.t === 'BlockComment') {
            const j = find(line, i, '-->');
            const e = j === undefined ? n : j + 3;
            spans.push([i, e, 'Comment']);
            i = e;
            if (j !== undefined) state = NORMAL;
        } else if (state.t === 'Embed') {
            const close = /<\/(style|script)/i.exec(line.slice(i).join(''));
            const at = close && close[1].toLowerCase() === state.name ? i + charLen(line.slice(i).join('').slice(0, close.index)) : n;
            if (at > i) {
                const lang = state.name === 'style' ? CSS : JS;
                const [inner, next] = highlightLine(lang, line.slice(i, at), state.inner);
                for (const [s, e, t] of inner) spans.push([s + i, e + i, t]);
                state = { ...state, inner: next };
            }
            i = at;
            if (at < n) state = NORMAL;
        } else if (state.t === 'Tag') {
            const c = line[i];
            if (state.q !== '') {
                let j = i;
                while (j < n && line[j] !== state.q) j++;
                const e = j < n ? j + 1 : n;
                spans.push([i, e, 'String']);
                i = e;
                if (j < n) state = { ...state, q: '' };
            } else if (c === '"' || c === "'") {
                state = { ...state, q: c };
                spans.push([i, i + 1, 'String']);
                i++;
            } else if (c === '>' || (c === '/' && line[i + 1] === '>')) {
                const e = c === '>' ? i + 1 : i + 2;
                spans.push([i, e, 'Bracket']);
                i = e;
                const embed = !state.closing && c === '>' && (state.name === 'style' || state.name === 'script');
                state = embed ? { t: 'Embed', name: state.name, inner: NORMAL } : NORMAL;
            } else if (c === '=') {
                spans.push([i, i + 1, 'Operator']);
                i++;
            } else if (/^\s$/u.test(c) || c === '/') {
                i++;
            } else {
                let j = i + 1;
                while (j < n && !/^[\s=>"'/]$/u.test(line[j])) j++;
                spans.push([i, j, 'Attribute']);
                i = j;
            }
        } else {
            const c = line[i];
            if (startsWith(line, i, '<!--')) {
                state = { t: 'BlockComment' };
                spans.push([i, i + 4, 'Comment']);
                i += 4;
            } else if (c === '<' && line[i + 1] === '!') {
                // `<!doctype html>`
                const j = find(line, i, '>');
                const e = j === undefined ? n : j + 1;
                spans.push([i, e, 'Keyword']);
                i = e;
            } else if (c === '<' && (isIdent(line[i + 1] ?? ' ') || (line[i + 1] === '/' && isIdent(line[i + 2] ?? ' ')))) {
                const closing = line[i + 1] === '/';
                const start = i + (closing ? 2 : 1);
                let j = start;
                while (j < n && (isNameChar(line[j]) || line[j] === ':')) j++;
                spans.push([i, start, 'Bracket']);
                spans.push([start, j, 'Keyword']);
                state = { t: 'Tag', name: line.slice(start, j).join('').toLowerCase(), closing, q: '' };
                i = j;
            } else if (c === '&') {
                const m = /^&(#\d+|#x[\da-fA-F]+|[A-Za-z][A-Za-z\d]*);/.exec(line.slice(i, i + 12).join(''));
                if (m) {
                    spans.push([i, i + m[0].length, 'BuiltinConstant']);
                    i += m[0].length;
                } else {
                    i++;
                }
            } else {
                i++;
            }
        }
    }
    return [spans, state];
}

function highlightCss(line: readonly string[], state: State): [Span[], State] {
    const n = line.length;
    const spans: Span[] = [];
    let { depth, value, comment } = state.t === 'Css' ? state : { depth: 0, value: false, comment: false };
    let i = 0;
    while (i < n) {
        const c = line[i];
        if (comment) {
            const j = find(line, i, '*/');
            const e = j === undefined ? n : j + 2;
            spans.push([i, e, 'Comment']);
            i = e;
            if (j !== undefined) comment = false;
        } else if (startsWith(line, i, '/*')) {
            comment = true;
            spans.push([i, i + 2, 'Comment']);
            i += 2;
        } else if (c === '"' || c === "'") {
            let j = i + 1;
            while (j < n && line[j] !== c) j += line[j] === '\\' ? 2 : 1;
            const e = Math.min(j + 1, n);
            spans.push([i, e, 'String']);
            i = e;
        } else if (c === '@' && isNameChar(line[i + 1])) {
            let j = i + 1;
            while (j < n && isNameChar(line[j])) j++;
            spans.push([i, j, 'Keyword']);
            i = j;
        } else if (c === '!' && /^!\s*important/.test(line.slice(i).join(''))) {
            const e = i + charLen(/^!\s*important/.exec(line.slice(i).join(''))![0]);
            spans.push([i, e, 'Keyword']);
            i = e;
        } else if (c === '{') {
            spans.push([i, i + 1, 'Bracket']);
            depth++;
            value = false;
            i++;
        } else if (c === '}') {
            spans.push([i, i + 1, 'Bracket']);
            depth = Math.max(depth - 1, 0);
            value = false;
            i++;
        } else if (c === ';') {
            spans.push([i, i + 1, 'Delimiter']);
            value = false;
            i++;
        } else if (c === '#' && value) {
            const m = /^#[\da-fA-F]*/.exec(line.slice(i).join(''))![0];
            const hex = [4, 5, 7, 9].includes(m.length) && !isNameChar(line[i + m.length]);
            const e = hex ? i + m.length : i + 1;
            spans.push([i, e, hex ? 'Number' : 'Operator']);
            i = e;
        } else if (isAsciiDigit(c) || (value && (c === '.' || c === '-' || c === '+') && isAsciiDigit(line[i + 1]))) {
            const m = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?(%|[A-Za-z]+)?/.exec(line.slice(i).join(''));
            const e = i + (m ? charLen(m[0]) : 1);
            spans.push([i, e, 'Number']);
            i = e;
        } else if (isNameChar(c) || (c === '-' && line[i + 1] === '-')) {
            let j = i + 1;
            while (j < n && isNameChar(line[j])) j++;
            const next = line.slice(j).find((x) => !/^\s$/u.test(x));
            let token: Token = 'Normal';
            if (next === '(') {
                token = 'Function';
            } else if (!value && depth > 0 && next === ':') {
                // A property, unless it's a nested rule's selector (`a:hover {`).
                const rest = line.slice(j).join('');
                const brace = rest.indexOf('{');
                const end = rest.search(/[;}]/);
                token = brace === -1 || (end !== -1 && end < brace) ? 'Property' : 'Keyword';
            } else if (!value) {
                token = 'Keyword';
            }
            spans.push([i, j, token]);
            i = j;
        } else if (!value && (c === '.' || c === '#') && isNameChar(line[i + 1])) {
            let j = i + 1;
            while (j < n && isNameChar(line[j])) j++;
            spans.push([i, j, 'Type']);
            i = j;
        } else if (c === ':') {
            if (depth > 0 && !value && !/\{/.test(line.slice(i).join(''))) {
                value = true;
                spans.push([i, i + 1, 'Delimiter']);
                i++;
            } else {
                // A pseudo-class or -element: `:hover`, `::before`.
                let j = i + (line[i + 1] === ':' ? 2 : 1);
                const start = j;
                while (j < n && isNameChar(line[j])) j++;
                spans.push([i, j, j > start ? 'Function' : 'Delimiter']);
                i = Math.max(j, i + 1);
            }
        } else {
            if ('()[]'.includes(c)) spans.push([i, i + 1, 'Bracket']);
            else if (',.'.includes(c)) spans.push([i, i + 1, 'Delimiter']);
            else if ('=+-*/>~|^$%&<'.includes(c)) spans.push([i, i + 1, 'Operator']);
            i++;
        }
    }
    const next: State = depth === 0 && !value && !comment ? NORMAL : { t: 'Css', depth, value, comment };
    return [spans, next];
}

/** Ace's operators written with two characters. */
const ACE_TWO_CHAR_OPERATORS = ['==', '!=', '<=', '>=', '&&', '||', ':=', '$~', '<@', '@>', '<+', '+>'];

/** Ace's identifier characters, which include its symbols `⊤` `⊥` `∀`. */
function isAceIdent(c: string): boolean {
    return isIdent(c) || c === '⊤' || c === '⊥' || c === '∀';
}

/** Ace: a name before `::` is the definition being made (a type when its
 * body is an `inductive`, `enum` or `struct`), `$T` captures and the unicode
 * spellings `λ`, `∀`, `≡`, `∨` and `⊤`/`⊥` are its own. */
function highlightAce(line: readonly string[], state: State): [Span[], State] {
    const n = line.length;
    const spans: Span[] = [];
    let i = 0;
    let seg = 0;
    while (i < n) {
        if (state.t === 'BlockComment') {
            const j = find(line, i, '*/');
            const e = j === undefined ? n : j + 2;
            spans.push([seg, e, 'Comment']);
            i = e;
            if (j !== undefined) state = NORMAL;
        } else {
            const c = line[i];
            seg = i;
            if (startsWith(line, i, '//')) {
                spans.push([i, n, 'Comment']);
                break;
            }
            if (startsWith(line, i, '/*')) {
                i += 2;
                state = { t: 'BlockComment' };
                if (i >= n) spans.push([seg, n, 'Comment']);
                continue;
            }
            if (c === '"') {
                // Ace strings end with the line; the lexer rejects one left open.
                let j = i + 1;
                while (j < n) {
                    if (line[j] === '\\') {
                        j += 2;
                        continue;
                    }
                    if (line[j] === '"') {
                        j++;
                        break;
                    }
                    j++;
                }
                const e = Math.min(j, n);
                spans.push([i, e, 'String']);
                i = e;
                continue;
            }
            if (isAsciiDigit(c) && (i === 0 || !isAceIdent(line[i - 1]))) {
                let j = i + 1;
                while (j < n && (isAsciiDigit(line[j]) || line[j] === '_')) j++;
                spans.push([i, j, 'Number']);
                i = j;
                continue;
            }
            // `λn` is the lambda and then `n`: the keyword stands on its own,
            // as `∀x` does, rather than swallowing the name into a word.
            if (c === 'λ' || c === '∀') {
                spans.push([i, i + 1, 'Keyword']);
                i++;
                continue;
            }
            if (isAceIdent(c)) {
                let j = i + 1;
                while (j < n && isAceIdent(line[j])) j++;
                const word = line.slice(i, j).join('');
                const rest = line.slice(j).join('');
                const next = rest.trimStart()[0];
                let token: Token;
                if (ACE.keywords.includes(word)) {
                    token = 'Keyword';
                } else if (ACE.types.includes(word)) {
                    token = 'BuiltinType';
                } else if (ACE.constants.includes(word)) {
                    token = 'BuiltinConstant';
                } else if (/^\s+::/.test(rest)) {
                    // The name a definition introduces (`name ::`). `inductive`,
                    // `enum` and `struct` declare a type; anything else is a function or
                    // a value. `List::Cons` is a use, not a definition.
                    token = /\b(?:inductive|enum|struct)\b/.test(rest) ? 'Type' : 'Function';
                } else if (isUpper(c)) {
                    token = 'Type';
                } else if (next === '(') {
                    token = 'Function';
                } else {
                    token = 'Normal';
                }
                spans.push([i, j, token]);
                i = j;
                continue;
            }
            const two = c + (line[i + 1] ?? '');
            if (two === '::' || two === '->' || two === '=>') {
                spans.push([i, i + 2, 'Delimiter']);
                i += 2;
                continue;
            }
            if (ACE_TWO_CHAR_OPERATORS.includes(two)) {
                spans.push([i, i + 2, 'Operator']);
                i += 2;
                continue;
            }
            if ('()[]{}'.includes(c)) spans.push([i, i + 1, 'Bracket']);
            else if (';,.:'.includes(c)) spans.push([i, i + 1, 'Delimiter']);
            else if ('=<>+-*/%!$≡≠∨|?'.includes(c)) spans.push([i, i + 1, 'Operator']);
            i++;
        }
    }
    return [spans, state];
}

/** A line's length in characters. */
const charLen = (s: string): number => Array.from(s).length;

/** Per character of a line: its token, for markup what Markdown's rendered
 * view shows instead (`''` drops it; unset, the character itself), and the
 * link it is part of. */
interface Inline {
    tokens: (Token | undefined)[];
    shown: (string | undefined)[];
    href: (string | undefined)[];
}

/** A stretch of a Markdown line with the same token and handling: shown as
 * is, or (`shown` set) replaced by `shown` in the rendered view. `href` is
 * where the link it's in goes: a URL or path, or `[[target]]` for a wikilink. */
export interface InlineSpan {
    start: number;
    end: number;
    token: Token | undefined;
    shown?: string;
    href?: string;
}

function isSpace(c: string | undefined): boolean {
    return c === undefined || /^\s$/u.test(c);
}

/** How many `c` there are in a row from `at`. */
function runOf(line: readonly string[], at: number, to: number, c: string): number {
    let j = at;
    while (j < to && line[j] === c) j++;
    return j - at;
}

/** The end of the code span whose backticks start at `at`: after a run of
 * just as many backticks. */
function codeSpanEnd(line: readonly string[], at: number, to: number): number | undefined {
    const n = runOf(line, at, to, '`');
    for (let j = at + n; j < to; j++) {
        if (line[j] !== '`') continue;
        const m = runOf(line, j, to, '`');
        if (m === n) return j + m;
        j += m - 1;
    }
    return undefined;
}

/** Where the `n` `c`s that close emphasis start, searching from `from`. */
function emphasisCloser(line: readonly string[], from: number, to: number, c: string, n: number): number | undefined {
    for (let j = from; j < to; j++) {
        const x = line[j];
        if (x === '\\') {
            j++;
        } else if (x === '`') {
            const end = codeSpanEnd(line, j, to);
            j = (end ?? j + runOf(line, j, to, '`')) - 1;
        } else if (x === c) {
            const m = runOf(line, j, to, c);
            if (m === n && !isSpace(line[j - 1]) && (c !== '_' || !isIdent(line[j + m] ?? ' '))) return j;
            j += m - 1;
        }
    }
    return undefined;
}

/** The bracket closing the one at `open`, counting nested pairs. */
function matching(line: readonly string[], open: number, to: number, close: string): number | undefined {
    const o = line[open];
    let depth = 0;
    for (let j = open; j < to; j++) {
        if (line[j] === '\\') j++;
        else if (line[j] === o) depth++;
        else if (line[j] === close && --depth === 0) return j;
    }
    return undefined;
}

/** Inline Markdown in `line[from..to)`, over `base` (the token of what
 * contains it). */
function inlineInto(line: readonly string[], from: number, to: number, base: Token | undefined, out: Inline): void {
    const set = (s: number, e: number, token: Token | undefined, shown?: string): void => {
        for (let k = s; k < e; k++) {
            out.tokens[k] = token;
            out.shown[k] = shown === undefined ? undefined : k === s ? shown : '';
        }
    };
    const hide = (s: number, e: number, token: Token = 'Markup'): void => set(s, e, token, '');
    const link = (s: number, e: number, href: string): void => {
        for (let k = s; k < e; k++) out.href[k] = href;
    };
    set(from, to, base);
    let i = from;
    while (i < to) {
        const c = line[i];
        const rest = (): string => line.slice(i, to).join('');
        if (c === '\\' && i + 1 < to && /^[!-/:-@[-`{-~]$/.test(line[i + 1])) {
            hide(i, i + 1);
            i += 2;
            continue;
        }
        if (c === '`') {
            const end = codeSpanEnd(line, i, to);
            const n = runOf(line, i, to, '`');
            if (end !== undefined) {
                hide(i, i + n);
                set(i + n, end - n, 'Raw');
                hide(end - n, end);
                i = end;
            } else {
                i += n;
            }
            continue;
        }
        if (c === '<') {
            const r = rest();
            const comment = /^<!--.*?-->/.exec(r);
            const auto = /^<((?:https?|ftp|mailto):[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/.exec(r);
            const tag = /^<\/?[A-Za-z][\w-]*(\s[^<>]*)?\/?>/.exec(r);
            if (comment) {
                const n = charLen(comment[0]);
                hide(i, i + n, 'Comment');
                i += n;
                continue;
            }
            if (auto) {
                const n = charLen(auto[0]);
                hide(i, i + 1);
                set(i + 1, i + n - 1, 'Url');
                hide(i + n - 1, i + n);
                link(i, i + n, auto[1].includes(':') ? auto[1] : `mailto:${auto[1]}`);
                i += n;
                continue;
            }
            if (tag) {
                const n = charLen(tag[0]);
                hide(i, i + n);
                i += n;
                continue;
            }
        }
        if (c === 'h' && (i === from || !isIdent(line[i - 1]))) {
            const url = /^https?:\/\/[^\s<>]*[^\s<>.,:;"')\]!?*_~]/.exec(rest());
            if (url) {
                const n = charLen(url[0]);
                set(i, i + n, 'Url');
                link(i, i + n, url[0]);
                i += n;
                continue;
            }
        }
        const wiki = c === '!' ? i + 1 : i;
        if (line[wiki] === '[' && line[wiki + 1] === '[') {
            // Obsidian's `[[note]]`, `[[note#heading|shown]]` and `![[embed]]`.
            const s = wiki + 2;
            const e = find(line, s, ']]');
            const inner = e === undefined ? '' : line.slice(s, e).join('');
            if (e !== undefined && e <= to - 2 && inner.trim() !== '' && !inner.includes('[')) {
                const bar = line.indexOf('|', s);
                // In a table the bar is escaped (`[[note\|shown]]`).
                const targetEnd = bar === -1 || bar > e ? e : line[bar - 1] === '\\' ? bar - 1 : bar;
                const target = line.slice(s, targetEnd).join('');
                set(i, s, 'Markup', c === '!' ? '▣ ' : '');
                // An embed's `|300` or `|300x200` is its size, not its text.
                const size = c === '!' && /^\s*\d+(x\d+)?\s*$/.test(line.slice(bar + 1, e).join(''));
                if (targetEnd === e || size) {
                    set(s, targetEnd, 'Link', wikiShown(target));
                    hide(targetEnd, e);
                } else {
                    hide(s, targetEnd, 'Url');
                    hide(targetEnd, bar + 1);
                    set(bar + 1, e, 'Link');
                }
                hide(e, e + 2);
                link(i, e + 2, `[[${target}]]`);
                i = e + 2;
                continue;
            }
        }
        if (c === '[' || (c === '!' && line[i + 1] === '[')) {
            // `[text](url)`, `![alt](src)` and `[text][ref]`.
            const open = c === '!' ? i + 1 : i;
            const close = matching(line, open, to, ']');
            const after = close === undefined ? undefined : line[close + 1];
            const end =
                close === undefined
                    ? undefined
                    : after === '('
                      ? matching(line, close + 1, to, ')')
                      : after === '['
                        ? matching(line, close + 1, to, ']')
                        : undefined;
            if (close !== undefined && end !== undefined) {
                set(i, open + 1, 'Markup', c === '!' ? '▣ ' : '');
                inlineInto(line, open + 1, close, 'Link', out);
                hide(close, close + 2);
                set(close + 2, end, after === '(' ? 'Url' : 'Markup', '');
                hide(end, end + 1);
                if (after === '(') link(i, end + 1, linkDestination(line.slice(close + 2, end).join('')));
                i = end + 1;
                continue;
            }
        }
        if (c === '*' || c === '_' || c === '~') {
            // Emphasis, strong (`**`, or `***` for both) and strikethrough
            // (`~~`). `_` doesn't work inside words (`snake_case`).
            const n = runOf(line, i, to, c);
            const fits = c === '~' ? n === 2 : n <= 3;
            if (fits && !isSpace(line[i + n]) && (c !== '_' || i === 0 || !isIdent(line[i - 1]))) {
                const j = emphasisCloser(line, i + n, to, c, n);
                if (j !== undefined) {
                    hide(i, i + n);
                    inlineInto(line, i + n, j, c === '~' ? 'Strike' : n === 1 ? 'Emphasis' : 'Strong', out);
                    hide(j, j + n);
                    i = j + n;
                    continue;
                }
            }
            i += n;
            continue;
        }
        i++;
    }
}

/** The inline markup of `line[from..to)`, over `base`, as spans covering
 * it all. */
export function markdownInline(line: readonly string[], from = 0, to = line.length, base?: Token): InlineSpan[] {
    const out: Inline = { tokens: [], shown: [], href: [] };
    inlineInto(line, from, to, base, out);
    const spans: InlineSpan[] = [];
    for (let i = from; i < to; i++) {
        const token = out.tokens[i];
        const shown = out.shown[i];
        const href = out.href[i];
        const last = spans[spans.length - 1];
        const joins = shown === '' ? last?.shown !== undefined : shown === undefined && last?.shown === undefined;
        if (last && last.token === token && last.href === href && joins) {
            last.end = i + 1;
        } else {
            const span: InlineSpan = { start: i, end: i + 1, token };
            if (shown !== undefined) span.shown = shown;
            if (href !== undefined) span.href = href;
            spans.push(span);
        }
    }
    return spans;
}

/** What a wikilink with no alias shows: `note > heading` for a heading in
 * another note, `heading` for one in this note. */
function wikiShown(target: string): string | undefined {
    const at = target.indexOf('#');
    if (at === -1) return undefined;
    const note = target.slice(0, at).trim();
    const heading = target
        .slice(at + 1)
        .split('#')
        .map((h) => h.trim())
        .filter((h) => h !== '')
        .join(' > ');
    return note === '' ? heading : `${note} > ${heading}`;
}

/** A link's destination from what's between its parentheses: `url`,
 * `url "title"` or `<url with spaces>`. */
function linkDestination(inside: string): string {
    const s = inside.trim();
    if (s.startsWith('<')) {
        const end = s.indexOf('>');
        return end === -1 ? s.slice(1) : s.slice(1, end);
    }
    return /^\S*/.exec(s)![0];
}

/** A Markdown table's line between its header and body (`| --- | :-: |`). */
export const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/;

/** Block markup (quotes, headings, lists, rules...) in `line[from..to)`,
 * then the inline markup in what's left, into `tokens`. */
function markdownBlock(line: readonly string[], from: number, to: number, base: Token | undefined, tokens: (Token | undefined)[]): void {
    const text = line.slice(from, to).join('');
    const set = (s: number, e: number, token: Token): void => {
        for (let k = from + s; k < from + e; k++) tokens[k] = token;
    };
    let m: RegExpExecArray | null;
    if ((m = /^ {0,3}>\s?/.exec(text))) {
        set(0, charLen(m[0]), 'Markup');
        markdownBlock(line, from + charLen(m[0]), to, 'Quote', tokens);
        return;
    }
    if (/^ {0,3}([-*_])( *\1){2,} *$/.test(text) || /^ {0,3}=+ *$/.test(text) || TABLE_DELIMITER.test(text)) {
        set(0, to - from, 'Markup');
        return;
    }
    const out: Inline = { tokens, shown: [], href: [] };
    if ((m = /^ {0,3}(#{1,6})(?=\s|$)/.exec(text))) {
        const at = charLen(m[0]);
        const closing = /\s#+\s*$/.exec(text.slice(m[0].length));
        const end = closing ? to - charLen(closing[0]) : to;
        set(0, at, 'Markup');
        inlineInto(line, from + at, end, 'Heading', out);
        for (let k = end; k < to; k++) tokens[k] = 'Markup';
        return;
    }
    if ((m = /^(\s*)([-*+]|\d{1,9}[.)])(\s+|$)/.exec(text))) {
        const marker = charLen(m[1]);
        set(marker, marker + charLen(m[2]), 'ListMarker');
        let at = charLen(m[0]);
        if (/^\[[ xX]\](?=\s|$)/.test(text.slice(m[0].length))) {
            set(at, at + 3, 'ListMarker');
            at += 3;
        }
        markdownBlock(line, from + at, to, base, tokens);
        return;
    }
    if ((m = /^( {0,3}\[)([^\]]+)(\]:\s*)(\S+)/.exec(text))) {
        // A link reference definition: `[ref]: url`.
        const a = charLen(m[1]);
        const b = a + charLen(m[2]);
        const c = b + charLen(m[3]);
        set(0, a, 'Markup');
        set(a, b, 'Link');
        set(b, c, 'Markup');
        set(c, c + charLen(m[4]), 'Url');
        return;
    }
    inlineInto(line, from, to, base, out);
    if (text.trimStart().startsWith('|')) {
        for (let k = from; k < to; k++) if (line[k] === '|' && (tokens[k] === undefined || tokens[k] === base)) tokens[k] = 'Markup';
    }
}

/** Where an HTML comment that doesn't close on the line opens, at or after
 * `from`. */
function openComment(line: readonly string[], from: number): number | undefined {
    for (let i = from; i < line.length; i++) {
        if (!startsWith(line, i, '<!--')) continue;
        const j = find(line, i + 4, '-->');
        if (j === undefined) return i;
        i = j + 2;
    }
    return undefined;
}

function highlightMarkdown(line: readonly string[], state: State): [Span[], State] {
    const n = line.length;
    const text = line.join('');
    if (state.t === 'Fence') {
        const close = /^ {0,3}(`+|~+)\s*$/.exec(text);
        if (close && close[1][0] === state.marker[0] && close[1].length >= state.marker.length) return [[[0, n, 'Markup']], NORMAL];
        if (!state.lang) return [n > 0 ? [[0, n, 'Raw']] : [], state];
        const [spans, inner] = highlightLine(state.lang, line, state.inner);
        return [spans, { ...state, inner }];
    }
    const tokens: (Token | undefined)[] = new Array(n).fill(undefined);
    let from = 0;
    if (state.t === 'BlockComment') {
        const j = find(line, 0, '-->');
        if (j === undefined) return [n > 0 ? [[0, n, 'Comment']] : [], state];
        from = j + 3;
        tokens.fill('Comment', 0, from);
    } else {
        // A backtick fence's info string can't have backticks (that's inline
        // code).
        const fence = /^( {0,3})(`{3,}|~{3,})\s*([^\s`{}]*)/.exec(text);
        if (fence && !(fence[2][0] === '`' && text.slice(fence[0].length).includes('`'))) {
            const at = charLen(fence[0]) - charLen(fence[3]);
            const spans: Span[] = [[0, at, 'Markup']];
            if (fence[3] !== '') spans.push([at, at + charLen(fence[3]), 'Type']);
            if (at + charLen(fence[3]) < n) spans.push([at + charLen(fence[3]), n, 'Markup']);
            return [spans, { t: 'Fence', marker: fence[2], lang: fenceLanguage(fence[3]), inner: NORMAL }];
        }
    }
    const open = openComment(line, from);
    markdownBlock(line, from, open ?? n, undefined, tokens);
    if (open !== undefined) tokens.fill('Comment', open);
    return [tokenSpans(tokens), open !== undefined ? { t: 'BlockComment' } : NORMAL];
}

/** Spans for runs of the same token, one per character in `tokens`. */
function tokenSpans(tokens: readonly (Token | undefined)[]): Span[] {
    const out: Span[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === undefined) continue;
        const last = out[out.length - 1];
        if (last && last[1] === i && last[2] === t) last[1] = i + 1;
        else out.push([i, i + 1, t]);
    }
    return out;
}

/** Text to highlight: a buffer, whose version changes with its content. */
export interface Source {
    version(): number;
    line(i: number): readonly string[];
}

/** Caches the highlighter state at the start of each line, recomputed when
 * the text changes. */
export class Cache {
    /** What the states were computed for. The source itself, not an id: a
     * buffer reloaded from its file is a new one whose versions start over,
     * so an id and version can name different text. */
    private source: Source | undefined;
    private version = 0;
    private lang: Language | undefined;
    private states: State[] = [];

    /** The state at the start of `line`, computing states as far as needed. */
    stateAt(lang: Language, source: Source, line: number): State {
        if (this.source !== source || this.version !== source.version() || this.lang !== lang) {
            this.source = source;
            this.version = source.version();
            this.lang = lang;
            this.states = [NORMAL];
        }
        while (this.states.length <= line) {
            const i = this.states.length - 1;
            this.states.push(highlightLine(lang, source.line(i), this.states[i])[1]);
        }
        return this.states[line];
    }
}

/** `top`'s spans laid over `base`'s, on a line `n` characters long: where
 * `top` has a token it wins (as a language server's semantic tokens do over
 * syntax highlighting). */
export function overlaySpans(base: readonly Span[], top: readonly Span[], n: number): Span[] {
    if (top.length === 0) return base.slice();
    const tokens: (Token | undefined)[] = new Array(n).fill(undefined);
    for (const spans of [base, top]) {
        for (const [s, e, t] of spans) for (let i = Math.max(s, 0); i < Math.min(e, n); i++) tokens[i] = t;
    }
    return tokenSpans(tokens);
}
