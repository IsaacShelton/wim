// Entry point: `node wim.js [file or directory]`. Starts the editor, serves
// its window's page on localhost and opens the window. Wim exits when the
// window closes.

import { WimApp } from './app';
import { loadConfig } from './config';
import { findNerdFont } from './fonts';
import { ClientMessage, ServerMessage } from './protocol';
import { FileRecentProjects } from './recent';
import { WebSocketConnection, startServer } from './server';
import { WindowHandle, WindowKind, openWindow } from './window';

const USAGE = `Usage: wim [options] [file or directory]

Options:
  --window=KIND  How to show Wim: auto (default), webkit (macOS), chromium
                 (an Edge/Chrome app window), browser (the default browser),
                 none (print the address to open yourself), or host (for
                 Wim's native app, which shows the window itself)
  --file=FILE    Open FILE, keeping the directory argument (or the current
                 folder) as the project
  -h, --help     Show this help
`;

/** How long a browser tab may stay disconnected (e.g. reloading) before Wim
 * exits, when the window's own process can't be watched. */
const RECONNECT_GRACE = 5000;

function parseArgs(argv: string[]): { path?: string; file?: string; window: WindowKind } {
    let path: string | undefined;
    let file: string | undefined;
    let window: WindowKind = 'auto';
    let options = true;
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
    return { path, file, window };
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
    const fontPath = findNerdFont();
    const { config, warnings } = loadConfig();
    let client: WebSocketConnection | undefined;
    let window: WindowHandle | undefined;
    let exitTimer: NodeJS.Timeout | undefined;
    let shuttingDown = false;
    let reopening = false;

    const shutdown = (): void => {
        if (shuttingDown) return;
        shuttingDown = true;
        send(client, { t: 'quit' });
        // Give the page a moment to receive the message and close itself.
        setTimeout(() => {
            window?.close();
            server.close();
            process.exit(0);
        }, 100);
    };

    /** Start a new Wim with the window, then quit this one. An older native
     * app can't start one, so in that case this one stays open and says so. */
    const reopenWindow = async (project: string | undefined, file: string | undefined): Promise<void> => {
        if (reopening) return;
        reopening = true;
        const started = (await window?.reopen(project, file)) ?? false;
        if (!started) {
            reopening = false;
            app.editor.setError('Could not reopen the window; update the native app, or restart Wim');
            app.render();
            return;
        }
        // Take the normal quit path, which disposes everything first.
        app.editor.quitRequested = true;
        app.render();
    };

    const app = new WimApp({
        path: args.path,
        file: args.file,
        icons: fontPath !== undefined,
        config,
        configWarnings: warnings,
        recentProjects: new FileRecentProjects(),
        onFrame: (title, dirty, cmds, animating, tracking, caret, ime) => {
            window?.setTitle(title);
            send(client, { t: 'frame', title, dirty, cmds, animating, tracking, caret, ime });
        },
        onAudio: (cmd) => send(client, { t: 'audio', cmd }),
        onQuit: shutdown,
        onNewWindow: () => window?.newWindow(),
        // Start the new process before shutting this one down, so a newer Wim
        // takes over the window.
        onReopenWindow: (project, file) => void reopenWindow(project, file),
    });

    /** Handle a message from the window, keeping the editor (and any
     * unsaved work) alive if it fails. */
    const handle = (msg: ClientMessage): void => {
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
            if (exitTimer) clearTimeout(exitTimer);
            client?.close();
            client = conn;
            conn.on('message', (text: string) => {
                let msg: ClientMessage;
                try {
                    msg = JSON.parse(text) as ClientMessage;
                } catch {
                    return;
                }
                // A file dropped from another app leaves that app in front.
                if (msg.t === 'drop') window?.activate();
                handle(msg);
            });
            conn.on('close', () => {
                if (client !== conn) return;
                client = undefined;
                if (window && !window.tracksExit && !shuttingDown) {
                    exitTimer = setTimeout(() => {
                        app.dispose();
                        process.exit(0);
                    }, RECONNECT_GRACE);
                }
            });
        },
    });

    window = openWindow(server.url, args.window);
    window.onCloseRequest(() => handle({ t: 'close' }));
    window.onExit(() => {
        app.dispose();
        server.close();
        process.exit(0);
    });
    if (window.kind === 'none' || window.kind === 'browser') process.stdout.write(`Wim is running at ${server.url}\n`);

    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
        process.on(signal, () => {
            app.dispose();
            window?.close();
            server.close();
            process.exit(0);
        });
    }
}
