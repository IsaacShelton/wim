// OpenCode, through the OpenCode SDK's client. It talks to the local
// OpenCode service (starting one when needed), so a session is an OpenCode
// session with OpenCode's own tools, config and model providers. Its events
// are translated into the same messages the Claude Agent SDK sends, so the
// panel draws both the same way.

import { AccountBalance, AgentBackend, AgentQuery, ContextUsage, HistoryMessage, ModelInfo, PastSession, PermissionResult, SignIn, StartOptions, UsageInfo } from './backend';

/** Wim runs on Node 20 too (its native app does), and OpenCode's client uses
 * `Promise.withResolvers`, which only arrived in Node 22. Add it before the
 * SDK is imported. */
function addPromiseWithResolvers(): void {
    const ctor = Promise as unknown as {
        withResolvers?: <T>() => {
            promise: Promise<T>;
            resolve: (value: T | PromiseLike<T>) => void;
            reject: (reason?: unknown) => void;
        };
    };
    if (typeof ctor.withResolvers === 'function') return;
    ctor.withResolvers = <T>() => {
        let resolve!: (value: T | PromiseLike<T>) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return { promise, resolve, reject };
    };
}
addPromiseWithResolvers();

/** The parts of the OpenCode client backend.ts uses. They are kept loose so
 * the SDK stays an optional dependency, imported only when OpenCode is on. */
type Client = any;

// The SDK is an ES module and Wim is compiled to CommonJS, whose `import()`
// TypeScript would turn into `require()`; this keeps a real `import()`.
const importModule = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<unknown>;

/** The console's balance is in micro-cents: 100,000,000 of them make $1. */
const MICRO_CENTS = 100_000_000;

/** How long a balance is trusted before asking the console again. */
const BALANCE_TTL = 30_000;

/** How often a sign-in's progress is checked, and how long to wait when the
 * provider doesn't say when it expires. */
const SIGN_IN_POLL = 1500;
const SIGN_IN_TIMEOUT = 10 * 60_000;

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The console refuses requests that don't look like a browser's. */
const CONSOLE_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

/** One of the console's account routes, from the URL its credential names. */
function consoleUrl(server: unknown, route: string): string {
    const base = typeof server === 'string' && server !== '' ? server : 'https://opencode.ai/console';
    return `${base.replace(/\/+$/, '')}${route}`;
}

let loaded: Promise<{ client: Client; service: Client }> | undefined;

function load(): Promise<{ client: Client; service: Client }> {
    loaded ??= Promise.all([importModule('@opencode/client'), importModule('@opencode/client/service')]).then(([client, service]) => ({
        client: client as Client,
        service: service as Client,
    }));
    return loaded;
}

/** A model as OpenCode's prompt and session routes want it. */
interface ModelRef {
    providerID: string;
    id: string;
    variant?: string;
}

/** Split a model choice (`anthropic/claude-opus-5-5`) into the provider and
 * model OpenCode names separately. */
function parseModel(value: string | undefined): ModelRef | undefined {
    if (value === undefined) return undefined;
    const at = value.indexOf('/');
    if (at <= 0 || at === value.length - 1) return undefined;
    return { providerID: value.slice(0, at), id: value.slice(at + 1) };
}

function modelValue(m: { providerID?: string; modelID?: string; id?: string }): string {
    const model = m.modelID ?? m.id ?? '';
    return m.providerID ? `${m.providerID}/${model}` : model;
}

/** How many tokens a step used: its prompt (cached or not) and whatever it
 * added. OpenCode's session totals add up every request in the session, so
 * they grow far past the model's window; a message's own usage is what is in
 * context after that step. */
function stepTokens(usage: any): number {
    return (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.reasoning ?? 0) + (usage?.cache?.read ?? 0) + (usage?.cache?.write ?? 0);
}

/** The tokens in context now, from the newest assistant message that has
 * usage (the newest one may still be streaming), and the model that ran it. */
export function contextFromMessages(messages: any[]): { tokens: number; model?: ModelRef } {
    for (const message of messages) {
        if (!message?.tokens) continue;
        return { tokens: stepTokens(message.tokens), model: message.model };
    }
    return { tokens: 0 };
}

