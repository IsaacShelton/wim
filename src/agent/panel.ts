// The agent panel, on the right of the window: Claude Code or OpenCode
// sessions, each a conversation to read and continue, with its model,
// permission mode, effort and context use. Like the file tree, it has its own keys: Normal
// mode reads the conversation (`j`/`k`, `G`, Ctrl+d...) and switches
// sessions and settings; `i` moves to the prompt at the bottom to type.

import type { AgentLinks } from './link';
import * as path from 'node:path';
import { Clipboard } from '../clipboard';
import { KeyInput, charOf } from '../editor/keys';
import { PRESET_NAMES, Preset, PresetName } from '../config';
import { findFiles } from '../finder';
import { Glide } from '../glide';
import { formatBytes } from '../image';
import { Box, Picker, PickerItem, Run } from '../popup';
import { Caret, DrawCmd } from '../protocol';
import { charWidth, cutText, textWidth } from '../textwidth';
import { theme } from '../theme';
import { Attachment, imageAttachment, readAttachment } from './attachment';
import { SpendRange, SPEND_RANGES, cumulativeSpent, readBalanceHistory } from './balance-history';
import { AgentBackend, ContextUsage, PermissionMode, UsageInfo } from './backend';
import { TextInput } from './input';
import { AgentSession, EFFORTS, Prompt, modeLabel, permissionModes } from './session';
import { PromptView, Row, transcriptRows } from './transcript';

export type PanelFocus = 'Input' | 'Transcript';

/** What the window should do after a key or click in the panel. */
export type PanelAction =
    | { t: 'None' }
    | { t: 'FocusEditor' }
    | { t: 'Hide' }
    | { t: 'ToggleTree' }
    /** `:` was typed: start a command line in the editor. */
    | { t: 'Cmdline' }
    | { t: 'Picker'; picker: Picker<never> };

/** Something clickable in the last frame. */
type Hit =
    | { t: 'Session'; index: number }
    | { t: 'New' }
    | { t: 'Model' }
    | { t: 'Mode' }
    | { t: 'Effort' }
    | { t: 'Preset' }
    | { t: 'Context' }
    | { t: 'Usage' }
    | { t: 'Choice'; index: number }
    | { t: 'Input' }
    /** An attached image's ✕. */
    | { t: 'Detach'; index: number }
    | { t: 'Transcript' };

type SessionChoice =
    | { t: 'New' }
    | { t: 'Open'; index: number }
    | { t: 'Resume'; id: string; title: string; backend: string; modified: number };

/** A model, and the agent that would run it. */
export interface ModelChoice {
    backend: string;
    value: string;
    resolvedModel?: string;
    displayName: string;
    description: string;
}

/** OpenCode can expose OpenAI's ChatGPT models under its own provider, as
 * `openai/gpt-…` or bare `gpt-…`. When Codex is enabled, prefer the Codex
 * entries for those same ChatGPT models, so OpenCode's copies are left out
 * of the model list. */
function isChatGptModel(model: ModelChoice): boolean {
    const id = model.resolvedModel ?? model.value.split('/').pop() ?? model.value;
    return /^(?:gpt|chatgpt)/i.test(id) || /^(?:gpt|chatgpt)/i.test(model.displayName);
}

const NONE: PanelAction = { t: 'None' };
/** Rows the prompt grows to before it scrolls. */
const INPUT_ROWS = 8;
/** How often the spinner turns while a session works, in ms. */
const SPIN = 120;
/** How long the first message waits, when no agent has listed its models yet,
 * before starting with the best guess it has, in ms. */
const MODEL_WAIT = 4000;
/** How often that wait checks whether an agent has answered, in ms. */
const MODEL_POLL = 50;
/** How often the cache countdown is redrawn, in ms. */
const CACHE_TICK = 15000;
/** Columns of the context and usage meters. */
const METER_COLS = 8;
/** Widest a session's tab gets, in columns. */
const TAB_COLS = 24;

/** Files the image picker lists: the types Claude takes. */
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];

function contains(b: Box, x: number, y: number): boolean {
    return x >= b.left && x < b.right && y >= b.top && y < b.bottom;
}

function width(s: string): number {
    return textWidth(s);
}

function cut(s: string, cols: number): string {
    return cutText(s, cols);
}

/** The index in `chars` at display column `col`. */
function indexAtCol(chars: readonly string[], col: number): number {
    let used = 0;
    for (let i = 0; i < chars.length; i++) {
        if (used >= col) return i;
        used += charWidth(chars[i]);
    }
    return chars.length;
}

/** Split `chars` into rows at most `cols` display cells wide (never splitting
 * a wide character), and where each row starts in `chars`. */
function wrapChars(chars: readonly string[], cols: number): { rows: string[][]; starts: number[] } {
    const rows: string[][] = [];
    const starts: number[] = [];
    let at = 0;
    while (at < chars.length) {
        const start = at;
        let used = 0;
        while (at < chars.length) {
            const w = charWidth(chars[at]);
            if (at > start && used + w > cols) break;
            used += w;
            at++;
        }
        rows.push(chars.slice(start, at));
        starts.push(start);
    }
    if (rows.length === 0) {
        rows.push([]);
        starts.push(0);
    }
    return { rows, starts };
}

