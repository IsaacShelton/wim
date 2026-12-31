// Entry point: `node wim.js [file or directory]`. Starts the editor, serves
// its window's page on localhost and opens the window.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { AgentPanel } from './agent/panel';
import { WimApp } from './app';
import { loadConfig } from './config';
import { findNerdFont } from './fonts';
import { absolute, currentDir } from './paths';
import { ClientMessage, ServerMessage } from './protocol';
import { FileRecentProjects, RecentFiles, recentFilesDir } from './recent';
import { WebSocketConnection, startServer } from './server';
import { WindowHandle, WindowKind, openWindow } from './window';
import { WindowSession, launchSessionWindow } from './window-session';

const USAGE = `Usage: wim [options] [file or directory]

Options:
  --window=KIND  How to show Wim: auto (default), webkit (macOS), chromium
                 (an Edge/Chrome app window), browser (the default browser),
                 none (print the address to open yourself), or host (for
                 Wim's native app, which shows the window itself)
  --file=FILE    Open FILE, keeping the directory argument (or the current
                 folder) as the project
  --new-window  Start a separate editor even if one is working in the background
  -h, --help     Show this help
`;

/** How long a browser tab may stay disconnected (e.g. reloading) before Wim
 * exits, when the window's own process can't be watched. */
const RECONNECT_GRACE = 5000;
/** Keep finished replies available for a while if a turn ends before the
 * window returns. A running turn or unanswered prompt keeps its process. */
const BACKGROUND_IDLE = 15 * 60_000;

function parseArgs(argv: string[]): { path?: string; file?: string; window: WindowKind; fresh: boolean } {
    let path: string | undefined;
    let file: string | undefined;
    let window: WindowKind = 'auto';
    let options = true;
    let fresh = false;
    for (const arg of argv) {
        if (options && arg === '--') {
            options = false;
        } else if (options && (arg === '-h' || arg === '--help')) {
            process.stdout.write(USAGE);
            process.exit(0);
        } else if (options && arg.startsWith('--window=')) {
            const kind = arg.slice('--window='.length);
            if (!['auto', 'webkit', 'chromium', 'browser', 'host', 'none'].includes(kind)) usageError(`unknown window kind: ${kind}`);
            window = kind as WindowKind;
        } else if (options && arg === '--new-window') {
            fresh = true;
        } else if (options && arg.startsWith('--file=')) {
            const name = arg.slice('--file='.length);
            if (name === '') usageError('--file needs a file');
            file = name;
        } else if (options && arg.startsWith('-') && arg !== '-') {
            usageError(`unknown option: ${arg}`);
        } else if (path === undefined) {
            path = arg;
        } else {
            usageError('only one file can be opened at startup (use :e for more)');
        }
    }
    return { path, file, window, fresh };
}

function usageError(message: string): never {
    process.stderr.write(`wim: ${message}\n\n${USAGE}`);
    process.exit(2);
}

function send(conn: WebSocketConnection | undefined, msg: ServerMessage): void {
    conn?.send(JSON.stringify(msg));
}

export async function main(argv: string[]): Promise<void> {
    const args = parseArgs(argv);
    const settings = loadConfig();
    const { config } = settings;
    if (config.claude.enabled || config.opencode.enabled || config.codex.enabled) {
        let project: string | undefined;
        let file = args.file === undefined ? undefined : absolute(args.file);
        if (args.path !== undefined) {
            const target = absolute(args.path);
            let isDirectory = false;
            try {
                isDirectory = fs.statSync(target).isDirectory();
            } catch {
                // An argument can name a new file.
            }
            if (isDirectory) project = target;
            else {
                project = path.dirname(target);
                file ??= target;
            }
        }
        await launchSessionWindow({ kind: args.window, project, file, fresh: args.fresh }, argv, __filename);
    } else await runEditor(args, settings);
}

