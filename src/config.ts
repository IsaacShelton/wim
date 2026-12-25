// Wim's settings, from `wim.config.json` in Wim's own directory (beside
// package.json). Anything missing or invalid falls back to the default, with
// a warning.

import * as fs from 'node:fs';
import * as path from 'node:path';

import { EffortLevel } from './agent/backend';
import { EFFORTS } from './agent/session';
import { ThemeName, isThemeName } from './theme';
import { Abbreviation, DEFAULT_ABBREVIATIONS } from './editor/abbreviations';

/** How hard an agent is asked to work: the model, and its effort. */
export interface Preset {
    /** A model alias (`haiku`, `sonnet`, `opus`), an id, or an OpenCode
     * model (`provider/model`); unset for the agent's default. The model
     * decides which agent runs the preset. */
    model?: string;
    effort?: EffortLevel;
}

export const PRESET_NAMES = ['low', 'medium', 'high'] as const;
export type PresetName = (typeof PRESET_NAMES)[number];

/** The abbreviation settings: whether typing an abbreviation
 * substitutes the symbol for it, and which abbreviations exist. */
export interface Abbreviations {
    /** Whether typing an abbreviation substitutes the symbol for it
     * (default `true`). */
    enabled: boolean;
    /** The abbreviations that exist: the text typed, and the symbol it is
     * substituted with. */
    mappings: Abbreviation[];
}

export interface Config {
    theme: ThemeName;
    adept: {
        /** Whether Wim starts the Adept 2 language server for `.adept` files. */
        enabled: boolean;
        /** The syntax/highlighting source used for `.adept` files. */
        mode: 'adept2' | 'adept3';
        /** The compiler installation directory, if automatic discovery is unsuitable. */
        infrastructure?: string;
    };
    claude: {
        /** Whether Wim connects to Claude Code at all. */
        enabled: boolean;
        /** Settings for low, medium and high complexity tasks. */
        presets: Record<PresetName, Preset>;
        /** The preset new sessions start with (by default `high`); unset
         * (`null` in the file) keeps Claude Code's own settings. */
        defaultPreset?: PresetName;
        /** How long the prompt cache lives after a request, in minutes. */
        cacheMinutes: number;
    };
    codex: {
        /** Whether Wim connects to Codex at all. */
        enabled: boolean;
    };
    opencode: {
        /** Whether Wim connects to OpenCode at all. */
        enabled: boolean;
    };
    terminal: {
        /** The shell to run (by default zsh, or PowerShell on Windows). */
        shell?: string;
    };
    editor: {
        /** Whether the caret glides to where it moves instead of jumping. */
        smoothCaret: boolean;
        /** Whether the text and file tree glide when they scroll (`<C-d>`,
         * `<C-u>`, the mouse wheel, ...) instead of jumping. */
        smoothScroll: boolean;
        /** Whether long lines wrap onto several rows instead of scrolling
         * sideways (`:set wrap`, or the right-click menu). */
        wrap: boolean;
        /** Whether the lines the cursor is inside show at the top of the
         * view once they have scrolled above it (`:set context`). */
        context: boolean;
        /** Whether unnamed yanks and deletes copy to the system clipboard. */
        yankClipboard: boolean;
        /** Whether typing an abbreviation substitutes the symbol for it,
         * and which abbreviations exist. */
        abbreviations: Abbreviations;
    };
}

export const DEFAULT_CONFIG: Config = {
    theme: 'onedark',
    adept: { enabled: true, mode: 'adept2' },
    claude: {
        enabled: false,
        presets: {
            low: { model: 'claude-haiku-5-5', effort: 'low' },
            medium: { model: 'claude-sonnet-5-5', effort: 'medium' },
            high: { model: 'claude-opus-5-5', effort: 'high' },
        },
        defaultPreset: 'high',
        cacheMinutes: 60,
    },
    codex: {
        enabled: false,
    },
    opencode: {
        enabled: false,
    },
    terminal: {},
    editor: {
        smoothCaret: false,
        smoothScroll: false,
        wrap: false,
        context: true,
        yankClipboard: true,
        abbreviations: { enabled: true, mappings: DEFAULT_ABBREVIATIONS },
    },
};