/** How long ago a time was, briefly. */
export function ago(time: number, now = Date.now()): string {
    const mins = Math.floor((now - time) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
}

/** A model id as a name: `claude-opus-5-5` is Opus 5.5. */
function prettyModel(id: string): string {
    const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
    if (!m) return /^[a-z]+$/.test(id) ? id[0].toUpperCase() + id.slice(1) : id;
    return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
}

function formatTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function modeColor(mode: PermissionMode | undefined): string {
    switch (mode) {
        case 'acceptEdits':
            return theme.KEYWORD;
        case 'plan':
            return theme.MACRO;
        case 'auto':
            return theme.DIAGNOSTIC_WARN;
        case 'bypassPermissions':
            return theme.ERROR;
        default:
            return theme.COMMENT;
    }
}

/** The color of a kind of context use, as `/context` sorts it. */
function categoryColor(id: string | undefined): string {
    switch (id) {
        case 'system_prompt':
            return theme.COMMENT;
        case 'system_tools':
        case 'system_tools_deferred':
            return theme.FUNCTION;
        case 'mcp_tools':
        case 'mcp_tools_deferred':
        case 'mcp_instructions':
            return theme.MACRO;
        case 'memory_files':
            return theme.TYPE;
        case 'skills':
            return theme.KEYWORD;
        case 'custom_agents':
            return theme.NUMBER;
        case 'messages':
            return theme.MODE_AGENT;
        default:
            return theme.GUTTER;
    }
}

/** The preset's color: the cooler, the lighter the task. */
function presetColor(name: PresetName | undefined): string {
    switch (name) {
        case 'low':
            return theme.FUNCTION;
        case 'medium':
            return theme.TYPE;
        case 'high':
            return theme.MODE_AGENT;
        default:
            return theme.COMMENT;
    }
}

/** How long until `time` (ms), briefly. */
function until(time: number, now: number): string {
    const mins = Math.ceil((time - now) / 60000);
    if (mins >= 1440) return `${Math.round(mins / 1440)}d`;
    if (mins >= 60) return `${Math.floor(mins / 60)}h${mins % 60 > 0 ? ` ${mins % 60}m` : ''}`;
    return `${Math.max(mins, 1)}m`;
}

function contextColor(percent: number): string {
    return percent >= 80 ? theme.ERROR : percent >= 50 ? theme.DIAGNOSTIC_WARN : theme.STRING;
}

/** Money in its currency, briefly. */
function money(amount: number, currency: string): string {
    return currency === 'USD' ? `$${amount.toFixed(2)}` : `${amount.toFixed(2)} ${currency}`;
}

/** What a session has cost, with a third decimal while it is small enough
 * that cents would all read as $0.00. */
function costText(cost: number): string {
    return `$${cost < 0.1 ? cost.toFixed(3) : cost.toFixed(2)}`;
}

const HELP: [string, string][] = [
    ['i  a  Enter', 'Type a message'],
    ['S', 'Clear the prompt and type a new message'],
    ['Esc  Ctrl+c', 'Back to reading (from the prompt); to the editor'],
    ['Enter', 'Send (\\ or ⌥ before it: a new line)'],
    ['↑ ↓', 'Earlier messages, in the prompt'],
    ['Ctrl+x', 'Interrupt the agent'],
    ['f', 'Attach an image (or drop one on the panel)'],
    ['Backspace', 'Remove the last image, in an empty prompt'],
    ['/clear', 'A new session in place of this one, with its settings'],
    ['/login', 'Sign in again, when the agent session has expired'],
    ['j k  Ctrl+d Ctrl+u', 'Scroll the conversation'],
    ['gg  G', 'Go to the top / the end'],
    ['Tab Shift+Tab  ]  [  1-9', 'Next / previous / Nth session'],
    ['n', 'New session'],
    ['s', 'Sessions: switch, or resume a saved one'],
    ['x', 'Close the session (it can be resumed)'],
    ['m', 'Model'],
    ['p', 'Permission mode'],
    ['e', 'Effort'],
    ['L  M  H', 'Preset for a low / medium / high complexity task'],
    ['P', 'Presets: pick one'],
    ['c', 'Context use, by kind'],
    ['u', 'Plan usage limits'],
    ['b', 'Balance spent over time (week / month / year)'],
    ['y', 'Copy the last reply'],
    ['q', 'Hide the panel (Cmd+L shows it)'],
    ['Ctrl+h', 'To the editor (Ctrl+l comes back)'],
];

/** Draws on the character grid, as the popups do. */
class Canvas {
    constructor(
        readonly cmds: DrawCmd[],
        readonly cw: number,
        readonly lh: number,
    ) {}

    rect(b: Box, color: string, radius = 0): void {
        if (b.right > b.left && b.bottom > b.top) this.cmds.push(['rect', b.left, b.top, b.right - b.left, b.bottom - b.top, color, radius]);
    }

    text(x: number, y: number, s: string, color: string): void {
        if (s !== '') this.cmds.push(['text', x, y, s, color]);
    }

    /** Runs of text from `x`, at most `cols` wide. Returns the columns used. */
    runs(x: number, y: number, runs: readonly Run[], cols: number): number {
        let col = 0;
        for (const [s, color] of runs) {
            const room = cols - col;
            if (room <= 0) break;
            let shown = '';
            let used = 0;
            for (const c of s) {
                const w = charWidth(c);
                if (used + w > room) break;
                shown += c;
                used += w;
            }
            if (shown !== '') this.text(x + col * this.cw, y, shown, color);
            col += used;
        }
        return col;
    }
}

export interface PanelOptions {
    links?: AgentLinks;
    /** The agent backends to offer (Claude Code, OpenCode, ...). */
    backends: AgentBackend[];
    clipboard: Clipboard;
    /** The working directory, where new sessions start. */
    cwd: () => string;
    /** Repaint soon. */
    refresh: () => void;
    /** A tool changed files: these, or (undefined) perhaps any. */
    onFiles: (paths: string[] | undefined) => void;
    /** The model and effort for low, medium and high complexity tasks. */
    presets: Record<PresetName, Preset>;
    /** The preset new sessions start with. */
    defaultPreset?: PresetName;
    /** How long the prompt cache lasts after a request, in minutes. */
    cacheMinutes: number;
    /** Whether the conversation glides when it scrolls. */
    smoothScroll?: () => boolean;
    /** Opens a web page (a sign-in link, say) in the default browser. */
    openUrl?: (url: string) => void;
}

/** How quickly the conversation glides, in ms (as the editor's text does). */
const SCROLL_GLIDE = 40;

/** A place in the conversation: a row of it and a column. */
interface Spot {
    row: number;
    col: number;
}

function rowText(row: Row): string {
    return row.runs.map(([s]) => s).join('');
}

export class AgentPanel {
    readonly sessions: AgentSession[] = [];
    current = 0;
    focus: PanelFocus = 'Input';
    readonly input = new TextInput();
    /** Images to send with the next message. */
    readonly attachments: Attachment[] = [];
    /** Where an answer, or what to do instead of a denied tool, is typed. */
    private readonly answer = new TextInput();
    private readonly views = new WeakMap<AgentSession, { scroll: number; follow: boolean }>();
    /** The prompt `promptView` is for, and which of its questions. */
    private promptFor: [Prompt, number] | undefined;
    private readonly promptView = { selected: 0, checked: new Set<number>(), typing: false };
    showContext = false;
    showUsage = false;
    showHelp = false;
    /** Which balance-spend graph range is shown, if any. */
    showSpend: SpendRange | undefined;
    private cacheTimer: NodeJS.Timeout | undefined;
    /** The models the backends offer, once asked. */
    private models: ModelChoice[] | undefined;
    /** A backend answered with no models at all, which can happen while its
     * service is still booting. The list is partial, so ask again later. */
    private modelsIncomplete = false;
    /** The lists that have answered so far, while the others are still being
     * asked. A model can be found here before every agent has answered. */
    private partialModels: ModelChoice[] = [];
    /** Why a backend's models couldn't be listed, from the last ask. A backend
     * that couldn't answer may still offer a preset's model. */
    private readonly modelErrors = new Map<string, string>();
    /** Backends still being asked for their models. Until one answers, a
     * preset's model may be theirs; the first message doesn't wait forever
     * for an agent that can't list them. */
    private readonly askingModels = new Set<string>();
    /** The question for the models, while the backends are being asked. */
    private loadingModels: Promise<ModelChoice[]> | undefined;
    /** Counts preset changes per session, so a slow model lookup doesn't
     * undo a later choice. */
    private readonly presetRuns = new WeakMap<AgentSession, number>();
    /** `g` was typed, for `gg`, `gt` and `gT`. */
    private pendingG = false;
    private closeWarned = false;
    /** A sign-in started with `/login` is still waiting on the user. */
    private signingIn = false;
    /** Shown in place of the hints, until the next key. */
    private message: string | undefined;
    private spinner: NodeJS.Timeout | undefined;
    private hits: [Box, Hit][] = [];
    /** Rows of the conversation shown in the last frame, and in all. */
    private transcriptRows = 10;
    private transcriptTotal = 0;
    /** The conversation's rows in the last frame, where they were drawn and
     * how far down they were (fractional while they glide), for selecting. */
    private shownRows: Row[] = [];
    private shownArea: Box | undefined;
    private shownTop = 0;
    private shownX = 0;
    private shownCw = 1;
    private shownLh = 1;
    private readonly scrollGlide = new Glide(SCROLL_GLIDE);
    private glideFor: unknown;
    /** The text selected with the mouse: where it started and where it is. */
    private selection: { anchor: Spot; head: Spot } | undefined;
    private selecting = false;
    /** Where the prompt's caret was drawn, for the input method's window. */
    caret: Caret | undefined;

    constructor(private readonly opts: PanelOptions) {}

    private discovery = 0;

    cancelDiscovery(): void {
        this.discovery++;
    }

    async discover(show: () => void): Promise<void> {
        const generation = ++this.discovery;
        const cwd = this.opts.cwd();
        const active = this.sessions.find(s => s.cwd === cwd && (s.running || s.prompt));
        if (active) {
            if (!this.input.text && this.session?.cwd !== cwd) this.current = this.sessions.indexOf(active);
            show();
        }
        const attach = (backendId: string, id?: string): AgentSession | undefined => {
            const backend = this.backendById(backendId);
            if (!backend || generation !== this.discovery || this.opts.cwd() !== cwd) return;
            const existing = id ? this.findOpen({ id, backend: backendId }) : undefined;
            if (existing?.started || existing?.booting || existing?.running || existing?.prompt) return;
            // A saved tab may have been selected before discovery finished.
            // Replace its pending history read with the live connection.
            const s = this.createSession(backend);
            if (existing) {
                existing.close();
                this.sessions[this.sessions.indexOf(existing)] = s;
                show();
                return s;
            }
            const blank = this.session;
            if (this.sessions.length === 1 && blank && !blank.id && !blank.running && !blank.started &&
                !blank.booting && !blank.entries.length && !this.input.text && !this.attachments.length && !blank.model) {
                blank.close();
                this.sessions.pop();
            }
            this.sessions.push(s);
            if (this.sessions.length === 1 || (this.session?.cwd !== cwd && !this.input.text)) this.current = this.sessions.length - 1;
            show();
            return s;
        };
        // Prefer the process that owns the query, including any waiting prompt.
        try {
            await this.opts.links?.discover(cwd, attach);
        } catch {
            // A failed lookup in another Wim must still allow local discovery.
        }
        if (generation !== this.discovery) return;
        await Promise.allSettled(this.opts.backends.map(async backend => {
            for (const info of await backend.runningSessions?.(cwd) ?? []) {
                const session = attach(backend.id, info.id);
                void session?.attach(info).catch((error: unknown) => {
                    process.stderr.write(`wim: could not attach to a running ${backend.label} session: ${String(error)}\n`);
                });
            }
        }));
    }

    /** A turn or prompt still needs its original process. */
    get active(): boolean {
        return this.sessions.some((s) => !s.remote && !s.observing && (s.running || s.prompt !== undefined));
    }

    /** Drop the old window's callbacks while the agents keep working. */
    detachWindow(): void {
        this.cancelDiscovery();
        this.selectActiveTab();
        this.closeWarned = false;
        this.pendingG = false;
        this.setWindow({ refresh: () => {}, onFiles: () => {} });
    }

    setWindow(callbacks: Pick<PanelOptions, 'refresh' | 'onFiles' | 'openUrl' | 'smoothScroll'>): void {
        this.opts.refresh = callbacks.refresh;
        this.opts.onFiles = callbacks.onFiles;
        this.opts.openUrl = callbacks.openUrl;
        this.opts.smoothScroll = callbacks.smoothScroll;
    }

    reopenWindow(): void {
        this.selectActiveTab();
        this.open();
    }

    private selectActiveTab(): void {
        if (this.session?.running || this.session?.prompt) return;
        const active = this.sessions.findIndex((s) => s.running || s.prompt !== undefined);
        if (active !== -1) this.current = active;
    }

    get session(): AgentSession | undefined {
        return this.sessions[this.current];
    }

    /** Some session is waiting for the user to answer a prompt. */
    get needsAttention(): boolean {
        return this.sessions.some((s) => s.prompt !== undefined);
    }

    /** The panel is being shown: have a session to type into. */
    open(): void {
        if (!this.available) return;
        if (this.sessions.length === 0) this.newSession();
        // Re-opening the panel re-connects to the session in it: a session
        // still active in the background shows its current state and updates.
        const s = this.session;
        if (s) this.reconnect(s);
        this.focus = 'Input';
    }

    /** Some agent backend is configured. */
    get available(): boolean {
        return this.opts.backends.length > 0;
    }

    private backendById(id: string | undefined): AgentBackend | undefined {
        return id === undefined ? undefined : this.opts.backends.find((b) => b.id === id);
    }

    newSession(resume?: { id: string; title: string; backend?: string; modified?: number }): AgentSession {
        // Opening a session that is already open re-connects to it (a session
        // still active in the background keeps its process and updates) rather
        // than opening a second, disconnected copy of the same conversation.
        if (resume?.id !== undefined) {
            const open = this.findOpen(resume);
            if (open) {
                this.current = this.sessions.indexOf(open);
                this.reconnect(open);
                return open;
            }
        }
        const presetName = resume === undefined ? this.opts.defaultPreset : undefined;
        const preset = presetName === undefined ? undefined : this.opts.presets[presetName];
        const backend = this.backendById(resume?.backend) ?? this.backendForModel(preset?.model) ?? this.opts.backends[0];
        if (!backend) throw new Error('No agent backend is enabled');
        const s = this.createSession(backend, resume);
        this.sessions.push(s);
        this.current = this.sessions.length - 1;
        void s.refreshBalance();
        // A preset names a model, whichever agent offers it.
        if (presetName !== undefined && preset !== undefined) {
            this.usePreset(s, presetName, true);
            // Ask now, so the answer is usually here before the first message.
            if (this.opts.backends.length > 1 && preset.model !== undefined) void this.knownModels().catch(() => {});
        }
        return s;
    }

    /** The backend whose models include `model`, once their lists are known
     * (the preferred backend, usually the session's, wins a tie). If no list
     * names it, the one whose list couldn't be read is the best guess. */
    private backendForModel(model: string | undefined, preferred = this.opts.backends[0]?.id): AgentBackend | undefined {
        if (model === undefined) return undefined;
        return this.backendById(this.resolveModel(model, preferred)?.backend) ?? this.backendWithUnreadModels();
    }

    /** The agent whose models couldn't be listed, when only one couldn't: a
     * model none of the others offer most likely belongs to it. */
    private backendWithUnreadModels(): AgentBackend | undefined {
        if (this.modelErrors.size !== 1) return undefined;
        return this.backendById(this.modelErrors.keys().next().value);
    }

    /** The agent whose models are still unknown (it couldn't list them, or
     * hasn't answered yet), when only one is: a model no readable list names
     * most likely belongs to it. An agent still being asked comes before one
     * that failed to answer, since it may yet offer the model. */
    private backendWithUnknownModels(): AgentBackend | undefined {
        if (this.askingModels.size === 1) return this.backendById(this.askingModels.values().next().value);
        if (this.askingModels.size === 0 && this.modelErrors.size === 1) return this.backendById(this.modelErrors.keys().next().value);
        return undefined;
    }

    /** Whether a backend has answered with its models (or failed to), while
     * others may still be asked. */
    private someModelsAnswered(): boolean {
        return this.askingModels.size < this.opts.backends.length;
    }

    /** Whether `backend`'s model list, which was readable, includes `model`. */
    private backendOffers(backend: AgentBackend, model: string): boolean {
        return this.models?.some((m) => m.backend === backend.id && (m.value === model || m.resolvedModel === model || m.value.endsWith(`/${model}`))) ?? false;
    }

    private createSession(backend: AgentBackend, resume?: { id: string; title: string; modified?: number }): AgentSession {
        return new AgentSession({
            backend,
            cwd: this.opts.cwd(),
            currentCwd: this.opts.cwd,
            resume,
            onChange: () => this.changed(),
            onFiles: (paths) => this.opts.onFiles(paths),
        });
    }

    /** `/clear`: close the session and start a new one in its tab, with the
     * same backend, model, permission mode and effort. */
    private clearSession(s: AgentSession): void {
        const fresh = this.createSession(s.backend);
        fresh.model = s.model;
        fresh.activeModel = s.activeModel;
        fresh.mode = s.mode;
        fresh.effort = s.effort;
        fresh.preset = s.preset;
        // The plan's limits and the account's balance are the same for every session.
        fresh.usage = s.usage;
        fresh.balance = s.balance;
        s.close();
        this.sessions[this.sessions.indexOf(s)] = fresh;
        this.message = s.id === undefined ? 'Cleared' : `Cleared "${cut(s.title, 30)}" (s to resume it)`;
    }

    /** `/login`: sign in again through the session's agent, for when its
     * saved session has expired and can't be refreshed. The link is opened
     * and copied, then the panel waits for the sign-in to finish. */
    private async signIn(s: AgentSession): Promise<void> {
        if (this.signingIn) {
            s.notice('Already waiting for a sign-in to finish');
            return;
        }
        this.signingIn = true;
        this.message = 'Preparing sign-in…';
        this.changed();
        try {
            // A preset may still be choosing its agent by model: /login goes
            // to the agent that will run the session, not the first one.
            await s.whenReady();
            if (!this.sessions.includes(s)) return;
            const backend = s.backend;
            if (!backend.signIn) {
                s.notice(`${backend.label} doesn't offer a sign-in from here`);
                this.message = undefined;
                return;
            }
            this.message = `Signing in to ${backend.label}…`;
            this.changed();
            const flow = await backend.signIn(this.opts.cwd());
            const what = flow.instructions === '' ? 'Sign in to continue' : flow.instructions;
            s.notice(`${backend.label}: ${what}`);
            s.notice(flow.url);
            this.opts.clipboard.setText(flow.url);
            this.opts.openUrl?.(flow.url);
            this.message = 'Waiting for sign-in; the link is copied';
            const done = await flow.done;
            // The session may have been closed while the sign-in was waiting.
            if (!this.sessions.includes(s)) return;
            if (done) {
                // New credentials make the model list and balance stale.
                this.models = undefined;
                this.modelsIncomplete = false;
                this.modelErrors.clear();
                this.loadingModels = undefined;
                s.notice(`Signed in to ${backend.label}`);
                void s.refreshUsage();
                void s.refreshBalance();
                if (s.preset) this.usePreset(s, s.preset, true);
                this.message = `Signed in to ${backend.label}`;
            } else {
                s.notice(`Sign-in to ${backend.label} didn't finish; /login tries again`, true);
                this.message = "Sign-in didn't finish";
            }
        } catch (e) {
            s.notice(`Can't sign in to ${s.backend.label}: ${(e as Error).message}`, true);
            this.message = 'Sign-in failed';
        } finally {
            this.signingIn = false;
            this.changed();
        }
    }

    /** Switch a session to a preset's model and effort, choosing the agent
     * that offers the model (starting a new conversation if it changes).
     * `defer` waits for the model lists until the session starts, so opening
     * the panel doesn't ask the agents anything. */
    usePreset(s: AgentSession, name: PresetName, defer = false): void {
        const preset = this.opts.presets[name];
        // Check even a lone Codex backend so Claude presets fall back to its default model.
        if (this.opts.backends.length < 2 && s.backend.id !== 'codex') {
            s.applyPreset(name, preset, this.presetLabel(preset));
            return;
        }
        const run = (this.presetRuns.get(s) ?? 0) + 1;
        this.presetRuns.set(s, run);
        /** The lookup was given up on, so its late answer mustn't undo the
         * choice the first message started with. */
        let stopped = false;
        const apply = (choice: ModelChoice | undefined, late = false): void => {
            if (stopped) return;
            // A late model lookup must not pull the agent out from under a
            // process that has already begun starting with the message.
            if (late && s.booting) return;
            if (this.presetRuns.get(s) !== run || !this.sessions.includes(s)) return;
            // A model (or another preset) picked while the lists loaded wins.
            if (late && s.preset !== name) return;
            if (!choice) {
                // A model that no readable list names most likely belongs to
                // the agent whose list couldn't be read (or hasn't answered).
                // Running it on the agent that did answer would authenticate
                // as the wrong one (and a preset should not change the agent
                // by accident).
                const unread = this.backendWithUnknownModels();
                if (unread && unread.id !== s.backend.id) {
                    s.switchBackend(unread);
                    s.applyPreset(name, preset, this.presetLabel(preset));
                    return;
                }
                // Don't give a model to an agent whose own list doesn't
                // include it: it can only report a confusing error.
                if (preset.model !== undefined && this.models !== undefined && !this.modelErrors.has(s.backend.id) && !this.backendOffers(s.backend, preset.model)) {
                    s.applyPreset(name, { effort: preset.effort }, 'default model');
                    s.notice(`No agent offers ${preset.model}; using ${s.backend.label}'s default model`, true);
                    return;
                }
                s.applyPreset(name, preset, this.presetLabel(preset));
                return;
            }
            const backend = this.backendById(choice.backend);
            if (backend && backend.id !== s.backend.id) s.switchBackend(backend);
            s.applyPreset(name, { model: choice.value === 'default' ? undefined : choice.value, effort: preset.effort }, choice.displayName);
        };
        // The model lists say which agent runs the model.
        const known = this.resolveModel(preset.model, s.backend.id);
        if (preset.model === undefined || known || this.models !== undefined) {
            apply(known);
            return;
        }
        // Until they arrive, show the configured preset; the model's own
        // provider is chosen before the session starts.
        s.model = preset.model;
        s.effort = preset.effort;
        s.preset = name;
        const work = (): Promise<void> =>
            this.knownModels().then(
                () => apply(this.resolveModel(preset.model!, s.backend.id), true),
                () => apply(undefined, true),
            );
        if (defer && !s.started) {
            // The first message waits for the lists, but not forever: an
            // agent that can't answer them (signed out, a service that isn't
            // running) mustn't keep the message from being sent at all. Once
            // one agent has answered, the others can't hold it up either.
            s.waitFor(
                () =>
                    new Promise<void>((resolve) => {
                        let finished = false;
                        let quick: NodeJS.Immediate | undefined;
                        let poll: NodeJS.Timeout | undefined;
                        let deadline: NodeJS.Timeout | undefined;
                        const finish = (early: boolean): void => {
                            if (finished) return;
                            finished = true;
                            if (quick) clearImmediate(quick);
                            if (poll) clearInterval(poll);
                            if (deadline) clearTimeout(deadline);
                            if (early) {
                                // Use the lists that have answered, if one of
                                // them names the model; otherwise the one
                                // agent still unknown is the best guess.
                                apply(this.resolveModel(preset.model!, s.backend.id, this.partialModels), true);
                                stopped = true;
                            }
                            resolve();
                        };
                        quick = setImmediate(() => {
                            if (finished) return;
                            if (!this.someModelsAnswered()) {
                                poll = setInterval(() => {
                                    if (this.someModelsAnswered()) finish(true);
                                }, MODEL_POLL);
                                deadline = setTimeout(() => finish(true), MODEL_WAIT);
                                return;
                            }
                            finish(true);
                        });
                        void work().then(() => finish(false));
                    }),
            );
        } else {
            void work();
        }
    }

    private presetLabel(p: Preset): string {
        return p.model === undefined ? 'default model' : this.modelName(p.model);
    }

    /** When the session's prompt cache runs out, if it has one. */
    private cacheExpiry(s: AgentSession): number | undefined {
        return s.backend.id === 'codex' || s.lastReply === undefined ? undefined : s.lastReply + this.opts.cacheMinutes * 60000;
    }

    private changed(): void {
        // Redraw the cache countdown while some session's cache is warm.
        const now = Date.now();
        const warm = this.sessions.some((s) => (this.cacheExpiry(s) ?? 0) > now);
        if (warm && !this.cacheTimer) {
            this.cacheTimer = setInterval(() => {
                this.opts.refresh();
                if (!this.sessions.some((s) => (this.cacheExpiry(s) ?? 0) > Date.now())) this.stopCacheTimer();
            }, CACHE_TICK);
            this.cacheTimer.unref();
        }
        if (this.opts.links) {
            for (const session of this.sessions) this.opts.links.publish(session);
        }
        const busy = this.sessions.some((s) => s.running);
        if (busy && !this.spinner) {
            this.spinner = setInterval(() => this.opts.refresh(), SPIN);
            this.spinner.unref();
        } else if (!busy && this.spinner) {
            clearInterval(this.spinner);
            this.spinner = undefined;
        }
        this.opts.refresh();
    }

    private view(s: AgentSession): { scroll: number; follow: boolean } {
        let v = this.views.get(s);
        if (!v) {
            v = { scroll: 0, follow: true };
            this.views.set(s, v);
        }
        return v;
    }

    /** Start the prompt's selection afresh when another prompt (or question)
     * comes up, and bring it into view. */
    private syncPrompt(): void {
        const s = this.session;
        const p = s?.prompt;
        const key: [Prompt, number] | undefined = p && [p, p.t === 'Question' ? p.current : 0];
        if (key?.[0] === this.promptFor?.[0] && key?.[1] === this.promptFor?.[1]) return;
        this.promptFor = key;
        const v = this.promptView;
        v.checked = new Set();
        v.typing = false;
        this.answer.clear();
        v.selected = p?.t === 'Permission' && p.defaultToNo ? Math.max(p.choices.findIndex((c) => !c.allow), 0) : 0;
        if (s && p) this.view(s).follow = true;
    }

    // ----- Keys ----------------------------------------------------------------------

    key(key: KeyInput): PanelAction {
        const s = this.session ?? this.newSession();
        this.syncPrompt();
        this.message = undefined;
        if (!(key.key === 'y' && !key.ctrl)) this.selection = undefined;
        const g = this.pendingG;
        this.pendingG = false;
        if (key.key !== 'x' || key.ctrl) this.closeWarned = false;
        // Ctrl+x interrupts Claude from either mode (Ctrl+c is Esc, as in
        // the editor).
        if (key.ctrl && key.key === 'x') {
            if (s.running) s.interrupt();
            else this.message = "The agent isn't working on anything";
            return NONE;
        }
        if (key.ctrl && key.key === 'c' && s.prompt?.t === 'Question') {
            s.dismiss();
            return NONE;
        }
        // Ctrl+h goes to the editor from either mode, the prompt too (the
        // panel is the rightmost window, so Ctrl+l stays).
        if (key.ctrl && key.key === 'h') return { t: 'FocusEditor' };
        if (key.ctrl && key.key === 'l') return NONE;
        // Ctrl+e hides the panel again, as it shows it.
        if (key.ctrl && key.key === 'e') return { t: 'Hide' };
        if (s.prompt) {
            const action = this.promptKey(s, s.prompt, key);
            if (action) return action;
        } else if (this.focus === 'Input') {
            return this.inputKey(s, key);
        }
        return this.normalKey(s, key, g);
    }

    /** Cmd+V. */
    paste(text: string): void {
        if (this.session?.prompt) {
            if (this.promptView.typing) this.answer.insert(text);
            return;
        }
        this.focus = 'Input';
        this.input.insert(text);
    }

    /** An image dropped on the panel: its bytes in base64, or why the window
     * couldn't read it. */
    drop(name: string, data: string | undefined, error?: string): void {
        const a = data !== undefined ? imageAttachment(name, Buffer.from(data, 'base64')) : (error ?? `Can't read ${name}`);
        if (this.session?.prompt) {
            this.message = typeof a === 'string' ? a : 'Answer the prompt first, then drop the image again';
            return;
        }
        this.focus = 'Input';
        this.attach(a);
    }

    private attach(a: Attachment | string): void {
        if (typeof a === 'string') {
            this.message = a;
            return;
        }
        this.attachments.push(a);
        this.message = `Attached ${a.name} (${formatBytes(a.bytes)})`;
    }

    private inputKey(s: AgentSession, key: KeyInput): PanelAction {
        if (key.key === 'Esc') {
            this.focus = 'Transcript';
        } else if (key.key === 'Tab' || key.key === 'BackTab') {
            // Sessions switch from the prompt too, so Tab isn't typed into it.
            this.cycle(key.key === 'Tab' ? 1 : -1);
        } else if (key.key === 'Backspace' && !key.alt && this.input.text === '' && this.attachments.length > 0) {
            const a = this.attachments.pop();
            this.message = `Removed ${a?.name}`;
        } else if (this.input.key(key) === 'Send') {
            if (s.observing) {
                this.message = 'Following a turn in another app. Send when it finishes.';
                return NONE;
            }
            const text = this.input.text;
            const images = this.attachments.splice(0);
            if (text.trim() === '' && images.length === 0) return NONE;
            if (images.length === 0 && /^\/clear\s*$/.test(text.trim())) this.clearSession(s);
            else if (images.length === 0 && /^\/(?:login|reconnect)\s*$/i.test(text.trim())) this.signIn(s);
            else s.send(text, images);
            if (text.trim() !== '') this.input.remember(text);
            this.input.clear();
            this.view(s).follow = true;
            this.showHelp = false;
        }
        return NONE;
    }

    /** Keys for a prompt: the arrows (or `j`/`k`) and Enter, or a choice's
     * number. Returns undefined for keys it leaves to Normal mode
     * (scrolling, switching sessions). */
    private promptKey(s: AgentSession, p: Prompt, key: KeyInput): PanelAction | undefined {
        const v = this.promptView;
        if (v.typing) {
            if (key.key === 'Esc') v.typing = false;
            else if (this.answer.key(key) === 'Send') this.submitAnswer(s, p);
            return NONE;
        }
        const count = p.t === 'Permission' ? p.choices.length : p.questions[p.current].options.length + 1;
        const multi = p.t === 'Question' && p.questions[p.current].multiSelect;
        const c = charOf(key);
        const ctrl = key.ctrl ? key.key : undefined;
        if (key.key === 'Esc') {
            if (p.t === 'Permission') s.dismiss();
        } else if (c === 'j' || key.key === 'Down' || ctrl === 'n') {
            v.selected = (v.selected + 1) % count;
        } else if (c === 'k' || key.key === 'Up' || ctrl === 'p') {
            v.selected = (v.selected - 1 + count) % count;
        } else if (key.key === 'Enter') {
            this.pick(s, p, v.selected);
        } else if (c === ' ' && multi) {
            this.toggleChecked(v.selected, count);
        } else if (c !== undefined && /^[1-9]$/.test(c) && Number(c) <= count) {
            const i = Number(c) - 1;
            v.selected = i;
            // A prompt that must not be approved by one stray key only moves
            // to its approving choices.
            if (multi) this.toggleChecked(i, count);
            else if (!(p.t === 'Permission' && p.defaultToNo && p.choices[i].allow)) this.pick(s, p, i);
        } else {
            return undefined;
        }
        return NONE;
    }

    private toggleChecked(i: number, count: number): void {
        const checked = this.promptView.checked;
        // The last choice is typing an answer, which isn't ticked.
        if (i === count - 1) return;
        if (checked.has(i)) checked.delete(i);
        else checked.add(i);
    }

    /** Choose choice `i` of the prompt. */
    private pick(s: AgentSession, p: Prompt, i: number): void {
        const v = this.promptView;
        if (p.t === 'Permission') {
            const choice = p.choices[i];
            if (!choice) return;
            if (choice.feedback) {
                v.typing = true;
                this.answer.clear();
            } else {
                s.choose(choice);
            }
            return;
        }
        const q = p.questions[p.current];
        if (i === q.options.length) {
            v.typing = true;
            this.answer.clear();
            return;
        }
        const picked = q.multiSelect ? [...v.checked].sort((a, b) => a - b) : [];
        s.answer((picked.length > 0 ? picked : [i]).map((j) => q.options[j].label).join(', '));
    }

    private submitAnswer(s: AgentSession, p: Prompt): void {
        const text = this.answer.text;
        if (p.t === 'Permission') {
            const choice = p.choices.find((c) => c.feedback);
            if (choice) s.choose(choice, text);
        } else if (text.trim() !== '') {
            s.answer(text.trim());
        }
    }

    private normalKey(s: AgentSession, key: KeyInput, g: boolean): PanelAction {
        const c = charOf(key);
        const ctrl = key.ctrl ? key.key : undefined;
        const half = Math.max(Math.floor(this.transcriptRows / 2), 1);
        const page = Math.max(this.transcriptRows - 2, 1);
        if (g) {
            if (c === 'g') this.scrollTo(s, 0);
            else if (c === 't') this.cycle(1);
            else if (c === 'T') this.cycle(-1);
            return NONE;
        }
        if (ctrl !== undefined) {
            switch (ctrl) {
                case 'e':
                    this.scrollBy(1);
                    break;
                case 'y':
                    this.scrollBy(-1);
                    break;
                case 'd':
                    this.scrollBy(half);
                    break;
                case 'u':
                    this.scrollBy(-half);
                    break;
                case 'f':
                    this.scrollBy(page);
                    break;
                case 'b':
                    this.scrollBy(-page);
                    break;
                case 'h':
                    return { t: 'FocusEditor' };
                case 'n':
                    return { t: 'ToggleTree' };
            }
            return NONE;
        }
        switch (key.key) {
            case 'Esc':
                return { t: 'FocusEditor' };
            case 'Enter':
                if (!s.prompt) this.focus = 'Input';
                return NONE;
            case 'Down':
                this.scrollBy(1);
                return NONE;
            case 'Up':
                this.scrollBy(-1);
                return NONE;
            case 'PageDown':
                this.scrollBy(page);
                return NONE;
            case 'PageUp':
                this.scrollBy(-page);
                return NONE;
            case 'Tab':
                this.cycle(1);
                return NONE;
            case 'BackTab':
                this.cycle(-1);
                return NONE;
        }
        if (c !== undefined && /^[1-9]$/.test(c)) {
            if (Number(c) <= this.sessions.length) this.openSessionAt(Number(c) - 1);
            return NONE;
        }
        switch (c) {
            case 'i':
            case 'a':
            case 'I':
            case 'A':
            case 'o':
                if (!s.prompt) this.focus = 'Input';
                break;
            case '/':
                // Starts a slash command, as in the prompt's own typing.
                if (!s.prompt) {
                    this.focus = 'Input';
                    this.input.insert('/');
                }
                break;
            case 'S':
                // As in Vim: start the prompt afresh.
                if (!s.prompt) {
                    this.input.clear();
                    this.focus = 'Input';
                }
                break;
            case 'j':
                this.scrollBy(1);
                break;
            case 'k':
                this.scrollBy(-1);
                break;
            case 'g':
                this.pendingG = true;
                break;
            case 'G':
                this.scrollTo(s, Infinity);
                break;
            case ']':
                this.cycle(1);
                break;
            case '[':
                this.cycle(-1);
                break;
            case 'n':
                this.newSession();
                this.focus = 'Input';
                break;
            case 's':
                return this.sessionPicker();
            case 'f':
                if (s.prompt) break;
                return this.imagePicker();
            case 'x':
                this.closeSession(s);
                break;
            case 'm':
                return this.modelPicker(s);
            case 'p':
                return this.modePicker(s);
            case 'e':
                return this.effortPicker(s);
            case 'L':
                this.usePreset(s, 'low');
                break;
            case 'M':
                this.usePreset(s, 'medium');
                break;
            case 'H':
                this.usePreset(s, 'high');
                break;
            case 'P':
                return this.presetPicker(s);
            case 'c':
                this.showContext = !this.showContext;
                break;
            case 'u':
                this.toggleUsage(s);
                break;
            case 'b':
                this.cycleSpend();
                break;
            case '?':
                this.showHelp = !this.showHelp;
                break;
            case 'y':
                this.yankReply(s);
                break;
            case 'q':
                if (this.showHelp) {
                    this.showHelp = false;
                    return NONE;
                }
                return { t: 'Hide' };
            case ':':
                return { t: 'Cmdline' };
        }
        return NONE;
    }

    private cycle(delta: number): void {
        const n = this.sessions.length;
        if (n > 0) this.openSessionAt((((this.current + delta) % n) + n) % n);
    }

    /** Switch to the session at `index`, re-connecting to it if it is still
     * active in the background. */
    private openSessionAt(index: number): void {
        if (index < 0 || index >= this.sessions.length) return;
        this.current = index;
        this.reconnect(this.sessions[index]);
    }

    private scrollBy(rows: number): void {
        const s = this.session;
        if (!s) return;
        const v = this.view(s);
        const max = Math.max(this.transcriptTotal - this.transcriptRows, 0);
        if (v.follow) v.scroll = max;
        v.scroll = Math.min(Math.max(v.scroll + rows, 0), max);
        v.follow = v.scroll >= max;
    }

    private scrollTo(s: AgentSession, row: number): void {
        const v = this.view(s);
        v.follow = row === Infinity;
        v.scroll = row === Infinity ? Math.max(this.transcriptTotal - this.transcriptRows, 0) : row;
    }

    /** The mouse wheel over the panel. */
    wheel(rows: number): void {
        this.scrollBy(rows);
    }

    /** `x`: stop and close a session; a working one only on a second `x`. */
    private closeSession(s: AgentSession): void {
        if (s.running && !s.remote && !s.observing && !this.closeWarned) {
            this.closeWarned = true;
            this.message = 'The agent is working: x again stops it and closes the session';
            return;
        }
        this.closeWarned = false;
        s.close();
        this.sessions.splice(this.sessions.indexOf(s), 1);
        if (this.sessions.length === 0) this.newSession();
        this.current = Math.min(this.current, this.sessions.length - 1);
        this.message = `Closed "${cut(s.title, 30)}" (s to resume it)`;
    }

    /** The selected text of the conversation, if any. */
    selectedText(): string | undefined {
        const sel = this.selection;
        if (!sel) return undefined;
        const [a, b] = this.ordered(sel);
        const lines: string[] = [];
        for (let r = a.row; r <= b.row && r < this.shownRows.length; r++) {
            const chars = Array.from(rowText(this.shownRows[r]));
            const from = r === a.row ? indexAtCol(chars, a.col) : 0;
            const to = r === b.row ? indexAtCol(chars, b.col) : chars.length;
            lines.push(chars.slice(from, to).join('').trimEnd());
        }
        const text = lines.join('\n');
        return text.trim() === '' ? undefined : text;
    }

    /** The text being edited: the answer to a prompt, or the message. */
    private activeInput(): TextInput {
        return this.session?.prompt && this.promptView.typing ? this.answer : this.input;
    }

    /** Cmd+A: select all of the prompt's text, when it has focus. */
    selectAll(): void {
        const s = this.session;
        const answering = s?.prompt !== undefined && this.promptView.typing;
        if (!answering && (this.focus !== 'Input' || s?.prompt)) return;
        this.selection = undefined;
        this.activeInput().selectAll();
    }

    /** Cmd+C: copy the selection, the prompt's if it has one. Returns whether
     * there was one. */
    copySelection(): boolean {
        const typed = this.focus === 'Input' ? this.activeInput().selected : undefined;
        const text = typed ?? this.selectedText();
        if (text === undefined) return false;
        this.opts.clipboard.setText(text);
        this.message = 'Copied the selection';
        return true;
    }

    private ordered(sel: { anchor: Spot; head: Spot }): [Spot, Spot] {
        const { anchor: a, head: b } = sel;
        return a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a];
    }

    /** The place in the conversation under a point, kept inside it. */
    private spotAt(x: number, y: number): Spot | undefined {
        const area = this.shownArea;
        if (!area || this.shownRows.length === 0) return undefined;
        const row = Math.floor((y - area.top) / this.shownLh + this.shownTop);
        const clamped = Math.min(Math.max(row, 0), this.shownRows.length - 1);
        const width = textWidth(rowText(this.shownRows[clamped]));
        const col = Math.round((x - this.shownX) / this.shownCw);
        return { row: clamped, col: Math.min(Math.max(col, 0), width) };
    }

    /** The mouse went down at a point of the conversation. */
    private beginSelect(x: number, y: number): void {
        const at = this.spotAt(x, y);
        this.selection = at && { anchor: at, head: at };
        this.selecting = at !== undefined;
    }

    /** The mouse moved with its button down: extend the selection, scrolling
     * when it is past the conversation's edge. */
    dragTo(x: number, y: number): void {
        const sel = this.selection;
        const area = this.shownArea;
        if (!this.selecting || !sel || !area) return;
        if (y < area.top) this.scrollBy(-1);
        else if (y >= area.bottom) this.scrollBy(1);
        const at = this.spotAt(x, y);
        if (at) sel.head = at;
    }

    /** The mouse went up: a plain click selects nothing. */
    endSelect(): void {
        const sel = this.selection;
        if (sel && sel.anchor.row === sel.head.row && sel.anchor.col === sel.head.col) this.selection = undefined;
        this.selecting = false;
    }

    /** Whether the conversation is still gliding to where it scrolled. */
    get moving(): boolean {
        const s = this.session;
        if (!s) return false;
        const v = this.view(s);
        const target = v.follow ? Math.max(this.transcriptTotal - this.transcriptRows, 0) : v.scroll;
        return this.scrollGlide.moving || (this.opts.smoothScroll?.() === true && this.shownTop !== target);
    }

    private yankReply(s: AgentSession): void {
        const selected = this.selectedText();
        if (selected !== undefined) {
            this.opts.clipboard.setText(selected);
            this.message = 'Copied the selection';
            return;
        }
        const reply = [...s.entries].reverse().find((e) => e.t === 'Text');
        if (reply?.t !== 'Text') {
            this.message = 'No reply to copy yet';
            return;
        }
        this.opts.clipboard.setText(reply.text);
        this.message = 'Copied the last reply';
    }

    // ----- Pickers -------------------------------------------------------------------

    /** `f`: an image file under the working directory to attach. */
    private imagePicker(): PanelAction {
        const root = this.opts.cwd();
        const items: PickerItem<string>[] = [];
        const picker = new Picker<string>(
            'Attach an Image',
            (file) => {
                this.attach(readAttachment(path.join(root, file)));
                this.focus = 'Input';
            },
            { preview: true, message: 'No images', onClose: () => search.cancel() },
        );
        picker.busy = true;
        const search = findFiles(
            root,
            (files) => {
                for (const file of files) {
                    if (IMAGE_FILE.test(file)) items.push({ label: file, truncateStart: true, preview: { file: path.join(root, file) }, value: file });
                }
                picker.setItems(items, 'No images', true);
                this.opts.refresh();
            },
            (error) => {
                picker.busy = false;
                picker.setItems(items, error ?? 'No images', true);
                this.opts.refresh();
            },
        );
        return { t: 'Picker', picker: picker as unknown as Picker<never> };
    }

    private sessionPicker(): PanelAction {
        const items: PickerItem<SessionChoice>[] = [{ label: '+ New session', value: { t: 'New' } }];
        // When each session was last active, so open and saved ones sort
        // together.
        const active = new Map<SessionChoice, number>();
        this.sessions.forEach((s, index) => {
            const backend = this.opts.backends.length > 1 ? ` · ${s.backend.label}` : '';
            const value: SessionChoice = { t: 'Open', index };
            items.push({ label: s.title, detail: `${s.running ? 'open · working' : 'open'}${backend}`, value });
            active.set(value, s.lastActive);
        });
        const picker = new Picker<SessionChoice>(
            'Agent Sessions',
            (choice) => {
                if (choice.t === 'New') this.newSession();
                else if (choice.t === 'Open') {
                    this.current = choice.index;
                    const open = this.sessions[choice.index];
                    if (open) this.reconnect(open);
                } else this.resume(choice.id, choice.title, choice.backend, choice.modified);
                this.focus = 'Input';
            },
            { items, message: 'No sessions' },
        );
        picker.busy = true;
        const open = new Set(this.sessions.map((s) => `${s.backend.id}:${s.id}`));
        Promise.allSettled(
            this.opts.backends.map(async (backend) => {
                const past = await backend.listSessions(this.opts.cwd());
                return past.map((p) => ({ ...p, backend: backend.id }));
            }),
        ).then(
            (results) => {
                const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
                for (const result of results) {
                    if (result.status !== 'fulfilled') continue;
                    for (const past of result.value) {
                        if (open.has(`${past.backend}:${past.id}`)) continue;
                        const who = this.opts.backends.length > 1 ? ` · ${this.backendById(past.backend)?.label ?? past.backend}` : '';
                        const detail = `${ago(past.modified)}${past.branch ? ` · ${past.branch}` : ''}${who}`;
                        const value: SessionChoice = { t: 'Resume', id: past.id, title: past.title, backend: past.backend!, modified: past.modified };
                        items.push({ label: past.title, detail, value });
                        active.set(value, past.modified);
                    }
                }
                // Most recently active first, whichever agent saved it.
                const sorted = items.filter((item) => item.value.t === 'New').concat(
                    items.filter((item) => item.value.t !== 'New').sort((a, b) => (active.get(b.value) ?? 0) - (active.get(a.value) ?? 0)),
                );
                picker.busy = false;
                const error = failed.length === results.length ? `Can't list sessions: ${(failed[0] as PromiseRejectedResult).reason?.message ?? failed[0]}` : undefined;
                picker.setItems(sorted, error ?? 'No sessions');
                this.opts.refresh();
            },
        );
        return { t: 'Picker', picker: picker as unknown as Picker<never> };
    }

    /** Continue a saved session (or switch to it, if it is open). */
    resume(id: string, title: string, backend?: string, modified?: number): void {
        const open = this.findOpen({ id, backend });
        if (open) {
            this.current = this.sessions.indexOf(open);
            this.reconnect(open);
        } else this.newSession({ id, title, backend, modified });
    }

    /** Re-connect to an already-open session that is still active: keep its
     * process and conversation, and show its current state so updates stream
     * in; nothing is restarted or re-read. */
    private reconnect(s: AgentSession): void {
        s.reconnect();
        this.changed();
    }

    /** Find an already-open session for the same saved conversation on the
     * same backend, which should be re-connected to rather than opened again. */
    private findOpen(resume: { id: string; backend?: string }): AgentSession | undefined {
        return this.sessions.find((s) => s.id === resume.id && (resume.backend === undefined || s.backend.id === resume.backend));
    }

    /** A model's name, in `backend` or (left out) any of them. */
    private modelName(id: string, backend?: string): string {
        return (
            this.models?.find((m) => (backend === undefined || m.backend === backend) && (m.value === id || m.resolvedModel === id))?.displayName ??
            prettyModel(id)
        );
    }

    private modelLabel(s: AgentSession): string {
        const id = s.model ?? s.activeModel;
        if (id !== undefined) return `${this.modelName(id, s.backend.id)} (${s.backend.label})`;
        return 'Default model';
    }

    private toggleUsage(s: AgentSession): void {
        this.showUsage = !this.showUsage;
        if (this.showUsage) {
            void s.refreshUsage();
            void s.refreshBalance();
        }
    }

    /** Cycle the balance-spend graph: week -> month -> year -> off. */
    private cycleSpend(): void {
        const order: (SpendRange | undefined)[] = ['week', 'month', 'year', undefined];
        const i = order.indexOf(this.showSpend);
        this.showSpend = order[(i + 1) % order.length];
        if (this.showSpend) {
            const labels: Record<SpendRange, string> = { week: 'past week', month: 'past month', year: 'past year' };
            this.message = `Balance spent: ${labels[this.showSpend]} (b to cycle)`;
            void this.session?.refreshBalance();
        }
    }

    private presetPicker(s: AgentSession): PanelAction {
        const items = PRESET_NAMES.map((name) => {
            const p = this.opts.presets[name];
            const what = [this.presetLabel(p), p.effort ? `${p.effort} effort` : undefined].filter(Boolean).join(', ');
            return { label: name, detail: `${name === s.preset ? '(current) ' : ''}${what}`, value: name };
        });
        return { t: 'Picker', picker: new Picker<PresetName>('Preset', (name) => this.usePreset(s, name), { items }) as unknown as Picker<never> };
    }

    /** The model a configured name means, from the lists already asked for
     * (or `from`, a partial set): the preferred backend's, or else the one
     * that offers it. */
    private resolveModel(model: string | undefined, preferred: string | undefined, from = this.models): ModelChoice | undefined {
        if (model === undefined || from === undefined) return undefined;
        const exact = from.filter((m) => m.value === model);
        const matches = exact.length > 0 ? exact : from.filter((m) => m.resolvedModel === model || m.value.endsWith(`/${model}`));
        return matches.find((m) => m.backend === preferred) ?? matches[0];
    }

    /** Every enabled backend's models, asked only once. A partial answer (an
     * agent that answered with none, often while its service was booting) is
     * not kept: the next ask may find the models. */
    private knownModels(): Promise<ModelChoice[]> {
        if (this.models && this.models.length > 0 && !this.modelsIncomplete) return Promise.resolve(this.models);
        this.loadingModels ??= this.loadModels().finally(() => {
            this.loadingModels = undefined;
        });
        return this.loadingModels.then((models) => {
            if (models.length > 0 && !this.modelsIncomplete) this.models = models;
            return models;
        });
    }

    /** Every enabled backend's models, with the backend that would run each. */
    private async loadModels(): Promise<ModelChoice[]> {
        const dir = this.opts.cwd();
        const errors: string[] = [];
        const failed = new Map<string, string>();
        this.modelsIncomplete = false;
        this.askingModels.clear();
        this.partialModels = [];
        const codexEnabled = this.opts.backends.some((backend) => backend.id === 'codex');
        for (const backend of this.opts.backends) this.askingModels.add(backend.id);
        const lists = await Promise.all(
            this.opts.backends.map(async (backend): Promise<ModelChoice[]> => {
                try {
                    const models = backend.models ? await backend.models(dir) : [];
                    const choices = models.map((m) => ({
                        backend: backend.id,
                        value: m.value,
                        resolvedModel: m.resolvedModel,
                        displayName: m.displayName,
                        description: m.description,
                    })).filter((model) => !codexEnabled || backend.id !== 'opencode' || !isChatGptModel(model));
                    // A backend that answered with models is complete even if
                    // the Codex preference left none of them (all of
                    // OpenCode's models were ChatGPT models).
                    if (models.length === 0) this.modelsIncomplete = true;
                    this.partialModels.push(...choices);
                    return choices;
                } catch (e) {
                    const why = (e as Error).message;
                    errors.push(`${backend.label}: ${why}`);
                    this.modelsIncomplete = true;
                    failed.set(backend.id, why);
                    return [];
                } finally {
                    this.askingModels.delete(backend.id);
                }
            }),
        );
        this.modelErrors.clear();
        for (const [id, why] of failed) this.modelErrors.set(id, why);
        const merged = lists.flat();
        if (merged.length === 0 && errors.length > 0) throw new Error(errors.join('; '));
        return merged;
    }

    private chooseModel(s: AgentSession, choice: ModelChoice): void {
        if (choice.backend !== s.backend.id) {
            const backend = this.backendById(choice.backend);
            if (!backend) return;
            s.switchBackend(backend);
        }
        s.setModel(choice.value === 'default' ? undefined : choice.value, choice.displayName);
    }

    private modelPicker(s: AgentSession): PanelAction {
        const picker = new Picker<ModelChoice>('Model', (choice) => this.chooseModel(s, choice), { message: 'Loading models…' });
        const fill = (models: ModelChoice[]): void => {
            const missing = this.opts.backends.filter(b => this.modelErrors.has(b.id));
            if (missing.length) picker.title = `Model · Unavailable: ${missing.map(b => b.label).join(', ')} (reopen to retry)`;
            // Prefer one exact entry. A backend can list several aliases for
            // the same resolved model, but only one choice is selected.
            const selected = s.model ?? s.activeModel;
            const exact = selected === undefined ? [] : models.filter((m) => m.backend === s.backend.id && m.value === selected);
            const resolved = exact.length || selected === undefined ? [] : models.filter((m) => m.backend === s.backend.id && m.resolvedModel === selected);
            const currentChoice = exact[0] ?? resolved[0];
            const current = (m: ModelChoice): boolean =>
                m === currentChoice || (selected === undefined && m.backend === s.backend.id && m.value === 'default');
            picker.setItems(
                models.map((m) => ({
                    label: this.opts.backends.length > 1 ? `${m.displayName} (${this.backendById(m.backend)?.label ?? m.backend})` : m.displayName,
                    detail: `${current(m) ? '(current) ' : ''}${m.description}`,
                    value: m,
                })),
                'No models',
            );
        };
        if (this.models && this.models.length > 0 && !this.modelsIncomplete) {
            fill(this.models);
        } else {
            picker.busy = true;
            this.knownModels().then(
                (models) => {
                    picker.busy = false;
                    fill(models);
                    this.opts.refresh();
                },
                (e: Error) => {
                    picker.busy = false;
                    picker.setItems([], `Can't list models: ${e.message}`);
                    this.opts.refresh();
                },
            );
        }
        return { t: 'Picker', picker: picker as unknown as Picker<never> };
    }

    private modePicker(s: AgentSession): PanelAction {
        const current = s.mode ?? 'default';
        const items = permissionModes(s.backend.id).map((m) => ({
            label: m.label,
            detail: `${m.mode === current ? '(current) ' : ''}${m.description}`,
            value: m.mode,
        }));
        return { t: 'Picker', picker: new Picker<PermissionMode>('Permission Mode', (mode) => s.setMode(mode), { items }) as unknown as Picker<never> };
    }

    private effortPicker(s: AgentSession): PanelAction {
        const codex = s.backend.id === 'codex';
        const levels = codex ? [undefined, 'low', 'medium', 'high', 'xhigh'] as const : [undefined, ...EFFORTS];
        const items = levels.map((e) => ({
            label: e === 'xhigh' ? 'extra high' : e ?? 'default',
            detail: (e === s.effort || (codex && e === 'xhigh' && s.effort === 'max')) ? '(current)' : e === undefined ? (codex ? "The model's default reasoning effort" : "The model's own") : '',
            value: e,
        }));
        return { t: 'Picker', picker: new Picker(codex ? 'Reasoning Effort' : 'Effort', (e) => s.setEffort(e), { items }) as unknown as Picker<never> };
    }

    // ----- Mouse ---------------------------------------------------------------------

    mouse(x: number, y: number): PanelAction {
        const hit = this.hits.find(([b]) => contains(b, x, y))?.[1];
        const s = this.session;
        this.message = undefined;
        this.selection = undefined;
        this.selecting = false;
        this.input.deselect();
        this.answer.deselect();
        if (!s || !hit) return NONE;
        switch (hit.t) {
            case 'Session':
                this.openSessionAt(hit.index);
                break;
            case 'New':
                this.newSession();
                this.focus = 'Input';
                break;
            case 'Model':
                return this.modelPicker(s);
            case 'Mode':
                return this.modePicker(s);
            case 'Effort':
                return this.effortPicker(s);
            case 'Preset':
                return this.presetPicker(s);
            case 'Context':
                this.showContext = !this.showContext;
                break;
            case 'Usage':
                this.toggleUsage(s);
                break;
            case 'Choice':
                this.syncPrompt();
                if (s.prompt) {
                    this.promptView.selected = hit.index;
                    this.pick(s, s.prompt, hit.index);
                }
                break;
            case 'Input':
                this.focus = 'Input';
                break;
            case 'Detach':
                this.attachments.splice(hit.index, 1);
                this.focus = 'Input';
                break;
            case 'Transcript':
                this.focus = 'Transcript';
                this.beginSelect(x, y);
                break;
        }
        return NONE;
    }

    /** Highlight the option under the pointer while an agent question is
     * open. The hit boxes come from the last painted prompt rows. */
    mouseMove(x: number, y: number): void {
        const s = this.session;
        if (s?.prompt?.t !== 'Question') return;
        const hit = this.hits.find(([box, item]) => item.t === 'Choice' && contains(box, x, y))?.[1];
        if (!hit || hit.t !== 'Choice' || hit.index === this.promptView.selected) return;
        this.promptView.selected = hit.index;
        this.opts.refresh();
    }

    // ----- Painting ------------------------------------------------------------------

    /** The status line's reminder of the panel, which also shows and hides
     * it: whether Claude is working or waiting for an answer. */
    badge(now: number): { text: string; color: string; bg: string } {
        if (this.needsAttention) return { text: ' ✻ Agents need you ', color: theme.BG, bg: theme.MODE_AGENT };
        if (this.sessions.some((s) => s.running)) {
            return { text: ` ${SPINNER[Math.floor(now / SPIN) % SPINNER.length]} Agents `, color: theme.MODE_AGENT, bg: theme.STATUS_BG };
        }
        return { text: ' ✻ Agents ', color: theme.COMMENT, bg: theme.STATUS_BG };
    }

    /** Draw the panel in `r`. `focused`: it has the keyboard. */
    paint(cmds: DrawCmd[], r: Box, cw: number, lh: number, focused: boolean, now: number): void {
        const s = this.session;
        this.syncPrompt();
        this.hits = [];
        const cv = new Canvas(cmds, cw, lh);
        cv.rect(r, theme.BG);
        cv.rect({ left: r.left, top: r.top, right: r.left + 1, bottom: r.bottom }, theme.TILDE);
        cmds.push(['clip', r.left, r.top, r.right - r.left, r.bottom - r.top]);
        const x = r.left + cw;
        const cols = Math.max(Math.floor((r.right - x) / cw) - 1, 4);
        let y = this.paintTabs(cv, r, now);
        if (s) {
            y = this.paintSettings(cv, s, x, y, cols, now);
            if (this.showContext) y = this.paintContext(cv, s.context, x, y, cols);
            if (this.showUsage) y = this.paintUsage(cv, s, x, y, cols, now);
            if (this.showSpend) y = this.paintSpend(cv, s, x, y, cols, now);
            cv.rect({ left: r.left + 1, top: y, right: r.right, bottom: y + 1 }, theme.TILDE);
            const inputTop = this.paintInput(cv, s, r, x, cols, focused);
            this.paintTranscript(cv, s, { left: r.left + 1, top: y + 4, right: r.right, bottom: inputTop - 4 }, x, cols, now);
        }
        cmds.push(['unclip']);
    }

    /** One tab per session along the top, and `+` for a new one. Returns
     * where the next row goes. */
    private paintTabs(cv: Canvas, r: Box, now: number): number {
        const { cw, lh } = cv;
        const bar = { left: r.left + 1, top: r.top, right: r.right, bottom: r.top + lh };
        cv.rect(bar, theme.STATUS_BG);
        const room = Math.floor((bar.right - bar.left) / cw) - 3;
        const n = this.sessions.length;
        const titleCols = Math.min(Math.max(Math.floor(room / Math.max(n, 1)) - 4, 6), TAB_COLS);
        const tabCols = (s: AgentSession): number => Math.min(width(s.title), titleCols) + 4;
        // Leave out tabs on the left until the current one fits.
        let first = 0;
        const total = (from: number): number => this.sessions.slice(from, this.current + 1).reduce((sum, s) => sum + tabCols(s), 0);
        while (first < this.current && total(first) > room) first++;
        let tx = bar.left;
        for (let i = first; i < n; i++) {
            const s = this.sessions[i];
            const w = tabCols(s) * cw;
            if (tx + w > bar.left + room * cw && i > this.current) break;
            const tab = { left: tx, top: bar.top, right: tx + w, bottom: bar.bottom };
            const active = i === this.current;
            if (active) {
                cv.rect(tab, theme.BG);
                cv.rect({ ...tab, bottom: tab.top + 2 }, theme.MODE_AGENT);
            }
            let glyph = '•';
            let color: string = theme.COMMENT;
            if (s.prompt) {
                glyph = '!';
                color = theme.DIAGNOSTIC_WARN;
            } else if (s.running) {
                glyph = SPINNER[Math.floor(now / SPIN) % SPINNER.length];
                color = theme.MODE_AGENT;
            }
            cv.text(tx + cw, bar.top, glyph, color);
            cv.text(tx + 3 * cw, bar.top, cut(s.title, titleCols), active ? theme.FG : theme.COMMENT);
            this.hits.push([tab, { t: 'Session', index: i }]);
            tx += w;
        }
        const plus = { left: tx, top: bar.top, right: tx + 3 * cw, bottom: bar.bottom };
        cv.text(tx + cw, bar.top, '+', theme.COMMENT);
        this.hits.push([plus, { t: 'New' }]);
        return bar.bottom;
    }

    /** Two rows, each part clickable where it can be changed: the session's
     * preset, model, permission mode and effort; then its context use, plan
     * usage, prompt cache and cost. */
    private paintSettings(cv: Canvas, s: AgentSession, x: number, y: number, cols: number, now: number): number {
        const { cw, lh } = cv;
        const row = (rowY: number) => {
            let col = 0;
            /** A part, after a separator; `gauge` draws a meter before it. */
            const part = (text: string, color: string, hit?: Hit, gauge?: number): void => {
                const meter = gauge === undefined ? 0 : METER_COLS + 1;
                if (col > 0) {
                    cv.text(x + col * cw, rowY, ' · ', theme.TILDE);
                    col += 3;
                }
                const left = x + col * cw;
                if (gauge !== undefined) {
                    this.meter(cv, left, rowY, gauge, color);
                    col += meter;
                }
                const shown = cut(text, Math.max(cols - col, 0));
                cv.text(x + col * cw, rowY, shown, color);
                col += width(shown);
                if (hit) this.hits.push([{ left, top: rowY, right: x + col * cw, bottom: rowY + lh }, hit]);
            };
            return { part, room: () => cols - col };
        };

        const top = row(y);
        top.part(s.preset ?? 'no preset', presetColor(s.preset), { t: 'Preset' });
        top.part(this.modelLabel(s), theme.FG, { t: 'Model' });
        top.part(modeLabel(s.mode, s.backend.id), modeColor(s.mode), { t: 'Mode' });
        const effort = s.backend.id === 'codex' && s.effort === 'max' ? 'extra high' : s.effort;
        top.part(effort ?? (s.backend.id === 'codex' ? 'reasoning effort' : 'effort'), effort ? theme.FG : theme.COMMENT, { t: 'Effort' });

        const bottom = row(y + lh);
        const ctx = s.context;
        if (ctx) {
            const percent = Math.round(ctx.percentage);
            bottom.part(`${percent}% context`, contextColor(percent), { t: 'Context' }, percent);
        } else {
            bottom.part('context', theme.COMMENT, { t: 'Context' });
        }
        // What the session has spent, before the less important parts, so it
        // shows on narrow panels too.
        if (s.cost > 0 && bottom.room() > 9) bottom.part(costText(s.cost), theme.COMMENT);
        const limit = this.worstLimit(s.usage);
        if (limit && bottom.room() > METER_COLS + 12) {
            const percent = Math.round(limit.utilization);
            bottom.part(`${percent}% ${limit.label}`, contextColor(percent), { t: 'Usage' }, percent);
            if (s.backend.id === 'codex') {
                const limits = s.usage?.rate_limits;
                const parts: string[] = [];
                for (const [label, resetsAt] of [['5h', limits?.five_hour?.resets_at], ['7d', limits?.seven_day?.resets_at]] as Array<[string, string | null | undefined]>) {
                    const resets = resetsAt ? Date.parse(resetsAt) : NaN;
                    if (!Number.isFinite(resets)) continue;
                    parts.push(resets > now ? `${label} in ${until(resets, now)}` : `${label} reset`);
                }
                const text = parts.join(', ');
                if (text && bottom.room() > width(text) + 3) bottom.part(text, theme.COMMENT, { t: 'Usage' });
            }
        }
        if (s.balance && bottom.room() > 14) {
            bottom.part(`balance ${money(s.balance.available, s.balance.currency)}`, theme.STRING, { t: 'Usage' });
        }
        const expiry = this.cacheExpiry(s);
        if (expiry !== undefined && bottom.room() > 12) {
            const left = expiry - now;
            if (left <= 0) bottom.part('cache cold', theme.ERROR);
            else bottom.part(`cache ${left < 60000 ? '<1m' : until(expiry, now)}`, left < 60000 ? theme.DIAGNOSTIC_WARN : theme.STRING);
        }
        return y + 2 * lh;
    }

    /** A small bar for a percentage (0-100). */
    private meter(cv: Canvas, left: number, y: number, percent: number, color: string, cols = METER_COLS): void {
        const { cw, lh } = cv;
        const w = cols * cw;
        const box = { left, top: y + lh * 0.32, right: left + w, bottom: y + lh * 0.68 };
        cv.rect(box, theme.TILDE, 2);
        cv.rect({ ...box, right: left + (w * Math.min(Math.max(percent, 0), 100)) / 100 }, color, 2);
    }

    /** The plan limit closest to running out: 5-hour or weekly. */
    private worstLimit(usage: UsageInfo | undefined): { label: string; utilization: number } | undefined {
        const limits = usage?.rate_limits;
        if (!limits) return undefined;
        const found = [
            { label: '5h', utilization: limits.five_hour?.utilization },
            { label: '7d', utilization: limits.seven_day?.utilization },
        ].filter((l): l is { label: string; utilization: number } => typeof l.utilization === 'number');
        return found.sort((a, b) => b.utilization - a.utilization)[0];
    }

    /** The account's balance and the plan's usage limits, as `/usage` shows them. */
    private paintUsage(cv: Canvas, s: AgentSession, x: number, y: number, cols: number, now: number): number {
        const { cw, lh } = cv;
        const balance = s.balance;
        if (balance) {
            cv.text(x, y, cut(`Account balance: ${money(balance.available, balance.currency)} available`, cols), theme.FG);
            y += lh;
        }
        if (s.cost > 0) {
            cv.text(x, y, cut(`This session has cost ${costText(s.cost)}`, cols), theme.FG);
            y += lh;
        }
        const usage = s.usage;
        if (!usage) {
            if (!balance) {
                cv.text(x, y, cut('Usage limits show once the agent has replied', cols), theme.COMMENT);
                y += lh;
            }
            return y;
        }
        const limits = usage.rate_limits;
        if (!usage.rate_limits_available || !limits) {
            const why = s.backend.id !== 'claude' ? 'No plan usage limits reported' : "Plan limits don't apply to this login (they are for Claude subscriptions)";
            cv.text(x, y, cut(why, cols), theme.COMMENT);
            return y + lh;
        }
        const windows: { label: string; utilization: number | null; resets: string | null }[] = [
            { label: '5-hour', utilization: limits.five_hour?.utilization ?? null, resets: limits.five_hour?.resets_at ?? null },
            { label: 'Weekly', utilization: limits.seven_day?.utilization ?? null, resets: limits.seven_day?.resets_at ?? null },
            { label: 'Weekly Opus', utilization: limits.seven_day_opus?.utilization ?? null, resets: limits.seven_day_opus?.resets_at ?? null },
            { label: 'Weekly Sonnet', utilization: limits.seven_day_sonnet?.utilization ?? null, resets: limits.seven_day_sonnet?.resets_at ?? null },
            ...(limits.model_scoped ?? []).map((m) => ({ label: `Weekly ${m.display_name}`, utilization: m.utilization, resets: m.resets_at })),
        ].filter((w) => w.utilization !== null);
        const plan = usage.subscription_type ? ` (${usage.subscription_type})` : '';
        cv.text(x, y, cut(`Plan usage limits${plan}`, cols), theme.FG);
        y += lh;
        const labelCols = Math.min(Math.max(...windows.map((w) => width(w.label)), 0) + 1, Math.floor(cols / 3));
        for (const w of windows) {
            const percent = Math.round(w.utilization ?? 0);
            const resets = w.resets ? Date.parse(w.resets) : NaN;
            const reset = Number.isFinite(resets) ? (resets > now ? `resets in ${until(resets, now)}` : 'reset') : '';
            const label = cut(w.label, labelCols - 1);
            cv.text(x, y, label, theme.FG);
            const barCols = Math.min(METER_COLS, Math.max(cols - labelCols - 5, 0));
            this.meter(cv, x + labelCols * cw, y, percent, contextColor(percent), barCols);
            const rest = `${String(percent).padStart(3)}%  ${reset}`;
            cv.text(x + (labelCols + barCols + 1) * cw, y, cut(rest, Math.max(cols - labelCols - barCols - 1, 0)), theme.COMMENT);
            y += lh;
        }
        if (windows.length === 0) {
            cv.text(x, y, 'No limits reported', theme.COMMENT);
            y += lh;
        }
        const extra = limits.extra_usage;
        if (extra?.is_enabled) {
            const used = extra.utilization !== null ? `${Math.round(extra.utilization)}% of the monthly limit used` : 'on';
            cv.text(x, y, cut(`Extra usage: ${used}`, cols), theme.COMMENT);
            y += lh;
        }
        return y;
    }

    /** A graph of how much balance has been spent over the selected range. */
    private paintSpend(cv: Canvas, _s: AgentSession, x: number, y: number, cols: number, now: number): number {
        const range = this.showSpend;
        if (!range) return y;
        const { cw, lh } = cv;
        const labels: Record<SpendRange, string> = { week: 'past week', month: 'past month', year: 'past year' };
        const samples = readBalanceHistory();
        const since = now - SPEND_RANGES[range];
        const inRange = samples.filter((s) => s.at >= since);
        const currency = inRange[inRange.length - 1]?.currency ?? samples[samples.length - 1]?.currency ?? 'USD';
        const points = cumulativeSpent(samples, range, now, currency);
        const total = points.length > 0 ? points[points.length - 1].spent : 0;
        const title = `Spent (${labels[range]})  ${money(total, currency)} total`;
        cv.text(x, y, cut(title, cols), theme.FG);
        y += lh;

        if (points.length === 0) {
            cv.text(x, y, cut('No balance history yet (recorded when balance updates)', cols), theme.COMMENT);
            return y + lh;
        }

        // With a single sample, pad to a flat line so the graph still renders.
        const plotPoints = points.length === 1
            ? [{ at: points[0].at - SPEND_RANGES[range], spent: points[0].spent }, points[0]]
            : points;

        const graphH = 4;
        const max = Math.max(total, 0.01);
        const maxLabel = money(max, currency);
        const minLabel = money(0, currency);
        const labelCols = Math.max(width(maxLabel), width(minLabel)) + 2;
        const plotCols = Math.max(cols - labelCols, 4);
        const start = plotPoints[0].at;
        const end = plotPoints[plotPoints.length - 1].at;
        const span = Math.max(end - start, 1);
        const buckets: (number | undefined)[] = new Array<number | undefined>(plotCols).fill(undefined);
        for (const p of plotPoints) {
            const i = Math.min(Math.floor(((p.at - start) / span) * (plotCols - 1)), plotCols - 1);
            buckets[i] = p.spent;
        }
        let lastVal = plotPoints[0].spent;
        for (let i = 0; i < buckets.length; i++) {
            const v = buckets[i];
            if (v === undefined) buckets[i] = lastVal;
            else lastVal = v;
        }

        const levels = graphH * 8;
        const blocks = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
        for (let row = 0; row < graphH; row++) {
            const rowBottom = (graphH - 1 - row) * 8;
            const label = row === 0 ? maxLabel : row === graphH - 1 ? minLabel : '';
            cv.text(x, y, cut(label.padStart(labelCols - 1) + ' ', labelCols), theme.COMMENT);
            let line = '';
            for (let i = 0; i < plotCols; i++) {
                const v = (((buckets[i] ?? 0) as number) / max) * levels;
                const fill = Math.min(Math.max(v - rowBottom, 0), 8);
                line += blocks[Math.round(fill)] ?? ' ';
            }
            cv.text(x + labelCols * cw, y, line, theme.STRING);
            y += lh;
        }

        const leftLabel = range === 'week' ? '7d ago' : range === 'month' ? '30d ago' : '1y ago';
        const rightLabel = 'now';
        cv.text(x + labelCols * cw, y, leftLabel, theme.COMMENT);
        const rightX = x + (labelCols + Math.max(plotCols - width(rightLabel), 0)) * cw;
        if (rightX > x + (labelCols + width(leftLabel) + 1) * cw) {
            cv.text(rightX, y, rightLabel, theme.COMMENT);
        }
        y += lh;
        return y;
    }

    /** Context use by kind, as `/context` shows it. */
    private paintContext(cv: Canvas, ctx: ContextUsage | undefined, x: number, y: number, cols: number): number {
        const { cw, lh } = cv;
        if (!ctx) {
            cv.text(x, y, cut('Context use shows once the agent has replied', cols), theme.COMMENT);
            return y + lh;
        }
        // A bar of the whole window, filled by kind.
        const barW = cols * cw;
        let bx = x;
        for (const c of ctx.categories) {
            if (c.kind === 'free' || c.tokens <= 0) continue;
            const w = (c.tokens / Math.max(ctx.maxTokens, 1)) * barW;
            cv.rect({ left: bx, top: y + lh * 0.3, right: bx + w, bottom: y + lh * 0.7 }, categoryColor(c.id));
            bx += w;
        }
        cv.rect({ left: bx, top: y + lh * 0.3, right: x + barW, bottom: y + lh * 0.7 }, theme.TILDE);
        y += lh;
        const total = `${formatTokens(ctx.totalTokens)} / ${formatTokens(ctx.maxTokens)} tokens (${Math.round(ctx.percentage)}%)`;
        cv.text(x, y, cut(total, cols), theme.FG);
        y += lh;
        for (const c of ctx.categories) {
            if (c.tokens <= 0) continue;
            const amount = `${formatTokens(c.tokens)}  ${((c.tokens / Math.max(ctx.maxTokens, 1)) * 100).toFixed(1)}%`;
            cv.text(x, y, '■', c.kind === 'free' ? theme.TILDE : categoryColor(c.id));
            cv.text(x + 2 * cw, y, cut(c.name, Math.max(cols - width(amount) - 3, 4)), c.kind === 'deferred' ? theme.COMMENT : theme.FG);
            cv.text(x + (cols - width(amount)) * cw, y, amount, theme.COMMENT);
            y += lh;
        }
        return y;
    }

    /** The prompt at the bottom and the hints under it. Returns its top. */
    private paintInput(cv: Canvas, s: AgentSession, r: Box, x: number, cols: number, focused: boolean): number {
        const { cw, lh } = cv;
        const p = s.prompt;
        const typing = p !== undefined && this.promptView.typing;
        const input = this.activeInput();
        const active = focused && (typing || (this.focus === 'Input' && !p));
        this.caret = undefined;
        const textCols = Math.max(cols - 2, 1);
        // Wrap the lines, and find the cursor's row and column among them,
        // and each row's first character in the text, for the selection.
        const { lines, line: cursorLine, col: cursorCol } = input.lines();
        const rows: string[][] = [];
        const starts: number[] = [];
        let cursorRow = 0;
        let cursorX = 0;
        let lineStart = 0;
        lines.forEach((chars, i) => {
            const base = rows.length;
            const wrapped = wrapChars(chars, textCols);
            wrapped.rows.forEach((row, r) => {
                rows.push(row);
                starts.push(lineStart + wrapped.starts[r]);
            });
            if (i === cursorLine) {
                // The row whose start is at or before the cursor holds it.
                let k = 0;
                for (let r = 0; r < wrapped.starts.length; r++) if (wrapped.starts[r] <= cursorCol) k = r;
                cursorRow = base + k;
                cursorX = textWidth(chars.slice(wrapped.starts[k], cursorCol).join(''));
                // A caret after a row that fills its last cell needs a row.
                if (cursorCol === chars.length && cursorX >= textCols) {
                    rows.push([]);
                    starts.push(lineStart + chars.length);
                    cursorRow = rows.length - 1;
                    cursorX = 0;
                }
            }
            // The newline between lines counts too.
            lineStart += chars.length + 1;
        });
        const shownRows = Math.min(rows.length, INPUT_ROWS);
        const first = Math.min(Math.max(cursorRow - shownRows + 1, 0), rows.length - shownRows);
        const hintY = r.bottom - lh;
        const top = hintY - shownRows * lh - 4;
        // Images to send with the message, above it, each with a ✕.
        const shelf = !typing && this.attachments.length > 0 ? lh + 4 : 0;
        cv.rect({ left: r.left + 1, top: top - shelf - 1, right: r.right, bottom: top - shelf }, active ? theme.MODE_AGENT : theme.TILDE);
        if (shelf > 0) this.paintAttachments(cv, top - shelf + 2, x, cols);
        this.hits.push([{ left: r.left + 1, top: top - shelf, right: r.right, bottom: hintY }, { t: 'Input' }]);
        const ty = top + 2;
        cv.text(x, ty, '❯', active ? theme.MODE_AGENT : theme.COMMENT);
        if (input.text === '') {
            let placeholder: string;
            if (typing) placeholder = p?.t === 'Question' ? 'Type your answer' : 'Tell the agent what to do instead';
            else if (p) placeholder = 'Answer the prompt above';
            else if (active) placeholder = 'Ask the agent…  (Enter sends, \\ or ⌥ Enter for a new line)';
            else placeholder = 'Press i to type a message';
            cv.text(x + 2 * cw, ty, cut(placeholder, textCols), theme.COMMENT);
        }
        const range = input.selectedRange();
        if (range && active) {
            for (let i = 0; i < shownRows; i++) {
                const row = rows[first + i];
                const from = Math.max(range[0] - starts[first + i], 0);
                const to = Math.min(range[1] - starts[first + i], row.length);
                if (to > from) {
                    const a = x + (2 + textWidth(row.slice(0, from).join(''))) * cw;
                    const b = x + (2 + textWidth(row.slice(0, to).join(''))) * cw;
                    cv.rect({ left: a, top: ty + i * lh, right: b, bottom: ty + (i + 1) * lh }, theme.SELECTION);
                }
            }
        }
        for (let i = 0; i < shownRows; i++) cv.text(x + 2 * cw, ty + i * lh, rows[first + i].join(''), theme.FG);
        if (active) {
            const cx = x + (2 + cursorX) * cw;
            const cy = ty + (cursorRow - first) * lh;
            cv.rect({ left: cx, top: cy, right: cx + 2, bottom: cy + lh }, theme.CURSOR);
            this.caret = { x: cx, y: cy, w: 2, h: lh };
        }
        // Under it: a message, the permission mode if it isn't the default,
        // or the keys.
        let hint: Run;
        if (this.message) hint = [this.message, theme.FG];
        else if (s.mode && s.mode !== 'default') hint = [`⏵⏵ ${modeLabel(s.mode, s.backend.id).toLowerCase()} on (p to change)`, modeColor(s.mode)];
        else hint = [this.focus === 'Input' && !p ? 'Esc for Normal mode · ? for keys' : 'i to type · ? for keys', theme.COMMENT];
        cv.text(x, hintY, cut(hint[0], cols), hint[1]);
        return top - shelf;
    }

    /** The attached images, in a row: `▣ name ✕`. */
    private paintAttachments(cv: Canvas, y: number, x: number, cols: number): void {
        const { cw, lh } = cv;
        let col = 0;
        this.attachments.forEach((a, index) => {
            const label = cut(a.name, 24);
            const w = width(label) + 6;
            if (col + w > cols) return;
            const left = x + col * cw;
            cv.rect({ left, top: y, right: left + (w - 1) * cw, bottom: y + lh }, theme.CURSOR_LINE, 3);
            cv.text(left + cw / 2, y, '▣', theme.MODE_AGENT);
            cv.text(left + cw * 2, y, label, theme.FG);
            const close = left + (w - 3) * cw;
            cv.text(close, y, '✕', theme.COMMENT);
            this.hits.push([{ left: close - cw / 2, top: y, right: close + cw * 1.5, bottom: y + lh }, { t: 'Detach', index }]);
            col += w;
        });
    }

    private paintTranscript(cv: Canvas, s: AgentSession, area: Box, x: number, cols: number, now: number): void {
        const { lh } = cv;
        let rows: Row[];
        if (this.showHelp) rows = helpRows(cols);
        else if (s.entries.length === 0 && !s.live && !s.prompt && !s.loading && !s.running) rows = welcomeRows(s, cols);
        else rows = transcriptRows(s, this.promptView as PromptView, cols, now);
        const visible = Math.max(Math.floor((area.bottom - area.top) / lh), 1);
        const max = Math.max(rows.length - visible, 0);
        const v = this.view(s);
        if (v.follow || this.showHelp) v.scroll = this.showHelp ? 0 : max;
        v.scroll = Math.min(v.scroll, max);
        this.transcriptRows = visible;
        this.transcriptTotal = rows.length;
        // Glide to the scroll position, starting afresh for another session.
        const glideFor = this.showHelp ? 'help' : s;
        if (this.glideFor !== glideFor) {
            this.glideFor = glideFor;
            this.scrollGlide.reset();
        }
        const top = this.opts.smoothScroll?.() ? Math.min(Math.max(this.scrollGlide.step(v.scroll, now, visible), 0), max) : v.scroll;
        if (!this.opts.smoothScroll?.()) this.scrollGlide.reset();
        this.shownRows = rows;
        this.shownArea = area;
        this.shownTop = top;
        this.shownX = x;
        this.shownCw = cv.cw;
        this.shownLh = lh;
        const first = Math.floor(top);
        const offset = (top - first) * lh;
        const sel = this.selection && this.ordered(this.selection);
        cv.cmds.push(['clip', area.left, area.top, area.right - area.left, area.bottom - area.top]);
        for (let i = 0; first + i < rows.length && i <= visible; i++) {
            const index = first + i;
            const row = rows[index];
            const y = area.top + i * lh - offset;
            if (row.bg) cv.rect({ left: area.left, top: y, right: area.right, bottom: y + lh }, row.bg);
            if (sel && index >= sel[0].row && index <= sel[1].row) {
                const len = width(rowText(row));
                const from = index === sel[0].row ? sel[0].col : 0;
                const to = index === sel[1].row ? sel[1].col : len + 1;
                cv.rect({ left: x + from * cv.cw, top: y, right: x + Math.max(to, from) * cv.cw, bottom: y + lh }, theme.SELECTION);
            }
            cv.runs(x, y, row.runs, cols);
            if (row.choice !== undefined) this.hits.push([{ left: area.left, top: y, right: area.right, bottom: y + lh }, { t: 'Choice', index: row.choice }]);
        }
        // Where the view is in the conversation.
        if (rows.length > visible) {
            const h = area.bottom - area.top;
            const thumb = Math.max((visible / rows.length) * h, lh / 2);
            const thumbTop = area.top + (top / Math.max(max, 1)) * (h - thumb);
            cv.rect({ left: area.right - 4, top: thumbTop, right: area.right - 1, bottom: thumbTop + thumb }, theme.GUTTER, 1);
        }
        cv.cmds.push(['unclip']);
        this.hits.push([area, { t: 'Transcript' }]);
    }

    private stopCacheTimer(): void {
        if (this.cacheTimer) clearInterval(this.cacheTimer);
        this.cacheTimer = undefined;
    }

    /** Stop every session's process (Wim is exiting). */
    dispose(): void {
        this.cancelDiscovery();
        if (this.spinner) clearInterval(this.spinner);
        this.spinner = undefined;
        this.stopCacheTimer();
        for (const s of this.sessions) s.close();
    }
}

function welcomeRows(s: AgentSession, cols: number): Row[] {
    const dim = (text: string): Row => ({ runs: [[cut(text, cols), theme.COMMENT]] });
    return [
        { runs: [['✻ ', theme.MODE_AGENT], ['Agents', theme.FG]] },
        { runs: [] },
        dim('Ask the agent to explain, change or plan your code.'),
        dim(`Working in ${s.cwd}`),
        { runs: [] },
        dim('i to type · s to resume a session · m model · p mode · ? keys'),
    ];
}

function helpRows(cols: number): Row[] {
    const keyCols = Math.max(...HELP.map(([k]) => width(k))) + 2;
    return [
        { runs: [['Keys in the agents panel', theme.FG]] },
        { runs: [] },
        ...HELP.map(([keys, what]): Row => ({ runs: [[keys.padEnd(keyCols), theme.MODE_AGENT], [cut(what, Math.max(cols - keyCols, 4)), theme.FG]] })),
        { runs: [] },
        { runs: [[cut('? again to go back', cols), theme.COMMENT]] },
    ];
}
