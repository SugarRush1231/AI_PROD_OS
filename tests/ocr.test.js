const assert = require('node:assert/strict');
const { test } = require('node:test');
const O = require('../ocr-core');
const { ocrLines, ocrHint, layoutHint } = require('../image-schema');

test('OCR decoding drops blanks and repeats, and joins words on one line', () => {
    const chars = O.loadChars('새\n해\n복\n');   // ['', 새, 해, 복, ' ']
    const C = chars.length, steps = [1, 1, 0, 2, 4, 3];   // 새 새 _ 해 ' ' 복
    const out = new Float32Array(steps.length * C);
    steps.forEach((c, t) => { out[t * C + c] = 0.9; });
    assert.equal(O.ctcDecode(out, steps.length, C, chars).text, '새해 복');
    const merged = O.mergeLines([[100, 10, 160, 40, 0.9], [10, 12, 90, 41, 0.8], [10, 100, 90, 130, 0.9]]);
    assert.deepEqual(merged.map(b => b.slice(0, 4)), [[10, 10, 160, 41], [10, 100, 90, 130]]);
});

test('OCR lines from the browser or app are checked before they reach the analysis prompt', () => {
    const lines = ocrLines([{ text: '새해 "인사" 답장', box: [0.2, 0.08, 0.77, 0.13] }, { text: 'x', box: [2, 0, 0, 0] }, 'bad']);
    assert.deepEqual(lines, [{ text: '새해  인사  답장', box: [0.2, 0.08, 0.77, 0.13] }]);
    assert.match(ocrHint(lines), /1\. "새해  인사  답장" \[0\.2, 0\.08, 0\.77, 0\.13\]/);
    assert.match(ocrHint([]), /found no text/);
    assert.equal(ocrLines('nope').length, 0);
});

test('a single photo is never described as a collage', () => {
    assert.match(layoutHint('single'), /ONE single image\. Never describe it as a collage/);
    assert.match(layoutHint('multi'), /several panels/);
    assert.equal(layoutHint('weird'), '');
});
