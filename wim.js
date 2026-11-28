#!/usr/bin/env node
// Wim: a Vim-like code editor. Usage: node wim.js [file or directory]
//
// Builds itself first when the compiled code in dist/ is missing or older
// than the sources (npm may be set to skip the `prepare` build script).
// The build runs `tsc` as a background child process (not blocking the
// event loop) and builds both projects at once, so a stale checkout's
// first launch reaches an interactive editor sooner.

'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const entry = path.join(__dirname, 'dist', 'src', 'main.js');
const client = path.join(__dirname, 'dist', 'web', 'ui', 'client.js');

/** The newest modification time among the sources and build settings. */
function newestSource(dir) {
    let newest = 0;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) newest = Math.max(newest, newestSource(p));
        else if (/\.(ts|json)$/.test(e.name)) newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
    return newest;
}

function builtAt(file) {
    try {
        return fs.statSync(file).mtimeMs;
    } catch {
        return 0;
    }
}

/** Run `tsc` with `args` as a child process; resolves true if it succeeded. */
function runTsc(tsc, args) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn(process.execPath, [tsc, ...args], { cwd: __dirname, stdio: 'inherit' });
        } catch {
            resolve(false);
            return;
        }
        child.on('error', () => resolve(false));
        child.on('close', (code) => resolve(code === 0));
    });
}

/**
 * Rebuild both projects. The two `tsc` runs are independent (different
 * sources, different output directories), so they run concurrently, and
 * `tsc` runs as a background child rather than blocking this process. The
 * app project uses `tsc --build`, which only rechecks what changed since
 * last time (`dist/tsconfig.src.tsbuildinfo`) instead of rechecking
 * everything; only `dist/src` is needed to run, not the compiled tests.
 */
async function build() {
    const tsc = path.join(__dirname, 'node_modules', 'typescript', 'bin', 'tsc');
    if (!fs.existsSync(tsc)) {
        process.stderr.write(`wim: not built yet. Run \`npm install\` in ${__dirname}\n`);
        process.exit(1);
    }
    const jobs = [
        ['--build', path.join('tsconfig.src.json')],
        ['-p', path.join('src', 'ui')],
    ];
    const results = await Promise.all(jobs.map((args) => runTsc(tsc, args)));
    if (!results.every(Boolean)) {
        process.stderr.write('wim: the build failed\n');
        process.exit(1);
    }
}

(async () => {
    const sources = Math.max(
        newestSource(path.join(__dirname, 'src')),
        builtAt(path.join(__dirname, 'tsconfig.json')),
        builtAt(path.join(__dirname, 'tsconfig.src.json')),
    );
    // A stale or missing build is rebuilt first, so the editor runs current
    // code; the build itself runs off the event loop, in parallel.
    if (Math.min(builtAt(entry), builtAt(client)) < sources) await build();

    try {
        await require(entry).main(process.argv.slice(2));
    } catch (e) {
        process.stderr.write('wim: ' + (e && e.message ? e.message : String(e)) + '\n');
        process.exit(1);
    }
})();
