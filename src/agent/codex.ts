// Codex app-server v2 over newline-delimited JSON-RPC. The CLI owns
// authentication and persistence. No OpenAI package is needed in Wim.
import { codexSessions } from './external';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AgentBackend, AgentQuery, ContextUsage, EffortLevel, HistoryMessage, ModelInfo, PermissionMode, SDKMessage, StartOptions, UsageInfo } from './backend';
import { Channel } from './session';

type Json = Record<string, any>;

class Server {
    private readonly child;
    private next = 0;
    private readonly pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
    private stopped?: Error;
    event?: (message: Json) => void;
    onStop?: (error: Error) => void;

    constructor(cwd: string, stderr?: StartOptions['stderr']) {
        // A Finder launch may lack ChatGPT's CLI directory. Prefer any
        // user-installed codex, and only extend the child process's PATH.
        const env = { ...process.env };
        if (process.platform === 'darwin') {
            const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS';
            env.PATH = [env.PATH || '/usr/bin:/bin', bundled, '/Applications/Codex.app/Contents/Resources'].join(':');
        }
        this.child = spawn('codex', ['app-server'], { cwd, env, stdio: 'pipe' });
        this.child.stderr.on('data', data => stderr?.(String(data)));
        this.child.on('error', error => this.close(error));
        this.child.stdin.on('error', error => this.close(error));
        this.child.on('close', () => this.close());
        createInterface({ input: this.child.stdout }).on('line', line => {
            let message: Json;
            try {
                message = JSON.parse(line);
            } catch {
                this.close(new Error('Invalid response from Codex'));
                return;
            }
            if (message.method) {
                if (message.id !== undefined && !this.event) this.unsupported(message.id);
                else this.event?.(message);
                return;
            }
            const call = this.pending.get(message.id);
            this.pending.delete(message.id);
            if (message.error) call?.reject(new Error(message.error.message));
            else call?.resolve(message.result);
        });
    }

    close(error = new Error('Codex app-server stopped')): void {
        if (this.stopped) return;
        this.stopped = error;
        this.child.stdin.end();
        this.child.kill();
        for (const call of this.pending.values()) call.reject(error);
        this.pending.clear();
        this.onStop?.(error);
    }

    write(message: Json): void {
        if (!this.stopped) this.child.stdin.write(JSON.stringify(message) + '\n');
    }

    unsupported(id: number | string): void {
        this.write({ id, error: { code: -32601, message: 'Unsupported Codex request' } });
    }

    async call(method: string, params: Json = {}): Promise<Json> {
        if (this.stopped) throw this.stopped;
        const id = ++this.next;
        const timer = setTimeout(() => {
            const error = new Error('Codex timed out on ' + method);
            if (method === 'account/rateLimits/read') this.pending.get(id)?.reject(error);
            else this.close(error);
        }, 30000);
        try {
            return await new Promise<Json>((resolve, reject) => {
                this.pending.set(id, { resolve, reject });
                this.write({ id, method, params });
            });
        } finally {
            this.pending.delete(id);
            clearTimeout(timer);
        }
    }

    async initialize(): Promise<void> {
        await this.call('initialize', { clientInfo: { name: 'wim', title: 'Wim', version: '1.0' } });
        this.write({ method: 'initialized' });
    }
}

function title(thread: Json): string {
    return thread.name || thread.preview || thread.id;
}

/** The panel's permission choices, expressed as Codex's approval and sandbox
 * policies. Approval and sandbox are separate: `never` alone doesn't grant
 * access outside the sandbox. */
