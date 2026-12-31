// The window launcher may exit while the Node process keeps an agent turn alive.
// Only a headless editor advertises itself, so opening another window while one
// is attached still starts a separate editor.

import { AgentCommand, AgentLinks } from './agent/link';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { recentProjectsPath } from './recent';
import { WindowKind, openWindow } from './window';

interface Address {
    port: number;
    token: string;
}

interface Launch {
    kind: WindowKind;
    project?: string;
    file?: string;
    fresh: boolean;
}

type ToEditor =
    | { t: 'observe'; token: string }
    | { t: 'attach'; token: string; launch: Launch }
    | { t: 'close' }
    | { t: 'ready'; tracksExit: boolean }
    | { t: 'reopened'; started: boolean };

type ToWindow =
    | { t: 'url'; url: string }
    | { t: 'title'; title: string }
    | { t: 'activate' | 'newWindow' | 'quit' }
    | { t: 'reopen'; project?: string; file?: string };

function send(socket: net.Socket, message: ToEditor | ToWindow): void {
    if (socket.writable) socket.write(JSON.stringify(message) + '\n');
}

function receive<T>(socket: net.Socket, handle: (message: T) => void): void {
    socket.on('error', () => socket.destroy());
    createInterface({ input: socket }).on('error', () => socket.destroy()).on('line', (line) => {
        let msg: T;
        try {
            msg = JSON.parse(line) as T;
        } catch {
            socket.destroy();
            return;
        }
        if (msg && typeof msg === 'object') handle(msg);
    });
}

function directory(): string {
    return path.join(path.dirname(recentProjectsPath()), 'background-editors');
}

function forget(file: string): void {
    try {
        fs.unlinkSync(file);
    } catch {
        // The entry may already have been removed by its owner.
    }
}

export class WindowSession {
    constructor(readonly links = new AgentLinks()) {}

    private server?: net.Server;

    stopListening(): void {
        this.server?.close();
    }

    private owner: net.Socket | undefined;
    private closeRequest?: () => void;
    private lostWindow?: () => void;
    private reopened?: (started: boolean) => void;
    private readonly token = randomUUID();
    private readonly file = path.join(directory(), this.token + '.json');
    private port = 0;
    private parked = false;
    tracksExit = true;

    async listen(attach: (launch: Launch, resumed: boolean) => string): Promise<Address> {
        const server = this.server = net.createServer((socket) => {
            socket.setTimeout(2000, () => socket.destroy());
            let observer: ReturnType<AgentLinks['accept']>;
            receive<ToEditor | AgentCommand>(socket, (msg) => {
                if (observer) {
                    if ('args' in msg || msg.t === 'interrupt' || msg.t === 'answer') observer(msg);
                    return;
                }
                if (msg.t === 'observe') {
                    observer = this.links.accept(msg.token, socket);
                    if (observer) socket.setTimeout(0);
                    else socket.end();
                    return;
                }
                if (this.owner === socket) {
                    if (msg.t === 'close') this.closeRequest?.();
                    if (msg.t === 'ready') this.tracksExit = msg.tracksExit;
                    if (msg.t === 'reopened') this.reopened?.(msg.started);
                    return;
                }
                if (msg.t !== 'attach' || msg.token !== this.token || this.owner || (!this.parked && !process.connected)) {
                    socket.end();
                    return;
                }
                const resumed = this.parked;
                this.parked = false;
                forget(this.file);
                this.owner = socket;
                socket.setTimeout(0);
                send(socket, { t: 'url', url: attach(msg.launch, resumed) });
            });
            socket.on('close', () => {
                if (this.owner !== socket) return;
                this.owner = undefined;
                this.reopened?.(false);
                this.lostWindow?.();
            });
        });
        process.once('exit', () => forget(this.file));
        return new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                this.port = (server.address() as net.AddressInfo).port;
                this.links.port = this.port;
                resolve({ port: this.port, token: this.token });
            });
        });
    }

    get attached(): boolean { return this.owner !== undefined; }

    onCloseRequest(callback: () => void): void { this.closeRequest = callback; }
    onExit(callback: () => void): void { this.lostWindow = callback; }
    setTitle(title: string): void { this.tell({ t: 'title', title }); }
    activate(): void { this.tell({ t: 'activate' }); }
    newWindow(): void { this.tell({ t: 'newWindow' }); }

    reopen(project?: string, file?: string): Promise<boolean> {
        if (!this.owner) return Promise.resolve(false);
        return new Promise((resolve) => {
            this.reopened = (started) => {
                this.reopened = undefined;
                resolve(started);
            };
            this.tell({ t: 'reopen', project, file });
        });
    }

    private tell(message: ToWindow): void {
        if (this.owner) send(this.owner, message);
    }

    close(): void {
        const owner = this.owner;
        this.owner = undefined;
        if (!owner) return;
        send(owner, { t: 'quit' });
        owner.end();
    }

    /** Publish only after the editor is ready to accept a replacement window. */
    park(project: string): boolean {
        try {
            fs.mkdirSync(directory(), { recursive: true, mode: 0o700 });
            const entry = { project, port: this.port, token: this.token, closed: Date.now() };
            fs.writeFileSync(this.file + '.tmp', JSON.stringify(entry), { mode: 0o600 });
            fs.renameSync(this.file + '.tmp', this.file);
            this.parked = true;
            return true;
        } catch {
            forget(this.file + '.tmp');
            return false;
        }
    }
}

