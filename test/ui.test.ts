// Tests for the window logic (key mappings, focus, mouse, closing), the file
// tree, the key map, highlighting, icons and the WebSocket server.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';

import { AppOptions, WimApp } from '../src/app';
import { MemoryClipboard } from '../src/clipboard';
import { configPath, defaultConfig } from '../src/config';
import { parseKeys } from '../src/editor/keys';
import { FileTree } from '../src/filetree';
import { Glide } from '../src/glide';
import { GitDiff, deletedLines, diffLines, lineChanges, readBase } from '../src/gitdiff';
import { Buffer as TextBuffer } from '../src/editor/buffer';
import { ACE, C, Cache, GDSCRIPT, JS, MARKDOWN, RUST, State, Token, detect, fenceLanguage, highlightLine, NORMAL } from '../src/highlight';
import * as icons from '../src/icons';
import { imageSize } from '../src/image';
import { Keymap } from '../src/keymap';
import { diagramId } from '../src/markdown';
import { ServerSpec } from '../src/lsp/servers';
import { AudioCommand, Caret, ClientMessage, DrawCmd } from '../src/protocol';
import { MemoryRecentProjects, RecentFiles } from '../src/recent';
import { theme } from '../src/theme';
import { startServer } from '../src/server';

function tempDir(name: string): string {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `wim-${name}-`)));
}

// ----- The window logic ------------------------------------------------------------

interface Harness {
    app: WimApp;
    frames: DrawCmd[][];
    /** Where each frame said the caret was, for the input method's window. */
    carets: (Caret | undefined)[];
    /** Whether each frame said keys go through the input method. */
    imes: boolean[];
    quit: () => boolean;
    send: (msg: ClientMessage) => void;
    type: (keys: string) => void;
    /** All text drawn in the last frame. */
    text: () => string;
}

function harness(file?: string, servers: ServerSpec[] = [], opts: Partial<AppOptions> = {}): Harness {
    const frames: DrawCmd[][] = [];
    const carets: (Caret | undefined)[] = [];
    const imes: boolean[] = [];
    let quit = false;
    const app = new WimApp({
        path: file,
        // Tests start in an editor; pass `dashboard: true` to start on the
        // dashboard instead.
        dashboard: false,
        icons: false,
        clipboard: new MemoryClipboard(),
        servers,
        onFrame: (_title, _dirty, cmds, _animating, _tracking, caret, ime) => {
            frames.push(cmds);
            carets.push(caret);
            imes.push(ime);
        },
        onQuit: () => {
            quit = true;
        },
        ...opts,
    });
    const send = (msg: ClientMessage): void => app.handleMessage(msg);
    send({ t: 'resize', width: 800, height: 600, charW: 10, lineH: 20 });
    return {
        app,
        frames,
        carets,
        imes,
        quit: () => quit,
        send,
        type: (keys) => {
            for (const k of parseKeys(keys)) send({ t: 'key', key: k.key, ctrl: k.ctrl, alt: k.alt });
        },
        text: () =>
            frames[frames.length - 1]
                .filter((c): c is Extract<DrawCmd, ['text', ...unknown[]]> => c[0] === 'text')
                .map((c) => c[3])
                .join('\n'),
    };
}

test('typing edits the buffer and repaints', () => {
    const h = harness();
    h.type('ihello<Esc>');
    assert.equal(h.app.editor.buffer.text(), 'hello');
    assert.match(h.text(), /hello/);
    assert.match(h.text(), /NORMAL/);
});

test('the frame says where the caret is, for the input method', () => {
    const h = harness();
    h.type('iabc<Esc>0');
    const start = h.carets[h.carets.length - 1];
    assert.ok(start, 'the window is told where to put the input method');
    h.type('l');
    const next = h.carets[h.carets.length - 1]!;
    assert.equal(next.x - start.x, 10, 'one cell for an ASCII character');
    assert.equal(next.w, 10);
});

test('wide characters take two cells, in the text and the caret', () => {
    const h = harness();
    h.type('i中好<Esc>0');
    assert.equal(h.app.editor.displayCol(0, 1), 2, 'a Chinese character is two cells');
    const start = h.carets[h.carets.length - 1]!;
    h.type('l');
    const next = h.carets[h.carets.length - 1]!;
    assert.equal(next.x - start.x, 20, 'the next Chinese character starts two cells on');
    assert.equal(next.w, 20, 'the caret covers both cells of a wide character');
});

test('the input method composes only while text is being entered', () => {
    const h = harness();
    assert.equal(h.imes[h.imes.length - 1], false, 'Normal mode keys are Vim commands');
    h.type('i');
    assert.equal(h.imes[h.imes.length - 1], true, 'Insert mode takes text');
    h.type('<Esc>');
    assert.equal(h.imes[h.imes.length - 1], false, 'back to Normal mode');
    h.type('v');
    assert.equal(h.imes[h.imes.length - 1], false, 'Visual mode keys are commands');
    h.type('<Esc>:');
    assert.equal(h.imes[h.imes.length - 1], false, 'the command line takes keys, not text');
});

test('leader mappings wait for the next key', () => {
    const h = harness();
    h.type('ifoo<Esc>');
    h.type(',d');
    assert.equal(h.app.editor.buffer.text(), '', ',d deletes the line');
    // Inside a command mappings don't apply: `f,` finds a comma.
    h.type('ia,b<Esc>0f,');
    assert.equal(h.app.editor.cursor.col, 1);
});

test('an unmapped leader key times out and is typed', async () => {
    const h = harness();
    h.type('ia,b<Esc>0');
    h.type(',');
    assert.equal(h.app.editor.cursor.col, 0, 'waiting for the rest of the mapping');
    await new Promise((r) => setTimeout(r, 400));
    // `,` alone repeats the last `f` backwards; there was none, so no move.
    assert.equal(h.app.editor.cursor.col, 0);
    assert.match(h.text(), /NORMAL/);
});

test('insert-char mappings read one more key', () => {
    const h = harness();
    h.type('ixy<Esc>0');
    h.type('çz');
    assert.equal(h.app.editor.buffer.text(), 'zxy');
    h.type('∂q');
    assert.equal(h.app.editor.buffer.text(), 'zqxy');
});

test('Ctrl+` toggles the terminal from any window', () => {
    const h = harness();
    const state = h.app as unknown as { terminalVisible: boolean; focus: string };
    try {
        h.type('<C-`>');
        assert.equal(state.terminalVisible, true);
        assert.equal(state.focus, 'Terminal');
        h.type('<C-`>');
        assert.equal(state.terminalVisible, false);
        assert.equal(state.focus, 'Editor');
        assert.equal(h.app.editor.buffer.text(), '', 'the key is not typed into the buffer');
    } finally {
        // Showing the terminal starts a shell, which would keep the test alive.
        h.app.dispose();
    }
});

