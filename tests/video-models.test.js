const assert = require('node:assert/strict');
const { test } = require('node:test');
const { seedanceMiniInput } = require('../video-models');

test('Seedance 2 Mini input turns audio off and keeps 480p by default', () => {
    const input = seedanceMiniInput({ prompt: 'p', duration: '10', resolution: 'x' });
    assert.deepEqual(input, { prompt: 'p', resolution: '480p', duration: 10, generate_audio: false, aspect_ratio: '9:16' });
});

test('Seedance 2 Mini input uses reference images with adaptive ratio', () => {
    const urls = Array.from({ length: 11 }, (_, i) => `https://x/${i}.png`);
    const input = seedanceMiniInput({ prompt: '@image1 walks', duration: '6', resolution: '720p', aspect_ratio: '16:9', refUrls: urls });
    assert.equal(input.aspect_ratio, 'adaptive');
    assert.equal(input.reference_image_urls.length, 9);
    assert.equal(input.resolution, '720p');
    assert.equal(input.duration, 6);
    assert.equal(input.generate_audio, false);
});
