// Seedream 5.5 (Siray) — 관리자 전용
// Siray는 비동기 작업: 만들기(task_id 받음) → 작업 조회로 결과 URL 받음
// 참고 이미지가 있으면 i2i, 없으면 t2i 모델 (같은 Seedream 5.5, 같은 API)
// 문서: https://docs.siray.ai/api-reference/openapi-spec/seedream-5.5-i2i-spicy.json
const express = require('express');
const fetch = require('node-fetch');
const { randomUUID } = require('node:crypto');
const { archiveSource } = require('./media-library');
const { isGoogleOwner } = require('./access-control');

const BASE = 'https://api.siray.ai';
const MODEL_I2I = 'bytedance/seedream-5.5-i2i-spicy';
const MODEL_T2I = 'bytedance/seedream-5.5-t2i-spicy';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 10;
// 1K 출력 (SpicyAPI 쪽과 같은 크기대). Siray는 정해진 크기만 받음
const SIZE_BY_RATIO = {
    '1:1': '1024x1024', '4:3': '1152x864', '3:4': '864x1152', '16:9': '1424x800', '9:16': '800x1424',
    '3:2': '1248x832', '2:3': '832x1248', '21:9': '1568x672'
};
// 1.5K: Siray 콘솔 가격표상 1K와 같은 $0.02 (2026-12-12 확인). 공개 API 문서의 크기 목록엔 없어서
// 먼저 1.5K로 보내 보고, 크기를 거절하면 1K로 다시 보내고 이후엔 1K만 씀 (거절은 생성이 아니라 이미지 값이 안 나감)
// 약 236~250만 화소, 16의 배수
const SIZE_15K_BY_RATIO = {
    '1:1': '1536x1536', '4:3': '1776x1328', '3:4': '1328x1776', '16:9': '2112x1184', '9:16': '1184x2112',
    '3:2': '1872x1248', '2:3': '1248x1872', '21:9': '2352x1008'
};
const TASK_ID = /^[\w.:-]{6,200}$/;
let size15kRejected = false;   // 서버가 켜져 있는 동안 기억

// Koyeb 환경 변수 이름: SIRAY_API_KEY 또는 sirayAI (관리자가 넣은 이름)
const sirayKey = () => (process.env.SIRAY_API_KEY || process.env.sirayAI || '').trim();

function canUseSiray(req) {
    return Boolean(sirayKey() && isGoogleOwner(req));
}

function fail(status, message, code) {
    throw Object.assign(new Error(message), { status, code });
}