test('Ctrl+n toggles the file tree and Ctrl+h/l move focus', () => {
    const dir = tempDir('app-tree');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'beta\n');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
        const h = harness();
        h.type('<C-n>');
        assert.match(h.text(), /TREE/);
        assert.match(h.text(), /a\.txt/);
        h.type('j<CR>');
        assert.equal(h.app.editor.buffer.text(), 'beta');
        assert.match(h.text(), /NORMAL/);
        h.type('<C-h>');
        assert.match(h.text(), /TREE/);
        h.type('<C-l>');
        assert.match(h.text(), /NORMAL/);
        h.type('<C-n>');
        assert.doesNotMatch(h.text(), /a\.txt/);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('a directory argument becomes the working directory, with no file open', () => {
    const dir = tempDir('app-dir');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'main.rs'), 'fn main() {}\n');
    const cwd = process.cwd();
    try {
        const h = harness(dir);
        assert.equal(process.cwd(), dir);
        assert.equal(h.app.editor.filePath, undefined);
        assert.equal(h.app.editor.message, undefined, 'no error about the directory');
        assert.match(h.text(), /\[No Name\]/);
        // Opening a directory starts with the tree open and focused.
        h.type('<CR>j<CR>');
        assert.equal(h.app.editor.filePath, path.join(dir, 'src', 'main.rs'));
        assert.equal(h.app.editor.buffer.text(), 'fn main() {}');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test("a file argument makes the file's directory the working directory", () => {
    const dir = tempDir('app-file');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'main.rs'), 'fn main() {}\n');
    fs.writeFileSync(path.join(dir, 'src', 'lib.rs'), '');
    const cwd = process.cwd();
    try {
        process.chdir(dir);
        const h = harness('src/main.rs');
        assert.equal(process.cwd(), path.join(dir, 'src'));
        assert.equal(h.app.editor.filePath, path.join(dir, 'src', 'main.rs'));
        assert.equal(h.app.editor.buffer.text(), 'fn main() {}');
        // The tree (and so the pickers) start there.
        h.type('<C-n>');
        assert.match(h.text(), /lib\.rs/);
        assert.doesNotMatch(h.text(), /\bsrc\b/);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('a in the tree creates files and directories', () => {
    const dir = tempDir('app-create');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'main.rs'), '');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
        const h = harness();
        // On a directory, the prompt starts in it.
        h.type('<C-n>a');
        assert.match(h.text(), /Create File/);
        assert.match(h.text(), new RegExp(`src\\${path.sep}`));
        h.type('lib.rs<CR>');
        assert.ok(fs.existsSync(path.join(dir, 'src', 'lib.rs')));
        assert.match(h.text(), /TREE/, 'the tree keeps focus');
        assert.match(h.text(), /lib\.rs/);
        // On a file, it starts in the file's directory; missing directories
        // are made, and a trailing slash makes a directory.
        h.type('a<C-u>deep/er/x.txt<CR>');
        assert.ok(fs.existsSync(path.join(dir, 'deep', 'er', 'x.txt')));
        h.type('a<C-u>empty/<CR>');
        assert.ok(fs.statSync(path.join(dir, 'empty')).isDirectory());
        h.type('a<C-u>deep/er/x.txt<CR>');
        assert.match(h.app.editor.message?.text ?? '', /already exists/);
        // Escape cancels.
        h.type('anever<Esc>');
        assert.ok(!fs.existsSync(path.join(dir, 'never')));
        // A new file is selected, ready to open.
        h.type('a<C-u>new.txt<CR><CR>');
        assert.equal(h.app.editor.filePath, path.join(dir, 'new.txt'));
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('clicking places the cursor and dragging selects', () => {
    const h = harness();
    h.type('ione two<CR>three<Esc>');
    // Gutter: 4 columns of 10px, then 6px padding.
    const x = (col: number): number => 46 + col * 10 + 5;
    h.send({ t: 'mouse', kind: 'down', x: x(4), y: 5 });
    assert.deepEqual(h.app.editor.cursor, { line: 0, col: 4 });
    h.send({ t: 'mouse', kind: 'move', x: x(2), y: 25 });
    h.send({ t: 'mouse', kind: 'up', x: x(2), y: 25 });
    assert.equal(h.app.editor.mode, 'Visual');
    assert.deepEqual(h.app.editor.cursor, { line: 1, col: 2 });
});

test('closing with unsaved changes warns once', () => {
    const h = harness();
    h.type('ix<Esc>');
    h.send({ t: 'close' });
    assert.ok(!h.quit());
    assert.match(h.text(), /E37/);
    h.send({ t: 'close' });
    assert.ok(h.quit());
});

test(':q exits when nothing is modified', () => {
    const h = harness();
    h.type(':q<CR>');
    assert.ok(h.quit());
});

test('Cmd+V pastes the clipboard in Insert mode', () => {
    const clipboard = new MemoryClipboard();
    clipboard.text = 'pasted';
    const app = new WimApp({ dashboard: false, icons: false, clipboard, onFrame: () => { }, onQuit: () => { } });
    app.handleMessage({ t: 'key', key: 'i', ctrl: false, alt: false });
    app.handleMessage({ t: 'command', name: 'paste' });
    assert.equal(app.editor.buffer.text(), 'pasted');
});

test('Cmd+N opens a new window, from the dashboard too', () => {
    let opened = 0;
    const h = harness(undefined, [], { dashboard: true, onNewWindow: () => opened++ });
    h.send({ t: 'command', name: 'newWindow' });
    assert.equal(opened, 1);
});

test('Cmd+Shift+R reopens the window, warning once about unsaved changes', () => {
    let reopened = 0;
    const h = harness(undefined, [], { onReopenWindow: () => reopened++ });
    h.type('ix<Esc>');
    h.send({ t: 'command', name: 'reopenWindow' });
    assert.equal(reopened, 0);
    assert.match(h.text(), /E37/);
    h.send({ t: 'command', name: 'reopenWindow' });
    assert.equal(reopened, 1);
});

test('Cmd+Shift+R reopens a clean window right away', () => {
    let reopened = 0;
    const h = harness(undefined, [], { onReopenWindow: () => reopened++ });
    h.send({ t: 'command', name: 'reopenWindow' });
    assert.equal(reopened, 1);
});

test('reopening passes the project folder and the file being edited', () => {
    const dir = tempDir('reopen');
    const sub = path.join(dir, 'src');
    fs.mkdirSync(sub);
    const file = path.join(sub, 'a.txt');
    fs.writeFileSync(file, '');
    const cwd = process.cwd();
    let target: { project?: string; file?: string } | undefined;
    try {
        process.chdir(dir);
        const h = harness(dir, [], {
            file,
            onReopenWindow: (project, open) => {
                target = { project, file: open };
            },
        });
        h.send({ t: 'command', name: 'reopenWindow' });
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
    // The project stays `dir`, not the file's `src`.
    assert.deepEqual(target, { project: dir, file });
});

test('a file opens without taking its folder as the project', () => {
    const dir = tempDir('project');
    const sub = path.join(dir, 'src');
    fs.mkdirSync(sub);
    const file = path.join(sub, 'a.ts');
    fs.writeFileSync(file, '');
    const cwd = process.cwd();
    try {
        process.chdir(dir);
        const h = harness(dir, [], { file });
        assert.equal(h.app.editor.filePath, file);
        assert.equal(fs.realpathSync.native(process.cwd()), dir);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('malformed keys from the window are ignored', () => {
    const h = harness();
    h.send({ t: 'key', key: 'NotAKey', ctrl: false, alt: false });
    h.send({ t: 'key', key: '', ctrl: false, alt: false });
    assert.equal(h.app.editor.buffer.text(), '');
});

// ----- File tree -------------------------------------------------------------------

function names(tree: FileTree): string[] {
    return tree.rows.map((r) => '  '.repeat(r.depth) + r.name);
}

function press(tree: FileTree, keys: string) {
    let last = tree.handleKey(parseKeys('<Esc>')[0]);
    for (const k of parseKeys(keys)) last = tree.handleKey(k);
    return last;
}

test('file tree navigates directories', () => {
    const root = tempDir('tree');
    fs.mkdirSync(path.join(root, 'src/deep'), { recursive: true });
    fs.mkdirSync(path.join(root, '.git'));
    for (const f of ['b.txt', 'A.md', 'src/main.rs', 'src/deep/x.rs']) fs.writeFileSync(path.join(root, f), '');
    const tree = new FileTree(root);
    assert.deepEqual(names(tree), ['src', 'A.md', 'b.txt'], 'dirs first, case-insensitive, .git hidden');

    assert.deepEqual(press(tree, '<CR>'), { t: 'None' });
    assert.deepEqual(names(tree), ['src', '  deep', '  main.rs', 'A.md', 'b.txt']);
    assert.deepEqual(press(tree, 'jj<CR>'), { t: 'Open', path: path.join(root, 'src/main.rs') });
    press(tree, 'hh');
    assert.deepEqual(names(tree), ['src', 'A.md', 'b.txt'], 'h goes to parent, then collapses it');
    press(tree, '<CR><BS>');
    assert.deepEqual(names(tree), ['src', 'A.md', 'b.txt'], 'Backspace on an open folder collapses it');
    assert.deepEqual(press(tree, 'G<CR>'), { t: 'Open', path: path.join(root, 'b.txt') });

    tree.reveal(path.join(root, 'src/deep/x.rs'));
    assert.equal(tree.rows[tree.selected].path, path.join(root, 'src/deep/x.rs'));
    assert.deepEqual(press(tree, 'q'), { t: 'Close' });
    fs.rmSync(root, { recursive: true });
});

test('file tree keeps the scroll inside the tree when it changes', () => {
    const root = tempDir('tree-scroll');
    // Enough collapsed folders that the last one sits at the top of the last
    // page, with children below it.
    for (let i = 0; i < 31; i++) fs.mkdirSync(path.join(root, `d${String(i).padStart(2, '0')}`));
    for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(root, 'd30', `f${i}.txt`), '');
    const tree = new FileTree(root);
    tree.setViewRows(10);
    tree.select(30);
    press(tree, '<CR>');
    assert.equal(tree.rows.length, 40);

    tree.scrollBy(1000);
    assert.equal(tree.scroll, 30, 'scrolled to the last page');
    press(tree, 'h');
    assert.equal(tree.rows.length, 31, 'the folder closed');
    assert.ok(tree.scroll <= tree.rows.length - 10, 'the scroll is not past the last page');
    tree.scrollBy(1);
    assert.equal(tree.scroll, tree.rows.length - 10, 'scrolling down reaches the bottom');

    // Shrinking the view keeps the scroll inside it too.
    tree.setViewRows(20);
    assert.ok(tree.scroll <= tree.rows.length - 20);
    fs.rmSync(root, { recursive: true });
});

test('file tree wheel scrolling is not undone by a repaint', () => {
    const root = tempDir('tree-wheel');
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(root, `f${String(i).padStart(2, '0')}.txt`), '');
    const tree = new FileTree(root);
    tree.setViewRows(10);
    tree.select(0);
    tree.scrollBy(5);
    assert.equal(tree.scroll, 5);
    // Every frame asks for the same height; it must not pull the view back
    // to the selection.
    tree.setViewRows(10);
    assert.equal(tree.scroll, 5, 'the wheel scroll is kept while the selection is out of view');
    fs.rmSync(root, { recursive: true });
});

test('file tree hides git-ignored files', (t) => {
    const root = tempDir('tree-git');
    fs.mkdirSync(path.join(root, 'target/debug'), { recursive: true });
    fs.mkdirSync(path.join(root, 'empty'));
    fs.writeFileSync(path.join(root, '.gitignore'), 'target/\n*.log\n');
    fs.writeFileSync(path.join(root, 'main.rs'), '');
    fs.writeFileSync(path.join(root, 'debug.log'), '');
    if (spawnSync('git', ['init', '-q', root]).status !== 0) {
        t.skip('git is not available');
        return;
    }
    const tree = new FileTree(root);
    assert.deepEqual(names(tree), ['empty', '.gitignore', 'main.rs']);
    assert.ok(tree.rows[0].empty);
    fs.rmSync(root, { recursive: true });
});

test('file tree can show hidden files', (t) => {
    const root = tempDir('tree-hidden');
    fs.mkdirSync(path.join(root, '.git'));
    fs.mkdirSync(path.join(root, 'target'));
    fs.writeFileSync(path.join(root, '.DS_Store'), '');
    fs.writeFileSync(path.join(root, '.gitignore'), 'target/\n');
    fs.writeFileSync(path.join(root, 'main.rs'), '');
    if (spawnSync('git', ['init', '-q', root]).status !== 0) {
        t.skip('git is not available');
        return;
    }
    const tree = new FileTree(root);
    assert.deepEqual(names(tree), ['.gitignore', 'main.rs'], 'hidden entries are not shown');
    tree.toggleHidden();
    assert.deepEqual(names(tree), ['.git', 'target', '.DS_Store', '.gitignore', 'main.rs'], 'hidden entries are shown');
    assert.equal(tree.showHidden, true);
    tree.toggleHidden();
    assert.deepEqual(names(tree), ['.gitignore', 'main.rs'], 'hidden entries are hidden again');
    fs.rmSync(root, { recursive: true });
});

test('file tree colors names by git status', (t) => {
    const root = tempDir('tree-status');
    const git = (...args: string[]) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    if (git('init', '-q').status !== 0) {
        t.skip('git is not available');
        return;
    }
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, 'new'));
    fs.writeFileSync(path.join(root, 'src', 'a.rs'), 'a');
    fs.writeFileSync(path.join(root, 'clean.rs'), 'c');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    fs.writeFileSync(path.join(root, 'src', 'a.rs'), 'changed');
    fs.writeFileSync(path.join(root, 'new', 'b.rs'), 'b');
    fs.writeFileSync(path.join(root, 'staged.rs'), 's');
    git('add', 'staged.rs');
    const tree = new FileTree(root);
    tree.reveal(path.join(root, 'src', 'a.rs'));
    tree.reveal(path.join(root, 'new', 'b.rs'));
    const status = (rel: string) => tree.rows.find((r) => r.path === path.join(root, rel))?.git;
    assert.equal(status('src/a.rs'), 'Modified');
    assert.equal(status('src'), 'Modified', 'a directory shows what changed inside it');
    assert.equal(status('new'), 'Untracked');
    assert.equal(status('new/b.rs'), 'Untracked', 'inside an untracked directory');
    assert.equal(status('staged.rs'), 'Staged');
    assert.equal(status('clean.rs'), undefined);
    // Status is read again after files change.
    git('add', 'src/a.rs');
    tree.refreshGitStatus();
    assert.equal(status('src/a.rs'), 'Staged');
    fs.rmSync(root, { recursive: true });
});

test('the wheel scrolls the file tree without pulling it back to the selection', () => {
    const dir = tempDir('app-tree-wheel');
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(2, '0')}.txt`), '');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
        const h = harness();
        h.type('<C-n>');
        const tree = (h.app as unknown as { tree: FileTree }).tree;
        assert.equal(tree.selected, 0);
        // A wheel notch over the sidebar: three lines, in line mode.
        h.send({ t: 'wheel', x: 10, y: 40, delta: 3, dx: 0, mode: 1, zoom: false });
        assert.equal(tree.scroll, 3, 'the view scrolled, though the selection stayed at the top');
        h.send({ t: 'wheel', x: 10, y: 40, delta: 100, dx: 0, mode: 1, zoom: false });
        assert.equal(tree.scroll, tree.rows.length - 28, 'the last row is at the bottom');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('with smooth scrolling, the file tree rows glide to where they scrolled', async () => {
    const dir = tempDir('app-tree-smooth');
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(2, '0')}.txt`), '');
    const cwd = process.cwd();
    process.chdir(dir);
    const rowYs = (cmds: DrawCmd[]): number[] =>
        cmds
            .filter((c): c is Extract<DrawCmd, ['text', ...unknown[]]> => c[0] === 'text' && /^f\d+\.txt$/.test(c[3]))
            .map((c) => c[2]);
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 400));
    const wheel = (h: Harness): void => h.send({ t: 'wheel', x: 10, y: 40, delta: 3, dx: 0, mode: 1, zoom: false });
    const last = (h: Harness): DrawCmd[] => h.frames[h.frames.length - 1];
    try {
        // Off, the tree jumps straight to where it scrolled.
        const plain = harness();
        plain.type('<C-n>');
        wheel(plain);
        assert.ok(rowYs(last(plain)).every((y) => y % 20 === 0), 'no fractional rows');

        const config = defaultConfig();
        config.editor.smoothScroll = true;
        const h = harness(undefined, [], { config });
        h.type('<C-n>');
        wheel(h);
        assert.equal((h.app as unknown as { tree: FileTree }).tree.scroll, 3);
        assert.ok(rowYs(last(h)).some((y) => y % 20 !== 0), 'the rows are on their way');
        await settle();
        assert.ok(rowYs(last(h)).every((y) => y % 20 === 0), 'and have arrived');
        assert.match(h.text(), /^f03\.txt$/m, 'at the new scroll position');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('lines are diffed into hunks', () => {
    assert.deepEqual(diffLines(['a', 'b', 'c'], ['a', 'b', 'c']), []);
    assert.deepEqual(diffLines(['a', 'b', 'c'], ['a', 'x', 'c']), [[1, 2, 1, 2]]);
    assert.deepEqual(diffLines(['a', 'b', 'c', 'd'], ['x', 'a', 'c', 'd', 'y']), [[0, 0, 0, 1], [1, 2, 2, 2], [4, 4, 4, 5]]);
    assert.deepEqual(diffLines([], ['a']), [[0, 0, 0, 1]]);
});

test('each line is marked as added, changed or next to removed lines', () => {
    const changes = (base: string, current: string) => lineChanges(base.split(''), current.split(''));
    assert.deepEqual(changes('abc', 'abxc'), [undefined, undefined, 'Added', undefined]);
    assert.deepEqual(changes('abc', 'axc'), [undefined, 'Modified', undefined]);
    assert.deepEqual(changes('abc', 'ac'), ['Deleted', undefined], 'on the line above');
    assert.deepEqual(changes('abc', 'bc'), ['DeletedAbove', undefined], 'removed from the top');
    // Two lines for one: one changed, one added.
    assert.deepEqual(changes('abc', 'axyc'), [undefined, 'Modified', 'Added', undefined]);
    assert.deepEqual(changes('', 'ab'), ['Added', 'Added'], 'a file git doesn\'t track yet');
});

test('deleted lines are placed below the lines that replaced them', () => {
    const gone = (base: string, current: string): [number, string[]][] => [...deletedLines(base.split(''), current.split(''))];
    assert.deepEqual(gone('abc', 'abc'), []);
    assert.deepEqual(gone('abc', 'abxc'), [], 'insertions remove nothing');
    assert.deepEqual(gone('abc', 'axc'), [[1, ['b']]], 'under the new line');
    assert.deepEqual(gone('abc', 'axyc'), [[2, ['b']]], 'under the last of several new lines');
    assert.deepEqual(gone('abcd', 'aXd'), [[1, ['b', 'c']]], 'several removed lines keep their order');
    assert.deepEqual(gone('abc', 'ac'), [[0, ['b']]], 'under the line above a deletion');
    assert.deepEqual(gone('abc', 'bc'), [[-1, ['a']]], 'above the first line');
});

test('the git diff keeps the removed text with the line marks', () => {
    const diff = new GitDiff(() => ['one', 'two', 'three']);
    const buf = TextBuffer.fromText('one\nTWO\nthree\n');
    assert.deepEqual(diff.lineChanges('a.txt', buf), [undefined, 'Modified', undefined]);
    assert.deepEqual([...diff.deletedLines('a.txt', buf)!], [[1, ['two']]]);
    buf.replaceLine(2, Array.from('THREE'));
    assert.deepEqual([...diff.deletedLines('a.txt', buf)!], [[2, ['two', 'three']]]);
    assert.deepEqual(diff.lineChanges('a.txt', buf), [undefined, 'Modified', 'Modified']);
    assert.equal(diff.deletedLines(undefined, buf), undefined, 'no file');
});

test('git changes are against the index, and follow edits', (t) => {
    const root = tempDir('gitdiff');
    const git = (...args: string[]) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    if (git('init', '-q').status !== 0) {
        t.skip('git is not available');
        return;
    }
    const file = path.join(root, 'a.txt');
    fs.writeFileSync(file, 'one\r\ntwo\r\nthree\r\n');
    fs.writeFileSync(path.join(root, '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(root, 'new.txt'), 'n\n');
    fs.writeFileSync(path.join(root, 'x.log'), 'l\n');
    git('add', 'a.txt', '.gitignore');
    git('commit', '-q', '-m', 'first');
    assert.deepEqual(readBase(file), ['one', 'two', 'three']);
    assert.deepEqual(readBase(path.join(root, 'new.txt')), [], 'untracked: every line is new');
    assert.equal(readBase(path.join(root, 'x.log')), undefined, 'ignored');
    const outside = tempDir('gitdiff-outside');
    assert.equal(readBase(path.join(outside, 'b.txt')), undefined, 'outside a repository');

    let reads = 0;
    const diff = new GitDiff((p) => (reads++, readBase(p)));
    const buf = TextBuffer.fromText('one\ntwo\nthree\n');
    assert.deepEqual(diff.lineChanges(file, buf), [undefined, undefined, undefined]);
    buf.replaceLine(1, Array.from('TWO'));
    assert.deepEqual(diff.lineChanges(file, buf), [undefined, 'Modified', undefined], 'as typed, before writing');
    assert.equal(reads, 1, "git's copy is kept");
    // Staged, the change is no longer marked.
    fs.writeFileSync(file, buf.toFileText());
    git('add', 'a.txt');
    diff.invalidate();
    assert.deepEqual(diff.lineChanges(file, buf), [undefined, undefined, undefined]);
    assert.equal(diff.lineChanges(undefined, buf), undefined, 'no file');
    fs.rmSync(root, { recursive: true });
    fs.rmSync(outside, { recursive: true });
});

test('changed lines are marked at the left of the gutter', (t) => {
    const root = tempDir('gitdiff-app');
    const git = (...args: string[]) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    if (git('init', '-q').status !== 0) {
        t.skip('git is not available');
        return;
    }
    const file = path.join(root, 'a.txt');
    fs.writeFileSync(file, 'one\ntwo\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');
    const cwd = process.cwd();
    try {
        const h = harness(file);
        const marks = () => h.frames[h.frames.length - 1].filter((c) => c[0] === 'rect' && c[3] === 2 && [theme.GIT_ADD, theme.GIT_CHANGE].includes(c[5] as string));
        assert.equal(marks().length, 0);
        h.type('onew<Esc>');
        const [added] = marks();
        assert.ok(added, 'a mark for the new line');
        assert.equal(added[5], theme.GIT_ADD);
        assert.equal(added[2], 20, 'beside the second line');
    } finally {
        process.chdir(cwd);
        fs.rmSync(root, { recursive: true });
    }
});

test(',td shows deleted git lines below their replacements on red', (t) => {
    const root = tempDir('gitdiff-deleted');
    const git = (...args: string[]) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    if (git('init', '-q').status !== 0) {
        t.skip('git is not available');
        return;
    }
    const file = path.join(root, 'a.txt');
    fs.writeFileSync(file, 'one\ntwo\nthree\nfour\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');
    const cwd = process.cwd();
    try {
        const h = harness(file);
        h.app.editor.buffer.replaceLine(1, Array.from('TWO'));
        h.app.editor.cursor = { line: 3, col: 0 };
        h.app.render();
        const frame = () => h.frames[h.frames.length - 1];
        const texts = () => frame().filter((c) => c[0] === 'text').map((c) => c[3]);
        const at = (s: string) => frame().find((c) => c[0] === 'text' && c[3] === s);
        const yOf = (c: DrawCmd | undefined): number | undefined => (c && c[0] === 'text' ? c[2] : undefined);
        const before = h.carets[h.carets.length - 1];

        assert.ok(!texts().includes('two'), 'the original is hidden by default');
        h.type(',td');
        assert.ok(h.app.editor.options.showdeleted, ',td turns it on');
        assert.ok(texts().includes('two'), 'the original line is drawn');
        const bands = frame().filter((c) => c[0] === 'rect' && c[5] === theme.DIFF_DELETE_BG);
        assert.equal(bands.length, 1, 'a red band for the deleted line');
        assert.equal(bands[0][4], 20, 'one line high');
        const replacement = at('TWO');
        const deleted = at('two');
        assert.ok(replacement && deleted);
        assert.equal(yOf(deleted)! - yOf(replacement)!, 20, 'below the line that replaced it');
        const after = h.carets[h.carets.length - 1];
        assert.ok(before && after);
        assert.equal(after.y - before.y, 20, 'the caret follows its line down');

        // A click on the removed row lands on the line it belongs to.
        h.send({ t: 'mouse', kind: 'down', x: 60, y: yOf(deleted)! + 10 });
        assert.equal(h.app.editor.cursor.line, 1);

        h.type(',td');
        assert.ok(!h.app.editor.options.showdeleted, ',td turns it off again');
        assert.ok(!texts().includes('two'), 'and the deleted line is gone');
    } finally {
        process.chdir(cwd);
        fs.rmSync(root, { recursive: true });
    }
});

test('lines removed from the start of a file are shown above it', (t) => {
    const root = tempDir('gitdiff-start');
    const git = (...args: string[]) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    if (git('init', '-q').status !== 0) {
        t.skip('git is not available');
        return;
    }
    const file = path.join(root, 'a.txt');
    fs.writeFileSync(file, 'one\ntwo\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');
    const cwd = process.cwd();
    try {
        const h = harness(file);
        h.type('ggdd,td');
        const frame = h.frames[h.frames.length - 1];
        const yOf = (s: string): number | undefined => {
            const c = frame.find((c) => c[0] === 'text' && c[3] === s);
            return c && c[0] === 'text' ? c[2] : undefined;
        };
        assert.ok(yOf('one') !== undefined, 'the removed first line is drawn');
        assert.equal(yOf('two')! - yOf('one')!, 20, 'just above the line that replaced it');
        assert.equal(h.app.editor.buffer.text(), 'two', 'the buffer is unchanged');
    } finally {
        process.chdir(cwd);
        fs.rmSync(root, { recursive: true });
    }
});

test('many deleted lines do not push the caret out of the view', (t) => {
    const root = tempDir('gitdiff-scroll');
    const git = (...args: string[]) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    if (git('init', '-q').status !== 0) {
        t.skip('git is not available');
        return;
    }
    const file = path.join(root, 'a.txt');
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) lines.push(`line ${i}`);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');
    const cwd = process.cwd();
    try {
        const h = harness(file);
        h.type('gg5j30ddj');
        const ed = h.app.editor;
        assert.equal(ed.cursor.line, 6);
        assert.equal(ed.scrollTop, 0, 'the 30 removed lines are still hidden');
        h.type(',td');
        assert.ok(ed.scrollTop > 0, 'the view follows the caret past the removed lines');
        const caret = h.carets[h.carets.length - 1]!;
        assert.ok(caret.y >= 0 && caret.y + caret.h <= 600 - 40, 'and the caret is on screen');
    } finally {
        process.chdir(cwd);
        fs.rmSync(root, { recursive: true });
    }
});

test('the context lines show at the top once they are above the view', () => {
    const dir = tempDir('context');
    const file = path.join(dir, 'a.py');
    const lines = ['class Foo:', '    def bar(self):'];
    for (let i = 0; i < 60; i++) lines.push(`        x = ${i}`);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const cwd = process.cwd();
    const h = harness(file);
    const frame = (): DrawCmd[] => h.frames[h.frames.length - 1];
    const bands = () => frame().filter((c) => c[0] === 'rect' && c[5] === theme.CONTEXT_BG);
    const topRow = () =>
        frame()
            .filter((c) => c[0] === 'text' && c[2] === 0)
            .map((c) => c[3])
            .join('');

    h.type(':60<CR>');
    const ed = h.app.editor;
    const first = ed.scrollTop;
    assert.ok(first > 1, 'the class is above the view');
    assert.ok(bands().length > 0, 'a band for the context rows');
    assert.equal(bands()[0][2], 0, 'at the top of the view');
    assert.match(topRow(), /class Foo:/, 'the line it is inside shows there');

    h.type('gg');
    assert.equal(bands().length, 0, 'no band while those lines are in the view');

    h.type(':60<CR>');
    h.type(':set nocontext<CR>');
    assert.equal(bands().length, 0, 'no band with :set nocontext');
    h.type(':set context<CR>');
    assert.ok(bands().length > 0, 'and the band is back');

    // A click on a context row goes to its line; one on the rows below them
    // still goes to the line they show.
    h.send({ t: 'mouse', kind: 'down', x: 60, y: 10 });
    assert.equal(ed.cursor.line, 0, 'the top row is the class line');
    h.type(':60<CR>');
    const viewTop = ed.scrollTop;
    h.send({ t: 'mouse', kind: 'down', x: 60, y: 2 * 20 + 10 });
    assert.equal(ed.cursor.line, viewTop + 2, 'the first row under the context');

    // Wrapped lines count for the rows they take.
    h.type(':60<CR>');
    h.type(':set wrap<CR>');
    assert.ok(bands().length > 0, 'the context still shows while lines wrap');
    h.type(':set nowrap<CR>');
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true });
});