function contentText(content: any): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map((c) => (c?.type === 'text' ? (c.text ?? '') : c?.type === 'file' ? `[${c.name ?? 'File'}]` : ''))
        .filter((s: string) => s !== '')
        .join('\n');
}

/** Point a sign-in failure at the panel's `/login`, unless the message
 * already says so (OpenCode's own text mentions it sometimes). */
function withSignInHint(message: string): string {
    const aboutSignIn = /\b(?:auth(?:entication|orization|enticate)?|oauth|credentials?|sign[ -]?in|signed out|reconnect)\b/i.test(message);
    return aboutSignIn && !/\/login/.test(message) ? `${message} (run /login to sign in again)` : message;
}

/** A user message's text and images, as the panel's channel carries them. */
function promptContent(content: any): { text: string; files: { data: string; mime: string; name?: string; source: { type: 'inline' } }[] } {
    if (typeof content === 'string') return { text: content, files: [] };
    if (!Array.isArray(content)) return { text: '', files: [] };
    const text: string[] = [];
    const files: { data: string; mime: string; name?: string; source: { type: 'inline' } }[] = [];
    for (const block of content) {
        if (block?.type === 'text') text.push(block.text ?? '');
        else if (block?.type === 'image' && block.source?.type === 'base64') {
            files.push({ data: block.source.data, mime: block.source.media_type, source: { type: 'inline' } });
        }
    }
    return { text: text.join('\n'), files };
}

/** How often, and how far apart, to ask again when OpenCode answers with no
 * models. A location that hasn't been used in a while has its services
 * unloaded; the first request boots them, but can finish before the provider
 * and model lists have loaded, and so comes back empty. */
const MODEL_ATTEMPTS = 20;
const MODEL_RETRY_DELAY = 50;

/** OpenCode's model list for `dir`, waiting out that first empty answer. */
async function listModelData(host: any, dir: string, types?: string[]): Promise<any[]> {
    const params = types ? { location: { directory: dir }, types } : { location: { directory: dir } };
    for (let i = 0; i < MODEL_ATTEMPTS; i++) {
        const data = (await host.model.list(params))?.data ?? [];
        if (data.length > 0) return data;
        if (i < MODEL_ATTEMPTS - 1) await delay(MODEL_RETRY_DELAY);
    }
    return [];
}

/** OpenCode, through the OpenCode SDK. */
export class OpenCodeBackend implements AgentBackend {
    readonly id = 'opencode';
    readonly label = 'OpenCode';
    private hostPromise: Promise<Client> | undefined;
    private readonly modelsByDir = new Map<string, ModelInfo[]>();
    private balanceCache: { at: number; balance: AccountBalance } | undefined;
    private readonly connect?: () => Promise<Client>;

    constructor(connect?: () => Promise<Client>) {
        this.connect = connect;
    }

    private async startService(): Promise<Client> {
        const { client, service } = await load();
        // The client talks to a local OpenCode service, starting one when
        // none is running. It is shared with the opencode CLI.
        const endpoint = await service.Service.ensure();
        return client.OpenCode.make({ baseUrl: endpoint.url, headers: service.Service.headers(endpoint) });
    }

    private host(): Promise<Client> {
        this.hostPromise ??= (this.connect ? this.connect() : this.startService()).catch((e: Error) => {
            this.hostPromise = undefined;
            throw new Error(`OpenCode isn't available: ${e.message} (install @opencode/client and the opencode CLI, or turn opencode.enabled off)`);
        });
        return this.hostPromise;
    }

    async models(dir: string): Promise<ModelInfo[]> {
        const cached = this.modelsByDir.get(dir);
        if (cached && cached.length > 0) return cached;
        const host = await this.host();
        const data = await listModelData(host, dir, ['chat']);
        const models: ModelInfo[] = data
            .filter((m: any) => m.enabled !== false)
            .map((m: any) => ({
                value: modelValue(m),
                resolvedModel: m.modelID,
                displayName: m.name ?? m.modelID,
                description: `${m.providerID ?? 'unknown provider'} · ${m.modelID ?? ''}${m.status && m.status !== 'active' ? ` · ${m.status}` : ''}`,
            }));
        // Don't remember an empty list: the next ask can try again once the
        // service has finished booting.
        if (models.length > 0) this.modelsByDir.set(dir, models);
        return models;
    }

