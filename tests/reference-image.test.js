const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isReferenceImage } = require('../video-models');

test('Autopilot reference image accepts data URLs and Kie upload URLs only', () => {
    assert.equal(isReferenceImage('data:image/jpeg;base64,AAAA'), true);
    assert.equal(isReferenceImage('https://tempfile.redpandaai.co/ai-prod-os/video-refs/ref_1.png'), true);
    assert.equal(isReferenceImage('data:image/svg+xml;base64,AAAA'), false);
    assert.equal(isReferenceImage('https://evil.example/ref.png'), false);
    assert.equal(isReferenceImage('https://redpandaai.co.evil.example/x.png'), false);
    assert.equal(isReferenceImage('http://tempfile.redpandaai.co/x.png'), false);
    assert.equal(isReferenceImage(42), false);
});
