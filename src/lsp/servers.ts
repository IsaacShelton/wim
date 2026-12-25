// The language servers Wim knows how to run: which files each one handles,
// where to find it and which directory it should treat as the project.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expandTilde } from '../paths';

export interface ServerSpec {
    /** The name shown to the user, such as `rust-analyzer`. */
    name: string;
    /** The language id for a file this server handles, if it handles it. */
    languageId: (file: string) => string | undefined;
    /** Ways to start the server, in order of preference. A command that fails
     * to start (or exits before initializing) falls through to the next. */
    commands: (root: string) => ServerCommand[];
    /** The project directory for a file. */
    root: (file: string) => string;
    /** Answers to `workspace/configuration`, by section, for a project. */
    settings?: (root: string) => Record<string, unknown>;
    initializationOptions?: unknown;
}

export interface ServerCommand {
    command: string;
    args: string[];
}

function extension(file: string): string {
    return path.extname(file).slice(1).toLowerCase();
}

/** The nearest directory from `file` upwards containing one of `markers`. */
export function findUp(file: string, markers: readonly string[]): string | undefined {
    let dir = path.dirname(file);
    for (;;) {
        if (markers.some((m) => fs.existsSync(path.join(dir, m)))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
}

/** Where Mason (the Neovim package manager) installs language servers. */
function masonBin(): string {
    if (process.platform === 'win32') {
        const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
        return path.join(local, 'nvim-data', 'mason', 'bin');
    }
    const data = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share');
    return path.join(data, 'nvim', 'mason', 'bin');
}

/** The executable called `name` in `dir`, if there is one. */
function executableIn(dir: string, name: string): string | undefined {
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
    for (const ext of exts) {
        const p = path.join(dir, name + ext);
        try {
            if (fs.statSync(p).isFile()) {
                fs.accessSync(p, fs.constants.X_OK);
                return p;
            }
        } catch {
            // Not there, or not executable.
        }
    }
    return undefined;
}

/** Every executable called `name` in `dirs`, then Mason's, then on the PATH. */
export function findExecutables(name: string, dirs: readonly string[] = []): string[] {
    const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter((d) => d !== '');
    const found: string[] = [];
    for (const dir of [...dirs, masonBin(), ...pathDirs]) {
        const p = executableIn(dir, name);
        if (p !== undefined && !found.includes(p)) found.push(p);
    }
    return found;
}

const RUST_ANALYZER: ServerSpec = {
    name: 'rust-analyzer',
    languageId: (file) => (extension(file) === 'rs' ? 'rust' : undefined),
    commands: () => findExecutables('rust-analyzer').map((command) => ({ command, args: [] })),
    root: (file) => {
        const crate = findUp(file, ['Cargo.toml']);
        if (crate === undefined) return path.dirname(file);
        // A crate's files belong to its workspace, if it is in one.
        for (let dir: string | undefined = crate; dir !== undefined; dir = findUp(dir, ['Cargo.toml'])) {
            if (isCargoWorkspace(dir)) return dir;
        }
        return crate;
    },
};

function adeptInfrastructure(): string | undefined {
    const build = path.join(os.homedir(), 'Projects', 'Adept', 'build');
    const compilers = new Set([
        ...findExecutables('adept'),
        ...findExecutables('adept', [path.join(build, 'macOS-Release'), path.join(build, 'macOS-Debug')]),
    ]);
    for (const compiler of compilers) {
        const result = spawnSync(compiler, ['--root'], { encoding: 'utf8', timeout: 2000, windowsHide: true });
        const root = result.stdout?.trim();
        // Adept 2.8 can print a valid root and then exit with status 1.
        if ((result.status !== 0 && result.status !== 1) || !root || !path.isAbsolute(root)) continue;
        if (fs.statSync(path.join(root, 'import'), { throwIfNoEntry: false })?.isDirectory()) return root;
    }
    return undefined;
}

function adeptCommands(infrastructure?: string): ServerCommand[] {
    const dirs = ['Projects', 'AdeptProjects'].flatMap((parent) => {
        const checkout = path.join(os.homedir(), parent, 'AdeptLSP');
        return [checkout, path.join(checkout, 'bin'), path.join(checkout, 'target', 'release'), path.join(checkout, 'target', 'debug')];
    });
    const servers = ['adeptls', 'adeptlsn'].flatMap((name) => findExecutables(name, dirs));
    if (servers.length === 0) return [];
    const root = infrastructure === undefined ? adeptInfrastructure() : path.resolve(expandTilde(infrastructure));
    return root === undefined ? [] : servers.map((command) => ({ command, args: ['--infrastructure', root] }));
}

export const ADEPT_LS: ServerSpec = {
    name: 'adeptls',
    languageId: (file) => (extension(file) === 'adept' ? 'adept' : undefined),
    commands: () => adeptCommands(),
    root: (file) => findUp(file, ['.git', 'adept.json']) ?? path.dirname(file),
};

function isCargoWorkspace(dir: string): boolean {
    try {
        return /^\s*\[workspace\]/m.test(fs.readFileSync(path.join(dir, 'Cargo.toml'), 'utf8'));
    } catch {
        return false;
    }
}

const TS_LANGUAGES: Record<string, string> = {
    ts: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    tsx: 'typescriptreact',
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'javascriptreact',
};

const TYPESCRIPT: ServerSpec = {
    name: 'typescript-language-server',
    languageId: (file) => TS_LANGUAGES[extension(file)],
    // A project's own copy comes first.
    commands: (root) =>
        findExecutables('typescript-language-server', [path.join(root, 'node_modules', '.bin')]).map((command) => ({
            command,
            args: ['--stdio'],
        })),
    root: (file) =>
        findUp(file, ['tsconfig.json', 'jsconfig.json', 'package.json', '.git']) ?? path.dirname(file),
    initializationOptions: { hostInfo: 'wim' },
};

/** How to start one of vscode-langservers-extracted's servers: a project's
 * own copy first. */
function vscodeServer(name: string): (root: string) => ServerCommand[] {
    return (root) =>
        findExecutables(name, [path.join(root, 'node_modules', '.bin')]).map((command) => ({
            command,
            args: ['--stdio'],
        }));
}

const webRoot = (file: string): string => findUp(file, ['package.json', '.git']) ?? path.dirname(file);

const HTML_SERVER: ServerSpec = {
    name: 'vscode-html-language-server',
    languageId: (file) => (['html', 'htm', 'xhtml'].includes(extension(file)) ? 'html' : undefined),
    commands: vscodeServer('vscode-html-language-server'),
    root: webRoot,
    // As nvim-lspconfig's: the formatter (it isn't offered otherwise), and
    // completion, hover and diagnostics in `<style>` and `<script>`.
    initializationOptions: {
        provideFormatter: true,
        embeddedLanguages: { css: true, javascript: true },
        configurationSection: ['html', 'css', 'javascript'],
    },
    // Validating a file reads these sections, and throws (so reports
    // nothing) if `css` or `js/ts.implicitProjectConfig` is missing.
    settings: () => ({ html: {}, css: {}, javascript: {}, 'js/ts': { implicitProjectConfig: {} } }),
};

const CSS_LANGUAGES: Record<string, string> = { css: 'css', scss: 'scss', less: 'less' };

const CSS_SERVER: ServerSpec = {
    name: 'vscode-css-language-server',
    languageId: (file) => CSS_LANGUAGES[extension(file)],
    commands: vscodeServer('vscode-css-language-server'),
    root: webRoot,
    settings: () => ({ css: { validate: true }, scss: { validate: true }, less: { validate: true } }),
    initializationOptions: { provideFormatter: true },
};

const PYTHON = process.platform === 'win32' ? 'python' : 'python3';

/** The executables directories of a project's virtual environment (`.venv`
 * or `venv`) and of an activated one (`$VIRTUAL_ENV`), in that order. */
function venvBins(root: string): string[] {
    const bin = process.platform === 'win32' ? 'Scripts' : 'bin';
    const envs = [path.join(root, '.venv'), path.join(root, 'venv'), process.env.VIRTUAL_ENV];
    return envs.filter((e): e is string => e !== undefined && e !== '').map((e) => path.join(e, bin));
}

/** The Python of a project's virtual environment, if it has one. */
function venvPython(root: string): string | undefined {
    for (const dir of venvBins(root)) {
        const p = executableIn(dir, PYTHON);
        if (p !== undefined) return p;
    }
    return undefined;
}

const PYLSP: ServerSpec = {
    name: 'pylsp',
    languageId: (file) => (['py', 'pyi'].includes(extension(file)) ? 'python' : undefined),
    // A virtual environment's pylsp sees the project's packages, so it comes
    // first: its own `pylsp`, or its Python running the module. Then Mason's
    // and the PATH's, and last the first `python3` on the PATH with the
    // module (not every one: macOS's /usr/bin/python3 may offer to install
    // Xcode).
    commands: (root) => {
        const bins = venvBins(root);
        const venv = [
            ...bins.flatMap((dir) => executableIn(dir, 'pylsp') ?? []).map((command) => ({ command, args: [] })),
            ...bins.flatMap((dir) => executableIn(dir, PYTHON) ?? []).map((command) => ({ command, args: ['-m', 'pylsp'] })),
        ];
        const others = [
            ...findExecutables('pylsp').map((command) => ({ command, args: [] })),
            ...findExecutables(PYTHON)
                .slice(0, 1)
                .map((command) => ({ command, args: ['-m', 'pylsp'] })),
        ];
        const seen = new Set<string>();
        return [...venv, ...others].filter((c) => {
            const key = [c.command, ...c.args].join(' ');
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    },
    root: (file) =>
        findUp(file, ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', '.git']) ??
        path.dirname(file),
    // pycodestyle as in the Neovim config. Jedi (completion, hover, go to)
    // looks at the virtual environment's packages, even from a pylsp
    // installed elsewhere.
    settings: (root) => {
        const python = venvPython(root);
        return {
            pylsp: {
                plugins: {
                    pycodestyle: { ignore: ['W391', 'E302', 'E501', 'E402', 'W293'], maxLineLength: 100 },
                    ...(python !== undefined ? { jedi: { environment: python } } : {}),
                },
            },
        };
    },
};

export function defaultServers(adeptRoot?: string): ServerSpec[] {
    const adept = adeptRoot === undefined ? ADEPT_LS : { ...ADEPT_LS, commands: () => adeptCommands(adeptRoot) };
    return [RUST_ANALYZER, adept, TYPESCRIPT, PYLSP, HTML_SERVER, CSS_SERVER];
}