    /** What is left of the signed-in Console workspace's balance. OpenCode's
     * API has no balance route yet, so this asks the console's billing route
     * with the credential OpenCode saved, as its billing page does. */
    async balance(dir: string): Promise<AccountBalance | undefined> {
        const now = Date.now();
        if (this.balanceCache && now - this.balanceCache.at < BALANCE_TTL) return this.balanceCache.balance;
        const balance = await this.consoleBalance(dir);
        // A failed read isn't kept, so the next ask can try again.
        if (balance) this.balanceCache = { at: now, balance };
        return balance;
    }

    private async consoleBalance(dir: string): Promise<AccountBalance | undefined> {
        try {
            const host = await this.host();
            const credentials = await host.credential.list();
            const credential = (credentials ?? []).find(
                (c: any) => c?.active !== false && c?.integrationID === 'opencode' && typeof c?.value?.access === 'string' && c.value.access !== '',
            );
            if (!credential) return undefined;
            const value = credential.value;
            const metadata = value.metadata ?? {};
            let org = typeof metadata.orgID === 'string' ? metadata.orgID : undefined;
            if (!org) {
                const limits = await host.experimental.usage.limits({ location: { directory: dir } }).catch(() => undefined);
                org = limits?.data?.workspace?.id;
            }
            if (!org) return undefined;
            const response = await fetch(consoleUrl(metadata.server, '/api/billing/status'), {
                headers: {
                    authorization: `Bearer ${value.access}`,
                    'x-org-id': org,
                    accept: 'application/json',
                    'user-agent': CONSOLE_USER_AGENT,
                },
            });
            if (!response.ok) return undefined;
            const info = (await response.json()) as { availableMicroCents?: string | number; balanceMicroCents?: string | number };
            const micro = Number(info.availableMicroCents ?? info.balanceMicroCents);
            if (!Number.isFinite(micro)) return undefined;
            return { available: micro / MICRO_CENTS, currency: 'USD' };
        } catch {
            // No console sign-in (or no balance route): there is nothing to show.
            return undefined;
        }
    }

    /** Sign in again through OpenCode's own device flow. This is for a saved
     * console session whose refresh token the server no longer accepts:
     * OpenCode refreshes on its own while the token is good, so only a new
     * sign-in can replace one that was revoked. */
    async signIn(dir: string): Promise<SignIn> {
        const host = await this.host();
        // The console's method is `device`; ask what the integration offers,
        // but don't fail just because the list can't be read while signed out.
        let methodID = 'device';
        try {
            const integration = await host.integration.get({ integrationID: 'opencode' });
            const methods: any[] = integration?.data?.methods ?? [];
            const method = methods.find((m: any) => m?.type === 'oauth' && m.id === 'device') ?? methods.find((m: any) => m?.type === 'oauth');
            if (typeof method?.id === 'string') methodID = method.id;
        } catch {
            // The fallback is the console's own method.
        }
        const started = await host.integration.oauth.connect({
            integrationID: 'opencode',
            methodID,
            location: { directory: dir },
        });
        const attempt = started?.data;
        if (typeof attempt?.attemptID !== 'string' || typeof attempt?.url !== 'string') throw new Error("OpenCode didn't start a sign-in");
        return {
            url: attempt.url,
            instructions: typeof attempt.instructions === 'string' ? attempt.instructions : '',
            done: this.waitForSignIn(host, dir, attempt),
        };
    }

