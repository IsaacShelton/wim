// Another Wim can show a running tab without taking ownership of its query.
// Keep the transcript in memory. Only the address and project go on disk.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { recentProjectsPath } from '../recent';
import type { AgentSession, Prompt } from './session';
import type { PermissionResult } from './backend';

const fields = [
    'id', 'title', 'live', 'running', 'turnStart', 'turnTokens', 'status',
    'model', 'activeModel', 'mode', 'effort', 'preset', 'context', 'usage', 'balance',
    'lastReply', 'lastActive', 'cost',
] as const;
type Snapshot = Pick<AgentSession, typeof fields[number]> & { entries?: AgentSession['entries']; prompt?: Prompt; promptId?: string };
export type AgentCommand =
    | { t: 'send'; args: Parameters<AgentSession['send']> }
    | { t: 'interrupt' }
    | { t: 'answer'; id: string; result: PermissionResult }
    | { t: 'mode'; args: Parameters<AgentSession['setMode']> }
    | { t: 'model'; args: Parameters<AgentSession['setModel']> }
    | { t: 'effort'; args: Parameters<AgentSession['setEffort']> }
    | { t: 'preset'; args: Parameters<AgentSession['applyPreset']> };

export interface AgentLink {
    send(command: AgentCommand): void;
    close(): void;
}

interface Address {
    token: string;
    port: number;
    pid: number;
    cwd: string;
    backend: string;
}

function directory(): string {
    return path.join(path.dirname(recentProjectsPath()), 'live-agents');
}

export class AgentLinks {
    private readonly published = new Map<string, AgentSession>();

    constructor(public port = 0, private readonly dir = directory()) {}

    publish(session: AgentSession): void {
        if (!this.port || session.remote || session.observing || session.unpublish || (!session.running && !session.prompt)) return;
        const token = randomUUID();
        const file = path.join(this.dir, token + '.json');
        const address: Address = { token, port: this.port, pid: process.pid, cwd: session.cwd, backend: session.backend.id };
        try {
            fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(file, JSON.stringify(address), { mode: 0o600, flag: 'wx' });
        } catch {
            return;
        }
        this.published.set(token, session);
        session.unpublish = () => {
            this.published.delete(token);
            try { fs.unlinkSync(file); } catch { /* Already removed. */ }
        };
    }

    /** A separate, per-tab capability. It grants no control of the window. */
    accept(token: string, socket: net.Socket): ((command: AgentCommand) => void) | undefined {
        const session = this.published.get(token);
        if (!session || (!session.running && !session.prompt)) return;
        let prompt: Prompt | undefined;
        let promptId: string | undefined;
        let timer: NodeJS.Timeout | undefined;
        let entryCount = -1;
        let blocked = false;
        const flush = (): void => {
            timer = undefined;
            if (!socket.writable || !this.published.has(token)) return;
            if (socket.writableNeedDrain) {
                if (!blocked) socket.once('drain', flush);
                blocked = true;
                return;
            }
            blocked = false;
            if (prompt !== session.prompt) {
                prompt = session.prompt;
                promptId = prompt ? randomUUID() : undefined;
            }
            const data = Object.fromEntries(fields.map(key => [key, session[key]]));
            // Deltas only change the live block. Completed blocks and tool
            // results send the full transcript, including in-place changes.
            const entries = session.live && session.entries.length === entryCount ? undefined : session.entries;
            entryCount = session.entries.length;
            socket.write(JSON.stringify({ ...data, entries, prompt, promptId }) + '\n');
        };
        const update = (): void => {
            if (!this.published.has(token)) socket.end();
            else if (!blocked) timer ??= setTimeout(flush, 50);
        };
        session.listeners.add(update);
        socket.on('close', () => {
            clearTimeout(timer);
            session.listeners.delete(update);
        });
        flush();
        return command => {
            if (!this.published.has(token)) return;
            switch (command.t) {
                case 'answer':
                    if (prompt && prompt === session.prompt && command.id === promptId) prompt.resolve(command.result);
                    break;
                case 'send': session.send(...command.args); break;
                case 'interrupt': session.interrupt(); break;
                case 'mode': session.setMode(...command.args); break;
                case 'model': session.setModel(...command.args); break;
                case 'effort': session.setEffort(...command.args); break;
                case 'preset': session.applyPreset(...command.args); break;
            }
        };
    }

    async discover(cwd: string, attach: (backend: string, id?: string) => AgentSession | undefined): Promise<void> {
        const files = await fs.promises.readdir(this.dir).catch(() => []);
        await Promise.all(files.filter(name => name.endsWith('.json')).map(async name => {
            const file = path.join(this.dir, name);
            try {
                const address: Address = JSON.parse(await fs.promises.readFile(file, 'utf8'));
                if (name !== address.token + '.json' || this.published.has(address.token)) return;
                if (!Number.isInteger(address.pid) || address.pid <= 0 || !Number.isInteger(address.port)) return;
                try { process.kill(address.pid, 0); } catch {
                    await fs.promises.unlink(file);
                    return;
                }
                if (address.cwd === cwd) await follow(address, attach);
            } catch {
                // A tab may disappear between listing and connecting.
            }
        }));
    }
}

function follow(address: Address, attach: (backend: string, id?: string) => AgentSession | undefined): Promise<void> {
    return new Promise(resolve => {
        const socket = net.connect(address.port, '127.0.0.1');
        const link: AgentLink = {
            send: command => { if (socket.writable) socket.write(JSON.stringify(command) + '\n'); },
            close: () => socket.destroy(),
        };
        let session: AgentSession | undefined;
        let promptId: string | undefined;
        socket.setTimeout(2000, () => socket.destroy());
        socket.on('error', () => socket.destroy());
        socket.on('connect', () => socket.write(JSON.stringify({ t: 'observe', token: address.token }) + '\n'));
        socket.on('close', () => {
            if (session?.remote === link) {
                session.remote = undefined;
                session.prompts = [];
                session.running = false;
                session.live = undefined;
                session.notice('Disconnected from the other Wim window');
            }
            resolve();
        });
        createInterface({ input: socket }).on('error', () => socket.destroy()).on('line', line => {
            let state: Snapshot;
            try { state = JSON.parse(line); } catch { return socket.destroy(); }
            if (!state || typeof state.running !== 'boolean' || (!session && !Array.isArray(state.entries))) return socket.destroy();
            if (!session) {
                session = attach(address.backend, state.id);
                if (!session) return socket.destroy();
                session.remote = link;
                socket.setTimeout(0);
                resolve();
            }
            if (session.remote !== link) return;
            // Undefined fields are omitted in JSON, including a finished stream.
            for (const key of fields) Object.assign(session, { [key]: state[key] });
            if (state.entries) session.entries = state.entries;
            if (promptId !== state.promptId) {
                promptId = state.promptId;
                const id = promptId;
                session.prompts = state.prompt && id ? [{
                    ...state.prompt, resolve: result => link.send({ t: 'answer', id, result }),
                }] : [];
            }
            session.reconnect();
        });
    });
}