/** A fresh copy of the defaults. */
export function defaultConfig(): Config {
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as Config;
}

/** Where the settings file is: Wim's root, from the compiled code in
 * `dist/src`. */
export function configPath(): string {
    return path.join(__dirname, '..', '..', 'wim.config.json');
}

type Obj = Record<string, unknown>;

function isObject(v: unknown): v is Obj {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The abbreviations from the `mappings` value: an array of
 * `{ abbr, symbol }` objects (or `[abbr, symbol]` pairs, or `"abbr symbol"`
 * strings), or an object mapping abbr to symbol. Bad entries are skipped
 * with a warning. */
function readAbbrevMappings(value: unknown, warn: (key: string, expected: string) => void): Abbreviation[] {
    const out: Abbreviation[] = [];
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            const bad = (): void =>
                warn(`editor.abbreviations.mappings[${i}]`, 'an object with "abbr" and "symbol", a [abbr, symbol] pair, or a "abbr symbol" string');
            if (isObject(item)) {
                const abbr = item.abbr ?? item.name ?? item.abbreviation;
                const symbol = item.symbol ?? item.unicode ?? item.target;
                if (typeof abbr === 'string' && abbr !== '' && typeof symbol === 'string' && symbol !== '') out.push({ abbr, symbol });
                else bad();
            } else if (Array.isArray(item) && item.length === 2 && typeof item[0] === 'string' && typeof item[1] === 'string') {
                out.push({ abbr: item[0], symbol: item[1] });
            } else if (typeof item === 'string') {
                const m = item.match(/^(\S+)\s+(\S+)$/);
                if (m) out.push({ abbr: m[1], symbol: m[2] });
                else bad();
            } else {
                bad();
            }
        }
    } else if (isObject(value)) {
        for (const key of Object.keys(value)) {
            const symbol = (value as Obj)[key];
            if (typeof symbol === 'string') out.push({ abbr: key, symbol });
        }
    }
    return out;
}

/** The settings in `text` (JSON), over the defaults, and what was wrong with
 * it. */