    /** Watch a sign-in until it completes, fails or expires. New credentials
     * make the old model list and balance stale, so both are forgotten. */
    private async waitForSignIn(host: Client, dir: string, attempt: any): Promise<boolean> {
        const deadline = typeof attempt.time?.expires === 'number' ? attempt.time.expires : Date.now() + SIGN_IN_TIMEOUT;
        const cancel = (): Promise<unknown> =>
            host.integration.oauth.cancel({ integrationID: 'opencode', attemptID: attempt.attemptID, location: { directory: dir } }).catch(() => undefined);
        while (Date.now() < deadline) {
            await delay(SIGN_IN_POLL);
            try {
                const result = await host.integration.oauth.status({
                    integrationID: 'opencode',
                    attemptID: attempt.attemptID,
                    location: { directory: dir },
                });
                const status = result?.data?.status;
                if (status === 'complete') {
                    this.modelsByDir.clear();
                    this.balanceCache = undefined;
                    return true;
                }
                if (status === 'failed' || status === 'expired') {
                    await cancel();
                    return false;
                }
            } catch {
                // A transient error: keep watching until the attempt expires.
            }
        }
        await cancel();
        return false;
    }

    private async ref(dir: string, value: string | undefined): Promise<ModelRef | undefined> {
        const parsed = parseModel(value);
        if (parsed) return parsed;
        if (value === undefined) return undefined;
        // A bare id (an OpenCode name, or a preset's Claude alias): find the
        // model it names.
        const models = await this.models(dir);
        const match = models.find((m) => m.value === value || m.resolvedModel === value || m.value.endsWith(`/${value}`));
        return match ? parseModel(match.value) : undefined;
    }

    async start(opts: StartOptions): Promise<AgentQuery> {
        const host = await this.host();
        let id = opts.resume;
        let model = await this.ref(opts.cwd, opts.model);
        if (id === undefined) {
            const session = await host.session.create({
                location: { directory: opts.cwd },
                model,
            });
            id = session.id;
            if (model === undefined && session.model) model = { providerID: session.model.providerID, id: session.model.id };
        } else if (model === undefined) {
            const session = await host.session.get({ sessionID: id }).catch(() => undefined);
            if (session?.model) model = { providerID: session.model.providerID, id: session.model.id };
        }
        const sessionID = id;
        if (sessionID === undefined) throw new Error("OpenCode didn't make a session");
        const query = new OpenCodeQuery(host, sessionID, opts);
        query.begin(model);
        return query;
    }

    async runningSessions(dir: string): Promise<PastSession[]> {
        if (!this.connect && !this.hostPromise) {
            const { client, service } = await load();
            const endpoint = await service.Service.discover();
            if (!endpoint) return [];
            this.hostPromise ??= Promise.resolve(client.OpenCode.make({ baseUrl: endpoint.url, headers: service.Service.headers(endpoint) }));
        }
        const host = await this.host();
        const active = await host.session.active();
        const sessions = await Promise.all(Object.keys(active).filter(id => active[id]?.type === 'running')
            .map(sessionID => host.session.get({ sessionID }).catch(() => undefined)));
        return sessions.filter(s => s?.location?.directory === dir && !s.parentID)
            .map(s => ({ id: s.id, title: s.title ?? s.id, modified: s.time?.busy ?? s.time?.updated ?? 0 }));
    }

    async listSessions(dir: string): Promise<PastSession[]> {
        const host = await this.host();
        const result = await host.session.list({ directory: dir, limit: 100 });
        return (result?.data ?? [])
            .filter((s: any) => !s.parentID)
            .map((s: any) => ({
                id: s.id,
                title: s.title ?? s.id,
                modified: s.time?.updated ?? s.time?.created ?? 0,
            }));
    }

