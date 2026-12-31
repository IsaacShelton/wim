// The project folders Wim has opened, most recent first, kept between runs.

import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

/** How many projects are remembered. */
const MAX_RECENT = 20;
const MAX_RECENT_FILES = 100;

export function recentFilesDir(): string {
    return path.join(path.dirname(recentProjectsPath()), 'recent-files');
}

/** Files visited in each project, most recent first. With no state directory,
 * keep the history in memory. */
export class RecentFiles {
    private readonly projects = new Map<string, string[]>();

    constructor(private readonly dir?: string) {}

    private stateFile(project: string): string | undefined {
        if (this.dir === undefined) return undefined;
        const key = createHash('sha256').update(project).digest('hex');
        return path.join(this.dir, key + '.json');
    }

    list(project: string): string[] {
        return this.readProject(project).map((file) => path.join(project, file));
    }

    private readProject(project: string): string[] {
        const state = this.stateFile(project);
        const unsaved = this.projects.get(project);
        if (unsaved !== undefined) return unsaved;
        return state === undefined ? [] : read(state, MAX_RECENT_FILES)?.filter(isProjectFile) ?? [];
    }

    add(project: string, file: string): void {
        const relative = path.relative(project, file);
        if (!isProjectFile(relative)) return;
        const state = this.stateFile(project);
        const previous = this.readProject(project);
        if (previous[0] === relative) return;
        const files = [relative, ...previous.filter((name) => name !== relative)].slice(0, MAX_RECENT_FILES);
        this.projects.set(project, files);
        if (state === undefined) return;
        const tmp = state + '.' + randomUUID() + '.tmp';
        try {
            fs.mkdirSync(path.dirname(state), { recursive: true });
            fs.writeFileSync(tmp, JSON.stringify(files), { mode: 0o600 });
            fs.renameSync(tmp, state);
            this.projects.delete(project);
        } catch {
            // History stays available in this window if the state directory can't be written.
            try { fs.rmSync(tmp, { force: true }); } catch { /* Best effort. */ }
        }
    }
}

function isProjectFile(relative: string): boolean {
    return relative !== '' && relative !== '.' && relative !== '..' &&
        !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && path.normalize(relative) === relative;
}

/** Where recent projects are kept: the user's state directory, so it is
 * per user and survives Wim moving. */
export function recentProjectsPath(): string {
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'wim', 'recent-projects.json');
    }
    if (process.platform === 'win32') {
        return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'wim', 'recent-projects.json');
    }
    return path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'wim', 'recent-projects.json');
}

/** The project folders Wim remembers. */
export interface RecentProjects {
    /** The folders, most recent first. */
    list(): string[];
    /** Remember `dir` as the most recent project. */
    add(dir: string): void;
    /** Forget `dir`, if it is remembered. */
    remove(dir: string): void;
}

/** Recent projects kept in a JSON file between runs. */
export class FileRecentProjects implements RecentProjects {
    private dirs: string[];

    constructor(private readonly file = recentProjectsPath()) {
        this.dirs = read(this.file, MAX_RECENT) ?? [];
    }

    list(): string[] {
        return [...this.dirs];
    }

    add(dir: string): void {
        const canonical = path.resolve(dir);
        this.dirs = [canonical, ...this.dirs.filter((d) => d !== canonical)].slice(0, MAX_RECENT);
        this.save();
    }

    remove(dir: string): void {
        const canonical = path.resolve(dir);
        this.dirs = this.dirs.filter((d) => d !== canonical);
        this.save();
    }

    private save(): void {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file, `${JSON.stringify(this.dirs, null, 2)}\n`);
        } catch {
            // Recent projects are a convenience: a read-only state directory
            // only means Wim forgets them when it closes.
        }
    }
}

/** Recent projects kept only for this run (for tests). */
export class MemoryRecentProjects implements RecentProjects {
    private dirs: string[] = [];

    list(): string[] {
        return [...this.dirs];
    }

    add(dir: string): void {
        const canonical = path.resolve(dir);
        this.dirs = [canonical, ...this.dirs.filter((d) => d !== canonical)].slice(0, MAX_RECENT);
    }

    remove(dir: string): void {
        const canonical = path.resolve(dir);
        this.dirs = this.dirs.filter((d) => d !== canonical);
    }
}

/** Read a list of paths, ignoring anything malformed. */
function read(file: string, limit: number): string[] | undefined {
    let data: unknown;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return undefined;
    }
    if (!Array.isArray(data)) return undefined;
    const dirs: string[] = [];
    for (const dir of data) {
        if (typeof dir !== 'string' || dir === '' || dirs.includes(dir)) continue;
        dirs.push(dir);
        if (dirs.length === limit) break;
    }
    return dirs;
}