function sirayImageRouter(request = fetch, { pool, generationQuota } = {}) {
    const router = express.Router();

    async function api(path, body) {
        const headers = { Authorization: `Bearer ${sirayKey()}` };
        if (body) headers['Content-Type'] = 'application/json';
        let response;
        try {
            response = await request(BASE + path, {
                headers, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
                redirect: 'error', timeout: body ? 90000 : 20000
            });
        } catch (error) {
            // 응답을 못 받음 (시간 초과·연결 끊김·리다이렉트): Koyeb 로그에서 원인 확인용
            console.warn(`[SIRAY] ${body ? 'POST' : 'GET'} ${path.replace(/[\w-]{20,}$/, '…')} 응답 없음:`, error.type || error.code || '', String(error.message).slice(0, 200));
            throw error;
        }
        const text = await response.text().catch(() => '');
        let envelope = {};
        try { envelope = JSON.parse(text); } catch { /* JSON 아님 */ }
        // 문서는 { code: 'success', data } 지만 실제 응답이 조금 달라도 받음 (code 200·'200'·0, 대소문자)
        const codeText = String(envelope.code ?? '').toLowerCase();
        const ok = response.ok && ['success', '200', '0', 'ok'].includes(codeText) && envelope.data;
        if (ok) return envelope.data;
        if (response.ok && !envelope.code && (envelope.task_id || envelope.taskId || envelope.id)) return envelope;
        // 예상과 다른 응답: 상태·본문 앞부분만 기록 (키·사진은 안 남김)
        console.warn(`[SIRAY] ${body ? 'POST' : 'GET'} ${path.replace(/[\w-]{20,}$/, '…')} → HTTP ${response.status}:`, text.slice(0, 300));
        const code = String(envelope.fail_code || envelope.code || response.status);
        if (response.status === 401 || response.status === 403) fail(503, 'Siray API 키를 확인해 주세요.', code);
        if (response.status === 402 || /balance|insufficient|quota/i.test(envelope.message || '')) {
            fail(402, 'Siray 잔액이 부족합니다.', code);
        }
        if (response.status === 429) fail(429, 'Siray 호출 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.', code);
        if (response.status === 400 || response.status === 422) {
            fail(400, `Siray가 입력을 거절했습니다. 프롬프트와 참고 이미지를 확인해 주세요.${envelope.message ? ` (${String(envelope.message).slice(0, 160)})` : ''}`, code);
        }
        if (response.status === 404) fail(404, 'Siray 작업을 찾을 수 없습니다.', code);
        fail(502, 'Siray 응답을 확인할 수 없습니다.', code);
    }

    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!canUseSiray(req)) return res.status(403).json({ error: '소유자 계정에서만 사용할 수 있습니다.' });
        if (req.method === 'POST' && (!req.is('application/json') || req.get('Sec-Fetch-Site') === 'cross-site')) {
            return res.status(403).json({ error: '허용되지 않은 요청입니다.' });
        }
        next();
    });
    const route = (handle) => async (req, res) => {
        try {
            res.json(await handle(req));
        } catch (error) {
            res.status(error.status || 502).json({
                error: error.status ? error.message : 'Siray 연결 상태를 확인해 주세요.',
                code: error.status ? error.code : undefined
            });
        }
    };

    router.get('/balance', route(async () => {
        const data = await api('/v1/account/balance');
        return { available: data.available_balance, frozen: data.frozen_balance };
    }));

    // 아직 결과를 안 본 마지막 작업 (앱·탭을 닫았다 열어도 이어서 받기)
    router.get('/pending', route(async (req) => {
        if (!pool) return null;
        // 접수 응답을 못 받은 요청: 그 요청 ID로 접수된 작업만 찾음
        const requestId = typeof req.query.requestId === 'string' && /^[\w-]{8,80}$/.test(req.query.requestId) ? req.query.requestId : null;
        if (requestId) {
            const { rows } = await pool.query(`SELECT task_id, created_at FROM siray_operations
                WHERE user_id = $1 AND request_id = $2`, [req.user.id, requestId]);
            return rows[0]?.task_id ? { taskId: rows[0].task_id } : null;
        }
        const { rows } = await pool.query(`SELECT task_id FROM siray_operations
            WHERE user_id = $1 AND finished_at IS NULL AND task_id IS NOT NULL
            AND created_at > NOW() - INTERVAL '6 hours' ORDER BY created_at DESC LIMIT 1`, [req.user.id]);
        return rows[0] ? { taskId: rows[0].task_id } : null;
    }));

    router.post('/create', ...(generationQuota ? [generationQuota] : []), route(async (req) => {
        const { prompt: rawPrompt, images: rawImages, image, ratio, requestId: rawRequestId } = req.body || {};
        const prompt = typeof rawPrompt === 'string' ? rawPrompt.replace(/@image\s*(\d+)\b/gi, 'Image $1').trim() : '';
        if (!prompt || prompt.length > 10000) fail(400, '프롬프트를 입력해 주세요 (10,000자 이하).');
        const images = rawImages ?? (image ? [image] : []);
        if (!Array.isArray(images) || images.length > MAX_IMAGES) fail(400, `참고 이미지는 ${MAX_IMAGES}장까지 첨부할 수 있어요.`);
        for (const [, number] of prompt.matchAll(/\bImage\s+(\d+)\b/gi)) {
            if (+number < 1 || +number > images.length) fail(400, `Image ${number}에 해당하는 첨부 이미지가 없습니다.`);
        }
        let total = 0;
        images.forEach((reference, index) => {
            const match = typeof reference === 'string' && reference.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 40 &&
                /^data:image\/(?:jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(reference);
            const bytes = match ? Math.floor(match[1].length * 3 / 4) : 0;
            if (!bytes || bytes > MAX_IMAGE_BYTES) {
                fail(400, `Image ${index + 1}의 형식 또는 용량을 확인해 주세요. JPEG, PNG, WebP, GIF (10 MiB 이하).`);
            }
            total += bytes;
        });
        if (total > MAX_IMAGE_BYTES) fail(400, '참고 이미지 전체 용량은 10 MiB 이하여야 합니다.');
        const key = SIZE_BY_RATIO[ratio] ? ratio : '9:16';
        const try15k = process.env.SIRAY_SIZE !== '1k' && !size15kRejected;
        let size = try15k ? SIZE_15K_BY_RATIO[key] : SIZE_BY_RATIO[key];
        const build = () => images.length
            ? { model: MODEL_I2I, prompt, images, size, output_format: 'png', background: 'auto' }
            : { model: MODEL_T2I, prompt, size, output_format: 'png', background: 'auto' };

        // 같은 요청을 두 번 보내 두 번 결제되는 것 막기: 화면이 만든 요청 ID로 한 번만 접수
        const requestId = typeof rawRequestId === 'string' && /^[\w-]{8,80}$/.test(rawRequestId) ? rawRequestId : randomUUID();
        if (pool) {
            const inserted = await pool.query(`INSERT INTO siray_operations (user_id, request_id) VALUES ($1, $2)
                ON CONFLICT (user_id, request_id) DO NOTHING RETURNING request_id`, [req.user.id, requestId]);
            if (!inserted.rows[0]) {
                const { rows } = await pool.query(`SELECT task_id, created_at FROM siray_operations
                    WHERE user_id = $1 AND request_id = $2`, [req.user.id, requestId]);
                if (rows[0]?.task_id) return { taskId: rows[0].task_id, size };
                // 접수 응답을 못 받은 요청은 절대 다시 보내지 않음: Siray는 중복 접수를 막아 주지 않아서
                // 다시 보내면 이미 접수된 경우 한 장 값이 또 나감. 새로 만들지는 사람이 직접 정함
                fail(409, '이전 요청의 접수 여부를 확인하지 못했어요. 비용이 두 번 나가지 않게 자동으로 다시 보내지 않았어요. ' +
                    'Siray 콘솔에서 이전 요청이 접수됐는지 확인한 뒤, 필요하면 다시 생성해 주세요.', 'unconfirmed');
            }
        }
        let task;
        try {
            try {
                task = await api('/v1/images/generations/async', build());
            } catch (error) {
                // 1.5K 크기를 거절(400: 접수 전 입력 거절이라 작업이 안 생기고 값도 안 나감)하면 1K로 한 번 더
                // 응답이 끊긴 경우(502 등)는 접수됐을 수 있어서 다시 보내지 않음
                if (!try15k || error.status !== 400) throw error;
                console.warn('[SIRAY] 1.5K 크기 거절 → 1K로 다시 보냄', error.message);
                size = SIZE_BY_RATIO[key];
                task = await api('/v1/images/generations/async', build());
                size15kRejected = true;   // 1K는 됐으니 1.5K 크기가 문제였던 것 → 이후 1K만
            }
        } catch (error) {
            // Siray가 분명히 거절한 경우만 기록 지움 (응답이 끊긴 경우는 접수됐을 수 있어서 남김)
            if (pool && error.status && error.status !== 502) {
                await pool.query('DELETE FROM siray_operations WHERE user_id = $1 AND request_id = $2 AND task_id IS NULL', [req.user.id, requestId]);
            }
            throw error;
        }
        const taskId = String(task.task_id ?? task.taskId ?? task.id ?? '');
        if (!TASK_ID.test(taskId)) {
            console.warn('[SIRAY] 접수 응답에서 작업 번호를 못 찾음:', JSON.stringify(task).slice(0, 300));
            fail(502, '작업 접수 상태를 확인할 수 없습니다.');
        }
        task.task_id = taskId;
        if (pool) await pool.query('UPDATE siray_operations SET task_id = $3 WHERE user_id = $1 AND request_id = $2',
            [req.user.id, requestId, task.task_id]);
        return { taskId: task.task_id, size };
    }));

    router.get('/task/:id', route(async (req) => {
        if (!TASK_ID.test(req.params.id)) fail(400, '유효한 작업 ID가 필요합니다.');
        if (pool) {
            const { rows } = await pool.query('SELECT 1 FROM siray_operations WHERE user_id = $1 AND task_id = $2', [req.user.id, req.params.id]);
            if (!rows[0]) fail(404, 'Seedream 작업을 찾을 수 없습니다.');
        }
        const task = await api(`/v1/images/generations/async/${encodeURIComponent(req.params.id)}`);
        const st = String(task.status || '').toUpperCase();
        const state = ['SUCCESS', 'SUCCEEDED', 'COMPLETED'].includes(st) ? 'success'
            : ['FAILURE', 'FAILED', 'ERROR', 'CANCELLED'].includes(st) ? 'fail'
            : ['IN_PROGRESS', 'RUNNING', 'PROCESSING'].includes(st) ? 'running' : 'queued';
        if (!['SUCCESS', 'FAILURE', 'IN_PROGRESS', 'QUEUED', 'SUBMITTED', 'NOT_START'].includes(st)) {
            console.warn('[SIRAY] 처음 보는 작업 상태:', JSON.stringify(task).slice(0, 300));
        }
        if (pool && (state === 'success' || state === 'fail')) {
            await pool.query('UPDATE siray_operations SET finished_at = NOW() WHERE user_id = $1 AND task_id = $2 AND finished_at IS NULL',
                [req.user.id, req.params.id]);
        }
        const outputs = [...(task.outputs || []), ...(task.outputs_metadata || []), task.output, task.url].flat()
            .map(item => typeof item === 'string' ? item : item?.url);
        const url = outputs.find(item => typeof item === 'string' && /^https:\/\//.test(item));
        if (state === 'success' && !url) fail(502, '결과 이미지 주소를 받지 못했습니다.');
        return {
            state, progress: task.progress,
            url, archiveToken: url ? archiveSource(req.user, 'image', url) : undefined,
            error: state === 'fail' ? (task.fail_reason || '이미지를 만들지 못했어요.') : undefined,
            code: task.fail_code || undefined
        };
    }));
    return router;
}

module.exports = { canUseSiray, sirayImageRouter, SIZE_BY_RATIO, SIZE_15K_BY_RATIO, MODEL_I2I, MODEL_T2I };
