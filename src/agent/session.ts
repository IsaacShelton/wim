// One Claude Code session: the conversation as the agent panel shows it, the
// process behind it, and the questions it is waiting on (permission to use a
// tool, or AskUserQuestion). The process starts with the first message, and
// starts again, resuming the session, if it has stopped.

import {
    AccountBalance,
    AgentBackend,
    AgentQuery,
    CanUseTool,
    ContextUsage,
    EffortLevel,
    HistoryMessage,
    ModelInfo,
    PermissionMode,
    PermissionResult,
    PermissionUpdate,
    RunningSession,
    SDKMessage,
    SDKUserMessage,
    UsageInfo,
} from './backend';
import type { AgentLink } from './link';
import { recordBalanceSample } from './balance-history';
import type { Preset, PresetName } from '../config';
import type { Attachment } from './attachment';

/** One item of the conversation. */
export type Entry =
    | { t: 'User'; text: string }
    /** The assistant's reply, in Markdown. */
    | { t: 'Text'; text: string }
    | { t: 'Thinking'; text: string }
    | { t: 'Tool'; id: string; name: string; input: Record<string, unknown>; result?: ToolResult }
    | { t: 'Notice'; text: string; error?: boolean };

export interface ToolResult {
    text: string;
    error: boolean;
}

export interface PermissionChoice {
    label: string;
    allow: boolean;
    /** Permission rules (or a mode change) to apply, so it isn't asked again. */
    updates?: PermissionUpdate[];
    /** Denies with what the user types next. */
    feedback?: boolean;
}

export interface Question {
    question: string;
    header: string;
    options: { label: string; description: string }[];
    multiSelect: boolean;
}

/** What the session is waiting for the user to decide. */
export type Prompt =
    | {
          t: 'Permission';
          tool: string;
          input: Record<string, unknown>;
          title: string;
          description?: string;
          choices: PermissionChoice[];
          /** Approving takes the arrows and Enter, not a single key. */
          defaultToNo: boolean;
          resolve: (result: PermissionResult) => void;
      }
    | {
          t: 'Question';
          input: Record<string, unknown>;
          questions: Question[];
          /** The question being asked. */
          current: number;
          answers: Record<string, string>;
          resolve: (result: PermissionResult) => void;
      };

/** Permission modes, in the order the picker lists them. */
type PermissionChoiceInfo = { mode: PermissionMode; label: string; description: string };

const MODES: PermissionChoiceInfo[] = [
    { mode: 'default', label: 'Default', description: 'Ask before edits and commands' },
    { mode: 'acceptEdits', label: 'Accept edits', description: 'Edit files without asking' },
    { mode: 'plan', label: 'Plan mode', description: 'Read and plan, change nothing' },
    { mode: 'auto', label: 'Auto', description: 'A classifier approves safe actions' },
    { mode: 'bypassPermissions', label: 'Bypass permissions', description: 'Never ask: everything is allowed' },
    { mode: 'dontAsk', label: "Don't ask", description: 'Deny anything not already allowed' },
];

const CODEX_MODES: PermissionChoiceInfo[] = [
    { mode: 'default', label: 'Read-only', description: 'Ask for approval to write files or use the network' },
    { mode: 'acceptEdits', label: 'Ask for approval', description: 'Allow workspace edits and ask before going outside the sandbox' },
    { mode: 'bypassPermissions', label: 'Full access', description: 'Allow all files and network access without approvals' },
    { mode: 'dontAsk', label: 'Read-only (no approvals)', description: 'Deny writes and network access' },
];

export function permissionModes(backend?: string): readonly PermissionChoiceInfo[] {
    return backend === 'codex' ? CODEX_MODES : MODES;
}

export const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function modeLabel(mode: PermissionMode | undefined, backend?: string): string {
    const modes = permissionModes(backend);
    return modes.find((m) => m.mode === mode)?.label ?? modes[0].label;
}

/** Tools that change the files they name, and Bash, which may change any. */
const FILE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write', 'edit', 'multiedit', 'notebookedit', 'apply_patch'];

/** How much of Claude Code's error output to keep for messages. */
const STDERR_KEEP = 2000;

/** How often a running turn refreshes its context use and cost, in ms. */
const CONTEXT_TICK = 2000;

/** A content block from the Messages API, loosely. */
interface Block {
    type: string;
    text?: string;
    thinking?: string;
    id?: string;
    name?: string;
    input?: unknown;
    tool_use_id?: string;
    content?: unknown;
    is_error?: boolean;
}

/** Messages waiting to be read, for the SDK's streaming input. */
export class Channel<T> implements AsyncIterable<T> {
    private readonly items: T[] = [];
    private waiting: ((r: IteratorResult<T>) => void) | undefined;
    private ended = false;

