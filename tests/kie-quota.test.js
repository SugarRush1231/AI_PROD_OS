const assert = require('node:assert/strict');
const { test } = require('node:test');
const { quota } = require('../access-control');

test('Kie daily quota stops at the limit with its own message', async () => {
    let count = 0;
    const pool = { query: async (_sql, params) => (count < params[3] ? { rows: [{ count: ++count }] } : { rows: [] }) };
    const limit = quota(pool, 'kie-image', 1440, 2, '오늘 2장을 다 썼어요');
    const run = () => new Promise(resolve => {
        const res = { status(code) { return { json: body => resolve({ code, body }) }; } };
        limit({ user: { id: 'u1' } }, res, () => resolve({ code: 'next' }));
    });
    assert.equal((await run()).code, 'next');
    assert.equal((await run()).code, 'next');
    const blocked = await run();
    assert.equal(blocked.code, 429);
    assert.equal(blocked.body.error, '오늘 2장을 다 썼어요');
    assert.equal(blocked.body.code, 'quota_kie-image');
});