export function parseConfig(text: string): { config: Config; warnings: string[] } {
    const config = defaultConfig();
    const warnings: string[] = [];
    let root: unknown;
    try {
        root = JSON.parse(text);
    } catch (e) {
        return { config, warnings: [`wim.config.json: ${(e as Error).message}`] };
    }
    if (!isObject(root)) return { config, warnings: ['wim.config.json: expected an object'] };
    const warn = (key: string, expected: string): void => {
        warnings.push(`wim.config.json: ${key} should be ${expected}`);
    };

    if (root.theme !== undefined) {
        if (typeof root.theme === 'string' && isThemeName(root.theme)) config.theme = root.theme;
        else warn('theme', '"onedark" or "nord"');
    }

    const adept = root.adept;
    if (adept !== undefined && !isObject(adept)) {
        warn('adept', 'an object');
    } else if (adept) {
        if (adept.enabled !== undefined) {
            if (typeof adept.enabled === 'boolean') config.adept.enabled = adept.enabled;
            else warn('adept.enabled', 'true or false');
        }
        if (adept.mode !== undefined) {
            if (adept.mode === 'adept2' || adept.mode === 'adept3') config.adept.mode = adept.mode;
            else warn('adept.mode', '"adept2" or "adept3"');
        }
        if (adept.infrastructure !== undefined) {
            if (typeof adept.infrastructure === 'string' && adept.infrastructure.trim() !== '') config.adept.infrastructure = adept.infrastructure;
            else warn('adept.infrastructure', 'a non-empty path');
        }
    }

    const claude = root.claude;
    if (claude !== undefined && !isObject(claude)) {
        warn('claude', 'an object');
    } else if (claude) {
        if (claude.enabled !== undefined) {
            if (typeof claude.enabled === 'boolean') config.claude.enabled = claude.enabled;
            else warn('claude.enabled', 'true or false');
        }
        if (claude.cacheMinutes !== undefined) {
            if (typeof claude.cacheMinutes === 'number' && claude.cacheMinutes > 0) config.claude.cacheMinutes = claude.cacheMinutes;
            else warn('claude.cacheMinutes', 'a number above 0');
        }
        if (claude.defaultPreset === null) {
            delete config.claude.defaultPreset;
        } else if (claude.defaultPreset !== undefined) {
            if (PRESET_NAMES.includes(claude.defaultPreset as PresetName)) config.claude.defaultPreset = claude.defaultPreset as PresetName;
            else warn('claude.defaultPreset', '"low", "medium", "high" or null');
        }
        const presets = claude.presets;
        if (presets !== undefined && !isObject(presets)) {
            warn('claude.presets', 'an object');
        } else if (presets) {
            for (const name of PRESET_NAMES) {
                const p = presets[name];
                if (p === undefined) continue;
                if (!isObject(p)) {
                    warn(`claude.presets.${name}`, 'an object with "model" and "effort"');
                    continue;
                }
                const preset: Preset = {};
                if (typeof p.model === 'string' && p.model !== '') preset.model = p.model;
                else if (p.model !== undefined) warn(`claude.presets.${name}.model`, 'a model name');
                if (typeof p.effort === 'string' && EFFORTS.includes(p.effort as EffortLevel)) preset.effort = p.effort as EffortLevel;
                else if (p.effort !== undefined) warn(`claude.presets.${name}.effort`, EFFORTS.map((e) => `"${e}"`).join(', '));
                config.claude.presets[name] = preset;
            }
        }
    }

    const codex = root.codex;
    if (codex !== undefined && !isObject(codex)) {
        warn('codex', 'an object');
    } else if (codex) {
        if (codex.enabled !== undefined) {
            if (typeof codex.enabled === 'boolean') config.codex.enabled = codex.enabled;
            else warn('codex.enabled', 'true or false');
        }
    }

    const opencode = root.opencode;
    if (opencode !== undefined && !isObject(opencode)) {
        warn('opencode', 'an object');
    } else if (opencode) {
        if (opencode.enabled !== undefined) {
            if (typeof opencode.enabled === 'boolean') config.opencode.enabled = opencode.enabled;
            else warn('opencode.enabled', 'true or false');
        }
    }

    const terminal = root.terminal;
    if (terminal !== undefined && !isObject(terminal)) {
        warn('terminal', 'an object');
    } else if (terminal && terminal.shell !== undefined) {
        if (typeof terminal.shell === 'string' && terminal.shell !== '') config.terminal.shell = terminal.shell;
        else warn('terminal.shell', 'a shell program');
    }

    const editor = root.editor;
    if (editor !== undefined && !isObject(editor)) {
        warn('editor', 'an object');
    } else if (editor) {
        for (const key of ['smoothCaret', 'smoothScroll', 'wrap', 'context', 'yankClipboard'] as const) {
            const value = editor[key];
            if (value === undefined) continue;
            if (typeof value === 'boolean') config.editor[key] = value;
            else warn(`editor.${key}`, 'true or false');
        }
        const abbr = editor.abbreviations;
        if (abbr !== undefined) {
            if (typeof abbr === 'boolean') {
                config.editor.abbreviations.enabled = abbr;
            } else if (isObject(abbr)) {
                if (abbr.enabled !== undefined) {
                    if (typeof abbr.enabled === 'boolean') config.editor.abbreviations.enabled = abbr.enabled;
                    else warn('editor.abbreviations.enabled', 'true or false');
                }
                if (abbr.mappings !== undefined) {
                    if (Array.isArray(abbr.mappings) || isObject(abbr.mappings)) {
                        config.editor.abbreviations.mappings = readAbbrevMappings(abbr.mappings, warn);
                    } else {
                        warn('editor.abbreviations.mappings', 'an array of { abbr, symbol } objects, or an object');
                    }
                }
            } else {
                warn('editor.abbreviations', 'true or false, or an object');
            }
        }
    }
    return { config, warnings };
}

/** Read the settings file. A missing file is the defaults, silently. */
export function loadConfig(file = configPath()): { config: Config; warnings: string[] } {
    let text: string;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {
        return { config: defaultConfig(), warnings: [] };
    }
    return parseConfig(text);
}