    push(item: T): void {
        if (this.ended) return;
        const waiting = this.waiting;
        this.waiting = undefined;
        if (waiting) waiting({ value: item, done: false });
        else this.items.push(item);
    }

    end(): void {
        this.ended = true;
        const waiting = this.waiting;
        this.waiting = undefined;
        waiting?.({ value: undefined, done: true });
    }

    [Symbol.asyncIterator](): AsyncIterator<T> {
        return {
            next: () => {
                if (this.items.length > 0) return Promise.resolve({ value: this.items.shift()!, done: false });
                if (this.ended) return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve) => {
                    this.waiting = resolve;
                });
            },
            return: () => {
                this.end();
                return Promise.resolve({ value: undefined, done: true });
            },
        };
    }
}

export interface SessionOptions {
    backend: AgentBackend;
    /** The folder a new conversation works in. Until the first message is
     * sent, this follows the project that is open (see `currentCwd`). */
    cwd: string;
    /** The project folder open now, asked for the first message: a session
     * made before switching projects starts its conversation where Wim is
     * now, not where it was when the session was created. */
    currentCwd?: () => string;
    /** A saved session to continue, with its title and when it was last
     * active. */
    resume?: { id: string; title: string; modified?: number };
    /** Called whenever anything shown changes. */
    onChange: () => void;
    /** A tool changed files: these, or (undefined) perhaps any. */
    onFiles: (paths: string[] | undefined) => void;
}

