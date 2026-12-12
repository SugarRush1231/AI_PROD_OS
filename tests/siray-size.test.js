const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const { sirayImageRouter } = require('../siray-image');

// 비율 '자동' = Image 1과 같은 비율. Siray가 그 크기를 거절하면 가장 가까운 정해진 비율(1.5K → 1K)
test('Siray: auto ratio follows Image 1, falls back to nearest preset size', async (t) => {
    process.env.sirayAI = 'mock-siray-key';
    process.env.SPICY_OWNER_GOOGLE_ID = 'owner';
    process.env.SESSION_SECRET ||= 'mock-session-secret-32-characters';
    const presets = ['1024x1024', '1152x864', '864x1152', '1424x800', '800x1424', '1248x832', '832x1248', '1568x672'];
    let accept = () => true;
    const sent = [];
    const mockFetch = async (url, options) => {
        const size = JSON.parse(options.body).size;
        sent.push(size);
        if (!accept(size)) return { ok: false, status: 400, text: async () => JSON.stringify({ code: 'error', message: 'invalid size' }) };
        return { ok: true, status: 200, text: async () => JSON.stringify({ code: 'success', data: { task_id: `img_task_${sent.length}` } }) };
    };
    const app = express();
    app.use(express.json({ limit: '5mb' }), (req, res, next) => { req.isAuthenticated = () => true; req.user = { provider: 'google', id: 'owner' }; next(); },
        sirayImageRouter(mockFetch, {}));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const create = async (ratio, image) => (await fetch(`http://127.0.0.1:${server.address().port}/create`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'change the shirt', ratio, images: [image] })
    })).json();
    // 4:5 세로 PNG (가로 1440, 세로 1800) — 머리 부분만 있으면 크기를 읽을 수 있음
    const png = Buffer.alloc(33); png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(0x0d0a1a0a, 4);
    png.writeUInt32BE(13, 8); png.write('IHDR', 12); png.writeUInt32BE(1440, 16); png.writeUInt32BE(1800, 20);
    const portrait = 'data:image/png;base64,' + png.toString('base64');

    // Siray가 받아 주면: 원본 비율 그대로 (4:5, 약 236만 화소)
    assert.equal((await create('auto', portrait)).size, '1376x1712');
    assert.deepEqual(sent, ['1376x1712']);
    // 정해진 비율을 고르면 그 비율 (1.5K)
    sent.length = 0;
    assert.equal((await create('9:16', portrait)).size, '1184x2112');

    // 정해진 크기만 받으면: 원본 비율 → 1.5K 3:4 → 1K 3:4 (가장 가까운 비율), 이후엔 바로 1K
    accept = size => presets.includes(size);
    sent.length = 0;
    assert.equal((await create('auto', portrait)).size, '864x1152');
    assert.deepEqual(sent, ['1376x1712', '1328x1776', '864x1152']);
    sent.length = 0;
    await create('auto', portrait);
    assert.deepEqual(sent, ['864x1152']);
});