test('context rows number from the cursor, like the other lines', () => {
    const dir = tempDir('context-relative');
    const file = path.join(dir, 'a.py');
    const lines = ['class Foo:', '    def bar(self):'];
    for (let i = 0; i < 60; i++) lines.push(`        x = ${i}`);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const cwd = process.cwd();
    const h = harness(file);
    const frame = (): DrawCmd[] => h.frames[h.frames.length - 1];
    const gutter = (y: number): string[] =>
        frame()
            .filter((c): c is Extract<DrawCmd, ['text', ...unknown[]]> => c[0] === 'text' && c[2] === y && c[4] === theme.GUTTER)
            .map((c) => String(c[3]));

    h.type(':60<CR>');
    assert.equal(h.app.editor.cursor.line, 59, 'the cursor is on the last line');
    assert.ok(gutter(0).includes('59'), 'the class row counts 59 lines up');
    assert.ok(gutter(20).includes('58'), 'the def row counts 58 lines up');
    assert.ok(!gutter(0).includes('1'), 'no absolute number on a context row');

    h.type(':set norelativenumber<CR>');
    assert.ok(gutter(0).includes('1'), 'the absolute number with :set norelativenumber');
    assert.ok(gutter(20).includes('2'));

    h.type(':set relativenumber<CR>');
    assert.ok(gutter(0).includes('59'), 'relative numbers come back');
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true });
});

test('dd in the tree deletes after asking', () => {
    const dir = tempDir('app-delete');
    fs.mkdirSync(path.join(dir, 'dir'));
    fs.writeFileSync(path.join(dir, 'dir', 'inner.txt'), '');
    fs.writeFileSync(path.join(dir, 'keep.txt'), '');
    fs.writeFileSync(path.join(dir, 'gone.txt'), '');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
        const h = harness();
        // The tree: dir, gone.txt, keep.txt.
        h.type('<C-n>jdd');
        assert.match(h.text(), /Delete "gone\.txt"\? \(y\/n\)/);
        h.type('n');
        assert.ok(fs.existsSync(path.join(dir, 'gone.txt')), 'n keeps it');
        assert.match(h.text(), /TREE/);
        h.type('ddy');
        assert.ok(!fs.existsSync(path.join(dir, 'gone.txt')));
        assert.doesNotMatch(h.text(), /gone\.txt"\?/);
        // A directory goes with everything in it.
        h.type('ggdd');
        assert.match(h.text(), /Delete "dir" and everything in it\?/);
        h.type('y');
        assert.ok(!fs.existsSync(path.join(dir, 'dir')));
        assert.ok(fs.existsSync(path.join(dir, 'keep.txt')));
        assert.match(h.text(), /keep\.txt/);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test(',x and :q ask whether to save unsaved changes', () => {
    const dir = tempDir('close-save');
    const cwd = process.cwd();
    fs.writeFileSync(path.join(dir, 'one'), 'one\n');
    fs.writeFileSync(path.join(dir, 'two'), 'two\n');
    process.chdir(dir);
    try {
        const h = harness();
        h.type(':e one<CR>:e two<CR>ichanged<Esc>');
        assert.equal(h.app.editor.bufferList().length, 2);
        h.type(',x');
        assert.match(h.text(), /Save changes to "two"\? \(S\/I\/C\)/);
        h.type('c');
        assert.equal(h.app.editor.bufferList().length, 2, 'c keeps the buffer');
        assert.equal(h.app.editor.buffer.text(), 'changedtwo');
        assert.equal(fs.readFileSync(path.join(dir, 'two'), 'utf8'), 'two\n', 'c writes nothing');
        h.type(',xs');
        assert.equal(h.app.editor.bufferList().length, 1, 's saves and closes it');
        assert.equal(fs.readFileSync(path.join(dir, 'two'), 'utf8'), 'changedtwo\n');
        // The last buffer: `:q` asks before quitting.
        h.type('ichanged<Esc>:q<CR>');
        assert.match(h.text(), /Save changes to "one"\? \(S\/I\/C\)/);
        h.type('<Esc>');
        assert.ok(!h.quit(), 'Esc cancels');
        // Another key says nothing, and does what it does.
        h.type(':q<CR>:q!<CR>');
        assert.ok(h.quit());
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

// ----- Key map ---------------------------------------------------------------------

test(',w and friends are subword motions, after operators too', () => {
    const h = harness();
    h.type('ifooBarBaz qux<Esc>0,w');
    assert.equal(h.app.editor.cursor.col, 3);
    h.type(',e');
    assert.equal(h.app.editor.cursor.col, 5);
    h.type(',b,b');
    assert.equal(h.app.editor.cursor.col, 0);
    h.type('d,w');
    assert.equal(h.app.editor.buffer.text(), 'BarBaz qux');
    // After an operator waiting for a character, `,` is that character.
    h.type('0df,');
    assert.equal(h.app.editor.buffer.text(), 'BarBaz qux');
});

test('leader mappings', () => {
    const map = Keymap.fromNeovimConfig();
    assert.deepEqual(map.lookup('Normal', parseKeys(','), false), { t: 'Prefix' });
    assert.deepEqual(map.lookup('Normal', parseKeys(',;'), false), {
        t: 'Exact',
        rhs: { t: 'Keys', keys: parseKeys(':w<CR>') },
        ambiguous: false,
    });
    assert.deepEqual(map.lookup('Normal', parseKeys(',W'), false), {
        t: 'Exact',
        rhs: { t: 'Keys', keys: parseKeys(':W<CR>') },
        ambiguous: false,
    });
    assert.deepEqual(map.lookup('Normal', parseKeys(',y'), false), { t: 'None' });
    assert.deepEqual(map.lookup('Insert', parseKeys(',;'), false), { t: 'None' });
    assert.equal(map.lookup('Normal', parseKeys(',k'), false).t, 'Exact', 'the project menu is not ambiguous');
    assert.deepEqual(map.lookup('Normal', parseKeys(',td'), false), {
        t: 'Exact',
        rhs: { t: 'Command', command: 'ToggleDeletedLines' },
        ambiguous: false,
    });
});

test('the tree only gets window and ex mappings', () => {
    const map = Keymap.fromNeovimConfig();
    assert.equal(map.lookup('Normal', parseKeys('<Tab>'), true).t, 'Exact');
    assert.equal(map.lookup('Normal', parseKeys('<C-l>'), true).t, 'Exact');
    assert.equal(map.lookup('Normal', parseKeys('∆'), true).t, 'None');
});

// ----- Finding files and text ----------------------------------------------------------

async function until(what: string, cond: () => boolean): Promise<void> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > 5000) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 10));
    }
}

/** A project for the finders: two files and an ignored directory. */
function finderProject(): string {
    const dir = tempDir('finder');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'main.rs'), 'fn main() {\n    let é = needle();\n}\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# needle\n');
    fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), 'needle\n');
    return dir;
}