async function runEditor(args: ReturnType<typeof parseArgs>, { config, warnings }: ReturnType<typeof loadConfig>, background?: WindowSession): Promise<void> {
    const fontPath = findNerdFont();
    let client: WebSocketConnection | undefined;
    let window: WindowHandle | WindowSession | undefined = background;
    let exitTimer: NodeJS.Timeout | undefined;
    let shuttingDown = false;
    let reopening = false;
    let app: WimApp | undefined;
    let parked: { agents: AgentPanel; project: string; file?: string } | undefined;
    let expiry: NodeJS.Timeout | undefined;

    const finish = (): void => {
        app?.dispose();
        parked?.agents.dispose();
        background?.stopListening();
        window?.close();
        server.close();
        process.exit(0);
    };

    const park = (): boolean => {
        if (!background || !app?.agents.active) return false;
        const project = currentDir();
        if (!background.park(project)) return false;
        parked = { agents: app.agents, project, file: app.editor.filePath };
        return true;
    };

    const releaseWindow = (): void => {
        if (!parked) return;
        app = undefined;
        if (exitTimer) clearTimeout(exitTimer);
        const oldClient = client;
        client = undefined;
        oldClient?.close();
        server.renewUrl();
        background?.close();
        let idleSince = Date.now();
        expiry = setInterval(() => {
            if (parked?.agents.active) idleSince = Date.now();
            else if (Date.now() - idleSince >= BACKGROUND_IDLE) finish();
        }, RECONNECT_GRACE);
    };

    const shutdown = (): void => {
        send(client, { t: 'quit' });
        if (parked) releaseWindow();
        else if (!shuttingDown) {
            shuttingDown = true;
            app = undefined;
            setTimeout(finish, 100);
        }
    };

    const windowLost = (): void => {
        if (shuttingDown || !app) return;
        if (!park()) return finish();
        app.dispose(true);
        releaseWindow();
    };

    /** Start a new Wim with the window, then quit this one. */
    const reopenWindow = async (project: string | undefined, file: string | undefined): Promise<void> => {
        if (reopening || !app) return;
        reopening = true;
        const started = (await window?.reopen(project, file)) ?? false;
        if (!app) return;
        if (!started) {
            reopening = false;
            app.editor.setError('Could not reopen the window; update the native app, or restart Wim');
        } else app.editor.quitRequested = true;
        app.render();
    };

    const recents = new FileRecentProjects();
    const recentFiles = new RecentFiles(recentFilesDir());
    const createApp = (project?: string, file?: string, retainedAgents?: AgentPanel): WimApp => new WimApp({
        path: project,
        file,
        retainedAgents,
        agentLinks: background?.links,
        icons: fontPath !== undefined,
        config,
        configWarnings: warnings,
        recentProjects: recents,
        recentFiles,
        onFrame: (title, dirty, cmds, animating, tracking, caret, ime) => {
            window?.setTitle(title);
            send(client, { t: 'frame', title, dirty, cmds, animating, tracking, caret, ime });
        },
        onAudio: (cmd) => send(client, { t: 'audio', cmd }),
        onQuit: shutdown,
        keepAgentsOnQuit: park,
        onNewWindow: () => window?.newWindow(),
        onReopenWindow: (project, file) => void reopenWindow(project, file),
    });
    app = createApp(args.path, args.file);

    const handle = (msg: ClientMessage): void => {
        if (!app) return;
        try {
            app.handleMessage(msg);
        } catch (e) {
            process.stderr.write(`wim: internal error: ${(e as Error).stack ?? String(e)}\n`);
            app.editor.setError(`Internal error: ${(e as Error).message}`);
            app.render();
        }
    };

    const server = await startServer({
        fontPath,
        onConnection: (conn) => {
            if (!app) return conn.close();
            if (exitTimer) clearTimeout(exitTimer);
            const previous = client;
            client = conn;
            previous?.close();
            conn.on('message', (text: string) => {
                if (client !== conn) return;
                let msg: ClientMessage;
                try {
                    msg = JSON.parse(text) as ClientMessage;
                } catch {
                    return;
                }
                if (msg.t === 'drop') window?.activate();
                handle(msg);
            });
            conn.on('close', () => {
                if (client !== conn) return;
                client = undefined;
                if (window && !window.tracksExit && !shuttingDown) exitTimer = setTimeout(windowLost, RECONNECT_GRACE);
            });
        },
    });

    if (background) {
        const address = await background.listen((launch, resumed) => {
            if (resumed && parked) {
                if (expiry) clearInterval(expiry);
                app = createApp(parked.project, launch.file ?? parked.file, parked.agents);
                parked = undefined;
            }
            return server.url;
        });
        background.onCloseRequest(() => handle({ t: 'close' }));
        background.onExit(windowLost);
        const firstWindow = setTimeout(finish, 10_000);
        process.once('disconnect', () => {
            clearTimeout(firstWindow);
            if (!background.attached) finish();
        });
        process.send?.(address);
    } else {
        const direct = openWindow(server.url, args.window);
        window = direct;
        direct.onCloseRequest(() => handle({ t: 'close' }));
        direct.onExit(windowLost);
        if (direct.kind === 'none' || direct.kind === 'browser') process.stdout.write(`Wim is running at ${server.url}\n`);
    }

    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, finish);
}

if (require.main === module && process.send) {
    void runEditor(parseArgs(process.argv.slice(2)), loadConfig(), new WindowSession()).catch((error: Error) => {
        process.send?.({ error: error.message }, () => process.exit(1));
    });
}
