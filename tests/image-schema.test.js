const assert = require('node:assert/strict');
const { test } = require('node:test');
const catalog = require('../prompt-catalog');
const { fieldGuide, PARAM_RULES, EXTRA_RULE, TEXT_RULE, withTextLayout } = require('../image-schema');

test('photo analysis tells the model what each selfie and shot value means', () => {
    const guide = fieldGuide({
        'param-pov': ['standard', 'selfie', 'arm-extended', 'vlog-cam'],
        'param-human-shot': ['close-up', 'bust-shot'],
        'param-bg-human': ['cozy-cafe'],
        'param-human-ref': ['strict']
    }, catalog);
    assert.match(guide['param-pov'].selfie, /phone or camera IS VISIBLE/);
    assert.match(guide['param-pov']['arm-extended'], /phone is NOT visible/);
    assert.match(guide['param-pov']['vlog-cam'], /vlog/);
    assert.match(guide['param-human-shot']['bust-shot'], /chest/);
    assert.deepEqual(guide['param-bg-human'], ['cozy-cafe']);
    assert.equal(guide['param-human-ref'], undefined);   // 참고 이미지 필요 항목은 사진 분석으로 정하지 않음
    assert.match(PARAM_RULES, /"selfie" ONLY if a phone/);
});

test('camera-angle meanings come from the catalog labels', () => {
    const guide = fieldGuide({ 'param-human-cam-angle': ['high-angle', 'low-angle'] }, catalog);
    assert.equal(guide['param-human-cam-angle']['high-angle'], 'High Angle');
});

test('photo analysis asks for leftover visible details in Korean for the extra-instruction field', () => {
    assert.match(EXTRA_RULE, /^extra_ko: Korean/);
    assert.match(EXTRA_RULE, /could NOT express/);
});

test('designs get a separate Text & Layout block from the text_layout field; photos do not', () => {
    assert.match(TEXT_RULE, /text_layout: REQUIRED/);
    assert.match(TEXT_RULE, /copy Korean exactly/);
    const design = withTextLayout('An old woman holding a phone.', { kind: 'design', text_layout: 'Vertical card. Top: "새해 인사 답장" in a black box.' });
    assert.equal(design, 'An old woman holding a phone.\n\nText & Layout: Vertical card. Top: "새해 인사 답장" in a black box.');
    const spec = withTextLayout('**Identity & Style**\nA card.\n\n# Negative Prompts\n- blur', { kind: 'design', text_layout: 'Top: "A".' });
    assert.match(spec, /Text & Layout: Top: "A"\.\n\n# Negative Prompts/);
    assert.equal(withTextLayout('A selfie.', { kind: 'photo', text_layout: 'watermark' }), 'A selfie.');
    assert.equal(withTextLayout('A selfie.', {}), 'A selfie.');
});
