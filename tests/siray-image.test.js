const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const { sirayImageRouter, MODEL_I2I, MODEL_T2I } = require('../siray-image');
const SIZES = ['1024x1024', '1152x864', '864x1152', '1424x800', '800x1424', '1248x832', '832x1248', '1568x672',
    '2048x2048', '2368x1776', '1776x2368', '2816x1584', '1584x2816', '2496x1664', '1664x2496', '3136x1344'];

// 메모리로 흉내 낸 DB (siray_operations만)
function memoryPool() {
    const rows = new Map();
    const k = (u, r) => `${u}|${r}`;
    return {
        rows,
        async query(sql, params) {
            const q = sql.replace(/\s+/g, ' ');
            if (q.startsWith('INSERT INTO siray_operations')) {
                const [u, r] = params; if (rows.has(k(u, r))) return { rows: [] };
                rows.set(k(u, r), { user_id: u, request_id: r, task_id: null, created_at: new Date(), finished_at: null });
                return { rows: [{ request_id: r }] };
            }
            if (q.startsWith('SELECT task_id, created_at')) { const x = rows.get(k(...params)); return { rows: x ? [x] : [] }; }
            if (q.startsWith('UPDATE siray_operations SET created_at')) { rows.get(k(...params)).created_at = new Date(); return { rows: [] }; }
            if (q.startsWith('UPDATE siray_operations SET task_id')) { rows.get(k(params[0], params[1])).task_id = params[2]; return { rows: [] }; }
            if (q.startsWith('DELETE FROM siray_operations')) { const x = rows.get(k(...params)); if (x && !x.task_id) rows.delete(k(...params)); return { rows: [] }; }
            if (q.startsWith('SELECT 1 FROM siray_operations')) {
                return { rows: [...rows.values()].filter(x => x.user_id === params[0] && x.task_id === params[1]).map(() => ({ 1: 1 })) };
            }
            if (q.startsWith('UPDATE siray_operations SET finished_at')) {
                for (const x of rows.values()) if (x.user_id === params[0] && x.task_id === params[1]) x.finished_at = new Date();
                return { rows: [] };
            }
            if (q.startsWith('SELECT task_id FROM siray_operations')) {
                const list = [...rows.values()].filter(x => x.user_id === params[0] && !x.finished_at && x.task_id);
                return { rows: list.slice(-1).map(x => ({ task_id: x.task_id })) };
            }
            throw new Error('unexpected sql ' + q);
        }
    };
}