/** Run `f` in `dir`, with or without ripgrep on the PATH. */
async function inProject(dir: string, withRipgrep: boolean, f: () => Promise<void>): Promise<void> {
    const cwd = process.cwd();
    const PATH = process.env.PATH;
    process.chdir(dir);
    if (!withRipgrep) process.env.PATH = '';
    try {
        await f();
    } finally {
        process.env.PATH = PATH;
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

for (const withRipgrep of [true, false]) {
    const how = withRipgrep ? 'with ripgrep' : 'without ripgrep';

    test(`,a finds files to open (${how})`, () =>
        inProject(finderProject(), withRipgrep, async () => {
            const h = harness();
            h.type(',a');
            assert.match(h.text(), /Find Files/);
            await until('the files', () => /2 \/ 2\n/.test(h.text()));
            assert.doesNotMatch(h.text(), /node_modules/);
            h.type('main');
            assert.match(h.text(), /1 \/ 2/);
            h.type('<CR>');
            assert.equal(h.app.editor.filePath, path.join(process.cwd(), 'src', 'main.rs'));
            assert.match(h.text(), /NORMAL/);
        }));

    test(`,fa finds files including hidden ones (${how})`, async () => {
        const cwd = finderProject();
        fs.writeFileSync(path.join(cwd, '.hidden'), 'secret\n');
        fs.mkdirSync(path.join(cwd, '.config'));
        fs.writeFileSync(path.join(cwd, '.config', 'wim.config'), '{}\n');
        fs.writeFileSync(path.join(cwd, '.gitignore'), '.hidden-ignored\nignored-dir/\n');
        // Hidden and `.gitignore`d files are listed by `,fa`, not `,a`.
        fs.writeFileSync(path.join(cwd, '.hidden-ignored'), 'secret\n');
        fs.mkdirSync(path.join(cwd, 'ignored-dir'));
        fs.writeFileSync(path.join(cwd, 'ignored-dir', 'file.txt'), 'x\n');
        if (spawnSync('git', ['init', '-q', cwd]).status !== 0) throw new Error('git init failed');
        const prevCwd = process.cwd();
        const PATH = process.env.PATH;
        process.chdir(cwd);
        if (!withRipgrep) process.env.PATH = '';
        try {
            // A plain `,a` skips hidden files.
            const plain = harness();
            plain.type(',a');
            await until('the files', () => /\d+ \/ \d+\n/.test(plain.text()));
            assert.doesNotMatch(plain.text(), /\.hidden/);
            assert.doesNotMatch(plain.text(), /\.hidden-ignored/);
            // `,fa` lists hidden files, but never `.git`.
            const h = harness();
            h.type(',fa');
            assert.match(h.text(), /Find All Files/);
            await until('the files', () => h.text().includes('.hidden') && h.text().includes('.config'));
            // `,fa` also lists files `.gitignore` hides.
            await until('the gitignored files', () => h.text().includes('.hidden-ignored') && h.text().includes('ignored-dir'));
            assert.doesNotMatch(h.text(), /node_modules/);
            assert.doesNotMatch(h.text(), /\.git\//, '`.git` is never listed');
            // What is hidden can be picked and opened.
            h.type('.hidden');
            assert.match(h.text(), /\d+ \/ \d+/);
            h.type('<CR>');
            assert.equal(h.app.editor.filePath, path.join(cwd, '.hidden'));
        } finally {
            process.env.PATH = PATH;
            process.chdir(prevCwd);
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    test(`,fa typed as separate keys opens a hidden file (${how})`, async () => {
        const cwd = finderProject();
        fs.writeFileSync(path.join(cwd, '.hidden'), 'secret\n');
        const prevCwd = process.cwd();
        const PATH = process.env.PATH;
        process.chdir(cwd);
        if (!withRipgrep) process.env.PATH = '';
        try {
            const h = harness();
            // leader, `f`, `a` as distinct keystrokes, not one burst string.
            h.type(',');
            h.type('f');
            h.type('a');
            assert.match(h.text(), /Find All Files/, '`,fa` opens the picker');
            await until('the hidden file', () => h.text().includes('.hidden'));
            h.type('.hidden');
            h.type('<CR>');
            assert.equal(h.app.editor.filePath, path.join(cwd, '.hidden'), '`,fa` opens the hidden file');
        } finally {
            process.env.PATH = PATH;
            process.chdir(prevCwd);
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });

    test(`,fw searches as you type and jumps to a match (${how})`, () =>
        inProject(finderProject(), withRipgrep, async () => {
            const h = harness();
            h.type(',fw');
            assert.match(h.text(), /Live Grep/);
            h.type('needle\\(');
            await until('the match', () => h.text().includes('src/main.rs:2:13:'));
            assert.doesNotMatch(h.text(), /README|node_modules/, 'only the matching line');
            h.type('<CR>');
            assert.equal(h.app.editor.filePath, path.join(process.cwd(), 'src', 'main.rs'));
            // The column counts characters, not the bytes of `é`.
            assert.deepEqual(h.app.editor.cursor, { line: 1, col: 12 });
        }));
}

test('a bad live grep pattern is reported', () =>
    inProject(finderProject(), true, async () => {
        const h = harness();
        h.type(',fw(');
        await until('the error', () => /regex|parse|unclosed/i.test(h.text()));
    }));

// ----- Highlighting and icons ------------------------------------------------------

function tokens(lang: typeof RUST, s: string): [string, Token][] {
    const cs = Array.from(s);
    return highlightLine(lang, cs, NORMAL)[0].map(([a, b, t]) => [cs.slice(a, b).join(''), t]);
}

test('Rust tokens', () => {
    const t = tokens(RUST, 'fn main() { let x: u32 = 42; println!("hi"); } // done');
    for (const expected of [
        ['fn', 'Keyword'],
        ['main', 'Function'],
        ['u32', 'BuiltinType'],
        ['42', 'Number'],
        ['println!', 'Macro'],
        ['"hi"', 'String'],
        ['// done', 'Comment'],
    ]) {
        assert.ok(t.some(([s, k]) => s === expected[0] && k === expected[1]), `${expected}`);
    }
});

test('Rust tokens as tree-sitter sorts them', () => {
    const kinds = (line: string): string => tokens(RUST, line).map(([s, k]) => `${s}:${k}`).join(' ');
    assert.equal(
        kinds('use std::f32::consts::{PI, TAU};'),
        'use:Keyword std:Module :::Delimiter f32:BuiltinType :::Delimiter consts:Module :::Delimiter {:Bracket ' +
        'PI:Type ,:Delimiter TAU:Type }:Bracket ;:Delimiter',
    );
    assert.equal(
        kinds('#[derive(Copy, Debug)]'),
        '#:Operator [:Bracket derive:Attribute (:Bracket Copy:Type ,:Delimiter Debug:Type ):Bracket ]:Bracket',
    );
    assert.equal(kinds('#[inline]'), '#:Operator [:Bracket inline:BuiltinAttribute ]:Bracket');
    assert.equal(
        kinds('pub fn up() -> Self { Rotation::from_radians(TAU * 0.5) }'),
        'pub:Keyword fn:Keyword up:Function (:Bracket ):Bracket ->:Delimiter Self:SelfType {:Bracket ' +
        'Rotation:Type :::Delimiter from_radians:Function (:Bracket TAU:Constant *:Operator 0.5:Number ' +
        '):Bracket }:Bracket',
    );
    assert.equal(kinds('fn lerp<T>(&self) -> bool { self.0 == None }').includes('lerp:Function'), true);
    assert.match(kinds('fn lerp<T>(&self) -> bool { self.0 == None }'), /&:Operator self:Keyword .*0:Property .*None:BuiltinConstant/);
    assert.match(kinds('let t = (other.0 - 1.5) % TAU;'), /0:Property -:Operator 1\.5:Number/);
});

test('Rust lifetimes and chars', () => {
    const t = tokens(RUST, "fn f<'a>(c: char) { 'x' }");
    assert.ok(t.some(([s, k]) => s === "'a" && k === 'Lifetime'));
    assert.ok(t.some(([s, k]) => s === "'x'" && k === 'String'));
});

test('block comments span lines', () => {
    const [, state] = highlightLine(C, Array.from('x /* start'), NORMAL);
    assert.deepEqual(state, { t: 'BlockComment' });
    const [spans, end] = highlightLine(C, Array.from('end */ y'), state);
    assert.deepEqual(spans[0], [0, 6, 'Comment']);
    assert.deepEqual(end, NORMAL);
    // A marker that ends its line isn't lost to the state that takes over.
    assert.deepEqual(highlightLine(C, Array.from('x /*'), NORMAL)[0].at(-1), [2, 4, 'Comment']);
});

test('Ace tokens', () => {
    assert.equal(detect('ace/v/ace1/examples/basics/hello.ace'), ACE);
    const kinds = (line: string): string => tokens(ACE, line).map(([s, k]) => `${s}:${k}`).join(' ');
    assert.equal(
        kinds('main :: proc(): Void {'),
        'main:Function :::Delimiter proc:Keyword (:Bracket ):Bracket ::Delimiter Void:BuiltinType {:Bracket',
    );
    // A definition's name: a type for `inductive`/`enum`, a function otherwise.
    assert.equal(
        kinds('List :: fn(T: Type) inductive {'),
        'List:Type :::Delimiter fn:Keyword (:Bracket T:Type ::Delimiter Type:BuiltinType ):Bracket inductive:Keyword {:Bracket',
    );
    assert.match(
        kinds('add :: fn(a, b: ℕ): ℕ = a + b'),
        /^add:Function .*a:Normal ,:Delimiter b:Normal .*ℕ:BuiltinType .*a:Normal \+:Operator b:Normal$/,
    );
    // A qualified constructor is a use, not a definition.
    assert.equal(kinds('Or::Right(refl)'), 'Or:Type :::Delimiter Right:Type (:Bracket refl:BuiltinConstant ):Bracket');
    assert.equal(
        kinds('p: ((1 ≡ 1) ∨ (2 ≡ 2)) = Or::Left(refl)'),
        'p:Normal ::Delimiter (:Bracket (:Bracket 1:Number ≡:Operator 1:Number ):Bracket ' +
            '∨:Operator (:Bracket 2:Number ≡:Operator 2:Number ):Bracket ):Bracket =:Operator ' +
            'Or:Type :::Delimiter Left:Type (:Bracket refl:BuiltinConstant ):Bracket',
    );
    assert.equal(
        kinds('Vec :: λ(T: Type): inductive(n: Nat): Type {'),
        'Vec:Type :::Delimiter λ:Keyword (:Bracket T:Type ::Delimiter Type:BuiltinType ):Bracket ' +
            '::Delimiter inductive:Keyword (:Bracket n:Normal ::Delimiter Nat:BuiltinType ):Bracket ' +
            '::Delimiter Type:BuiltinType {:Bracket',
    );
    assert.equal(
        kinds('f :: λ($T: Type, x: T): T = x'),
        'f:Function :::Delimiter λ:Keyword (:Bracket $:Operator T:Type ::Delimiter Type:BuiltinType ' +
            ',:Delimiter x:Normal ::Delimiter T:Type ):Bracket ::Delimiter T:Type =:Operator x:Normal',
    );
    assert.equal(
        kinds('n match { 0 | 1 => true, ? ≠ 2 => false }'),
        'n:Normal match:Keyword {:Bracket 0:Number |:Operator 1:Number =>:Delimiter true:BuiltinConstant ' +
            ',:Delimiter ?:Operator ≠:Operator 2:Number =>:Delimiter false:BuiltinConstant }:Bracket',
    );
    assert.equal(
        kinds('ℕ<@left@>right <+ mod {} +> more'),
        'ℕ:BuiltinType <@:Operator left:Normal @>:Operator right:Normal <+:Operator mod:Keyword ' +
            '{:Bracket }:Bracket +>:Operator more:Normal',
    );
    assert.equal(kinds('private Point :: struct {'), 'private:Keyword Point:Type :::Delimiter struct:Keyword {:Bracket');
    assert.equal(kinds('import embed typeof matches'), 'import:Keyword embed:Keyword typeof:Keyword matches:Normal');
    // `λ` and `∀` stay keywords when a name follows with no space.
    assert.equal(kinds('λn: ℕ'), 'λ:Keyword n:Normal ::Delimiter ℕ:BuiltinType');
    assert.equal(kinds('∀x: T'), '∀:Keyword x:Normal ::Delimiter T:Type');
});

test('GDScript files and code fences are highlighted', () => {
    assert.equal(detect('scripts/player.gd'), GDSCRIPT);
    const kinds = (line: string): string => tokens(GDSCRIPT, line).map(([s, k]) => `${s}:${k}`).join(' ');
    assert.match(kinds('@export var speed: float = 3.5 # movement speed'), /@export:Macro/);
    assert.match(kinds('@export var speed: float = 3.5 # movement speed'), /var:Keyword/);
    assert.match(kinds('@export var speed: float = 3.5 # movement speed'), /float:BuiltinType/);
    assert.match(kinds('@export var speed: float = 3.5 # movement speed'), /3\.5:Number/);
    assert.match(kinds('func _ready() -> void:'), /func:Keyword/);
    assert.match(kinds('func _ready() -> void:'), /void:BuiltinType/);
    assert.match(kinds('func _ready() -> void:'), /:Delimiter/);
    assert.match(kinds('# comment'), /comment:Comment/);
    assert.equal(fenceLanguage('gdscript'), GDSCRIPT);
});

test('Ace comments carry across lines and strings end with the line', () => {
    const [openLine, open] = highlightLine(ACE, Array.from('x: Nat = /* start'), NORMAL);
    assert.deepEqual(open, { t: 'BlockComment' });
    assert.deepEqual(openLine.at(-1), [9, 17, 'Comment']);
    const [spans, end] = highlightLine(ACE, Array.from('still */ y'), open);
    assert.deepEqual(spans[0], [0, 8, 'Comment']);
    assert.deepEqual(end, NORMAL);
    // A comment marker that ends its line is still colored.
    assert.deepEqual(highlightLine(ACE, Array.from('  /*'), NORMAL)[0], [[2, 4, 'Comment']]);
    // Ace strings cannot go on past the end of a line, whose `"` is colored.
    const [quote, after] = highlightLine(ACE, Array.from('x :: "'), NORMAL);
    assert.deepEqual(quote.at(-1), [5, 6, 'String']);
    assert.deepEqual(after, NORMAL);
    assert.deepEqual(highlightLine(ACE, Array.from('x :: "open'), NORMAL)[1], NORMAL);
});

test('JavaScript regexes are told from division', () => {
    const kinds = (line: string): string => tokens(JS, line).map(([s, k]) => `${s}:${k}`).join(' ');
    assert.equal(
        kinds('const R = /"[^"]*"|[/]/g; // done'),
        'const:Keyword R:Type =:Operator /"[^"]*"|[/]/g:String ;:Delimiter // done:Comment',
    );
    assert.match(kinds('return /x/.test(s);'), /^return:Keyword \/x\/:String/);
    assert.match(kinds('const half = (a + b) / 2 / c;'), /\):Bracket \/:Operator 2:Number \/:Operator c:Normal/);
    assert.match(kinds('<div>a</div>'), /\/:Operator div:Normal/, 'a closing tag');
    // The `"` in the regex doesn't start a string that goes on.
    const [, state] = highlightLine(JS, Array.from('const R = /(?:\\s+"[^"]*")?\\s*\\)/g;'), NORMAL);
    assert.deepEqual(state, NORMAL);
});

test('only some strings go on past the end of a line', () => {
    const end = (lang: typeof RUST, line: string): State => highlightLine(lang, Array.from(line), NORMAL)[1];
    assert.deepEqual(end(JS, 'const s = "unclosed'), NORMAL);
    assert.deepEqual(end(JS, 'const s = "continued\\'), { t: 'Str', q: '"' });
    assert.deepEqual(end(JS, 'const s = `template'), { t: 'Str', q: '`' });
    assert.deepEqual(end(RUST, 'let s = "multi'), { t: 'Str', q: '"' });
    assert.deepEqual(end(C, "char c = 'x"), NORMAL);
    // The quote that ends the line opens the state; it is colored too.
    assert.deepEqual(tokens(JS, 'const s = `').at(-1), ['`', 'String']);
    assert.deepEqual(tokens(RUST, 'let s = "').at(-1), ['"', 'String']);
});

test('the highlight cache starts over for a reloaded buffer', () => {
    const cache = new Cache();
    const before = TextBuffer.fromText('/* open\nstill a comment');
    assert.deepEqual(cache.stateAt(JS, before, 1), { t: 'BlockComment' });
    // A buffer read again from its file: a new one, at the same version.
    const after = TextBuffer.fromText('// closed\ncode');
    assert.equal(after.version(), before.version());
    assert.deepEqual(cache.stateAt(JS, after, 1), NORMAL);
});

test('Markdown tokens', () => {
    assert.equal(detect('notes/README.md'), MARKDOWN);
    const kinds = (line: string): string => tokens(MARKDOWN, line).map(([s, k]) => `${s}:${k}`).join(' ');
    assert.equal(kinds('## A `b` c'), '##:Markup  A :Heading `:Markup b:Raw `:Markup  c:Heading');
    assert.equal(kinds('**b** _e_ snake_case_name *i*'), '**:Markup b:Strong **:Markup _:Markup e:Emphasis _:Markup *:Markup i:Emphasis *:Markup');
    assert.equal(kinds('- [x] see [docs](https://x.io)'), '-:ListMarker [x]:ListMarker [:Markup docs:Link ](:Markup https://x.io:Url ):Markup');
    assert.equal(kinds('> quoted ~~old~~'), '> :Markup quoted :Quote ~~:Markup old:Strike ~~:Markup');
    assert.equal(kinds('12. \\*not emphasis\\*'), '12.:ListMarker \\:Markup \\:Markup');
    assert.equal(kinds('| a | b |'), '|:Markup |:Markup |:Markup');
    assert.equal(kinds('---'), '---:Markup');
});

test('Markdown code blocks are highlighted in their language across lines', () => {
    let state: State = NORMAL;
    const lines = ['```rust', 'fn f() { /* a', 'b */ }', '```', '*after*'];
    const out = lines.map((line) => {
        const cs = Array.from(line);
        const [spans, next] = highlightLine(MARKDOWN, cs, state);
        state = next;
        return spans.map(([a, b, t]) => `${cs.slice(a, b).join('')}:${t}`).join(' ');
    });
    assert.equal(out[0], '```:Markup rust:Type');
    assert.match(out[1], /^fn:Keyword f:Function .*\/\* a:Comment$/);
    assert.match(out[2], /^b \*\/:Comment/, 'the comment carries over');
    assert.equal(out[3], '```:Markup');
    assert.equal(out[4], '*:Markup after:Emphasis *:Markup', 'back to Markdown');
    assert.deepEqual(state, NORMAL);
});

test('icons look up names and extensions', () => {
    assert.notEqual(icons.forFile('main.rs'), icons.DEFAULT_FILE);
    assert.equal(icons.forFile('Makefile'), icons.forFile('makefile'));
    assert.equal(icons.forFile('noext'), icons.DEFAULT_FILE);
    assert.equal(icons.forFile('x.test.ts').glyph, '\u{f499}', 'longest extension first');
    assert.equal(icons.DEFAULT_FILE.glyph.codePointAt(0), 0xf021a);
});

// ----- WebSocket server ------------------------------------------------------------

/** A minimal WebSocket client, enough to talk to the server. */
function connect(url: string): Promise<{ socket: Duplex; status: number }> {
    return new Promise((resolve, reject) => {
        const req = http.request(url, {
            headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
                'Sec-WebSocket-Version': '13',
            },
        });
        req.on('upgrade', (res, socket) => resolve({ socket, status: res.statusCode ?? 0 }));
        req.on('response', (res) => resolve({ socket: res.socket, status: res.statusCode ?? 0 }));
        req.on('error', reject);
        req.end();
    });
}

function maskedFrame(text: string): Buffer {
    const payload = Buffer.from(text);
    const mask = randomBytes(4);
    const masked = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
    const header = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    return Buffer.concat([header, mask, masked]);
}

test('the server serves the page and talks WebSocket with the token', async () => {
    const received: string[] = [];
    let reply: (() => void) | undefined;
    const server = await startServer({
        onConnection: (conn) => {
            conn.on('message', (text: string) => {
                received.push(text);
                conn.send('x'.repeat(70000));
                reply?.();
            });
        },
    });
    try {
        const pageText = await new Promise<string>((resolve) =>
            http.get(server.url, (res) => {
                let body = '';
                res.on('data', (d) => (body += d));
                res.on('end', () => resolve(body));
            }),
        );
        assert.match(pageText, /<canvas id="wim"/);
        // A focused, visually hidden editable field lets the system input
        // method (macOS Pinyin) compose; a bare canvas can't.
        assert.match(pageText, /<textarea id="ime"/);

        // The window loads this to lay text out with wide characters.
        const widthScript = await new Promise<string>((resolve) =>
            http.get(new URL('/textwidth.js', server.url), (res) => {
                let body = '';
                res.on('data', (d) => (body += d));
                res.on('end', () => resolve(body));
            }),
        );
        assert.match(widthScript, /function charWidth/);

        const bad = await connect(server.url.replace('/?t=', '/ws?t=wrong'));
        assert.equal(bad.status, 403);
        bad.socket.destroy();

        const { socket, status } = await connect(server.url.replace('/?t=', '/ws?t='));
        assert.equal(status, 101);
        const answer = new Promise<Buffer>((resolve) => {
            let data = Buffer.alloc(0);
            socket.on('data', (chunk: Buffer) => {
                data = Buffer.concat([data, chunk]);
                if (data.length >= 10 + 70000) resolve(data);
            });
        });
        await new Promise<void>((resolve) => {
            reply = resolve;
            socket.write(maskedFrame('{"t":"close"}'));
        });
        assert.deepEqual(received, ['{"t":"close"}']);
        const data = await answer;
        assert.equal(data[0], 0x81);
        assert.equal(data[1], 127);
        assert.equal(Number(data.readBigUInt64BE(2)), 70000);
        socket.destroy();
    } finally {
        server.close();
    }
});

test('Alt+letter works like the Option mappings', () => {
    const h = harness();
    h.type('ia<CR><CR>b<Esc>gg');
    h.type('<M-j>');
    assert.equal(h.app.editor.cursor.line, 1, 'Alt+j is }');
    h.type('<M-c>z');
    assert.equal(h.app.editor.buffer.lineString(1), 'z');
    h.type('i<M-x><Esc>');
    assert.equal(h.app.editor.buffer.lineString(1), 'z', 'Alt+letter types nothing');
});

// ----- Images ----------------------------------------------------------------------------

/** The start of a PNG file of the given size: enough for its header. */
function pngHeader(width: number, height: number): Buffer {
    const b = Buffer.alloc(33);
    b.writeUInt32BE(0x89504e47, 0);
    b.writeUInt32BE(0x0d0a1a0a, 4);
    b.writeUInt32BE(13, 8);
    b.write('IHDR', 12, 'ascii');
    b.writeUInt32BE(width, 16);
    b.writeUInt32BE(height, 20);
    return b;
}

test('image sizes come from their headers', () => {
    assert.deepEqual(imageSize(pngHeader(640, 400)), [640, 400]);
    // JPEG: an APP0 segment, then a baseline start-of-frame.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x80, 0x03, 0, 0, 0, 0]);
    assert.deepEqual(imageSize(jpeg), [640, 400]);
    const riff = (chunk: string, body: number[]): Buffer => {
        const b = Buffer.alloc(40);
        b.write('RIFF', 0, 'ascii');
        b.write('WEBP', 8, 'ascii');
        b.write(chunk, 12, 'ascii');
        Buffer.from(body).copy(b, 20);
        return b;
    };
    // Lossy: a frame tag, the start code, then 14-bit width and height.
    assert.deepEqual(imageSize(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0x90, 0x01])), [640, 400]);
    // Lossless: a signature byte, then width-1 and height-1 packed in 14 bits each.
    const bits = 639 | (399 << 14);
    assert.deepEqual(imageSize(riff('VP8L', [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, bits >>> 24])), [640, 400]);
    // Extended: flags, then 24-bit width-1 and height-1.
    assert.deepEqual(imageSize(riff('VP8X', [0x10, 0, 0, 0, 0x7f, 0x02, 0x00, 0x8f, 0x01, 0x00])), [640, 400]);
    assert.deepEqual(imageSize(Buffer.from('GIF89a\x80\x02\x90\x01', 'latin1')), [640, 400]);
    assert.equal(imageSize(Buffer.from('not an image at all, just some text')), undefined);
});

test('an image opens read-only and is drawn instead of text', () => {
    const dir = tempDir('image');
    const file = path.join(dir, 'pic.png');
    fs.writeFileSync(file, pngHeader(640, 400));
    const cwd = process.cwd();
    try {
        const h = harness(file);
        const ed = h.app.editor;
        assert.equal(ed.image?.format, 'PNG');
        assert.match(ed.message?.text ?? '', /PNG 640×400/);
        const cmd = h.frames[h.frames.length - 1].find((c) => c[0] === 'image');
        assert.ok(cmd && String(cmd[5]).includes(encodeURIComponent(file)));
        assert.match(h.text(), /PNG 640×400/, 'in the status line');
        for (const keys of ['i', 'A', 'o', 'R', 'x', 'dd', 'p', ':s/^/x/<CR>']) {
            h.type(keys);
            assert.equal(ed.buffer.text(), '', keys);
            assert.match(ed.message?.text ?? '', /E21/, keys);
            assert.equal(ed.mode, 'Normal', keys);
        }
        h.type(':w<CR>');
        assert.match(ed.message?.text ?? '', /E21/);
        assert.equal(fs.readFileSync(file).length, 33, 'the file is untouched');
        assert.equal(ed.isModified(), false);
        // Other buffers are text again.
        h.type(`:e ${path.join(dir, 'notes.txt')}<CR>ihi<Esc>`);
        assert.equal(ed.image, undefined);
        assert.equal(ed.buffer.text(), 'hi');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('the server serves only images and sounds, only with the token, in ranges', async () => {
    const dir = tempDir('serve');
    const png = path.join(dir, 'pic.png');
    const mp3 = path.join(dir, 'song.mp3');
    const txt = path.join(dir, 'secret.txt');
    fs.writeFileSync(png, pngHeader(1, 1));
    fs.writeFileSync(mp3, '0123456789');
    fs.writeFileSync(txt, 'secret');
    const server = await startServer({ onConnection: () => { } });
    const get = (url: string, range?: string): Promise<[number, string, string, string]> =>
        new Promise((resolve) =>
            http.get(url, { headers: range ? { range } : {} }, (res) => {
                let body = '';
                res.on('data', (d) => (body += d));
                res.on('end', () =>
                    resolve([res.statusCode ?? 0, String(res.headers['content-type']), String(res.headers['content-range']), body]),
                );
            }),
        );
    try {
        const base = server.url.replace(/\/\?t=.*/, '');
        const token = new URL(server.url).searchParams.get('t')!;
        const media = (file: string, t = token): string => `${base}/media?p=${encodeURIComponent(file)}&t=${t}`;
        assert.deepEqual((await get(media(png))).slice(0, 2), [200, 'image/png']);
        assert.deepEqual((await get(media(mp3))).slice(0, 2), [200, 'audio/mpeg']);
        assert.equal((await get(media(png, 'wrong')))[0], 403);
        assert.equal((await get(media(txt)))[0], 403);
        // Byte ranges, as players ask for to seek.
        assert.deepEqual(await get(media(mp3), 'bytes=2-5'), [206, 'audio/mpeg', 'bytes 2-5/10', '2345']);
        assert.deepEqual((await get(media(mp3), 'bytes=7-')).slice(2), ['bytes 7-9/10', '789']);
        assert.deepEqual((await get(media(mp3), 'bytes=-3')).slice(2), ['bytes 7-9/10', '789']);
        assert.equal((await get(media(mp3), 'bytes=20-'))[0], 416);
    } finally {
        server.close();
        fs.rmSync(dir, { recursive: true });
    }
});

test('a sound opens in a player', () => {
    const dir = tempDir('sound');
    const song = path.join(dir, 'song.mp3');
    fs.writeFileSync(song, 'not really an mp3');
    const cwd = process.cwd();
    const sent: AudioCommand[] = [];
    try {
        const frames: DrawCmd[][] = [];
        const app = new WimApp({
            path: song,
            dashboard: false,
            icons: false,
            clipboard: new MemoryClipboard(),
            servers: [],
            onFrame: (_t, _d, cmds) => frames.push(cmds),
            onAudio: (cmd) => sent.push(cmd),
            onQuit: () => { },
        });
        const send = (msg: ClientMessage): void => app.handleMessage(msg);
        const type = (keys: string): void => {
            for (const k of parseKeys(keys)) send({ t: 'key', key: k.key, ctrl: k.ctrl, alt: k.alt });
        };
        const text = (): string =>
            frames[frames.length - 1]
                .filter((c): c is Extract<DrawCmd, ['text', ...unknown[]]> => c[0] === 'text')
                .map((c) => c[3])
                .join('\n');
        send({ t: 'resize', width: 800, height: 600, charW: 10, lineH: 20 });
        const ed = app.editor;
        assert.equal(ed.audio?.format, 'MP3');
        assert.match(text(), /song\.mp3/);
        assert.match(text(), /MP3 {2}17 B/, 'in the status line');
        // Shown means loaded (not played).
        assert.equal(sent.length, 1);
        const load = sent[0];
        assert.ok(load.op === 'load' && load.src.includes(encodeURIComponent(song)));
        const src = load.op === 'load' ? load.src : '';
        const report = (time: number, paused: boolean, volume = 1): void =>
            send({ t: 'audio', src, time, duration: 180, paused, volume });
        report(0, true);
        assert.match(text(), /0:00\n3:00/);
        // Space plays; the window reports back.
        type(' ');
        assert.deepEqual(sent[sent.length - 1], { op: 'play' });
        report(65, false);
        assert.match(text(), /1:05\n3:00/);
        // Seeking and volume.
        type('l');
        assert.deepEqual(sent[sent.length - 1], { op: 'seek', time: 70 });
        type('5');
        assert.deepEqual(sent[sent.length - 1], { op: 'seek', time: 90 });
        type('j');
        assert.deepEqual(sent[sent.length - 1], { op: 'volume', volume: 0.9 });
        type('m');
        assert.deepEqual(sent[sent.length - 1], { op: 'volume', volume: 0 });
        type('m');
        assert.deepEqual(sent[sent.length - 1], { op: 'volume', volume: 0.9 });
        // Clicking the scrubber halfway seeks halfway; dragging the volume
        // bar sets the volume. (The panel is 700 pixels wide at (50, 180).)
        const click = (x: number, y: number, to = x): void => {
            send({ t: 'mouse', kind: 'down', x, y });
            if (to !== x) send({ t: 'mouse', kind: 'move', x: to, y });
            send({ t: 'mouse', kind: 'up', x: to, y });
        };
        click(425, 270);
        assert.deepEqual(sent[sent.length - 1], { op: 'seek', time: 90 });
        click(300, 310, 210);
        assert.deepEqual(sent[sent.length - 1], { op: 'volume', volume: 0.5 });
        click(90, 270);
        assert.deepEqual(sent[sent.length - 1], { op: 'pause' });
        type(' ');
        // It can't be edited or written.
        type('x');
        assert.match(ed.message?.text ?? '', /E21/);
        type(':w<CR>');
        assert.match(ed.message?.text ?? '', /E21/);
        assert.equal(fs.readFileSync(song, 'utf8'), 'not really an mp3');
        // Playing on in another buffer shows in the status line.
        report(65, false);
        type(':enew<CR>');
        assert.match(text(), /♪ song\.mp3 1:05/);
        // Closing its buffer stops it.
        type(':bd! 1<CR>');
        assert.deepEqual(sent[sent.length - 1], { op: 'stop' });
        app.dispose();
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('images zoom and pan with keys, the wheel, dragging and buttons', async () => {
    const dir = tempDir('zoom');
    const file = path.join(dir, 'pic.png');
    fs.writeFileSync(file, pngHeader(640, 400));
    const cwd = process.cwd();
    try {
        // An 800×600 window: the image area is 760×520 at (20, 20).
        const h = harness(file);
        const drawn = (): number[] => {
            const cmd = h.frames[h.frames.length - 1].find((c) => c[0] === 'image')!;
            return cmd.slice(1, 5).map((n) => Math.round(Number(n)));
        };
        // Keys glide there over a few frames.
        const settles = (expected: number[]): Promise<void> =>
            until(`the image at ${expected}`, () => drawn().join() === expected.join());
        // It fits, so it is drawn at its size, in the middle.
        assert.deepEqual(drawn(), [80, 80, 640, 400]);
        assert.match(h.text(), /PNG 640×400 {2}33 B {2}100%/);
        // h/j/k/l and the arrows move it (by a tenth of the view, 76 pixels),
        // as far as its edge reaching the middle of the view.
        h.type('l');
        assert.notDeepEqual(drawn(), [4, 80, 640, 400], 'not there at once');
        await settles([4, 80, 640, 400]);
        h.type('<Left>kj<Down>');
        await settles([80, 4, 640, 400]);
        h.type('llllllllll');
        await settles([-240, 4, 640, 400]);
        // 0 fits it again; +, = and - zoom around the middle.
        h.type('0');
        await settles([80, 80, 640, 400]);
        h.type('+');
        await settles([0, 30, 800, 500]);
        assert.match(h.text(), /125%/);
        h.type('-=');
        await settles([0, 30, 800, 500]);
        h.type('0-');
        await until('80%', () => /80%/.test(h.text()));
        h.type('0');
        await settles([80, 80, 640, 400]);
        // Scrolling zooms at once, around the pointer: the point under it stays.
        h.send({ t: 'wheel', x: 80, y: 80, delta: -100, dx: 0, mode: 0, zoom: false });
        assert.deepEqual(drawn(), [80, 80, 800, 500]);
        assert.match(h.text(), /125%/);
        h.send({ t: 'wheel', x: 80, y: 80, delta: 100, dx: 0, mode: 0, zoom: true });
        assert.match(h.text(), /100%/);
        // The buttons in the bottom right: +, - and =, which fits it again.
        // A clicked one looks pressed for a moment.
        assert.match(h.text(), /\+\n-\n=/);
        const buttonFill = (): unknown => h.frames[h.frames.length - 1].find((c) => c[0] === 'rect' && c[1] === 712 && c[2] === 528)?.[5];
        const unpressed = buttonFill();
        h.send({ t: 'mouse', kind: 'down', x: 724, y: 540 });
        h.send({ t: 'mouse', kind: 'up', x: 724, y: 540 });
        assert.notEqual(buttonFill(), unpressed, 'pressed');
        await settles([0, 30, 800, 500]);
        await until('the button to come back up', () => buttonFill() === unpressed);
        h.send({ t: 'mouse', kind: 'down', x: 780, y: 540 });
        h.send({ t: 'mouse', kind: 'up', x: 780, y: 540 });
        await settles([80, 80, 640, 400]);
        // Dragging moves it at once.
        h.type('+');
        await settles([0, 30, 800, 500]);
        h.send({ t: 'mouse', kind: 'down', x: 400, y: 300 });
        h.send({ t: 'mouse', kind: 'move', x: 390, y: 300 });
        h.send({ t: 'mouse', kind: 'up', x: 390, y: 300 });
        assert.equal(drawn()[0], -10);
        // `:` still works.
        h.type(':enew<CR>');
        assert.equal(h.app.editor.image, undefined);
        // A small image opens enlarged as many whole times as fit (the tab
        // line leaves 500 pixels: 31 times 16).
        const tiny = path.join(dir, 'tiny.png');
        fs.writeFileSync(tiny, pngHeader(16, 16));
        h.type(`:e ${tiny}<CR>`);
        assert.deepEqual(drawn(), [152, 42, 496, 496]);
        assert.match(h.text(), /3100%/);
        h.type('+0');
        await settles([152, 42, 496, 496]);
        h.app.dispose();
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

// ----- Split windows and themes -------------------------------------------------------------

test('split windows show buffers side by side and one above another', () => {
    const dir = tempDir('splits');
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'alpha\nline two\n');
    fs.writeFileSync(b, 'beta\n');
    const cwd = process.cwd();
    try {
        const h = harness(a);
        const ed = h.app.editor;
        // Name bars, and the status line's name.
        const names = (): string[] => h.text().split('\n').filter((t) => /^ (a|b)\.txt/.test(t));
        // :vsplit shows the same buffer twice, each window with a name bar.
        h.type(':vs<CR>');
        assert.equal(h.app.windows.count, 2);
        assert.deepEqual(names(), [' a.txt', ' a.txt', ' a.txt']);
        // Editing shows in both; each window keeps its own cursor.
        h.type('Aa<Esc>');
        assert.equal((h.text().match(/alphaa/g) ?? []).length, 2);
        h.type('j');
        assert.equal(ed.cursor.line, 1);
        h.type('<C-l>');
        assert.equal(ed.cursor.line, 0, 'the other window remembers its place');
        h.type('<C-h>');
        assert.equal(ed.cursor.line, 1);
        // :split with a file opens it above; Ctrl+j goes back down.
        h.type(`:sp ${b}<CR>`);
        assert.equal(ed.filePath, b);
        assert.equal(h.app.windows.count, 3);
        h.type('<C-j>');
        assert.equal(ed.filePath, a);
        assert.equal(ed.cursor.line, 1);
        h.type('<C-k>');
        assert.equal(ed.filePath, b);
        // <C-w>w goes round them all; <C-w>p back to the previous.
        h.type('<C-w>w');
        assert.equal(ed.filePath, a);
        h.type('<C-w>p');
        assert.equal(ed.filePath, b);
        // :q closes a window while there are others, keeping its buffer; the
        // previous window is active again.
        h.type(':q<CR>');
        assert.equal(h.app.windows.count, 2);
        assert.equal(ed.filePath, a);
        assert.equal(ed.buffers.length, 2);
        // <C-w>o keeps one; then <C-w>c can't close it.
        h.type('<C-w>o');
        assert.equal(h.app.windows.count, 1);
        assert.deepEqual(names(), [' a.txt [+]'], 'no name bars for one window');
        h.type('<C-w>c');
        assert.match(ed.message?.text ?? '', /E444/);
        // <C-w>s and <C-w>v split too; closing a buffer closes its windows.
        h.type(`<C-w>v:e ${b}<CR>`);
        assert.equal(h.app.windows.count, 2);
        h.type('<C-w>l:bd 2<CR>');
        assert.equal(h.app.windows.count, 1);
        assert.equal(ed.filePath, a);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('clicking a window moves there, and Ctrl+h reaches the tree', () => {
    const dir = tempDir('split-mouse');
    const a = path.join(dir, 'a.txt');
    fs.writeFileSync(a, 'one\ntwo\nthree\n');
    const cwd = process.cwd();
    try {
        const h = harness(a);
        h.type(':vs<CR>j');
        // The left window is active (x < 400); click the right one's third line.
        h.send({ t: 'mouse', kind: 'down', x: 600, y: 45 });
        h.send({ t: 'mouse', kind: 'up', x: 600, y: 45 });
        assert.equal(h.app.editor.cursor.line, 2);
        h.type('<C-h><C-n><C-l><C-h><C-h>');
        assert.match(h.text(), /TREE/);
        h.type('<C-l>');
        assert.match(h.text(), /NORMAL/);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test(',th switches between the themes, as does :colorscheme', () => {
    const h = harness();
    const background = (): unknown => h.frames[h.frames.length - 1][0][5];
    assert.equal(background(), '#282c34');
    h.type(',th');
    assert.equal(background(), '#2E3440');
    assert.match(h.app.editor.message?.text ?? '', /nord/);
    h.type(':colorscheme onedark<CR>');
    assert.equal(background(), '#282c34');
    h.type(':colo solarized<CR>');
    assert.match(h.app.editor.message?.text ?? '', /E185/);
});

test(',m switches a Markdown file between editing it and reading it rendered', () => {
    const dir = tempDir('markdown');
    const file = path.join(dir, 'notes.md');
    const source = ['# Title', '', 'Some **bold** text.', '', ...Array.from({ length: 60 }, (_, i) => `- item ${i}`)].join('\n');
    fs.writeFileSync(file, source + '\n');
    const cwd = process.cwd();
    try {
        const h = harness(file);
        const ed = h.app.editor;
        assert.match(h.text(), /^#$/m, 'the heading marker, highlighted on its own');
        assert.match(h.text(), /markdown/, 'the filetype');
        h.type(',m');
        assert.match(h.text(), /VIEW/);
        assert.doesNotMatch(h.text(), /^(#|\*\*|-)$/m, 'markup is gone');
        assert.match(h.text(), /^Title$/m);
        assert.match(h.text(), /^• $/m);
        const bold = h.frames[h.frames.length - 1].find((c) => c[0] === 'text' && c[3] === 'bold');
        assert.equal(bold?.[5], 'bold');
        // Editing keys do nothing; mappings that edit don't either.
        for (const keys of ['x', 'dd', 'ihello<Esc>', 'o', 'p', ',d']) {
            h.type(keys);
            assert.equal(ed.buffer.text(), source, keys);
            assert.equal(ed.mode, 'Normal', keys);
        }
        h.type('G');
        assert.match(h.text(), /item 59/);
        assert.match(h.text(), /Bot/);
        h.type('gg');
        assert.match(h.text(), /Top/);
        h.type('<C-d>');
        // Back to editing, at the same place.
        h.type(',m');
        assert.doesNotMatch(h.text(), /VIEW/);
        assert.ok(ed.scrollTop > 4, `scrolled to ${ed.scrollTop}`);
        assert.ok(ed.cursor.line >= ed.scrollTop, 'the cursor is in view');
        assert.match(h.text(), /^ item/m);
        h.type(':e other.txt<CR>,m');
        assert.match(ed.message?.text ?? '', /Not a Markdown file/);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

/** Where text was drawn in the last frame. */
function textAt(h: Harness, text: string): { x: number; y: number } {
    const cmd = h.frames[h.frames.length - 1].find((c) => c[0] === 'text' && c[3].includes(text));
    assert.ok(cmd, `"${text}" is drawn`);
    const [, x, y, s] = cmd as Extract<DrawCmd, ['text', ...unknown[]]>;
    return { x: x + Array.from(s.slice(0, s.indexOf(text))).length * 10 + 5, y: y + 5 };
}

test('gf, Enter and Cmd+click follow links between Markdown files, and <C-o> comes back', () => {
    const dir = tempDir('links');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'index.md'), 'See [[Other#Part two]] and [b](sub/b%20c.md).\n[[New]] https://x.io [[#Top]]\n# Top\n');
    fs.writeFileSync(path.join(dir, 'sub', 'Other.md'), '# Other\n\n## Part one\n\n## Part two\ntext\n');
    fs.writeFileSync(path.join(dir, 'sub', 'b c.md'), 'b\n');
    const cwd = process.cwd();
    const opened: string[] = [];
    try {
        const h = harness(path.join(dir, 'index.md'), [], { openUrl: (url) => opened.push(url) });
        const ed = h.app.editor;
        h.type('fOgf');
        assert.equal(ed.filePath, path.join(dir, 'sub', 'Other.md'), 'found by name in the vault');
        assert.equal(ed.cursor.line, 4, 'at the heading');
        h.type('<C-o>');
        assert.equal(ed.filePath, path.join(dir, 'index.md'));
        h.type('0fb<CR>');
        assert.equal(ed.filePath, path.join(dir, 'sub', 'b c.md'));
        h.type('<C-o>j0');
        h.type('<CR>');
        assert.equal(ed.filePath, path.join(dir, 'New.md'), 'a new note beside this one');
        assert.match(ed.message?.text ?? '', /\[New\]/);
        assert.equal(fs.existsSync(path.join(dir, 'New.md')), false, 'made when written');
        h.type('<C-o>');
        assert.equal(ed.cursor.line, 1);
        h.type('0fh');
        h.type('gf');
        assert.deepEqual(opened, ['https://x.io']);
        h.type('$<CR>');
        assert.equal(ed.cursor.line, 2, 'a heading in the same file');
        // Enter off a link moves down as usual.
        h.type('gg0<CR>');
        assert.equal(ed.cursor.line, 1);
        // Cmd+click.
        h.type('gg');
        const at = textAt(h, 'Other');
        h.send({ t: 'mouse', kind: 'down', x: at.x, y: at.y });
        h.send({ t: 'mouse', kind: 'up', x: at.x, y: at.y });
        assert.equal(ed.filePath, path.join(dir, 'index.md'), 'a plain click only moves the cursor');
        h.send({ t: 'mouse', kind: 'down', x: at.x, y: at.y, mod: true });
        h.send({ t: 'mouse', kind: 'up', x: at.x, y: at.y });
        assert.equal(ed.filePath, path.join(dir, 'sub', 'Other.md'));
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('links in a rendered Markdown view are clicked, and open rendered', () => {
    const dir = tempDir('md-click');
    fs.writeFileSync(path.join(dir, 'index.md'), '# Index\n\nGo to [[Other|the other note]].\n');
    fs.writeFileSync(path.join(dir, 'Other.md'), ['# Other', ...Array.from({ length: 50 }, (_, i) => `line ${i}`), '## End', 'last'].join('\n'));
    const cwd = process.cwd();
    try {
        const h = harness(path.join(dir, 'index.md'));
        const ed = h.app.editor;
        h.type(',m');
        assert.doesNotMatch(h.text(), /\[\[/);
        const at = textAt(h, 'the other note');
        h.send({ t: 'mouse', kind: 'down', x: at.x, y: at.y });
        h.send({ t: 'mouse', kind: 'up', x: at.x, y: at.y });
        assert.equal(ed.filePath, path.join(dir, 'Other.md'));
        assert.match(h.text(), /VIEW/, 'rendered, as the note it came from');
        assert.match(h.text(), /^Other$/m);
        h.type('<C-o>');
        assert.equal(ed.filePath, path.join(dir, 'index.md'));
        assert.match(h.text(), /VIEW/);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('rendered Markdown shows images and asks the window to draw diagrams', () => {
    const dir = tempDir('md-media');
    fs.mkdirSync(path.join(dir, 'attachments'));
    fs.writeFileSync(path.join(dir, 'attachments', 'pic.png'), pngHeader(200, 100));
    fs.writeFileSync(path.join(dir, 'notes.md'), ['![[pic.png]]', '', '```mermaid', 'graph LR', '  A --> B', '```', 'after'].join('\n'));
    const cwd = process.cwd();
    try {
        const h = harness(path.join(dir, 'notes.md'));
        h.type(',m');
        const cmds = (): DrawCmd[] => h.frames[h.frames.length - 1];
        const image = cmds().find((c) => c[0] === 'image');
        assert.ok(image, 'the image is drawn');
        assert.deepEqual(image.slice(3, 5), [200, 100]);
        assert.match(String(image[5]), /pic\.png/);
        const id = diagramId('graph LR\n  A --> B');
        const measure = cmds().find((c) => c[0] === 'diagram');
        assert.deepEqual(measure?.slice(3, 7), [0, 0, id, 'graph LR\n  A --> B'], 'drawn first to be sized');
        assert.match(h.text(), /Drawing the diagram/);
        h.send({ t: 'diagram', id, width: 300, height: 120 });
        const diagram = cmds().find((c) => c[0] === 'diagram');
        assert.deepEqual(diagram?.slice(3, 5), [300, 120]);
        assert.doesNotMatch(h.text(), /Drawing the diagram/);
        // Clicking the image opens it.
        const [, x, y] = image as Extract<DrawCmd, ['image', ...unknown[]]>;
        h.send({ t: 'mouse', kind: 'down', x: x + 5, y: y + 5 });
        h.send({ t: 'mouse', kind: 'up', x: x + 5, y: y + 5 });
        assert.equal(h.app.editor.filePath, path.join(dir, 'attachments', 'pic.png'));
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('a glide closes on its target quickly, and starts at most a set gap away', () => {
    const g = new Glide(20);
    assert.equal(g.step(0, 0), 0, 'the first target is where it starts');
    assert.equal(g.moving, false);
    const first = g.step(10, 1000);
    assert.ok(first > 0 && first < 10, `moved part way: ${first}`);
    assert.ok(g.moving);
    const later = g.step(10, 1040);
    assert.ok(later > first && later < 10, `closer: ${later}`);
    assert.equal(g.step(10, 2000), 10, 'arrives');
    assert.equal(g.moving, false);
    // A long jump glides only its last part.
    assert.ok(g.step(1000, 3000, 5) >= 995);
    g.reset();
    assert.equal(g.step(-7, 4000), -7, 'a reset jumps');
});

test('with smooth scrolling and caret, the text and the caret glide to their place', async () => {
    const dir = tempDir('smooth');
    const file = path.join(dir, 'long.txt');
    fs.writeFileSync(file, Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n'));
    const cwd = process.cwd();
    try {
        const lineYs = (cmds: DrawCmd[]): number[] =>
            cmds.filter((c): c is Extract<DrawCmd, ['text', ...unknown[]]> => c[0] === 'text' && /^line \d+$/.test(c[3])).map((c) => c[2]);
        const caret = (cmds: DrawCmd[]): number[] => {
            const r = cmds.find((c) => c[0] === 'rect' && c[5] === theme.CURSOR);
            return r ? [r[1] as number, r[2] as number] : [];
        };
        const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 400));

        // Off (the default), a page down is drawn in place at once.
        const plain = harness(file);
        plain.type('<C-f>');
        const count = plain.frames.length;
        assert.ok(lineYs(plain.frames[count - 1]).every((y) => y % 20 === 0));
        await settle();
        assert.equal(plain.frames.length, count, 'no frames after');

        const config = { ...defaultConfig(), editor: { ...defaultConfig().editor, smoothCaret: true, smoothScroll: true, wrap: false, context: true, yankClipboard: true } };
        const h = harness(file, [], { config });
        const ed = h.app.editor;
        h.type('<C-f>');
        const last = (): DrawCmd[] => h.frames[h.frames.length - 1];
        assert.ok(ed.scrollTop > 0);
        assert.ok(lineYs(last()).some((y) => y % 20 !== 0), 'the text is on its way');
        const [, caretY] = caret(last());
        const target = (ed.cursor.line - ed.scrollTop) * 20;
        assert.notEqual(caretY, target, 'so is the caret');
        await settle();
        assert.ok(lineYs(last()).every((y) => y % 20 === 0), 'the text has arrived');
        assert.match(h.text(), new RegExp(`^line ${ed.scrollTop}$`, 'm'));
        assert.equal(caret(last())[1], target, 'and the caret');
        // Moving the caret glides it along the line too.
        h.type('$');
        const [x] = caret(last());
        await settle();
        assert.ok(caret(last())[0] > x, 'it went on to the end');

        // A rendered Markdown view glides by its rows.
        const notes = path.join(dir, 'notes.md');
        fs.writeFileSync(notes, Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n\n'));
        const md = harness(notes, [], { config });
        md.type(',m');
        const mdLast = (): DrawCmd[] => md.frames[md.frames.length - 1];
        await settle();
        md.type(' ');
        assert.ok(lineYs(mdLast()).some((y) => y % 20 !== 0), 'the rendered text is on its way');
        await settle();
        assert.ok(lineYs(mdLast()).every((y) => y % 20 === 0), 'and has arrived');
        assert.doesNotMatch(md.text(), /^line 0$/m, 'a page down');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

// ----- Line wrapping and the right-click menu -----------------------------------------

function drawn(h: Harness): string[] {
    return h.frames[h.frames.length - 1].filter((c) => c[0] === 'text').map((c) => String(c[3]));
}

test('wrapped lines show over several rows and the cursor follows', () => {
    const h = harness();
    h.type(`i${'a'.repeat(100)}${'b'.repeat(100)}<Esc>`);
    h.type(':set wrap<CR>');
    assert.equal(h.app.editor.options.wrap, true);
    assert.equal(h.app.editor.scrollLeft, 0);
    const text = drawn(h);
    assert.ok(text.some((t) => /^a+$/.test(t)), 'the line starts on its first row');
    assert.ok(text.some((t) => /^a*b+$/.test(t)) || text.some((t) => /^b+$/.test(t)), 'and goes on below');
    const body = text.filter((t) => /^[ab]+$/.test(t)).join('');
    // The block cursor draws the character under it again, last.
    assert.equal(body.slice(0, 200), 'a'.repeat(100) + 'b'.repeat(100), 'every character is drawn once');
    assert.equal(body.length, 201);
    h.type(':set nowrap<CR>');
    assert.equal(h.app.editor.options.wrap, false);
});

test('clicking a wrapped row puts the cursor in that part of the line', () => {
    const h = harness();
    h.type(':set wrap<CR>');
    h.type(`i${'x'.repeat(300)}<Esc>gg`);
    const ed = h.app.editor;
    const rows = ed.lineRows(0);
    assert.ok(rows > 2, 'the line wraps onto several rows');
    const cols = ed.viewCols;
    // The second row, third text column.
    const first = h.frames[h.frames.length - 1].find((c) => c[0] === 'text' && /^x+$/.test(String(c[3])))!;
    const textLeft = Number(first[1]);
    h.send({ t: 'mouse', kind: 'down', x: textLeft + 25, y: 20 + 5 });
    h.send({ t: 'mouse', kind: 'up', x: textLeft + 25, y: 25 });
    assert.equal(ed.cursor.col, cols + 2);
});

test('the view scrolls to keep the cursor in wrapped text', () => {
    const h = harness();
    h.type(':set wrap<CR>');
    const ed = h.app.editor;
    ed.buffer.insertText(ed.cursor, ('y'.repeat(250) + '\n').repeat(40));
    h.type('gg');
    h.type('G');
    assert.ok(ed.scrollTop > 0);
    const rows = ed.wrapPos(ed.cursor).row;
    assert.ok(rows >= 0 && rows < ed.viewRows, 'the cursor is on the screen');
    h.type('gg');
    assert.equal(ed.scrollTop, 0);
});

test('the right-click menu pastes, copies the selection and toggles wrapping', () => {
    const clipboard = new MemoryClipboard();
    const h = harness(undefined, [], { clipboard });
    clipboard.text = 'pasted';
    h.send({ t: 'context', x: 300, y: 100 });
    assert.ok(drawn(h).includes('Paste'), 'the menu is drawn');
    assert.ok(drawn(h).includes('Wrap Lines'));
    const click = (label: string): void => {
        const at = h.frames[h.frames.length - 1].find((c) => c[0] === 'text' && c[3] === label)!;
        h.send({ t: 'mouse', kind: 'down', x: Number(at[1]) + 5, y: Number(at[2]) + 5 });
    };
    click('Paste');
    assert.equal(h.app.editor.buffer.text(), 'pasted');
    assert.ok(!drawn(h).includes('Paste'), 'the menu closed');

    h.type('viw');
    h.send({ t: 'context', x: 300, y: 100 });
    click('Copy');
    assert.equal(clipboard.text, 'pasted');

    h.send({ t: 'context', x: 300, y: 100 });
    click('Wrap Lines');
    assert.equal(h.app.editor.options.wrap, true);

    // A click away or Esc only closes it.
    h.send({ t: 'context', x: 300, y: 100 });
    h.type('<Esc>');
    assert.ok(!drawn(h).includes('Wrap Lines'));
    assert.equal(h.app.editor.options.wrap, true);
});

test('a menu asks the window for the pointer while it is open', () => {
    const tracking: boolean[] = [];
    const h = harness(undefined, [], { onFrame: (_t, _d, cmds, _a, t) => { tracking.push(t); void cmds; } });
    h.send({ t: 'context', x: 300, y: 100 });
    assert.equal(tracking[tracking.length - 1], true);
    h.type('<Esc>');
    assert.equal(tracking[tracking.length - 1], false);
});

test('right-clicking a tree file reveals it in the folder', () => {
    const dir = tempDir('app-tree-reveal');
    const first = path.join(dir, 'a.txt');
    const second = path.join(dir, 'b.txt');
    fs.writeFileSync(first, 'alpha\n');
    fs.writeFileSync(second, 'beta\n');
    const revealed: string[] = [];
    const cwd = process.cwd();
    process.chdir(dir);
    try {
        const h = harness(undefined, [], { revealPath: (p) => revealed.push(p) });
        h.type('<C-n>');
        // The sidebar starts at y=0 and each row is 20px tall in the harness.
        h.send({ t: 'context', x: 10, y: 25 });
        assert.ok(drawn(h).includes('Reveal in Folder'), 'the tree has a context menu');
        const at = h.frames[h.frames.length - 1].find((c) => c[0] === 'text' && c[3] === 'Reveal in Folder')!;
        h.send({ t: 'mouse', kind: 'down', x: Number(at[1]) + 5, y: Number(at[2]) + 5 });
        assert.deepEqual(revealed, [second], 'the clicked file is revealed');

        // The menu also works from the keyboard.
        h.send({ t: 'context', x: 10, y: 5 });
        h.type('<Down><CR>');
        assert.deepEqual(revealed, [second, first]);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('right-clicking empty tree space reveals the tree folder', () => {
    const dir = tempDir('app-tree-empty-reveal');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
    const revealed: string[] = [];
    const cwd = process.cwd();
    process.chdir(dir);
    try {
        const h = harness(undefined, [], { revealPath: (p) => revealed.push(p) });
        h.type('<C-n>');
        // Below the only row, but still inside the sidebar.
        h.send({ t: 'context', x: 10, y: 100 });
        assert.ok(drawn(h).includes('Reveal in Folder'));
        const at = h.frames[h.frames.length - 1].find((c) => c[0] === 'text' && c[3] === 'Reveal in Folder')!;
        h.send({ t: 'mouse', kind: 'down', x: Number(at[1]) + 5, y: Number(at[2]) + 5 });
        assert.deepEqual(revealed, [dir], 'the tree root is revealed');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('right-clicking the tree offers to show hidden files', () => {
    const dir = tempDir('app-tree-hidden');
    fs.writeFileSync(path.join(dir, '.DS_Store'), '');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
        const h = harness(undefined, [], {});
        h.type('<C-n>');
        h.send({ t: 'context', x: 10, y: 5 });
        assert.ok(drawn(h).includes('Show Hidden Files'), 'the tree has a show hidden files option');
        assert.ok(!drawn(h).some((d) => d.includes('.DS_Store')), 'hidden files are not shown');
        const at = h.frames[h.frames.length - 1].find((c) => c[0] === 'text' && c[3] === 'Show Hidden Files')!;
        h.send({ t: 'mouse', kind: 'down', x: Number(at[1]) + 5, y: Number(at[2]) + 5 });
        assert.ok(drawn(h).includes('.DS_Store'), 'hidden files are shown');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('Wrap Lines is also on <leader>tw', () => {
    const h = harness();
    h.type(',tw');
    assert.equal(h.app.editor.options.wrap, true);
    h.type(',tw');
    assert.equal(h.app.editor.options.wrap, false);
});

// ----- The project menu ---------------------------------------------------------------

test('leader k opens the project menu', () => {
    const h = harness();
    h.type(',k');
    assert.ok(drawn(h).includes(' Project '), 'the menu is a Telescope-style picker');
    assert.ok(drawn(h).includes('> '), 'with a query line');
    assert.ok(drawn(h).includes('Open Project Folder…'), 'the folder action is drawn');
    assert.ok(drawn(h).includes('Close Project Folder'));
    assert.ok(drawn(h).includes('Open Configuration'));
    h.type('<Esc>');
    assert.ok(!drawn(h).includes('Open Configuration'), 'Esc closes the menu');
});

test('the project menu opens Wim\'s configuration file', () => {
    const h = harness();
    h.type(',k');
    h.type('<Down><Down><CR>');
    assert.equal(h.app.editor.filePath, path.resolve(configPath()));
});

test('the project menu switches to a recent project', () => {
    const first = tempDir('recent-first');
    const second = tempDir('recent-second');
    fs.writeFileSync(path.join(second, 'second.txt'), 'two\n');
    const cwd = process.cwd();
    const recents = new MemoryRecentProjects();
    process.chdir(first);
    try {
        const h = harness(undefined, [], { recentProjects: recents });
        recents.add(second);
        h.type(',k');
        assert.ok(drawn(h).some((line) => line.includes(path.basename(second))), 'the recent project is in the menu');
        assert.ok(!drawn(h).some((line) => line.includes(path.basename(first))), 'the open project is not');
        // Open Project Folder, then the recent project.
        h.type('<Down><CR>');
        assert.equal(process.cwd(), second);
        assert.deepEqual(recents.list(), [second, first], 'the project just switched to is the most recent');
        assert.ok(drawn(h).includes('second.txt'), 'the new project tree is shown');
    } finally {
        process.chdir(cwd);
        fs.rmSync(first, { recursive: true });
        fs.rmSync(second, { recursive: true });
    }
});

test('d in the project menu removes a recent project after confirmation', () => {
    const current = tempDir('menu-remove-current');
    const recent = tempDir('menu-remove-recent');
    const cwd = process.cwd();
    const recents = new MemoryRecentProjects();
    process.chdir(current);
    try {
        const h = harness(undefined, [], { recentProjects: recents });
        recents.add(recent);
        h.type(',k');
        h.type('<Down>');
        h.type('d');
        assert.ok(drawn(h).some((line) => line.includes(`Remove "${path.basename(recent)}"`) && line.includes('(y/n)')), 'the menu asks before removing');
        h.type('n');
        assert.deepEqual(recents.list(), [recent, current], 'n keeps the entry');
        assert.ok(drawn(h).some((line) => line.includes(path.basename(recent))), 'the entry stays in the menu');
        h.type('d');
        h.type('y');
        assert.deepEqual(recents.list(), [current], 'y forgets the entry');
        assert.ok(!drawn(h).some((line) => line.includes(path.basename(recent))), 'the entry leaves the menu');
        assert.ok(drawn(h).includes(' Project '), 'the menu stays open');
    } finally {
        process.chdir(cwd);
        fs.rmSync(current, { recursive: true });
        fs.rmSync(recent, { recursive: true });
    }
});

test('the dashboard lists recent projects and opens one by fuzzy search', () => {
    const start = tempDir('dashboard-start');
    const alpha = tempDir('dashboard-alpha');
    const beta = tempDir('dashboard-beta');
    fs.writeFileSync(path.join(beta, 'beta.txt'), 'beta\n');
    const cwd = process.cwd();
    const recents = new MemoryRecentProjects();
    recents.add(alpha);
    recents.add(beta);
    process.chdir(start);
    try {
        const h = harness(undefined, [], { dashboard: true, recentProjects: recents });
        const text = drawn(h);
        assert.ok(text.includes('Wim'), 'the dashboard is drawn');
        assert.ok(text.includes('Open Project Folder…'));
        assert.ok(text.some((line) => line.includes(path.basename(alpha))));
        assert.ok(text.some((line) => line.includes(path.basename(beta))));
        h.type('bet');
        assert.equal(h.app.dashboard!.filtered[0].dir, beta, 'the best match comes first');
        h.type('<CR>');
        assert.equal(process.cwd(), beta);
        assert.equal(h.app.dashboard, undefined, 'the dashboard closes');
        assert.ok(drawn(h).includes('beta.txt'), 'the chosen project is shown');
    } finally {
        process.chdir(cwd);
        fs.rmSync(start, { recursive: true });
        fs.rmSync(alpha, { recursive: true });
        fs.rmSync(beta, { recursive: true });
    }
});

test('Ctrl+O walks recent files after reopening a project from the dashboard', () => {
    const dir = tempDir('recent-files');
    const other = tempDir('other-project');
    const state = tempDir('file-history');
    const cwd = process.cwd();
    const recents = new MemoryRecentProjects();
    const h = harness(dir, [], { recentFiles: new RecentFiles(state) });
    const file = (name: string): string => path.join(dir, name);
    const first = file('first.txt');
    const second = file('second.txt');
    const removed = file('removed.txt');
    const last = file('last.txt');
    const unrelated = path.join(other, 'unrelated.txt');
    let reopened: Harness | undefined;
    try {
        for (const p of [first, second, removed, last, unrelated]) fs.writeFileSync(p, 'one\ntwo\n');
        h.type('<C-l>:e first.txt<CR>:e second.txt<CR>:e removed.txt<CR>:e last.txt<CR>');
        assert.equal(h.app.editor.filePath, last);
        new RecentFiles(state).add(other, unrelated);
        fs.unlinkSync(removed);

        recents.add(dir);
        process.chdir(other);
        reopened = harness(undefined, [], { dashboard: true, recentProjects: recents, recentFiles: new RecentFiles(state) });
        reopened.type(path.basename(dir) + '<CR>');
        const ed = reopened.app.editor;
        assert.equal(ed.filePath, undefined);
        reopened.type('<C-o>');
        assert.equal(ed.filePath, last);

        reopened.type('<C-o>');
        assert.equal(ed.filePath, second, 'deleted files are skipped');
        reopened.type('<C-o><C-o>');
        assert.equal(ed.filePath, first, 'stops at the oldest file in this project');
        reopened.type('<C-i>');
        assert.equal(ed.filePath, second, 'can go forward again');
        reopened.type('G<C-o>');
        assert.equal(ed.filePath, second, 'an older jump takes priority');
        assert.equal(ed.cursor.line, 0);
        assert.deepEqual(new RecentFiles(state).list(dir), [last, removed, second, first]);
    } finally {
        reopened?.app.dispose();
        h.app.dispose();
        process.chdir(cwd);
        for (const p of [dir, other, state]) fs.rmSync(p, { recursive: true });
    }
});

test('d on the dashboard removes the selected recent project after confirmation', () => {
    const start = tempDir('dashboard-remove-start');
    const alpha = tempDir('dashboard-remove-alpha');
    const beta = tempDir('dashboard-remove-beta');
    const cwd = process.cwd();
    const recents = new MemoryRecentProjects();
    recents.add(alpha);
    recents.add(beta);
    process.chdir(start);
    try {
        const h = harness(undefined, [], { dashboard: true, recentProjects: recents });
        // Starting Wim in `start` makes it the newest recent project.
        assert.equal(h.app.dashboard!.filtered[1].dir, beta);
        h.type('<Down>');
        h.type('d');
        assert.ok(drawn(h).some((line) => line.includes(`Remove "${path.basename(beta)}"`) && line.includes('(y/n)')), 'the dashboard asks before removing');
        h.type('n');
        assert.deepEqual(recents.list(), [start, beta, alpha], 'n keeps the entry');
        assert.equal(h.app.dashboard!.selected, 1);
        h.type('d');
        h.type('y');
        assert.deepEqual(recents.list(), [start, alpha], 'y forgets the entry');
        assert.equal(h.app.dashboard!.filtered[1].dir, alpha, 'the entry leaves the dashboard');
        assert.ok(!drawn(h).some((line) => line.includes(path.basename(beta))));
        assert.ok(!drawn(h).some((line) => line.includes('(y/n)')), 'the prompt is gone');
    } finally {
        process.chdir(cwd);
        fs.rmSync(start, { recursive: true });
        fs.rmSync(alpha, { recursive: true });
        fs.rmSync(beta, { recursive: true });
    }
});

test('a click on the dashboard opens the project under the pointer', () => {
    const start = tempDir('dashboard-click-start');
    const target = tempDir('dashboard-click-target');
    const cwd = process.cwd();
    const recents = new MemoryRecentProjects();
    recents.add(target);
    process.chdir(start);
    try {
        const h = harness(undefined, [], { dashboard: true, recentProjects: recents });
        const row = h.app.dashboard!.layout(800, 600, 10, 20).rows.find((r) => r.item.dir === target)!;
        h.send({ t: 'mouse', kind: 'down', x: row.left + 20, y: row.top + 10 });
        h.send({ t: 'mouse', kind: 'up', x: row.left + 20, y: row.top + 10 });
        assert.equal(process.cwd(), target);
        assert.equal(h.app.dashboard, undefined);
    } finally {
        process.chdir(cwd);
        fs.rmSync(start, { recursive: true });
        fs.rmSync(target, { recursive: true });
    }
});

test('launching without a path starts on the dashboard, and Esc leaves it', () => {
    const h = harness(undefined, [], { dashboard: undefined });
    assert.ok(h.app.dashboard, 'no path on the command line shows the dashboard');
    h.type('<Esc>');
    assert.equal(h.app.dashboard, undefined);
    h.type('ihello<Esc>');
    assert.equal(h.app.editor.buffer.text(), 'hello');
});

test('closing the project returns to the starting dashboard', () => {
    const dir = tempDir('project-close');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
    const cwd = process.cwd();
    const picks: string[] = [];
    process.chdir(dir);
    try {
        const h = harness(undefined, [], {
            pickFolder: async (start) => {
                picks.push(start);
                return undefined;
            },
        });
        h.type(',k');
        h.type('<Down><CR>');
        assert.ok(h.app.dashboard, 'the starting dashboard is shown');
        assert.deepEqual(picks, [], 'no folder chooser is shown');
        assert.ok(drawn(h).includes(path.basename(dir)), 'the closed project is on the dashboard');
        assert.equal(h.quit(), false, 'Wim stays open');
        assert.equal(h.app.editor.filePath, undefined);
        assert.equal(h.app.editor.buffer.text(), '');
        assert.ok(!drawn(h).includes('a.txt'), 'the project tree is gone');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('the project menu switches to the folder the system chooser returns', async () => {
    const parent = tempDir('project-switch');
    const child = path.join(parent, 'child');
    fs.mkdirSync(child);
    fs.writeFileSync(path.join(child, 'inside.txt'), 'inside\n');
    const cwd = process.cwd();
    const picks: string[] = [];
    process.chdir(parent);
    try {
        const h = harness(undefined, [], {
            pickFolder: async (start) => {
                picks.push(start);
                return child;
            },
        });
        h.type(',k');
        h.type('<CR>');
        await until('the project switch', () => process.cwd() === child);
        assert.deepEqual(picks, [parent]);
        assert.ok(drawn(h).includes('inside.txt'), 'the new project tree is shown');
    } finally {
        process.chdir(cwd);
        fs.rmSync(parent, { recursive: true });
    }
});

test('without a native folder chooser, the project menu browses in Wim', async () => {
    const parent = tempDir('project-fallback');
    const child = path.join(parent, 'child');
    fs.mkdirSync(child);
    fs.writeFileSync(path.join(child, 'inside.txt'), 'inside\n');
    const cwd = process.cwd();
    process.chdir(parent);
    try {
        const h = harness(undefined, [], {
            pickFolder: async () => {
                throw new Error('no native folder chooser');
            },
        });
        h.type(',k');
        h.type('<CR>');
        await until('the fallback browser', () => drawn(h).includes('Use This Folder'));
        // "Use This Folder", then "..", then the one directory: child.
        h.type('<Down><Down><CR>');
        h.type('<CR>');
        assert.equal(process.cwd(), child);
        assert.ok(drawn(h).includes('inside.txt'), 'the new project tree is shown');
    } finally {
        process.chdir(cwd);
        fs.rmSync(parent, { recursive: true });
    }
});

test('a line exactly as wide as the window takes one row, two while typing at its end', () => {
    const h = harness();
    h.type(':set wrap<CR>');
    const ed = h.app.editor;
    h.type(`i${'q'.repeat(ed.viewCols)}<Esc>`);
    assert.equal(ed.mode, 'Normal');
    assert.equal(ed.lineRows(0), 1, 'no empty row below it');
    h.type('A');
    assert.equal(ed.lineRows(0), 2, 'the cursor after the end needs a cell');
    h.type('<Esc>');
    assert.equal(ed.lineRows(0), 1);
    h.type('ax<Esc>');
    assert.equal(ed.lineRows(0), 2, 'one more character wraps');
});

test('with wrapping, smooth scrolling and the gliding caret still glide by rows', async () => {
    const dir = tempDir('smoothwrap');
    const file = path.join(dir, 'long.txt');
    fs.writeFileSync(file, Array.from({ length: 200 }, (_, i) => `line ${i} ${'z'.repeat(150)}`).join('\n'));
    const cwd = process.cwd();
    try {
        const rows = (cmds: DrawCmd[]): number[] =>
            cmds.filter((c): c is Extract<DrawCmd, ['text', ...unknown[]]> => c[0] === 'text' && /^(line \d+ )?z+$/.test(c[3])).map((c) => c[2]);
        const caret = (cmds: DrawCmd[]): number[] => {
            const r = cmds.find((c) => c[0] === 'rect' && c[5] === theme.CURSOR);
            return r ? [r[1] as number, r[2] as number] : [];
        };
        const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 400));
        const config = { ...defaultConfig(), editor: { ...defaultConfig().editor, smoothCaret: true, smoothScroll: true, wrap: true, context: true, yankClipboard: true } };
        const h = harness(file, [], { config });
        const ed = h.app.editor;
        const last = (): DrawCmd[] => h.frames[h.frames.length - 1];
        assert.ok(ed.options.wrap);
        h.type('<C-f>');
        assert.ok(ed.scrollTop > 0);
        const during = rows(last());
        assert.ok(during.some((y) => y % 20 !== 0), 'the text is on its way');
        assert.ok(during.some((y) => y >= 0 && y < 20), 'with no gap above it');
        const target = ed.wrapPos(ed.cursor).row * 20;
        assert.notEqual(caret(last())[1], target, 'the caret too');
        await settle();
        assert.ok(rows(last()).every((y) => y % 20 === 0), 'the text has arrived');
        assert.equal(Math.min(...rows(last())), 0, 'the top line is at the top');
        assert.match(h.text(), new RegExp(`^line ${ed.scrollTop} `, 'm'));
        assert.equal(caret(last())[1], ed.wrapPos(ed.cursor).row * 20);
        // Down a line moves the caret down the rows it takes.
        const y = caret(last())[1];
        h.type('j');
        await settle();
        assert.ok(caret(last())[1] > y);
        assert.equal(caret(last())[1], ed.wrapPos(ed.cursor).row * 20);
        // And back: scrolling up fills from above.
        h.type('<C-b>');
        assert.ok(rows(last()).some((y) => y >= 0 && y < 20), 'no gap above going up');
        await settle();
        assert.ok(rows(last()).every((y) => y % 20 === 0));
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('a middle click on an editor tab closes it', () => {
    const dir = tempDir('mid-tab');
    const cwd = process.cwd();
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'alpha\n');
    fs.writeFileSync(b, 'beta\n');
    process.chdir(dir);
    try {
        const h = harness(a);
        h.type(`:e ${b}<CR>`);
        const ed = h.app.editor;
        assert.equal(ed.buffers.length, 2);
        // Find the first tab's rect; width is (name + 4) cells on a 10px grid.
        const last = h.frames[h.frames.length - 1];
        const tabW = ('a.txt'.length + 4) * 10;
        // The first tab's name is drawn at its left edge + one cell.
        const nameCmd = last.find((c): c is Extract<DrawCmd, ['text', ...unknown[]]> => c[0] === 'text' && c[3] === 'a.txt' && c[2] === 0);
        assert.ok(nameCmd, 'the first tab is drawn');
        const cx = nameCmd[1] - 10 + tabW / 2;
        // Middle click on the first (inactive) tab closes buffer 1.
        h.send({ t: 'mouse', kind: 'down', x: cx, y: 10, button: 'middle' });
        assert.equal(ed.buffers.length, 1);
        assert.equal(ed.filePath, b);
        // A left click on the remaining tab doesn't close it.
        h.send({ t: 'mouse', kind: 'down', x: cx, y: 10 });
        assert.equal(ed.buffers.length, 1);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});

test('a middle click on a modified tab asks whether to save it', () => {
    const dir = tempDir('mid-tab-mod');
    const cwd = process.cwd();
    const a = path.join(dir, 'a.txt');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'alpha\n');
    fs.writeFileSync(b, 'beta\n');
    process.chdir(dir);
    try {
        const h = harness(a);
        h.type(`:e ${b}<CR>`);
        const ed = h.app.editor;
        // Modify buffer 1 without saving, then switch back.
        ed.switchToBuffer(1);
        h.type('ix<Esc>');
        ed.switchToBuffer(2);
        assert.equal(ed.buffers.length, 2);
        assert.ok(ed.bufferList().find((x) => x.id === 1)?.modified, 'buffer 1 is modified');
        const tabW = ('a.txt'.length + 4) * 10;
        h.send({ t: 'mouse', kind: 'down', x: tabW / 2, y: 10, button: 'middle' });
        // Asked first; nothing closed yet.
        assert.equal(ed.buffers.length, 2);
        assert.match(ed.message?.text ?? '', /Save changes to "a\.txt"\? \(S\/I\/C\)/);
        // Esc leaves it alone.
        h.type('<Esc>');
        assert.equal(ed.buffers.length, 2);
        // `s` saves the buffer as it closes it.
        h.send({ t: 'mouse', kind: 'down', x: tabW / 2, y: 10, button: 'middle' });
        h.type('s');
        assert.equal(ed.buffers.length, 1);
        assert.equal(ed.filePath, b);
        assert.equal(fs.readFileSync(a, 'utf8'), 'xalpha\n');
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true });
    }
});
