const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const auth = require('../native-auth');

test('native login code is single-use and bound to the app verifier', () => {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = auth.challengeOf(verifier);
    assert.ok(auth.isNativeChallenge(challenge));
    const user = { id: 'u1' };
    const code = auth.issueCode(user, challenge);
    assert.equal(auth.redeemCode(code, randomBytes(32).toString('base64url')), null, 'wrong verifier rejected');
    assert.equal(auth.redeemCode(code, verifier), null, 'code is gone after a failed try');
    const code2 = auth.issueCode(user, challenge);
    assert.deepEqual(auth.redeemCode(code2, verifier), user);
    assert.equal(auth.redeemCode(code2, verifier), null, 'second use rejected');
    assert.equal(auth.redeemCode('short', verifier), null);
    assert.ok(!auth.isNativeChallenge('x'.repeat(10)));
});