test('Siray: owner only, i2i with references / t2i without, sizes, single submission, polling', async (t) => {
    delete process.env.SIRAY_API_KEY;
    process.env.sirayAI = 'mock-siray-key';   // Koyeb에 넣은 이름
    process.env.SPICY_OWNER_GOOGLE_ID = 'owner';
    process.env.SESSION_SECRET ||= 'mock-session-secret-32-characters';
    const calls = [];
    let status = 'IN_PROGRESS', createFails = null, seq = 0, strictSizes = false;
    const mockFetch = async (url, options) => {
        const path = new URL(url).pathname;
        calls.push({ path, options });
        assert.equal(options.headers.Authorization, 'Bearer mock-siray-key');
        assert.equal(options.redirect, 'error');
        const ok = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 'success', message: '', data }) });
        if (path === '/v1/account/balance') return { ok: true, status: 200, text: async () => JSON.stringify({ code: 200, message: 'OK', data: { available_balance: 4.5, frozen_balance: 0.03 } }) };
        if (path === '/v1/images/generations/async') {
            if (createFails) return { ok: false, status: createFails, text: async () => JSON.stringify({ code: 'error', message: 'bad prompt' }) };
            if (strictSizes && !SIZES.includes(JSON.parse(options.body).size)) {
                return { ok: false, status: 400, text: async () => JSON.stringify({ code: 'error', message: 'invalid size' }) };
            }
            return ok({ task_id: `img_task_${++seq}` });
        }
        if (path.startsWith('/v1/images/generations/async/')) return ok({
            task_id: path.split('/').pop(), status, progress: status === 'SUCCESS' ? '100%' : '40%',
            outputs: status === 'SUCCESS' ? ['https://api.siray.ai/redirect/result'] : [],
            fail_reason: status === 'FAILURE' ? 'content rejected' : ''
        });
        throw new Error('unexpected ' + path);
    };
    const pool = memoryPool();
    const app = express();
    app.use(express.json({ limit: '14mb' }), (req, res, next) => {
        const id = req.get('Test-User');
        req.isAuthenticated = () => Boolean(id);
        req.user = { provider: 'google', id };
        next();
    }, sirayImageRouter(mockFetch, { pool }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const call = (path, { body, user = 'owner', headers } = {}) => fetch(`http://127.0.0.1:${server.address().port}/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', 'Test-User': user, ...headers }, body: JSON.stringify(body)
    });

    // 관리자만, 다른 사이트에서 오는 요청 막음
    for (const user of ['', 'other']) for (const path of ['balance', 'pending', 'task/img_task_1', 'create']) {
        assert.equal((await call(path, { user, body: path === 'create' ? {} : undefined })).status, 403);
    }
    assert.equal((await call('create', { body: {}, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal(calls.length, 0);

    assert.deepEqual(await (await call('balance')).json(), { available: 4.5, frozen: 0.03 });

    // 입력 검사 (Siray 부르기 전에 막음)
    const images = ['data:image/png;base64,aW1hZ2U=', 'data:image/jpeg;base64,c2Vjb25k'];
    assert.equal((await call('create', { body: { prompt: '  ' } })).status, 400);
    assert.equal((await call('create', { body: { prompt: 'Use @image 3', images } })).status, 400);
    assert.equal((await call('create', { body: { prompt: 'x', images: ['data:text/plain;base64,aGk='] } })).status, 400);
    assert.equal((await call('create', { body: { prompt: 'x', images: Array(11).fill(images[0]) } })).status, 400);
    assert.equal(calls.filter(c => c.path === '/v1/images/generations/async').length, 0);

    // 참고 이미지 있음 → i2i, 비율 → 정해진 크기, @image N → Image N
    const first = await (await call('create', { body: { prompt: 'Combine @image 1 and @image 2', images, ratio: '3:4', requestId: 'req-00000001' } })).json();
    // 먼저 1.5K (1K와 같은 값)
    assert.deepEqual(first, { taskId: 'img_task_1', size: '1328x1776' });
    const sent = JSON.parse(calls.at(-1).options.body);
    assert.deepEqual(sent, { model: MODEL_I2I, prompt: 'Combine Image 1 and Image 2', images, size: '1328x1776', output_format: 'png', background: 'auto' });

    // 같은 요청 ID를 다시 보내면 새로 접수하지 않고 같은 작업
    const before = calls.length;
    assert.deepEqual(await (await call('create', { body: { prompt: 'Combine @image 1 and @image 2', images, ratio: '3:4', requestId: 'req-00000001' } })).json(),
        { taskId: 'img_task_1', size: '1328x1776' });
    assert.equal(calls.length, before);

    // Siray가 1.5K 크기를 거절하면: 같은 요청을 1K로 한 번 더 (거절은 접수 전이라 작업·비용 없음), 이후엔 1K만
    // 참고 이미지 없음 → t2i, 모르는 비율은 9:16
    strictSizes = true;
    const n0 = calls.length;
    assert.deepEqual(await (await call('create', { body: { prompt: 'A cat', ratio: 'auto', requestId: 'req-00000002' } })).json(),
        { taskId: 'img_task_2', size: '800x1424' });
    assert.deepEqual(calls.slice(n0).map(c => JSON.parse(c.options.body).size), ['1184x2112', '800x1424']);
    assert.deepEqual(JSON.parse(calls.at(-1).options.body), { model: MODEL_T2I, prompt: 'A cat', size: '800x1424', output_format: 'png', background: 'auto' });

    // Siray가 거절 → 기록 지움 (같은 ID로 다시 보낼 수 있음)
    createFails = 400;
    const rejected = await call('create', { body: { prompt: 'bad', requestId: 'req-00000003' } });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /bad prompt/);
    assert.equal(pool.rows.has('owner|req-00000003'), false);
    // 이후 요청은 처음부터 1K
    createFails = null;
    const n1 = calls.length;
    await call('create', { body: { prompt: 'A dog', ratio: '1:1', requestId: 'req-00000005' } });
    assert.deepEqual(calls.slice(n1).map(c => JSON.parse(c.options.body).size), ['1024x1024']);
    // 응답이 끊김(502) → Siray에 접수됐을 수 있음: 1K로 다시 보내지도 않고, 같은 요청은 시간이 지나도 절대 다시 안 보냄
    createFails = 502;
    const n2 = calls.length;
    assert.equal((await call('create', { body: { prompt: 'lost', requestId: 'req-00000004' } })).status, 502);
    assert.equal(calls.length, n2 + 1);
    createFails = null;
    pool.rows.get('owner|req-00000004').created_at = new Date(Date.now() - 24 * 60 * 60 * 1000);   // 하루 지나도
    const n = calls.length;
    const dup = await call('create', { body: { prompt: 'lost', requestId: 'req-00000004' } });
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).code, 'unconfirmed');
    assert.equal(calls.length, n);

    // 요청 ID로 찾기 (접수 응답이 끊겼을 때)
    assert.deepEqual(await (await call('pending?requestId=req-00000001')).json(), { taskId: 'img_task_1' });
    assert.equal(await (await call('pending?requestId=req-00000004')).json(), null);
    // 진행 중 → 이어받기 목록에 있음
    assert.deepEqual(await (await call('pending')).json(), { taskId: 'img_task_3' });
    assert.deepEqual(await (await call('task/img_task_1')).json(), { state: 'running', progress: '40%' });
    // 다른 사람 작업 ID는 못 봄
    assert.equal((await call('task/img_task_999')).status, 404);
    status = 'SUCCESS';
    const done = await (await call('task/img_task_1')).json();
    assert.equal(done.state, 'success');
    assert.equal(done.url, 'https://api.siray.ai/redirect/result');
    status = 'FAILURE';
    for (const id of ['img_task_2', 'img_task_3']) {
        const failed = await (await call('task/' + id)).json();
        assert.deepEqual([failed.state, failed.error], ['fail', 'content rejected']);
    }
    assert.equal(await (await call('pending')).json(), null);
});

test('web: Siray is the owner default when available, SpicyAPI stays selectable', () => {
    const { readFileSync } = require('node:fs');
    const vm = require('node:vm');
    const script = readFileSync(require.resolve('../script.js'), 'utf8');
    const source = script.slice(script.indexOf('function isSeedreamProvider('), script.indexOf('async function resumeSpicyImage('));
    const make = (values) => {
        const provider = new EventTarget();
        provider.options = values.map(value => ({ value, remove() { provider.options = provider.options.filter(o => o.value !== value); } }));
        provider.value = 'default';
        return provider;
    };
    const run = (can) => {
        const provider = make(['siray', 'spicy', 'default']);
        const ratio = { value: 'auto' };
        const status = { textContent: '' };
        const doc = new EventTarget();
        doc.getElementById = id => id === 'image-provider' ? provider : id === 'imageRatioInput' ? ratio
            : id === 'image-engine-status' ? status : { classList: { toggle() {} }, style: {} };
        const context = vm.createContext({
            document: doc, window: new EventTarget(), Event,
            spicyImageStorageKey: undefined, sirayImageStorageKey: undefined, currentImageBase64: undefined,
            seedreamEditor: { element: { dataset: {}, setAttribute() {} } },
            renderSeedreamRefs() {}, refreshSpicyBalance() {}, resumeSpicyImage() {}
        });
        vm.runInContext(source, context);
        context.initSpicyImageControls('owner', can);
        return { provider, ratio, status, context };
    };
    const both = run({ spicy: true, siray: true });
    assert.equal(both.provider.value, 'siray');
    assert.equal(both.ratio.value, '9:16');
    assert.equal(both.status.textContent, 'Seedream 5.5 · Siray');
    assert.deepEqual(both.provider.options.map(o => o.value), ['siray', 'spicy', 'default']);
    assert.equal(vm.runInContext('isSeedreamProvider()', both.context), true);
    both.provider.value = 'spicy'; both.provider.dispatchEvent(new Event('change'));
    assert.equal(both.status.textContent, 'Seedream 5.5 Edit');
    both.provider.value = 'default'; both.provider.dispatchEvent(new Event('change'));
    assert.equal(vm.runInContext('isSeedreamProvider()', both.context), false);
    // Siray 키만 / SpicyAPI 키만
    assert.deepEqual(run({ spicy: false, siray: true }).provider.options.map(o => o.value), ['siray', 'default']);
    const spicyOnly = run({ spicy: true, siray: false });
    assert.equal(spicyOnly.provider.value, 'spicy');
    assert.deepEqual(spicyOnly.provider.options.map(o => o.value), ['spicy', 'default']);
});

test('Siray: accepts small differences from the documented response shape', async (t) => {
    process.env.sirayAI = 'mock-siray-key';
    process.env.SPICY_OWNER_GOOGLE_ID = 'owner';
    process.env.SESSION_SECRET ||= 'mock-session-secret-32-characters';
    const mockFetch = async (url, options) => {
        const path = new URL(url).pathname;
        if (path === '/v1/images/generations/async') return { ok: true, status: 200, text: async () => JSON.stringify({ code: 200, data: { id: 'task:abc.123' } }) };
        return { ok: true, status: 200, text: async () => JSON.stringify({ code: 'success', data: { task_id: 'task:abc.123', status: 'success', outputs: [{ url: 'https://cdn.siray.invalid/a.png' }] } }) };
    };
    const app = express();
    app.use(express.json(), (req, res, next) => { req.isAuthenticated = () => true; req.user = { provider: 'google', id: 'owner' }; next(); },
        sirayImageRouter(mockFetch, { pool: memoryPool() }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}/`;
    const created = await (await fetch(base + 'create', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'x', requestId: 'req-shape-1' }) })).json();
    assert.equal(created.taskId, 'task:abc.123');
    const done = await (await fetch(base + 'task/' + encodeURIComponent(created.taskId))).json();
    assert.deepEqual([done.state, done.url], ['success', 'https://cdn.siray.invalid/a.png']);
});
