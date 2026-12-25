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