export function permissionsForMode(mode: PermissionMode, cwd: string): { approvalPolicy: string; sandboxPolicy: Json } {
    if (mode === 'bypassPermissions') {
        return { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } };
    }
    if (mode === 'acceptEdits') {
        return { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false } };
    }
    if (mode === 'plan' || mode === 'dontAsk') {
        return { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
    }
    return { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
}

// Use the same translation for replay and completed items in a live turn.
function messages(item: Json): HistoryMessage[] {
    const message = (type: HistoryMessage['type'], content: unknown) => ({ type, message: { role: type, content }, parentToolUseId: null });
    switch (item.type) {
        case 'userMessage':
            return [message('user', item.content.map((part: Json) => part.type === 'text' ? part : { type: 'image' }))];
        case 'agentMessage':
        case 'plan':
            return [message('assistant', item.text)];
        case 'reasoning':
            return [message('assistant', [{ type: 'thinking', thinking: item.summary?.join('\n') }])];
        case 'commandExecution':
        case 'fileChange':
        case 'mcpToolCall': {
            const failed = item.status !== 'completed' || Boolean(item.exitCode);
            const tools = item.type === 'fileChange'
                ? item.changes.map((change: Json) => ({ name: 'Edit', input: { file_path: change.path }, output: change.diff }))
                : item.type === 'commandExecution'
                  ? [{ name: 'Bash', input: { command: item.command }, output: item.aggregatedOutput }]
                  : [{ name: item.tool, input: item.arguments, output: JSON.stringify(item.error ?? item.result) }];
            return tools.flatMap((tool: Json, index: number) => {
                const id = item.id + ':' + index;
                return [
                    message('assistant', [{ type: 'tool_use', id, name: tool.name, input: tool.input }]),
                    message('user', [{ type: 'tool_result', tool_use_id: id, content: tool.output ?? '', is_error: failed }]),
                ];
            });
        }
        default:
            return [];
    }
}

export class CodexBackend implements AgentBackend {
    readonly id = 'codex';
    readonly label = 'Codex';

    private async read(dir: string, method: string, params: Json): Promise<Json> {
        const server = new Server(dir);
        try {
            await server.initialize();
            return await server.call(method, params);
        } finally {
            server.close();
        }
    }

    async models(dir: string): Promise<ModelInfo[]> {
        const { data } = await this.read(dir, 'model/list', { limit: 100 });
        return data.filter((m: Json) => !m.hidden).map((m: Json) => ({
            value: m.model, displayName: m.displayName, description: m.description,
        }));
    }

    runningSessions(dir: string) {
        return codexSessions(dir);
    }

    async listSessions(dir: string) {
        const { data } = await this.read(dir, 'thread/list', { cwd: dir, limit: 100, sortKey: 'updated_at', sourceKinds: ['cli', 'vscode', 'appServer'] });
        return data.filter((t: Json) => t.cwd === dir).map((t: Json) => ({
            id: t.id, title: title(t), modified: t.updatedAt * 1000, branch: t.gitInfo?.branch,
        }));
    }

    async title(id: string, dir: string): Promise<string> {
        return title((await this.read(dir, 'thread/read', { threadId: id })).thread);
    }

    async history(id: string, dir: string): Promise<HistoryMessage[]> {
        const { thread } = await this.read(dir, 'thread/read', { threadId: id, includeTurns: true });
        return thread.turns.flatMap((turn: Json) => turn.items.flatMap(messages));
    }

    async start(opts: StartOptions): Promise<AgentQuery> {
        const server = new Server(opts.cwd, opts.stderr);
        try {
            await server.initialize();
            const mode = opts.permissionMode ?? 'default';
            const { approvalPolicy, sandboxPolicy } = permissionsForMode(mode, opts.cwd);
            const sandbox = sandboxPolicy.type === 'dangerFullAccess' ? 'danger-full-access'
                : sandboxPolicy.type === 'workspaceWrite' ? 'workspace-write' : 'read-only';
            const params = { cwd: opts.cwd, model: opts.model, sandbox, approvalPolicy, approvalsReviewer: 'user' };
            const result = opts.resume
                ? await server.call('thread/resume', { ...params, threadId: opts.resume })
                : await server.call('thread/start', params);
            return new CodexQuery(server, opts, result.thread.id, result.model);
        } catch (error) {
            server.close();
            throw error;
        }
    }
}

interface ActiveTurn {
    id?: string;
    readonly mode: PermissionMode;
    complete(turn?: Json): void;
    completed: boolean;
    inputRecorded: boolean;
    cancelled: boolean;
    interruption?: Promise<Json>;
}

const CONTINUE_AFTER_PERMISSION_CHANGE = 'Continue the previous request from where you left off, taking into account any work already completed.';

class CodexQuery implements AgentQuery {
    private readonly output = new Channel<SDKMessage>();
    private mode: PermissionMode;
    private model?: string;
    private effort?: EffortLevel;
    private tokens?: Json;
    private limits?: Json;
    private activeTurn?: ActiveTurn;
    private readonly changes = new Map<string, string>();
    private approvals = new AbortController();
    private closed = false;

    constructor(private server: Server, private opts: StartOptions, private threadId: string, activeModel: string) {
        this.mode = opts.permissionMode ?? 'default';
        this.model = opts.model;
        this.effort = opts.effort;
        server.event = message => this.handle(message);
        server.onStop = error => {
            if (!this.closed) this.emit({ type: 'system', subtype: 'informational', level: 'warning', content: error.message });
            this.closed = true;
            this.approvals.abort();
            this.activeTurn?.complete();
            this.output.end();
        };
        this.emit({ type: 'system', subtype: 'init', session_id: threadId, model: activeModel, permissionMode: this.mode });
        void this.run();
    }

    [Symbol.asyncIterator]() { return this.output[Symbol.asyncIterator](); }
    private emit(message: Json): void {
        this.output.push({ parent_tool_use_id: null, ...message } as SDKMessage);
    }

    private async run(): Promise<void> {
        for await (const prompt of this.opts.prompt) {
            if (this.closed) break;
            const content = prompt.message.content;
            const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
            let input: Json[] | undefined = blocks.map((b: Json) => b.type === 'image'
                ? { type: 'image', url: `data:${b.source.media_type};base64,${b.source.data}` }
                : { type: 'text', text: b.text, text_elements: [] });
            while (!this.closed && input) input = await this.runTurn(input);
        }
    }

    private async runTurn(input: Json[]): Promise<Json[] | undefined> {
        const active: ActiveTurn = {
            mode: this.mode, complete() {}, completed: false, inputRecorded: false, cancelled: false,
        };
        const done = new Promise<Json | undefined>(resolve => { active.complete = resolve; });
        this.activeTurn = active;
        const policies = permissionsForMode(active.mode, this.opts.cwd);
        try {
            const { turn } = await this.server.call('turn/start', {
                threadId: this.threadId, input, model: this.model, ...policies, approvalsReviewer: 'user',
                effort: this.effort === 'max' ? 'xhigh' : this.effort,
            });
            active.id = turn.id;
            if (active.cancelled || active.mode !== this.mode) this.interruptInBackground(active);
            const completed = await done;
            if (this.closed || !completed) return;
            if (completed.status === 'interrupted' && active.interruption && !active.cancelled) {
                this.emit({ type: 'system', subtype: 'informational', content: 'Continuing with updated permissions' });
                // If we stopped before Codex recorded the input, send it again.
                return active.inputRecorded
                    ? [{ type: 'text', text: CONTINUE_AFTER_PERMISSION_CHANGE, text_elements: [] }]
                    : input;
            }
            this.emit({ type: 'result', subtype: 'success', is_error: completed.status === 'failed', result: completed.error?.message });
        } catch (error) {
            if (!this.closed) this.emit({ type: 'result', subtype: 'success', is_error: true, result: (error as Error).message });
        } finally {
            this.activeTurn = undefined;
        }
    }

    private handle({ method, params: p, id }: Json): void {
        if (id !== undefined) {
            if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') {
                this.server.unsupported(id);
                return;
            }
            const signal = this.approvals.signal;
            const reply = (allow: boolean) => this.server.write({ id, result: { decision: allow ? 'accept' : 'decline' } });
            void Promise.resolve(this.opts.canUseTool(method.includes('commandExecution') ? 'Bash' : 'Edit', {
                ...p, file_path: this.changes.get(p.itemId) ?? p.grantRoot,
            }, {
                signal, requestId: String(id), toolUseID: p.itemId, description: [p.reason, p.grantRoot, p.networkApprovalContext?.host].filter(Boolean).join(' '), defaultToNo: true,
            })).then(result => reply(!signal.aborted && result?.behavior === 'allow'), () => reply(false));
            return;
        }
        if (p?.threadId && p.threadId !== this.threadId) return;
        switch (method) {
            case 'thread/tokenUsage/updated':
                this.tokens = p.tokenUsage;
                this.opts.metricsChanged?.('context');
                break;
            case 'account/rateLimits/updated':
                this.mergeLimits(p.rateLimits);
                this.opts.metricsChanged?.(this.usage());
                break;
            case 'item/started':
                if (p.item.type === 'fileChange') this.changes.set(p.item.id, p.item.changes.map((c: Json) => c.path).join(', '));
                if (p.item.type === 'agentMessage') this.emit({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
                break;
            case 'item/agentMessage/delta':
                this.emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: p.delta } } });
                break;
            case 'item/completed': {
                this.changes.delete(p.item.id);
                const active = this.activeTurn;
                if (p.item.type !== 'userMessage') {
                    for (const message of messages(p.item)) this.emit(message);
                } else if (active && (!active.id || active.id === p.turnId)) {
                    active.inputRecorded = true;
                }
                break;
            }
            case 'turn/completed': {
                const active = this.activeTurn;
                if (!active || active.completed || (active.id && p.turn.id !== undefined && active.id !== p.turn.id)) break;
                active.completed = true;
                this.approvals.abort();
                this.approvals = new AbortController();
                active.complete(p.turn);
                break;
            }
        }
    }

    async interrupt() {
        const active = this.activeTurn;
        if (!active) return;
        active.cancelled = true;
        this.approvals.abort();
        await this.interruptTurn(active);
    }

    private async interruptTurn(active: ActiveTurn): Promise<void> {
        if (!active.id || active.completed) return;
        active.interruption ??= this.server.call('turn/interrupt', { threadId: this.threadId, turnId: active.id }).catch(error => {
            active.interruption = undefined;
            throw error;
        });
        await active.interruption;
    }

    private interruptInBackground(active: ActiveTurn): void {
        if (active.interruption) return;
        void this.interruptTurn(active).catch(error => {
            if (this.closed || active.completed) return;
            const content = active.cancelled
                ? `Can't interrupt Codex: ${error.message}`
                : `Permission change will apply to the next turn. Can't interrupt Codex: ${error.message}`;
            this.emit({ type: 'system', subtype: 'informational', level: 'warning', content });
        });
    }

    close() { this.closed = true; this.server.close(); }
    async setModel(model?: string) { this.model = model; }
    async setPermissionMode(mode: PermissionMode) {
        if (this.mode === mode) return;
        this.mode = mode;
        const active = this.activeTurn;
        if (active && active.mode !== mode && !active.cancelled) this.interruptInBackground(active);
    }
    async applyFlagSettings(settings: { effortLevel?: EffortLevel | null }) { this.effort = settings.effortLevel ?? undefined; }
    supportedModels() { return new CodexBackend().models(this.opts.cwd); }

    async getContextUsage(): Promise<ContextUsage> {
        const maxTokens = this.tokens?.modelContextWindow;
        const totalTokens = this.tokens?.last?.totalTokens;
        if (!(maxTokens > 0) || typeof totalTokens !== 'number') throw new Error('No Codex context usage yet');
        return {
            totalTokens, maxTokens, percentage: 100 * totalTokens / maxTokens,
            categories: [
                { id: 'messages', name: 'Messages', tokens: totalTokens, kind: 'used', color: '' },
                { id: 'free_space', name: 'Free space', tokens: Math.max(0, maxTokens - totalTokens), kind: 'free', color: '' },
            ],
        } as unknown as ContextUsage;
    }

    private mergeLimits(snapshot: Json): void {
        this.limits = { ...this.limits, ...Object.fromEntries(Object.entries(snapshot).filter(([, value]) => value != null)) };
    }

    async getUsage(): Promise<UsageInfo> {
        // Push updates can omit plan metadata. Refresh on explicit reads
        // and at turn boundaries, retaining the last report if offline.
        const before = this.limits;
        try {
            const { rateLimits } = await this.server.call('account/rateLimits/read');
            if (before === this.limits) this.mergeLimits(rateLimits);
        } catch {
            // API key accounts may have no plan limits.
        }
        return this.usage();
    }

    private usage(): UsageInfo {
        const limits = this.limits ?? {};
        const meter = (minutes: number) => {
            const w = [limits.primary, limits.secondary].find(w => w?.windowDurationMins === minutes);
            return w ? { utilization: w.usedPercent, resets_at: w.resetsAt == null ? null : new Date(w.resetsAt * 1000).toISOString() } : null;
        };
        const five_hour = meter(300);
        const seven_day = meter(10080);
        return {
            subscription_type: limits.planType, rate_limits_available: Boolean(five_hour || seven_day),
            rate_limits: { five_hour, seven_day, model_scoped: [] },
        } as unknown as UsageInfo;
    }
}