    async history(id: string): Promise<HistoryMessage[]> {
        const host = await this.host();
        const result = await host.message.list({ sessionID: id, order: 'asc' });
        const messages: HistoryMessage[] = [];
        // Oldest first, so the conversation reads top to bottom. OpenCode can
        // return newest first; `order: 'asc'` asks otherwise, and sorting
        // keeps it right regardless.
        const ordered = [...(result?.data ?? [])].sort((a: any, b: any) => (a?.time?.created ?? 0) - (b?.time?.created ?? 0));
        for (const m of ordered) {
            if (m.type === 'user') {
                const content: any[] = [{ type: 'text', text: m.text ?? '' }];
                for (let i = 0; i < (m.files?.length ?? 0); i++) content.push({ type: 'image' });
                messages.push({ type: 'user', message: { role: 'user', content }, parentToolUseId: null });
            } else if (m.type === 'assistant') {
                const content: any[] = [];
                const results: any[] = [];
                for (const c of m.content ?? []) {
                    if (c.type === 'text' && (c.text ?? '').trim() !== '') content.push({ type: 'text', text: c.text });
                    else if (c.type === 'reasoning' && (c.text ?? '').trim() !== '') content.push({ type: 'thinking', thinking: c.text });
                    else if (c.type === 'tool') {
                        const state = c.state ?? {};
                        const input = typeof state.input === 'object' && state.input !== null ? state.input : {};
                        content.push({ type: 'tool_use', id: c.id, name: c.name ?? 'tool', input });
                        if (state.status === 'completed' || state.status === 'error') {
                            results.push({
                                type: 'tool_result',
                                tool_use_id: c.id,
                                content: contentText(state.content),
                                is_error: state.status === 'error',
                            });
                        }
                    }
                }
                if (content.length > 0) messages.push({ type: 'assistant', message: { role: 'assistant', content }, parentToolUseId: null });
                if (results.length > 0) messages.push({ type: 'user', message: { role: 'user', content: results }, parentToolUseId: null });
            }
        }
        return messages;
    }

    async title(id: string): Promise<string | undefined> {
        const host = await this.host();
        const session = await host.session.get({ sessionID: id });
        return session?.title;
    }
}

/** One OpenCode session, as the panel's query. OpenCode's events become the
 * Claude Agent SDK's messages, and its permission requests become the
 * panel's prompts. */
class OpenCodeQuery implements AgentQuery {
    private readonly queue: any[] = [];
    private waiting: ((r: IteratorResult<any>) => void) | undefined;
    private ended = false;
    private closed = false;
    private readonly abort = new AbortController();
    private readonly requests = new Set<string>();
    private readonly toolNames = new Map<string, string>();
    private events: AsyncIterator<any> | undefined;
    private cost = 0;
    /** A message is being worked on, until execution ends. */
    private turnOpen = false;
    /** A message has been given to OpenCode, so the session isn't empty. */
    private prompted = false;

    constructor(
        private readonly host: Client,
        private readonly sessionID: string,
        private readonly opts: StartOptions,
    ) {}

    /** Start listening, and start sending what the panel sends. */
    begin(model: ModelRef | undefined): void {
        this.emit({ type: 'system', subtype: 'init', session_id: this.sessionID, model: model ? `${model.providerID}/${model.id}` : '', permissionMode: this.opts.permissionMode ?? 'default' });
        this.prompted = this.opts.resume !== undefined;
        this.turnOpen = !!this.opts.attach;
        void this.subscribe();
        if (this.turnOpen) void this.catchUp();
        void this.pump();
    }

    private async catchUp(): Promise<void> {
        const sessionID = this.sessionID;
        try {
            const active = await this.host.session.active();
            if (!this.turnOpen || this.closed) return;
            if (!active[sessionID]) return this.finishTurn();
            const pending = await this.host.permission.list({ sessionID });
            if (!this.turnOpen || this.closed) return;
            for (const request of pending) this.handle({ type: 'permission.asked', data: request });
            const forms = await this.host.session.form.list({ sessionID });
            if (!this.turnOpen || this.closed) return;
            for (const form of forms) this.handle({ type: 'form.created', data: { form } });
        } catch {
            // Older services only deliver new requests on the event stream.
        }
    }

    private emit(message: any): void {
        if (this.closed) return;
        const waiting = this.waiting;
        this.waiting = undefined;
        if (waiting) waiting({ value: message, done: false });
        else this.queue.push(message);
    }

    /** End a turn, as the panel's result message does. OpenCode says a turn
     * is over with `session.execution.succeeded` (or failed/interrupted),
     * not `session.idle`, so both are accepted but only one counts. */
    private finishTurn(failure?: string): void {
        if (!this.turnOpen) return;
        this.turnOpen = false;
        this.emit({
            type: 'result',
            subtype: failure ? 'error_during_execution' : 'success',
            is_error: false,
            result: failure ?? '',
            total_cost_usd: this.cost,
        });
    }