export class AgentSession {
    /** The folder the conversation works in. It moves to the open project
     * until the first message is sent (a new chat has nothing tied to the old
     * folder), then stays with the conversation. */
    cwd: string;
    /** The agent this session talks to: Claude Code or OpenCode. */
    backend: AgentBackend;
    /** Claude Code's id for the session, once known. */
    id: string | undefined;
    title: string;
    entries: Entry[] = [];
    /** The reply (or thinking) as it streams in, until the whole of it
     * arrives. */
    live: { t: 'Text' | 'Thinking'; text: string } | undefined;
    /** A turn is in progress. */
    running = false;
    /** When the turn started, and roughly how many tokens have come back. */
    turnStart = 0;
    turnTokens = 0;
    /** What Claude Code is doing besides answering (compacting, retrying). */
    status: string | undefined;
    /** The saved conversation is being read. */
    loading = false;
    /** The model asked for (`opus`, or a model id); undefined for Claude
     * Code's default. */
    model: string | undefined;
    /** The model the session reported using. */
    activeModel: string | undefined;
    mode: PermissionMode | undefined;
    effort: EffortLevel | undefined;
    /** The preset the model and effort were last set from, until either is
     * changed on its own. */
    preset: PresetName | undefined;
    context: ContextUsage | undefined;
    /** The plan's usage limits, as last asked. */
    usage: UsageInfo | undefined;
    /** The provider account's remaining balance, when it has one. */
    balance: AccountBalance | undefined;
    /** When the API last answered, which is when the prompt cache was last
     * refreshed (undefined before the first reply). */
    lastReply: number | undefined;
    /** When the session last did anything (a message sent or a reply), for
     * ordering the session picker. */
    lastActive: number;
    /** What this session has cost since Wim started it, in US dollars. */
    cost = 0;
    /** Questions waiting for the user, the first one shown. */
    prompts: Prompt[] = [];
    /** Changes with anything shown, so layouts can be cached. */
    version = 0;
    remote?: AgentLink;
    unpublish?: () => void;
    readonly listeners = new Set<() => void>();
    private follower?: AbortController;
    get observing(): boolean { return !!this.follower; }
    private attaching = false;
    private query: AgentQuery | undefined;
    private input: Channel<SDKUserMessage> | undefined;
    private starting: Promise<AgentQuery | undefined> | undefined;
    /** Work to finish before the process starts (choosing a preset's agent,
     * say). */
    private ready: Promise<unknown> = Promise.resolve();
    private readonly tools = new Map<string, Extract<Entry, { t: 'Tool' }>>();
    private stderr = '';
    /** Interrupted, until the turn's result comes; and whether the
     * conversation says so yet. */
    private interrupting = false;
    private interruptNoted = false;
    /** A message has been sent, so the conversation's folder is settled. */
    private sent = false;
    private closed = false;
    /** Counts backend switches, so a history read from an old agent doesn't
     * land in the new conversation. */
    private epoch = 0;
    /** When the context was last asked for, and the refresh waiting to run,
     * so a busy turn doesn't ask on every message. */
    private contextAsked = 0;
    private contextTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly opts: SessionOptions) {
        this.cwd = opts.cwd;
        this.backend = opts.backend;
        this.id = opts.resume?.id;
        this.title = opts.resume?.title ?? 'New session';
        this.lastActive = opts.resume?.modified ?? Date.now();
        if (opts.resume) void this.loadHistory(opts.resume.id);
    }

    get prompt(): Prompt | undefined {
        return this.prompts[0];
    }

    /** The process is running (between turns too). */
    get started(): boolean {
        return this.query !== undefined || !!this.remote || this.observing;
    }

    /** The process is starting (a message waits for it). */
    get booting(): boolean {
        return this.starting !== undefined;
    }

    /** Re-connect to this session after it was left in the background:
     * the conversation and any process are kept as they are (nothing is
     * re-read, restarted or reset, and anything streaming keeps streaming),
     * but everything shown is refreshed and repainted, so updates since it
     * was last looked at are visible. */
    reconnect(): void {
        this.changed();
        if (!this.query) return;
        void this.refreshContext();
        void this.refreshUsage();
        void this.refreshBalance();
    }

    private changed(): void {
        this.version++;
        this.opts.onChange();
        for (const update of this.listeners) update();
    }

    /** Add a Notice to the conversation, from the session or the panel. */
    notice(text: string, error = false): void {
        this.entries.push({ t: 'Notice', text, error });
        this.changed();
    }

    private replay(messages: HistoryMessage[]): void {
        this.entries = [];
        this.tools.clear();
        for (const m of messages) {
            if (m.parentToolUseId !== null || m.type === 'system') continue;
            this.addContent(m.type, (m.message as { content?: unknown } | undefined)?.content, false);
        }
    }

    async attach(info: RunningSession): Promise<void> {
        this.id = info.id;
        this.title = info.title;
        this.lastActive = this.turnStart = info.modified || Date.now();
        this.running = true;
        if (info.follow) {
            const controller = this.follower = new AbortController();
            this.status = 'Following';
            this.changed();
            try {
                for await (const messages of info.follow(controller.signal)) {
                    if (controller.signal.aborted) return;
                    this.replay(messages);
                    this.changed();
                }
            } catch (error) {
                if (!controller.signal.aborted) this.notice(`Lost live updates: ${(error as Error).message}`, true);
            }
            if (controller.signal.aborted) return;
            this.follower = undefined;
            this.running = false;
            this.status = undefined;
            this.opts.onFiles(undefined);
            this.changed();
            return;
        }
        const epoch = this.epoch;
        this.attaching = true;
        const query = await this.ensureStarted();
        if (this.closed || epoch !== this.epoch) return;
        this.attaching = false;
        if (!query) {
            this.running = false;
            this.changed();
        } else if (this.query === query) await this.loadHistory(info.id, true);
    }

    private async loadHistory(id: string, joining = false): Promise<void> {
        const epoch = this.epoch;
        this.loading = true;
        this.changed();
        try {
            const messages = await this.backend.history(id, this.cwd);
            if (this.closed || epoch !== this.epoch) return;
            const entries = this.entries;
            this.replay(messages);
            // We subscribed first. The end of the snapshot may already
            // include the first events that arrived during the history read.
            let overlap = joining ? Math.min(entries.length, this.entries.length) : 0;
            while (overlap && JSON.stringify(this.entries.slice(-overlap)) !== JSON.stringify(entries.slice(0, overlap))) overlap--;
            for (const entry of entries.slice(overlap)) {
                if (entry.t === 'Tool') this.tools.set(entry.id, entry);
                this.entries.push(entry);
            }
        } catch (e) {
            if (epoch !== this.epoch) return;
            this.entries.unshift({ t: 'Notice', text: `Can't read the session: ${(e as Error).message}`, error: true });
        }
        this.loading = false;
        this.changed();
    }

    /** Send a message (or a slash command), with any images, starting
     * Claude Code if needed. */
    send(text: string, images: readonly Attachment[] = []): void {
        if (this.closed || (text.trim() === '' && images.length === 0)) return;
        if (this.remote) return this.remote.send({ t: 'send', args: [text, images] });
        if (this.observing) return this.notice('This turn is running in another app');
        // A new chat belongs to the project that is open when it starts. A
        // resumed conversation (or one that has already sent) keeps its
        // folder, even after Wim switches projects.
        if (!this.sent) {
            this.sent = true;
            if (this.id === undefined) this.cwd = this.opts.currentCwd?.() ?? this.cwd;
        }
        const shown = images.map((i) => `[Image: ${i.name}]`).join(' ');
        this.entries.push({ t: 'User', text: shown === '' ? text : text.trim() === '' ? shown : `${shown}\n${text}` });
        if (this.title === 'New session') this.title = (text.trim() === '' ? shown : text).split('\n')[0].slice(0, 60);
        this.lastActive = Date.now();
        if (!this.running) {
            this.turnStart = Date.now();
            this.turnTokens = 0;
        }
        this.running = true;
        this.changed();
        const content: SDKUserMessage['message']['content'] =
            images.length === 0
                ? text
                : [
                      ...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mime, data: i.data } })),
                      ...(text.trim() === '' ? [] : [{ type: 'text' as const, text }]),
                  ];
        const message: SDKUserMessage = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
        const deliver = (attempt: number): void => {
            const epoch = this.epoch;
            void this.ensureStarted().then((q) => {
                if (this.closed) return;
                if (q && this.query === q && this.input) {
                    this.input.push(message);
                    return;
                }
                if (q && q !== this.query) {
                    // The process stopped (or another agent replaced it) before
                    // the message could go in. Forget the empty session it may
                    // have made at the backend.
                    const abandoned = q.abandon?.() === true;
                    q.close();
                    // Its id names the session that was just deleted; a later
                    // start must make a new one rather than resume nothing.
                    if (abandoned && this.query === undefined) this.id = undefined;
                }
                // An agent switch takes the message to the new agent. A query
                // that ended as soon as it started may just need starting
                // again. Try a few times, then stop rather than leaving the
                // session "working" forever.
                const superseded = this.epoch !== epoch;
                if (attempt < 2 && (superseded || q !== undefined)) {
                    deliver(attempt + 1);
                    return;
                }
                if (this.running) {
                    this.running = false;
                    this.changed();
                }
            });
        };
        deliver(0);
    }

    /** Do `work` before the process starts, so a message sent while the
     * session's settings are still being worked out waits for them. */
    waitFor(work: () => Promise<unknown>): void {
        this.ready = this.ready.then(work).catch(() => {});
    }

    /** Wait for the settings that must be worked out before the process
     * starts (which agent a preset's model belongs to, say). */
    async whenReady(): Promise<void> {
        await this.ready;
    }

    /** Start Claude Code (resuming the session, if it has an id). */
    async ensureStarted(): Promise<AgentQuery | undefined> {
        await this.ready;
        if (this.remote || this.observing) return undefined;
        if (this.query) return this.query;
        if (this.closed) return undefined;
        this.starting ??= this.start().finally(() => {
            this.starting = undefined;
        });
        return this.starting;
    }

    private async start(): Promise<AgentQuery | undefined> {
        await this.ready;
        // A conversation with no history yet belongs to whatever project is
        // open when its process actually starts. This covers Wim starting on
        // the dashboard, where the session may be made before a project is
        // chosen (and a send that switched projects while the models were
        // looked up).
        if (this.id === undefined) this.cwd = this.opts.currentCwd?.() ?? this.cwd;
        const input = new Channel<SDKUserMessage>();
        this.stderr = '';
        const epoch = this.epoch;
        const backend = this.backend;
        const startingMode = this.mode;
        let query: AgentQuery;
        try {
            query = await backend.start({
                cwd: this.cwd,
                prompt: input,
                resume: this.id,
                attach: this.attaching,
                model: this.model,
                permissionMode: startingMode,
                effort: this.effort,
                canUseTool: this.canUseTool,
                metricsChanged: metrics => {
                    if (epoch !== this.epoch || this.closed) return;
                    if (metrics === 'context') this.refreshContextSoon();
                    else {
                        this.usage = metrics;
                        this.changed();
                    }
                },
                stderr: (data) => {
                    this.stderr = (this.stderr + data).slice(-STDERR_KEEP);
                },
            });
        } catch (e) {
            this.notice(`Can't start the agent: ${(e as Error).message}`, true);
            return undefined;
        }
        if (this.closed || epoch !== this.epoch) {
            query.abandon?.();
            query.close();
            return undefined;
        }
        this.query = query;
        this.input = input;
        if (this.mode !== undefined && this.mode !== startingMode) this.applyMode(query, this.mode, startingMode);
        void this.read(query, input, startingMode);
        return query;
    }

    /** Take in the session's messages until its process ends. */
    private async read(query: AgentQuery, input: Channel<SDKUserMessage>, startingMode: PermissionMode | undefined): Promise<void> {
        try {
            for await (const m of query) {
                if (this.closed || this.query !== query) break;
                // An init message can describe an older selection while the
                // user's new mode is already queued or applied.
                if (m.type === 'system' && m.subtype === 'init' && this.mode === startingMode) this.mode = m.permissionMode;
                this.handle(m);
            }
        } catch (e) {
            if (!this.closed) {
                const detail = this.stderr.trim().split('\n').slice(-3).join(' ');
                this.notice(`The agent stopped: ${(e as Error).message}${detail ? ` (${detail})` : ''}`, true);
            }
        }
        input.end();
        // A backend switch (or close) may have replaced this query; then its
        // state belongs to the session now.
        if (this.query !== query) return;
        this.query = undefined;
        this.input = undefined;
        this.running = false;
        this.live = undefined;
        this.status = undefined;
        this.dropPrompts();
        this.changed();
    }

    private handle(m: SDKMessage): void {
        switch (m.type) {
            case 'system':
                this.system(m);
                break;
            case 'stream_event':
                if (m.parent_tool_use_id === null) this.stream(m.event as unknown as StreamEvent);
                break;
            case 'assistant':
                if (m.parent_tool_use_id !== null) break;
                // What was said before an interrupt still comes, after it.
                if (!this.interrupting) this.running = true;
                this.live = undefined;
                this.lastReply = Date.now();
                this.lastActive = this.lastReply;
                this.addContent('assistant', m.message.content, true);
                if (m.error && m.error !== 'max_output_tokens') this.notice(`API error: ${m.error}`, true);
                break;
            case 'user':
                if (m.parent_tool_use_id === null) this.addContent('user', m.message.content, true);
                break;
            case 'result':
                this.result(m);
                break;
            default:
                return;
        }
        // Context use and cost change during a turn, so keep them current
        // instead of waiting for the turn's result.
        if (this.running && (m.type === 'assistant' || m.type === 'user')) this.refreshContextSoon();
        this.changed();
    }

    private system(m: Extract<SDKMessage, { type: 'system' }>): void {
        switch (m.subtype) {
            case 'init':
                this.id = m.session_id;
                if (m.model) this.activeModel = m.model;
                void this.refreshContext();
                void this.refreshUsage();
                void this.refreshBalance();
                break;
            case 'status':
                if (m.permissionMode) this.mode = m.permissionMode;
                this.status = m.status === 'compacting' ? 'Compacting' : undefined;
                break;
            case 'compact_boundary':
                this.entries.push({ t: 'Notice', text: 'Conversation compacted' });
                break;
            case 'local_command_output':
                if (m.content.trim() !== '') this.entries.push({ t: 'Notice', text: m.content.trim() });
                break;
            case 'informational':
                this.entries.push({ t: 'Notice', text: m.content, error: m.level === 'warning' });
                break;
            case 'api_retry':
                this.status = `Retrying (${m.attempt}/${m.max_retries})`;
                break;
        }
    }

    private stream(event: StreamEvent): void {
        switch (event.type) {
            case 'message_start':
                this.lastReply = Date.now();
                this.lastActive = this.lastReply;
                this.live = undefined;
                this.status = undefined;
                break;
            case 'content_block_start': {
                const type = event.content_block?.type;
                this.live = type === 'text' ? { t: 'Text', text: '' } : type === 'thinking' ? { t: 'Thinking', text: '' } : undefined;
                break;
            }
            case 'content_block_delta': {
                const d = event.delta;
                const text = d?.type === 'text_delta' ? d.text : d?.type === 'thinking_delta' ? d.thinking : d?.type === 'input_json_delta' ? d.partial_json : undefined;
                if (text === undefined) break;
                this.turnTokens += text.length / 4;
                if (!this.live && this.running && (d?.type === 'text_delta' || d?.type === 'thinking_delta')) {
                    // We may have joined after content_block_start.
                    this.live = { t: d.type === 'text_delta' ? 'Text' : 'Thinking', text: '' };
                }
                if (this.live && d?.type !== 'input_json_delta') this.live.text += text;
                break;
            }
        }
    }

    private result(m: Extract<SDKMessage, { type: 'result' }>): void {
        this.running = false;
        this.live = undefined;
        this.status = undefined;
        if (typeof m.total_cost_usd === 'number') this.cost = m.total_cost_usd;
        if (this.interrupting) {
            this.noteInterrupted();
            this.interrupting = false;
        } else if (m.subtype !== 'success') {
            const why: Record<string, string> = {
                error_max_turns: 'Stopped: too many turns',
                error_max_budget_usd: 'Stopped: over budget',
                error_during_execution: 'Stopped by an error',
            };
            this.entries.push({ t: 'Notice', text: why[m.subtype] ?? `Stopped: ${m.subtype}`, error: true });
        } else if (m.is_error) {
            this.entries.push({ t: 'Notice', text: m.result || 'Error', error: true });
        }
        void this.refreshContext();
        void this.refreshUsage();
        void this.refreshBalance();
        const id = this.id;
        if (id !== undefined) {
            this.backend.title(id, this.cwd).then(
                (title) => {
                    if (title && title !== this.title) {
                        this.title = title;
                        this.changed();
                    }
                },
                () => {},
            );
        }
    }

    private async refreshContext(): Promise<void> {
        const q = this.query;
        if (!q) return;
        try {
            const usage = await q.getContextUsage({ detail: 'summary' });
            if (q !== this.query) return;
            this.context = usage;
            // OpenCode's usage route also says what the session has cost so
            // far; Claude Code puts that on the turn's result instead.
            if (typeof usage.cost === 'number') this.cost = usage.cost;
            this.changed();
        } catch {
            // Older versions of Claude Code can't say.
        }
    }

    /** Ask for the context use (and cost) during a turn, at most once every
     * `CONTEXT_TICK`, so a stream of messages doesn't flood the agent. */
    private refreshContextSoon(): void {
        if (this.contextTimer) return;
        const wait = Math.max(this.contextAsked + CONTEXT_TICK - Date.now(), 0);
        if (wait === 0) {
            this.contextAsked = Date.now();
            void this.refreshContext();
            return;
        }
        this.contextTimer = setTimeout(() => {
            this.contextTimer = undefined;
            this.contextAsked = Date.now();
            void this.refreshContext();
        }, wait);
        this.contextTimer.unref();
    }

    /** Ask for the plan's usage limits. */
    async refreshUsage(): Promise<void> {
        const q = this.query;
        if (!q?.getUsage) return;
        try {
            const usage = await q.getUsage();
            if (q !== this.query) return;
            this.usage = usage;
            this.changed();
        } catch {
            // Not available (an API key has no plan limits).
        }
    }

    /** Ask for the provider account's balance, when it has one. */
    async refreshBalance(): Promise<void> {
        try {
            const balance = await this.backend.balance?.(this.cwd);
            if (balance === undefined) return;
            this.balance = balance;
            recordBalanceSample({ at: Date.now(), available: balance.available, currency: balance.currency });
            this.changed();
        } catch {
            // Not available (no account balance behind this agent).
        }
    }

    /** Add a message's content blocks to the conversation. `live` messages
     * (not history) may have changed files. */
    private addContent(role: 'user' | 'assistant', content: unknown, live: boolean): void {
        if (typeof content === 'string') {
            if (role === 'user') this.userText(content);
            else if (content.trim() !== '') this.entries.push({ t: 'Text', text: content });
            return;
        }
        if (!Array.isArray(content)) return;
        for (const block of content as Block[]) {
            switch (block.type) {
                case 'text':
                    if (role === 'user') this.userText(block.text ?? '');
                    else if ((block.text ?? '').trim() !== '') this.entries.push({ t: 'Text', text: block.text ?? '' });
                    break;
                case 'thinking':
                    if ((block.thinking ?? '').trim() !== '') this.entries.push({ t: 'Thinking', text: block.thinking ?? '' });
                    break;
                case 'tool_use': {
                    const input = block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : {};
                    const entry: Extract<Entry, { t: 'Tool' }> = { t: 'Tool', id: block.id ?? '', name: block.name ?? '?', input };
                    this.tools.set(entry.id, entry);
                    this.entries.push(entry);
                    break;
                }
                case 'tool_result': {
                    const tool = this.tools.get(block.tool_use_id ?? '');
                    if (!tool) break;
                    tool.result = { text: resultText(block.content), error: Boolean(block.is_error) };
                    if (live && !tool.result.error) this.toolDone(tool);
                    break;
                }
                case 'image':
                    if (role === 'user') this.entries.push({ t: 'User', text: '[Image]' });
                    break;
            }
        }
    }

    private toolDone(tool: Extract<Entry, { t: 'Tool' }>): void {
        if (/^(?:bash|shell)$/i.test(tool.name)) {
            this.opts.onFiles(undefined);
            return;
        }
        if (!FILE_TOOLS.includes(tool.name)) return;
        const file = tool.input.file_path ?? tool.input.notebook_path ?? tool.input.filePath ?? tool.input.path;
        if (typeof file === 'string') this.opts.onFiles([file]);
    }

    /** A user message from a transcript: slash commands as typed, their
     * output as notices, and what Claude Code adds for the model left out. */
    private userText(raw: string): void {
        const command = /<command-name>([^<]*)<\/command-name>/.exec(raw);
        if (command) {
            const args = /<command-args>([^<]*)<\/command-args>/.exec(raw)?.[1].trim();
            this.entries.push({ t: 'User', text: `${command[1].trim()}${args ? ' ' + args : ''}` });
            return;
        }
        const output = /<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/.exec(raw);
        if (output) {
            if (output[1].trim() !== '') this.entries.push({ t: 'Notice', text: output[1].trim() });
            return;
        }
        const text = raw
            .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
            .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
            .trim();
        if (text === '') return;
        if (/^\[Request interrupted by user[^\]]*\]$/.test(text)) {
            this.noteInterrupted();
            return;
        }
        this.entries.push({ t: 'User', text });
    }

    // ----- Permission and questions -------------------------------------------------

    private readonly canUseTool: CanUseTool = (toolName, input, options) =>
        new Promise<PermissionResult>((resolve) => {
            let done = false;
            const finish = (result: PermissionResult): void => {
                if (done) return;
                done = true;
                this.prompts = this.prompts.filter((p) => p !== prompt);
                resolve(result);
                this.changed();
            };
            let prompt: Prompt;
            if (toolName === 'AskUserQuestion' && Array.isArray(input.questions)) {
                prompt = { t: 'Question', input, questions: input.questions as Question[], current: 0, answers: {}, resolve: finish };
            } else {
                const choices: PermissionChoice[] = [{ label: 'Yes', allow: true }];
                const suggestions = options.suggestions ?? [];
                if (suggestions.length > 0 && !options.suppressAlwaysAllowRule) {
                    choices.push({ label: `Yes, and ${describeUpdates(suggestions)}`, allow: true, updates: suggestions });
                }
                choices.push({ label: 'No', allow: false });
                choices.push({ label: 'No, and tell the agent what to do instead', allow: false, feedback: true });
                prompt = {
                    t: 'Permission',
                    tool: toolName,
                    input,
                    title: options.title ?? `The agent wants to use ${options.displayName ?? toolName}`,
                    description: options.description ?? options.decisionReason,
                    choices,
                    defaultToNo: Boolean(options.defaultToNo),
                    resolve: finish,
                };
            }
            options.signal.addEventListener('abort', () => finish({ behavior: 'deny', message: 'Interrupted' }));
            this.prompts.push(prompt);
            this.changed();
        });

    /** Answer the permission prompt with one of its choices (and, for a
     * `feedback` choice, what the user typed). */
    choose(choice: PermissionChoice, feedback = ''): void {
        const p = this.prompt;
        if (p?.t !== 'Permission') return;
        if (choice.allow) {
            p.resolve({ behavior: 'allow', updatedInput: p.input, updatedPermissions: choice.updates });
        } else if (choice.feedback && feedback.trim() !== '') {
            p.resolve({ behavior: 'deny', message: `The user doesn't want to proceed with this tool use. They said: ${feedback.trim()}` });
        } else {
            // As in the terminal, a plain "no" stops the turn for new
            // instructions.
            p.resolve({ behavior: 'deny', message: "The user doesn't want to proceed with this tool use.", interrupt: true });
            this.entries.push({ t: 'Notice', text: `Denied ${p.tool}` });
        }
    }

    /** Answer the current question of an AskUserQuestion prompt; after the
     * last one, the answers go back to Claude. */
    answer(text: string): void {
        const p = this.prompt;
        if (p?.t !== 'Question') return;
        const q = p.questions[p.current];
        p.answers[q.question] = text;
        p.current++;
        if (p.current < p.questions.length) {
            this.changed();
            return;
        }
        p.resolve({ behavior: 'allow', updatedInput: { ...p.input, answers: p.answers } });
    }

    /** Decline the prompt shown (Esc). */
    dismiss(): void {
        const p = this.prompt;
        if (p?.t === 'Permission') this.choose({ label: 'No', allow: false });
        else p?.resolve({ behavior: 'deny', message: 'The user declined to answer.' });
    }

    private dropPrompts(): void {
        for (const p of [...this.prompts]) p.resolve({ behavior: 'deny', message: 'The session ended' });
    }

    // ----- Controls ------------------------------------------------------------------

    /** Say the turn was interrupted, once: Claude Code says so in the
     * conversation, after what was said before it, and if it doesn't, the
     * turn's result does. */
    private noteInterrupted(): void {
        if (this.interrupting && this.interruptNoted) return;
        this.interruptNoted = this.interrupting;
        this.entries.push({ t: 'Notice', text: 'Interrupted' });
    }

    interrupt(): void {
        if (this.remote) return this.remote.send({ t: 'interrupt' });
        if (this.observing) return this.notice('Interrupt this turn in the original app');
        if (!this.running) return;
        this.dropPrompts();
        this.running = false;
        this.live = undefined;
        const q = this.query;
        if (!q) {
            this.notice('Interrupted');
            return;
        }
        this.interrupting = true;
        this.interruptNoted = false;
        this.changed();
        q.interrupt().catch((e: Error) => this.notice(`Can't interrupt: ${e.message}`, true));
    }

    /** Use another model from the next reply on. */
    setModel(model: string | undefined, label: string): void {
        if (this.remote) return this.remote.send({ t: 'model', args: [model, label] });
        this.model = model;
        this.preset = undefined;
        this.changed();
        this.query?.setModel(model).then(
            () => this.notice(`Model set to ${label}`),
            (e: Error) => this.notice(`Can't change the model: ${e.message}`, true),
        );
    }

    setMode(mode: PermissionMode): void {
        if (this.remote) return this.remote.send({ t: 'mode', args: [mode] });
        const before = this.mode;
        this.mode = mode;
        this.changed();
        if (this.query) this.applyMode(this.query, mode, before);
    }

    private applyMode(query: AgentQuery, mode: PermissionMode, before: PermissionMode | undefined): void {
        query.setPermissionMode(mode).catch((e: Error) => {
            if (this.query !== query || this.mode !== mode) return;
            this.mode = before;
            this.notice(`Can't switch to ${modeLabel(mode, this.backend.id)}: ${e.message}`, true);
        });
    }

    setEffort(effort: EffortLevel | undefined): void {
        if (this.remote) return this.remote.send({ t: 'effort', args: [effort] });
        this.effort = effort;
        this.preset = undefined;
        this.changed();
        this.query?.applyFlagSettings({ effortLevel: effort ?? null }).catch((e: Error) => this.notice(`Can't change the effort: ${e.message}`, true));
    }

    /** Use a preset's model and effort, for this and later turns. */
    applyPreset(name: PresetName, preset: Preset, label: string): void {
        if (this.remote) return this.remote.send({ t: 'preset', args: [name, preset, label] });
        this.model = preset.model;
        this.effort = preset.effort;
        this.preset = name;
        this.changed();
        const q = this.query;
        if (!q) return;
        Promise.all([q.setModel(preset.model), q.applyFlagSettings({ effortLevel: preset.effort ?? null })]).then(
            () => this.notice(`Preset ${name}: ${label}${preset.effort ? `, ${preset.effort} effort` : ''}`),
            (e: Error) => this.notice(`Can't apply the ${name} preset: ${e.message}`, true),
        );
    }

    /** The models the session's backend offers (starting it, to ask, when
     * the backend has no list of its own). */
    async models(): Promise<ModelInfo[]> {
        if (this.backend.models) return this.backend.models(this.cwd);
        const q = await this.ensureStarted();
        return q ? q.supportedModels() : [];
    }

    /** Use another agent backend, starting a new conversation (the two keep
     * their sessions separately). Before anything has been sent, the new
     * agent takes the conversation that is already typed. */
    switchBackend(backend: AgentBackend): void {
        if (backend.id === this.backend.id) return;
        const wasStarted = this.query !== undefined || this.id !== undefined;
        // A message sent while the agent was being chosen is still waiting to
        // start; switching backends mustn't make it look finished.
        const sending = this.running && !wasStarted;
        this.epoch++;
        this.stopQuery();
        if (sending) this.running = true;
        this.backend = backend;
        if (backend.id === 'codex' && this.mode === 'auto') this.mode = 'default';
        if (backend.id === 'codex' && this.mode === 'plan') this.mode = 'dontAsk';
        if (wasStarted) {
            this.id = undefined;
            this.title = 'New session';
            this.entries = [];
            this.loading = false;
            // This is a new conversation too, so its first message may start
            // in the project that is open now.
            this.sent = false;
            this.notice(`Switched to ${backend.label}; this is a new session`);
        }
        this.live = undefined;
        this.activeModel = undefined;
        this.context = undefined;
        this.usage = undefined;
        this.balance = undefined;
        this.lastReply = undefined;
        this.cost = 0;
        void this.refreshBalance();
    }

    /** Stop the session's process, for a backend switch. */
    private stopQuery(): void {
        this.attaching = false;
        this.unpublish?.();
        this.unpublish = undefined;
        for (const update of this.listeners) update();
        this.follower?.abort();
        this.follower = undefined;
        if (this.remote) {
            this.remote.close();
            this.remote = undefined;
            this.prompts = [];
        }
        this.dropPrompts();
        if (this.contextTimer) {
            clearTimeout(this.contextTimer);
            this.contextTimer = undefined;
        }
        this.input?.end();
        if (this.query?.abandon?.() === true) this.id = undefined;
        this.query?.close();
        this.input = undefined;
        this.query = undefined;
        this.running = false;
        this.live = undefined;
        this.status = undefined;
    }

    /** Stop the session's process. It stays on disk, to resume later. */
    close(): void {
        this.closed = true;
        this.stopQuery();
    }
}

/** The parts of a streaming event Wim reads. */
interface StreamEvent {
    type: string;
    content_block?: { type: string };
    delta?: { type: string; text?: string; thinking?: string; partial_json?: string };
}

/** A tool result's text. */
function resultText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return (content as Block[])
        .map((b) => (b.type === 'text' ? (b.text ?? '') : b.type === 'image' ? '[Image]' : ''))
        .filter((s) => s !== '')
        .join('\n');
}

/** What applying permission suggestions does, to finish "Yes, and …". */
export function describeUpdates(updates: readonly PermissionUpdate[]): string {
    const where: Record<string, string> = {
        session: ' for this session',
        localSettings: ' in this project',
        projectSettings: ' in this project (shared settings)',
        userSettings: ' in every project',
    };
    return updates
        .map((u) => {
            switch (u.type) {
                case 'addRules':
                case 'replaceRules': {
                    const rules = u.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ');
                    return `don't ask again for ${rules}${where[u.destination] ?? ''}`;
                }
                case 'setMode':
                    return `switch to ${modeLabel(u.mode)}`;
                case 'addDirectories':
                    return `allow access to ${u.directories.join(', ')}`;
                default:
                    return 'update permissions';
            }
        })
        .join('; ');
}
