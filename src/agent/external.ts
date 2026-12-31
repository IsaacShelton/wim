// A standalone CLI owns its turn. Follow its published messages until the
// turn ends, then the usual backend can resume it on the next send.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { AgentBackend, HistoryMessage, RunningSession } from './backend';

function alive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
}

export async function claudeSessions(dir: string, backend: AgentBackend,
    root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions')): Promise<RunningSession[]> {
    const sessions: RunningSession[] = [];
    for (const name of await fs.readdir(root).catch(() => [])) {
        if (!/^\d+\.json$/.test(name)) continue;
        const file = path.join(root, name);
        try {
            const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
            const { sessionId: id, cwd, pid } = await read();
            if (cwd !== dir || typeof id !== 'string' || !alive(pid)) continue;
            const busy = (messages: HistoryMessage[]) => {
                const last = [...messages].reverse().find(m => m.type !== 'system' && m.parentToolUseId === null);
                const message = last?.message as { stop_reason?: string; content?: { type: string }[] } | undefined;
                return last?.type === 'user' || message?.stop_reason === 'tool_use' ||
                    (Array.isArray(message?.content) && message.content.some(block => block.type === 'tool_use'));
            };
            const initial = await backend.history(id, dir);
            if (!busy(initial)) continue;
            sessions.push({
                id, title: await backend.title(id, dir) || id, modified: (await fs.stat(file)).mtimeMs,
                async *follow(signal) {
                    yield initial;
                    while (!signal.aborted) {
                        await delay(1200, undefined, { signal });
                        const messages = await backend.history(id, dir);
                        yield messages;
                        if (!busy(messages) || !alive(pid) || (await read().catch(() => null))?.sessionId !== id) return;
                    }
                },
            });
        } catch {
            // The CLI may have exited or switched sessions.
        }
    }
    return sessions;
}

export async function codexSessions(dir: string): Promise<RunningSession[]> {
    if (process.platform === 'win32') return [];
    // thread/list on a fresh app-server cannot see which other processes
    // own active turns. Only consider rollouts still open by Codex.
    const { stdout } = await promisify(execFile)(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof',
        ['-nP', '-c', 'codex', '-Fn'], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 });
    let pid = 0;
    const files = new Map<string, number>();
    for (const line of stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        if (/^n.*\/rollout-[^/]+\.jsonl$/.test(line)) files.set(line.slice(1), pid);
    }
    const sessions = await Promise.all([...files].map(([file, owner]) => codexRollout(file, owner, dir).catch(() => undefined)));
    return sessions.filter((session): session is RunningSession => !!session);
}

export async function codexRollout(file: string, pid: number, dir: string): Promise<RunningSession | undefined> {
    let offset = 0;
    let id: string | undefined;
    let title = '';
    let running = false;
    let modified = 0;
    const messages: HistoryMessage[] = [];
    const append = (type: HistoryMessage['type'], content: unknown): void => {
        messages.push({ type, message: { content }, parentToolUseId: null });
    };
    // Keep an incomplete last record for the next read. Never replay
    // developer messages, system instructions or injected workspace context.
    async function read(): Promise<void> {
        const handle = await fs.open(file, 'r');
        try {
            const size = (await handle.stat()).size;
            if (size <= offset) return;
            const stream = handle.createReadStream({ start: offset, end: size - 1, encoding: 'utf8', autoClose: false });
            let partial = '';
            for await (const chunk of stream) {
                const lines = (partial + chunk).split('\n');
                partial = lines.pop()!;
                for (const line of lines) {
                    offset += Buffer.byteLength(line) + 1;
                    const { type, payload: p, timestamp } = JSON.parse(line);
                    if (!id) {
                        if (type !== 'session_meta' || p.cwd !== dir || p.source?.subagent || typeof p.id !== 'string') return;
                        id = p.id;
                    } else if (type === 'event_msg') {
                        if (p.type === 'task_started' || p.type === 'turn_started') {
                            running = true;
                            modified = Date.parse(timestamp);
                        } else if (['task_complete', 'turn_complete', 'turn_aborted'].includes(p.type)) running = false;
                        else if (p.type === 'item_completed' && ['UserMessage', 'AgentMessage'].includes(p.item?.type)) {
                            const text = p.item.content.map((part: { text?: string }) => part.text ?? '').join('');
                            if (p.item.type === 'UserMessage') title ||= text.split('\n')[0].slice(0, 80);
                            append(p.item.type === 'UserMessage' ? 'user' : 'assistant', text);
                        } else if (p.type === 'user_message') {
                            title ||= p.message?.split('\n')[0].slice(0, 80);
                            append('user', p.message);
                        } else if (p.type === 'agent_message') append('assistant', p.message);
                    } else if (type === 'response_item') {
                        if (p.type === 'function_call' || p.type === 'custom_tool_call') {
                            let input = { input: p.input ?? p.arguments };
                            try { input = JSON.parse(p.arguments); } catch { /* Free-form tool input. */ }
                            append('assistant', [{ type: 'tool_use', id: p.call_id, name: p.name, input }]);
                        } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
                            append('user', [{ type: 'tool_result', tool_use_id: p.call_id, content: p.output }]);
                        }
                    }
                }
            }
        } finally {
            await handle.close();
        }
    }
    await read();
    if (!running || !id || !alive(pid)) return;
    return {
        id, title: title || id, modified,
        async *follow(signal) {
            yield messages;
            while (running && !signal.aborted) {
                await delay(500, undefined, { signal });
                const count = messages.length;
                await read();
                if (messages.length !== count) yield messages;
                if (!alive(pid)) break;
            }
        },
    };
}