    private finish(): void {
        if (this.ended) return;
        this.ended = true;
        const waiting = this.waiting;
        this.waiting = undefined;
        waiting?.({ value: undefined, done: true });
    }

    [Symbol.asyncIterator](): AsyncIterator<any> {
        return {
            next: () => {
                if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift()!, done: false });
                if (this.ended) return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve) => {
                    this.waiting = resolve;
                });
            },
            return: () => {
                this.finish();
                return Promise.resolve({ value: undefined, done: true });
            },
        };
    }

    /** Send the panel's messages to OpenCode. */
    private async pump(): Promise<void> {
        try {
            for await (const message of this.opts.prompt) {
                if (this.closed) break;
                const { text, files } = promptContent(message.message?.content);
                this.turnOpen = true;
                this.prompted = true;
                await this.host.session.prompt({
                    sessionID: this.sessionID,
                    text,
                    files: files.length > 0 ? files : undefined,
                });
            }
        } catch (e) {
            if (!this.closed) {
                const why = withSignInHint(`OpenCode couldn't take the message: ${(e as Error).message}`);
                this.emit({ type: 'system', subtype: 'informational', content: why, level: 'error' });
                this.finishTurn(why);
            }
        }
    }

    /** Read OpenCode's events for this session. */
    private async subscribe(): Promise<void> {
        try {
            const events = this.host.event.subscribe();
            const iterator = events[Symbol.asyncIterator]() as AsyncIterator<any>;
            this.events = iterator;
            while (!this.closed) {
                const next = await iterator.next();
                if (next.done) return this.finish();
                this.handle(next.value);
            }
        } catch (e) {
            if (!this.closed) {
                this.finishTurn((e as Error).message);
                this.finish();
            }
        }
    }

    private forSession(event: any): boolean {
        const data = event?.data;
        return data?.sessionID === this.sessionID || data?.form?.sessionID === this.sessionID;
    }

    private handle(event: any): void {
        if (!this.forSession(event)) return;
        const data = event.data;
        switch (event.type) {
            case 'session.execution.started':
                this.turnOpen = true;
                break;
            case 'session.execution.succeeded':
                this.finishTurn();
                break;
            case 'session.execution.failed': {
                const why = withSignInHint(data.error?.message ?? 'OpenCode stopped by an error');
                this.emit({ type: 'system', subtype: 'informational', content: why, level: 'error' });
                this.finishTurn(why);
                break;
            }
            case 'session.execution.interrupted':
                this.finishTurn();
                break;
            case 'session.retry.scheduled':
                this.emit({ type: 'system', subtype: 'api_retry', attempt: data.attempt, max_retries: 99 });
                break;
            case 'session.status':
                if (data.status?.type === 'idle') this.finishTurn();
                if (data.status?.type === 'retry') this.emit({ type: 'system', subtype: 'api_retry', attempt: data.status.attempt, max_retries: 99 });
                break;
            case 'session.step.started':
                // The model was set when the session started (or switched).
                break;
            case 'session.text.started':
                this.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start' } });
                this.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', content_block: { type: 'text' } } });
                break;
            case 'session.text.delta':
                this.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: data.delta } } });
                break;
            case 'session.text.ended':
                if ((data.text ?? '').trim() !== '') this.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: data.text }] } });
                break;
            case 'session.reasoning.started':
                this.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start' } });
                this.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', content_block: { type: 'thinking' } } });
                break;
            case 'session.reasoning.delta':
                this.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: data.delta } } });
                break;
            case 'session.reasoning.ended':
                if ((data.text ?? '').trim() !== '') this.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'thinking', thinking: data.text }] } });
                break;
            case 'session.tool.input.started':
                this.toolNames.set(data.id, data.name);
                break;
            case 'session.tool.called': {
                const name = data.name ?? this.toolNames.get(data.id) ?? 'tool';
                this.toolNames.set(data.id, name);
                this.emit({
                    type: 'assistant',
                    parent_tool_use_id: null,
                    message: { content: [{ type: 'tool_use', id: data.id, name, input: data.input ?? {} }] },
                });
                break;
            }
            case 'session.tool.success':
                this.emit({
                    type: 'user',
                    parent_tool_use_id: null,
                    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: data.id, content: contentText(data.content), is_error: false }] },
                });
                break;
            case 'session.tool.failed':
                this.emit({
                    type: 'user',
                    parent_tool_use_id: null,
                    message: {
                        role: 'user',
                        content: [{ type: 'tool_result', tool_use_id: data.id, content: data.error?.message ?? contentText(data.content), is_error: true }],
                    },
                });
                break;
            case 'session.usage.updated':
                if (typeof data.cost === 'number') this.cost = data.cost;
                break;
            case 'session.compaction.started':
                this.emit({ type: 'system', subtype: 'status', status: 'compacting' });
                break;
            case 'session.compaction.ended':
                this.emit({ type: 'system', subtype: 'compact_boundary' });
                break;
            case 'session.compaction.failed':
                this.emit({ type: 'system', subtype: 'status', status: null });
                this.emit({ type: 'system', subtype: 'informational', content: `Compaction failed: ${data.error?.message ?? ''}`, level: 'warning' });
                break;
            case 'permission.asked':
                if (this.requests.has(data.id)) break;
                this.requests.add(data.id);
                void this.askPermission(data);
                break;
            case 'form.created':
                if (this.requests.has(data.form.id)) break;
                this.requests.add(data.form.id);
                void this.askForm(data.form);
                break;
            case 'session.idle':
                this.finishTurn();
                break;
        }
    }

    /** Ask the panel for permission, then tell OpenCode. */
    private async askPermission(data: any): Promise<void> {
        const resources = Array.isArray(data.resources) ? data.resources : [];
        const input = { ...(data.metadata ?? {}), resources };
        let result: PermissionResult | null | undefined;
        try {
            result = await this.opts.canUseTool(data.action, input, {
                signal: this.abort.signal,
                toolUseID: data.id,
                requestId: data.id,
                title: `The agent wants to use ${data.action}`,
                description: [resources.join(', '), data.message].filter(Boolean).join(' — '),
                displayName: data.action,
            });
        } catch {
            return;
        }
        if (this.closed || !result) return;
        try {
            if (result.behavior === 'allow') {
                await this.host.permission.reply({
                    sessionID: this.sessionID,
                    requestID: data.id,
                    decision: result.updatedPermissions && result.updatedPermissions.length > 0 ? 'always' : 'once',
                });
            } else {
                await this.host.permission.reply({
                    sessionID: this.sessionID,
                    requestID: data.id,
                    decision: 'reject',
                    message: result.message,
                });
            }
        } catch {
            // The request was withdrawn (interrupted, say).
        }
    }

    /** OpenCode's forms are questions: ask them through the panel's prompt. */
    private async askForm(form: any): Promise<void> {
        const fields = (form?.fields ?? []).filter((f: any) => !f.hidden && f.type !== 'external');
        if (fields.length === 0) return;
        const questions = fields.map((f: any) => ({
            question: f.title ?? f.key,
            header: (f.title ?? f.key).slice(0, 24),
            options: (f.options ?? []).map((o: any) => ({ label: o.label ?? o.value, description: o.description ?? '' })),
            multiSelect: f.type === 'multiselect',
        }));
        let result: PermissionResult | null | undefined;
        try {
            result = await this.opts.canUseTool('AskUserQuestion', { questions, formID: form.id }, { signal: this.abort.signal, toolUseID: form.id, requestId: form.id });
        } catch {
            return;
        }
        if (this.closed || !result) return;
        if (result.behavior !== 'allow') {
            await this.host.session.form.cancel({ sessionID: this.sessionID, formID: form.id }).catch(() => {});
            return;
        }
        const answers = (result.updatedInput?.answers ?? {}) as Record<string, string>;
        const answer: Record<string, string | string[]> = {};
        for (const f of fields) {
            const value = answers[f.title ?? f.key];
            if (value === undefined) continue;
            const options = f.options ?? [];
            if (f.type === 'multiselect') {
                answer[f.key] = value
                    .split(',')
                    .map((s) => s.trim())
                    .map((label) => options.find((o: any) => (o.label ?? o.value) === label)?.value ?? label);
            } else {
                answer[f.key] = options.find((o: any) => (o.label ?? o.value) === value)?.value ?? value;
            }
        }
        await this.host.session.form.reply({ sessionID: this.sessionID, formID: form.id, answer }).catch(() => {});
    }

    interrupt(): Promise<unknown> {
        return this.host.session.interrupt({ sessionID: this.sessionID });
    }

    async setModel(model?: string): Promise<void> {
        const ref = model === undefined ? undefined : await this.modelRef(model);
        if (!ref) return;
        await this.host.session.switchModel({ sessionID: this.sessionID, model: ref });
    }

    private async modelRef(value: string): Promise<ModelRef | undefined> {
        const parsed = parseModel(value);
        if (parsed) return parsed;
        const data = await listModelData(this.host, this.opts.cwd);
        const match = data.find((m: any) => m.modelID === value || m.name === value || `${m.providerID}/${m.modelID}`.endsWith(`/${value}`));
        return match ? { providerID: match.providerID, id: match.modelID } : undefined;
    }

    async setPermissionMode(): Promise<void> {
        // OpenCode decides its own permissions; its requests come to the
        // panel as prompts.
    }

    async applyFlagSettings(): Promise<void> {
        // OpenCode has no effort setting of its own.
    }

    async supportedModels(): Promise<ModelInfo[]> {
        const data = await listModelData(this.host, this.opts.cwd, ['chat']);
        return data.map((m: any) => ({
            value: modelValue(m),
            resolvedModel: m.modelID,
            displayName: m.name ?? m.modelID,
            description: `${m.providerID ?? ''} · ${m.modelID ?? ''}`,
        }));
    }

    async getContextUsage(): Promise<ContextUsage> {
        const session = await this.host.session.get({ sessionID: this.sessionID });
        // A session's own token totals are every request it ever made, which
        // is far more than the window; the last completed step says how full
        // the context is now.
        const recent = await this.host.message.list({ sessionID: this.sessionID, type: 'assistant', limit: 20, order: 'desc' });
        const { tokens, model: used } = contextFromMessages(recent?.data ?? []);
        const ref = used ?? session?.model;
        const models = await listModelData(this.host, this.opts.cwd);
        const model = models.find((m: any) => ref && m.providerID === ref.providerID && (m.modelID === ref.id || m.id === ref.id));
        const maxTokens = model?.limit?.context ?? 200000;
        return {
            categories: [
                { id: 'messages', name: 'Messages', tokens, color: '', kind: 'used' },
                { id: 'free_space', name: 'Free space', tokens: Math.max(maxTokens - tokens, 0), color: '', kind: 'free' },
            ],
            totalTokens: tokens,
            maxTokens,
            percentage: (tokens / Math.max(maxTokens, 1)) * 100,
            cost: typeof session?.cost === 'number' ? session.cost : undefined,
        } as unknown as ContextUsage;
    }

    async getUsage(): Promise<UsageInfo> {
        const result = await this.host.experimental.usage.limits({ location: { directory: this.opts.cwd } });
        const info = result?.data;
        if (!info) throw new Error('No usage limits');
        const meter = (m: any) => (m ? { utilization: m.percent, resets_at: new Date(m.resetsAt).toISOString() } : null);
        return {
            session: {},
            subscription_type: info.workspace?.name ?? 'opencode',
            rate_limits_available: Boolean(info.go),
            rate_limits: info.go
                ? {
                      five_hour: meter(info.go.rolling),
                      seven_day: meter(info.go.weekly),
                      seven_day_opus: null,
                      seven_day_sonnet: null,
                      model_scoped: [],
                  }
                : null,
            behaviors: null,
        } as unknown as UsageInfo;
    }

    /** The session was made for a message that never reached it (a start
     * that was replaced, say): delete the empty session instead of leaving
     * `ses_...` behind in OpenCode's session list. */
    abandon(): boolean {
        if (this.prompted) return false;
        void this.host.session.remove({ sessionID: this.sessionID }).catch(() => {});
        return true;
    }

    close(): void {
        this.closed = true;
        this.abort.abort();
        void this.events?.return?.({ value: undefined, done: true });
        this.events = undefined;
        this.finish();
    }
}
