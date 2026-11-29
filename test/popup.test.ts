// Caret navigation in a Telescope-style picker's input.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { KeyInput } from '../src/editor/keys';
import { Overlay, Picker } from '../src/popup';

function picker(query = ''): Picker<never> {
    const p = new Picker<never>('Test', () => {}, { items: [] });
    for (const c of query) p.key(plain(c));
    return p;
}

function plain(key: string): KeyInput {
    return { key, ctrl: false, alt: false };
}

function alt(key: string): KeyInput {
    return { key, ctrl: false, alt: true };
}

test('typing inserts at the caret; Left/Right move it', () => {
    const p = picker('helo');
    // 'helo', caret at end. Move left once and insert 'l'.
    p.key(plain('Left'));
    assert.equal(p.caret, 3);
    p.key(plain('l'));
    assert.equal(p.query, 'hello');
    assert.equal(p.caret, 4);
    // Right at the end stays put.
    p.key(plain('Right'));
    assert.equal(p.caret, 5);
    // Left to the start, then can't go further left.
    for (let i = 0; i < 10; i++) p.key(plain('Left'));
    assert.equal(p.caret, 0);
    p.key(plain('X'));
    assert.equal(p.query, 'Xhello');
    assert.equal(p.caret, 1);
});

test('Left/Right never leave the query; Unicode counts by code point', () => {
    const p = picker('a中b');
    assert.equal(p.caret, 3);
    p.key(plain('Left'));
    assert.equal(p.caret, 2);
    p.key(plain('Left'));
    assert.equal(p.caret, 1);
    p.key(plain('Right'));
    p.key(plain('Right'));
    assert.equal(p.caret, 3);
    p.key(plain('Right'));
    assert.equal(p.caret, 3);
    p.key(plain('Backspace'));
    assert.equal(p.query, 'a中');
    assert.equal(p.caret, 2);
});

test('Option+Left / Option+Right jump by words', () => {
    const p = picker('foo bar.baz qux');
    // End of query. Option+Left to the start of the last word.
    p.key(alt('Left'));
    assert.equal(p.caret, 12);
    assert.equal(p.query.slice(0, p.caret), 'foo bar.baz ');
    // Again: back over non-word chars, then to the start of that word.
    p.key(alt('Left'));
    assert.equal(p.caret, 8);
    assert.equal(p.query.slice(0, p.caret), 'foo bar.');
    p.key(alt('Left'));
    assert.equal(p.caret, 4);
    p.key(alt('Left'));
    assert.equal(p.caret, 0);
    // Option+Right forward over non-word chars to the end of the next word.
    p.key(alt('Right'));
    assert.equal(p.caret, 3);
    p.key(alt('Right'));
    assert.equal(p.caret, 7); // end of 'bar'; '.' isn't a word character
    p.key(alt('Right'));
    assert.equal(p.caret, 11); // end of 'baz'
    p.key(alt('Right'));
    assert.equal(p.caret, 15);
    p.key(alt('Right'));
    assert.equal(p.caret, 15);
});

test('Backspace deletes before the caret; word deletion respects it', () => {
    const p = picker('foo bar');
    p.key(plain('Left')); // before 'r'
    p.key(plain('Backspace')); // delete 'a'
    assert.equal(p.query, 'foo br');
    assert.equal(p.caret, 5);
    p.key(plain('Backspace'));
    assert.equal(p.query, 'foo r');
    // Ctrl+W removes the word before the caret.
    const q = picker('foo bar baz');
    for (let i = 0; i < 3; i++) q.key(plain('Left')); // start of 'baz'
    q.key({ key: 'w', ctrl: true, alt: false });
    assert.equal(q.query, 'foo baz');
    assert.equal(q.caret, 4);
    // Alt+Backspace removes the word before the caret.
    const r = picker('foo bar baz');
    for (let i = 0; i < 3; i++) r.key(plain('Left'));
    r.key(alt('Backspace'));
    assert.equal(r.query, 'foo baz');
    assert.equal(r.caret, 4);
});

test('Delete removes the character after the caret', () => {
    const p = picker('abc');
    p.key(plain('Left'));
    p.key(plain('Delete'));
    assert.equal(p.query, 'ab');
    assert.equal(p.caret, 2);
    p.key(plain('Delete')); // at end: nothing
    assert.equal(p.query, 'ab');
});

test('pasting inserts at the caret', () => {
    const p = picker('helloworld');
    for (let i = 0; i < 5; i++) p.key(plain('Left'));
    p.paste(' ');
    assert.equal(p.query, 'hello world');
    assert.equal(p.caret, 6);
});

test('editing re-filters from the query, not the caret', () => {
    const p = new Picker<string>('Test', () => {}, { items: [{ label: 'hello', value: 'hello' }, { label: 'help', value: 'help' }] });
    for (const c of 'helo') p.key(plain(c));
    assert.equal(p.filtered.length, 1); // 'helo' fuzzy-matches 'hello'
    p.key(plain('Left')); // before 'o'
    assert.equal(p.filtered.length, 1, 'moving the caret does not re-filter');
    p.key(plain('l')); // insert 'l' before 'o' -> 'hello'
    assert.equal(p.query, 'hello');
    assert.equal(p.filtered.length, 1);
    assert.equal(p.filtered[0].label, 'hello');
});

test('the drawn caret sits at the caret, not the end', () => {
    const p = picker('hello world');
    for (let i = 0; i < 5; i++) p.key(plain('Left')); // before 'world'
    const cmds: unknown[][] = [];
    const overlay = new Overlay(cmds as never, 10, 20);
    overlay.picker(p, { left: 0, top: 0, right: 800, bottom: 600 }, () => '');
    // The caret is a 2px-wide rect one line high in the cursor color.
    const caret = cmds.find((c) => c[0] === 'rect' && (c as number[])[3] === 2 && (c as number[])[4] === 20) as number[];
    assert.ok(caret, 'a caret is drawn');
    // Find the prompt's x by the drawn '> hello' text.
    const promptText = cmds.find((c) => c[0] === 'text' && (c as string[])[3].startsWith('> hello')) as (string | number)[];
    const promptX = Number(promptText[1]);
    // `> ` (2 cells) + `hello ` before 'world' (6 cells) = 8 cells.
    assert.equal(caret[1], promptX + 8 * 10);
});
