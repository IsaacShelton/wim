import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { CodexBackend, permissionsForMode } from '../src/agent/codex';
import { AgentSession } from '../src/agent/session';

test('Codex permission modes pair the expected approval and sandbox policies', () => {
    const cwd = '/project';
    assert.deepEqual(permissionsForMode('default', cwd), {
        approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
    assert.deepEqual(permissionsForMode('acceptEdits', cwd), {
        approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
    });
    assert.deepEqual(permissionsForMode('plan', cwd), {
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
    assert.deepEqual(permissionsForMode('dontAsk', cwd), {
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
    assert.deepEqual(permissionsForMode('bypassPermissions', cwd), {
        approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' },
    });
});

test('Codex applies the panel permission mode when opening a thread and on later turns', async t => {
    for (const scenario of ['new thread', 'resumed thread', 'mode changed during resume']) {
        await t.test(scenario, async t => {
            const calls: { method: string; params: Record<string, unknown> }[] = [];
            let finishOpening: (() => void) | undefined;
            const thread = { id: 'abc', cwd: process.cwd(), turns: [] };
            t.mock.method(childProcess, 'spawn', () => {
                const stdin = new PassThrough();
                const stdout = new PassThrough();
                const send = (message: unknown) => stdout.write(JSON.stringify(message) + '\n');
                stdin.on('data', chunk => {
                    const { id, method, params } = JSON.parse(chunk);
                    if (method === 'initialized') return;
                    if (method === 'thread/start' || method === 'thread/resume') {
                        calls.push({ method, params });
                        finishOpening = () => send({ id, result: { thread, model: 'gpt-test' } });
                    } else if (method === 'turn/start') {
                        calls.push({ method, params });
                        const turn = { id: `turn-${id}`, status: 'completed' };
                        send({ id, result: { turn } });
                        send({ method: 'turn/completed', params: { turn } });
                    } else {
                        send({ id, result: { thread, rateLimits: {} } });
                    }
                });
                return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() });
            });

            const resume = scenario === 'new thread' ? undefined : { id: thread.id, title: 'Saved' };
            const session = new AgentSession({ backend: new CodexBackend(), cwd: thread.cwd, onFiles() {}, onChange() {}, resume });
            t.after(() => session.close());
            const changeDuringResume = scenario === 'mode changed during resume';
            if (!changeDuringResume) session.setMode('bypassPermissions');
            session.setModel('gpt-test', 'Test');
            session.send('Hi');
            await flush();

            assert.equal(calls[0].method, resume ? 'thread/resume' : 'thread/start');
            assert.equal(calls[0].params.sandbox, changeDuringResume ? 'read-only' : 'danger-full-access');
            assert.equal(calls[0].params.approvalPolicy, changeDuringResume ? 'on-request' : 'never');
            if (changeDuringResume) session.setMode('bypassPermissions');
            assert.ok(finishOpening);
            finishOpening();
            await flush();

            assert.equal(calls[1].method, 'turn/start');
            assert.equal(calls[1].params.model, 'gpt-test');
            assert.equal(calls[1].params.approvalPolicy, 'never');
            assert.deepEqual(calls[1].params.sandboxPolicy, { type: 'dangerFullAccess' });
            assert.equal(session.mode, 'bypassPermissions');

            session.setMode('default');
            session.send('Again');
            await flush();
            assert.equal(calls[2].method, 'turn/start');
            assert.equal(calls[2].params.approvalPolicy, 'on-request');
            assert.deepEqual(calls[2].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
        });
    }
});

test('Codex sessions stream, request approval, and report window and plan usage', async t => {
    const cwd = process.cwd();
    const thread = { id: 'abc', name: 'Saved', cwd, updatedAt: 123, turns: [{ items: [{ type: 'agentMessage', text: 'Earlier' }] }] };
    const calls: string[] = [];
    const limits = { planType: 'plus', primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1800000000 } };
    t.mock.method(childProcess, 'spawn', (command: string, args: string[]) => {
        assert.equal(command, 'codex');
        assert.deepEqual(args, ['app-server']);
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const send = (message: unknown) => stdout.write(JSON.stringify(message) + '\n');
        const event = (method: string, params: object) => send({ method, params });
        stdin.on('data', chunk => {
            const { id, method, params, result } = JSON.parse(chunk);
            calls.push(method);
            if (id === 'ask') {
                assert.equal(result.decision, 'accept');
                event('item/completed', { item: { type: 'agentMessage', text: 'Hello' } });
                event('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 6000 }, last: { totalTokens: 125 }, modelContextWindow: 500 } });
                event('account/rateLimits/updated', { rateLimits: { secondary: { usedPercent: 60, windowDurationMins: 10080 } } });
                event('turn/completed', { turn: { status: 'completed' } });
                return;
            }
            if (method === 'initialized') return;
            if (method === 'turn/start') {
                assert.equal(params.input[0].text, 'Hi');
                assert.equal(params.sandboxPolicy.type, 'readOnly');
                send({ id, result: { turn: { id: 'turn' } } });
                event('item/started', { item: { type: 'agentMessage' } });
                event('item/agentMessage/delta', { delta: 'Hel' });
                send({ id: 'ask', method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd', command: 'pwd' } });
                return;
            }
            const data = method === 'model/list' ? [{ model: 'gpt-test', displayName: 'Test' }] : [thread];
            send({ id, result: { thread, model: 'gpt-test', data, rateLimits: limits } });
        });
        return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() });
    });
    const backend = new CodexBackend();
    assert.equal((await backend.models(cwd))[0].value, 'gpt-test');
    assert.equal((await backend.listSessions(cwd))[0].modified, 123000);
    assert.equal((await backend.history('abc', cwd))[0].type, 'assistant');
    const session = new AgentSession({ backend, cwd, onFiles() {}, onChange() {}, resume: { id: 'abc', title: 'Saved' } });
    t.after(() => session.close());
    session.send('Hi');
    await flush();
    assert.ok(calls.includes('thread/resume'));
    assert.equal(session.live?.text, 'Hel');
    assert.equal(session.prompt?.t, 'Permission');
    session.choose({ label: 'Yes', allow: true });
    await flush();
    assert.equal(session.running, false);
    assert.equal(session.context?.percentage, 25);
    assert.equal(session.usage?.rate_limits?.five_hour?.utilization, 23);
    assert.equal(session.usage?.rate_limits?.five_hour?.resets_at, new Date(1800000000000).toISOString());
    assert.equal(session.usage?.rate_limits?.seven_day?.utilization, 60);
    assert.ok(session.entries.some(entry => entry.t === 'Text' && entry.text === 'Hello'));
});

test('changing Codex permissions during a turn continues it with the latest selection', async t => {
    for (const action of ['continue', 'change before input is recorded', 'cancel']) {
        await t.test(action, async t => {
            const thread = { id: 'abc', cwd: process.cwd(), turns: [] };
            const calls: { method: string; params: Record<string, unknown> }[] = [];
            let acknowledgeStart: (() => void) | undefined;
            let completeInterrupt: (() => void) | undefined;
            t.mock.method(childProcess, 'spawn', () => {
                const stdin = new PassThrough();
                const stdout = new PassThrough();
                const send = (message: unknown) => stdout.write(JSON.stringify(message) + '\n');
                stdin.on('data', chunk => {
                    const { id, method, params } = JSON.parse(chunk);
                    switch (method) {
                        case 'initialized':
                            return;
                        case 'turn/start': {
                            const turnId = `turn-${id}`;
                            calls.push({ method, params });
                            const start = () => {
                                send({ id, result: { turn: { id: turnId } } });
                                if (action !== 'change before input is recorded') send({
                                    method: 'item/completed', params: { threadId: thread.id, turnId, item: { type: 'userMessage' } },
                                });
                            };
                            if (calls.length === 1) acknowledgeStart = start;
                            else {
                                start();
                                send({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: turnId, status: 'completed' } } });
                            }
                            return;
                        }
                        case 'turn/interrupt':
                            calls.push({ method, params });
                            send({ id, result: {} });
                            completeInterrupt = () => send({
                                method: 'turn/completed', params: { threadId: thread.id, turn: { id: params.turnId, status: 'interrupted' } },
                            });
                            return;
                        default:
                            send({ id, result: { thread, model: 'gpt-test', rateLimits: {} } });
                    }
                });
                return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => stdout.end() });
            });

            const session = new AgentSession({ backend: new CodexBackend(), cwd: thread.cwd, onFiles() {}, onChange() {} });
            t.after(() => session.close());
            session.send('Finish this task');
            await flush();
            assert.ok(acknowledgeStart);
            assert.equal(session.running, true);
            assert.deepEqual(calls[0].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
            session.setMode('acceptEdits');
            acknowledgeStart();
            await flush();
            assert.deepEqual(calls.map(call => call.method), ['turn/start', 'turn/interrupt']);
            assert.ok(completeInterrupt);

            session.setMode('bypassPermissions');
            if (action === 'cancel') session.interrupt();
            await flush();
            assert.equal(calls.length, 2, 'the in-flight interruption is shared');
            assert.equal(session.running, action !== 'cancel');
            completeInterrupt();
            await flush();
            assert.equal(session.running, false);
            if (action === 'cancel') {
                assert.equal(calls.length, 2, 'an explicit cancellation stops automatic continuation');
            } else {
                assert.equal(calls.length, 3);
                assert.equal(calls[2].method, 'turn/start');
                assert.equal(calls[2].params.threadId, thread.id);
                assert.equal(calls[2].params.approvalPolicy, 'never');
                assert.deepEqual(calls[2].params.sandboxPolicy, { type: 'dangerFullAccess' });
                const input = calls[2].params.input as { text: string }[];
                if (action === 'continue') assert.match(input[0].text, /Continue the previous request/);
                else assert.deepEqual(input, calls[0].params.input);
                assert.equal(session.entries.filter(entry => entry.t === 'User').length, 1);
            }
        });
    }
});