function connect(address: Address, launch: Launch): Promise<boolean> {
    return new Promise((resolve, reject) => {
        const socket = net.connect(address.port, '127.0.0.1');
        let window: ReturnType<typeof openWindow> | undefined;
        let closing = false;
        const timer = setTimeout(() => socket.destroy(), 3000);
        socket.on('connect', () => send(socket, { t: 'attach', token: address.token, launch }));
        receive<ToWindow>(socket, (message) => {
            if (message.t === 'url' && !window) {
                clearTimeout(timer);
                try {
                    window = openWindow(message.url, launch.kind);
                } catch (error) {
                    socket.destroy();
                    reject(error);
                    return;
                }
                send(socket, { t: 'ready', tracksExit: window.tracksExit });
                window.onCloseRequest(() => send(socket, { t: 'close' }));
                window.onExit(() => socket.end());
                if (window.kind === 'none' || window.kind === 'browser') process.stdout.write(`Wim is running at ${message.url}\n`);
                resolve(true);
                return;
            }
            if (!window) return;
            switch (message.t) {
                case 'title': window.setTitle(message.title); break;
                case 'activate': window.activate(); break;
                case 'newWindow': window.newWindow(); break;
                case 'reopen':
                    void window.reopen(message.project, message.file).then((started) => send(socket, { t: 'reopened', started }));
                    break;
                case 'quit':
                    closing = true;
                    break;
            }
        });
        socket.on('close', () => {
            clearTimeout(timer);
            if (!window) resolve(false);
            else {
                // Let the page receive its WebSocket quit message first.
                setTimeout(() => {
                    window?.close();
                    // For the native host, exiting ends stdout and closes its window.
                    process.exit(0);
                }, closing ? 100 : 0);
            }
        });
    });
}

export async function launchSessionWindow(launch: Launch, argv: string[], entry: string): Promise<void> {
    let files: string[];
    try {
        files = launch.fresh ? [] : fs.readdirSync(directory()).filter((name) => name.endsWith('.json'));
    } catch {
        files = [];
    }
    const entries = files.flatMap((name) => {
        const file = path.join(directory(), name);
        try {
            const { port, token, project, closed } = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535 &&
                typeof token === 'string' && token + '.json' === name &&
                typeof project === 'string' && typeof closed === 'number' && Number.isFinite(closed)) {
                return [{ port, token, project, closed, file }];
            }
        } catch {
            // A different launcher may already have claimed this editor.
        }
        return [];
    });
    entries.sort((a, b) => b.closed - a.closed);
    for (const entry of entries) {
        if (launch.project !== undefined && entry.project !== launch.project) continue;
        if (await connect(entry, launch)) return;
        forget(entry.file);
    }

    const child = spawn(process.execPath, [entry, ...argv], {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
    });
    const address = await new Promise<Address>((resolve, reject) => {
        child.once('message', (message) => {
            if ('error' in (message as object)) reject(new Error((message as { error: string }).error));
            else resolve(message as Address);
        });
        child.once('error', reject);
        child.once('exit', () => reject(new Error('Could not start the background editor')));
    });
    try {
        if (!await connect(address, launch)) throw new Error('Could not connect to the editor');
    } finally {
        if (child.connected) child.disconnect();
        child.unref();
    }
}
