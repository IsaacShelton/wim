// Tests for the abbreviations for unicode characters.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_ABBREVIATIONS } from '../src/editor/abbreviations';
import { Editor } from '../src/editor/editor';
import { parseKeys } from '../src/editor/keys';
import { MemoryClipboard } from '../src/clipboard';
import { parseConfig } from '../src/config';

/** An editor with nothing in it, then the keys typed. */
function type(keys: string): Editor {
    const ed = Editor.fromText('', new MemoryClipboard());
    ed.handleKeys(parseKeys(keys));
    return ed;
}

test('the default abbreviations', () => {
    assert.deepEqual(DEFAULT_ABBREVIATIONS, [
        { abbr: '\\forall', symbol: '∀' },
        { abbr: '\\exists', symbol: '∃' },
        { abbr: '\\to', symbol: '→' },
        { abbr: '\\and', symbol: '∧' },
        { abbr: '\\or', symbol: '∨' },
        { abbr: '\\ne', symbol: '≠' },
        { abbr: '\\alpha', symbol: 'α' },
        { abbr: '\\lambda', symbol: 'λ' },
    ]);
});

test('typing an abbreviation substitutes the symbol', () => {
    for (const { abbr, symbol } of DEFAULT_ABBREVIATIONS) {
        const ed = type(`i${abbr}<Esc>`);
        assert.equal(ed.buffer.text(), symbol, `typing ${abbr} substitutes its symbol`);
    }
});

test('an incomplete or unknown abbreviation is typed as usual', () => {
    assert.equal(type('i\\al<Esc>').buffer.text(), '\\al');
    assert.equal(type('i\\nope<Esc>').buffer.text(), '\\nope');
});

test('abbreviations can be turned off', () => {
    const ed = Editor.fromText('', new MemoryClipboard());
    ed.abbreviations = undefined;
    ed.handleKeys(parseKeys('i\\alpha<Esc>'));
    assert.equal(ed.buffer.text(), '\\alpha');
});

test('the settings default to the standard abbreviations', () => {
    const { config } = parseConfig('{}');
    assert.deepEqual(config.editor.abbreviations, { enabled: true, mappings: DEFAULT_ABBREVIATIONS });
});

test('the abbreviations can be turned off', () => {
    const { config } = parseConfig(JSON.stringify({ editor: { abbreviations: false } }));
    assert.deepEqual(config.editor.abbreviations, { enabled: false, mappings: DEFAULT_ABBREVIATIONS });
});

test('the abbreviations can be replaced', () => {
    const { config, warnings } = parseConfig(
        JSON.stringify({ editor: { abbreviations: { enabled: true, mappings: [{ abbr: '\\foo', symbol: 'F' }] } } }),
    );
    assert.deepEqual(config.editor.abbreviations, { enabled: true, mappings: [{ abbr: '\\foo', symbol: 'F' }] });
    assert.deepEqual(warnings, []);
});

test('a custom abbreviation is substituted', () => {
    const ed = Editor.fromText('', new MemoryClipboard());
    ed.abbreviations = [{ abbr: '\\foo', symbol: 'F' }];
    ed.handleKeys(parseKeys('i\\foo<Esc>'));
    assert.equal(ed.buffer.text(), 'F');
});

test('the mappings can be an object', () => {
    const { config, warnings } = parseConfig(JSON.stringify({ editor: { abbreviations: { mappings: { '\\foo': 'F' } } } }));
    assert.deepEqual(config.editor.abbreviations.mappings, [{ abbr: '\\foo', symbol: 'F' }]);
    assert.deepEqual(warnings, []);
});

test('bad abbreviations are reported and ignored', () => {
    const { config, warnings } = parseConfig(
        JSON.stringify({ editor: { abbreviations: { enabled: true, mappings: [{ abbr: 3 }, 'nope', { abbr: '\\\\x' }] } } }),
    );
    assert.deepEqual(config.editor.abbreviations.mappings, []);
    assert.equal(config.editor.abbreviations.enabled, true);
    assert.equal(warnings.length, 3);
    assert.match(warnings.join('\n'), /editor\.abbreviations\.mappings\[0\]/);
    assert.match(warnings.join('\n'), /editor\.abbreviations\.mappings\[1\]/);
    assert.match(warnings.join('\n'), /editor\.abbreviations\.mappings\[2\]/);
});
