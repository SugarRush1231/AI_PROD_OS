// 안드로이드 네이티브 앱 로그인.
// 구글은 앱 내부 웹뷰 로그인을 막으므로, 앱이 브라우저(Custom Tab)로 구글 로그인을 열고
// 끝나면 일회용 코드를 앱 링크(https://<호스트>/app/native-login?code=…)로 돌려준다.
// 코드를 가로채도 쓸 수 없도록, 앱만 아는 verifier의 해시(challenge)를 로그인 시작 때 묶어 둔다 (PKCE 방식).
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');

const CODE_TTL_MS = 2 * 60 * 1000;
const codes = new Map();   // code -> { user, challenge, expires }
const B64URL = /^[A-Za-z0-9_-]{43,128}$/;

const sweep = () => { const now = Date.now(); for (const [k, v] of codes) if (v.expires <= now) codes.delete(k); };
const challengeOf = (verifier) => createHash('sha256').update(verifier).digest('base64url');

function isNativeChallenge(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value); }

function issueCode(user, challenge) {
    sweep();
    const code = randomBytes(32).toString('base64url');
    codes.set(code, { user, challenge, expires: Date.now() + CODE_TTL_MS });
    return code;
}

// 성공하면 user, 아니면 null. 코드는 성공·실패와 상관없이 한 번 쓰면 사라진다.
function redeemCode(code, verifier) {
    sweep();
    if (typeof code !== 'string' || !B64URL.test(code) || typeof verifier !== 'string' || !B64URL.test(verifier)) return null;
    const entry = codes.get(code);
    codes.delete(code);
    if (!entry || entry.expires <= Date.now()) return null;
    const a = Buffer.from(challengeOf(verifier)), b = Buffer.from(entry.challenge);
    return a.length === b.length && timingSafeEqual(a, b) ? entry.user : null;
}

// 앱 링크가 앱을 못 열었을 때(앱 미설치 등) 브라우저에 보이는 페이지
function fallbackPage(code) {
    const intent = `intent://${'native-login'}?code=${encodeURIComponent(code)}#Intent;scheme=aiprod;package=live.aiprod.studio;end`;
    return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI_PROD 로그인</title><style>body{font-family:system-ui,sans-serif;background:#101528;color:#e8eaf2;display:grid;place-items:center;min-height:100vh;margin:0}
a{display:inline-block;margin-top:16px;padding:12px 20px;border-radius:10px;background:#e8eaf2;color:#101528;text-decoration:none}</style></head>
<body><main style="text-align:center"><p>로그인됐어요. 앱으로 돌아가세요.</p><a href="${intent.replace(/"/g, '&quot;')}">앱 열기</a></main></body></html>`;
}

module.exports = { isNativeChallenge, issueCode, redeemCode, fallbackPage, challengeOf, CODE_TTL_MS };
