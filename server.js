require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs').promises; // 파일 시스템 추가
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const os = require('os');
const session = require('express-session');
const { Pool } = require('pg');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { SESSION_MS, SESSION_COOKIE, PostgresSessionStore, minimalGoogleProfile, publicProfile,
    isGoogleOwner, csrfToken, requireCsrf, quota } = require('./access-control');
const passport = require('passport');
const nativeAuth = require('./native-auth');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const { canUseSpicy, spicyImageRouter } = require('./spicy-image');
const { canUseSiray, sirayImageRouter } = require('./siray-image');
const { archiveSource, initMediaDb, mediaLibrary } = require('./media-library');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const fs_sync = require('fs');

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 25 * 1024 * 1024, files: 1, parts: 2 } });
const production = process.env.NODE_ENV === 'production';
const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret || sessionSecret.trim().length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const databaseUrl = new URL(process.env.DATABASE_URL);
for (const option of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert']) databaseUrl.searchParams.delete(option);
const localDatabase = !production && ['localhost', '127.0.0.1', '[::1]'].includes(databaseUrl.hostname);
const pool = new Pool({
    connectionString: databaseUrl.toString(),
    ssl: localDatabase ? false : { rejectUnauthorized: true, ca: process.env.PG_CA_CERT?.replace(/\\n/g, '\n') }
});
pool.on('error', error => console.error('[DB_POOL]', error.message));
const archive = mediaLibrary(pool);

// --- [MIDDLEWARE: AUTH CHECK] ---
const ensureAuthenticated = (req, res, next) => {
    if (req.isAuthenticated()) return next();
    res.status(401).json({ error: '로그인 후 진행해 주세요.' });
};

// --- [유료 기능 허용 계정] ---
// ALLOWED_EMAILS="a@gmail.com,b@gmail.com" → 이 계정만 유료 API(Kie 이미지·영상) 사용
// 비워 두면 Kie 유료 기능은 모든 계정에서 비활성화됩니다.
const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const canUsePaid = (req) => req.isAuthenticated() && ALLOWED_EMAILS.includes(req.user.verifiedEmail);
const ensurePaidAccess = (req, res, next) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: '로그인 후 진행해 주세요.' });
    if (canUsePaid(req)) return next();
    res.status(403).json({ error: '승인된 계정만 사용할 수 있는 기능입니다.' });
};

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY_CIDRS?.split(',').map(x => x.trim()).filter(Boolean) || false);
app.set('query parser', 'simple');
const PORT = process.env.PORT || 3000;
const SERVER_START_TIME = Date.now();

// 🕒 외부 요청 최신 유입 시각 기록용 변수 (cron-job 중단 감지용)
let lastRequestTime = Date.now();

// 모든 접속(cron-job 포함)에 대해 제일 먼저 통과하도록 하여 시간 갱신
app.use((req, res, next) => {
    lastRequestTime = Date.now();
    next();
});

// --- [PASSPORT AUTH CONFIG] ---
passport.serializeUser((user, done) => done(null, user));
passport.deserializeUser((obj, done) => done(null, obj));

// ✅ 배포 환경에서는 CALLBACK_URL 환경변수 사용, 로컬에서는 상대경로 사용
const callbackURL = process.env.CALLBACK_URL || '/auth/google/callback';
const koyebAppHostname = 'inherent-abby-kimbs-b8271ab9.koyeb.app';

function googleCallbackFor(req) {
    return req.hostname === koyebAppHostname
        ? `https://${koyebAppHostname}/auth/google/callback`
        : callbackURL;
}

passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID || 'NOT_SET',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || 'NOT_SET',
    callbackURL: callbackURL,
    scope: ['profile', 'email'],
    state: true
}, (accessToken, refreshToken, profile, done) => {
    return done(null, minimalGoogleProfile(profile));
}));

// 1. 보안 설정: 서버 시그니처 숨기기 및 CSP 보호
app.disable('x-powered-by');
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "blob:", "'wasm-unsafe-eval'", "https://cdn.jsdelivr.net"], // Supertonic(onnxruntime-web)
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdn.jsdelivr.net"], // Pretendard
            fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdn.jsdelivr.net"],
            imgSrc: ["'self'", "data:", "https://*", "https://lh3.googleusercontent.com"],
            mediaSrc: ["'self'", "data:", "blob:", "https://*"], // 비디오 재생 허용
            connectSrc: ["'self'", "https://text.pollinations.ai", "https://api.groq.com", "https:", "blob:", "data:"],
            upgradeInsecureRequests: null,
        },
    },
}));

// 2. 세션 및 인증 미들웨어
const cookieOptions = { secure: production, httpOnly: true, sameSite: 'lax', path: '/' };
// 정적 파일(아이콘·이미지·JS·CSS·HTML 껍데기)은 로그인 세션이 필요 없음.
// 세션을 거치면 파일 하나마다 DB에서 세션을 읽고 갱신해서, 첫 화면의 파일 20여 개가 DB 앞에 줄을 서며 4~5초씩 걸렸음
const NO_SESSION_RX = /^\/(?:(?:ico|img|assets|supertonic)\/.*|(?:script|prompt-rules|prompt-catalog|lighting-lab|app-view)\.js|(?:style|unslop|app-view)\.css|app\.webmanifest|favicon\.ico|\.well-known\/.*|index\.html|workflow_web\.html|app)?$/;
const skipForStatic = (mw) => (req, res, next) => (req.method === 'GET' || req.method === 'HEAD') && NO_SESSION_RX.test(req.path) ? next() : mw(req, res, next);
app.use(skipForStatic(session({
    name: SESSION_COOKIE,
    secret: sessionSecret,
    store: new PostgresSessionStore(pool),
    resave: false,
    saveUninitialized: false,
    rolling: true,   // 쓰는 동안은 만료 시간을 계속 연장 (로그인한 순간부터 세서 쓰던 중에도 풀리던 문제)
    proxy: production,   // HTTPS는 Cloudflare·Koyeb 앞단에서 끝남 → X-Forwarded-Proto로 판단해야 Secure 쿠키가 나감
    cookie: { ...cookieOptions, maxAge: SESSION_MS }
})));
app.use(passport.initialize());
app.use(skipForStatic(passport.session()));

// 3. 로깅: 모든 HTTP 요청 추적
morgan.token('url', req => req.originalUrl.split('?')[0]);
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// --- [AUTH ROUTES] ---
app.get('/auth/google', (req, res, next) => {
    req.session.appLogin = req.query.view === 'app';
    // 네이티브 앱: 앱이 만든 challenge를 세션에 묶어 둠 (콜백에서 일회용 코드 발급)
    if (nativeAuth.isNativeChallenge(req.query.native_challenge)) req.session.nativeChallenge = req.query.native_challenge;
    else delete req.session.nativeChallenge;
    passport.authenticate('google', { scope: ['profile', 'email'], callbackURL: googleCallbackFor(req) })(req, res, next);
});

app.get('/auth/google/callback', (req, res, next) => {
    const entry = req.session.appLogin ? '/app' : '/';
    delete req.session.appLogin;
    const nativeChallenge = req.session.nativeChallenge;
    delete req.session.nativeChallenge;
    if (nativeChallenge) {
        // 브라우저 세션에는 로그인하지 않고, 앱이 교환할 일회용 코드만 돌려줌
        return passport.authenticate('google', { callbackURL: googleCallbackFor(req), session: false }, (err, user) => {
            if (err || !user) return res.redirect('/app/native-login?error=1');
            res.redirect(`/app/native-login?code=${encodeURIComponent(nativeAuth.issueCode(user, nativeChallenge))}`);
        })(req, res, next);
    }
    passport.authenticate('google', {
        callbackURL: googleCallbackFor(req), successRedirect: entry, failureRedirect: entry
    })(req, res, next);
});

// 앱 링크가 가로채지 못했을 때만 브라우저에 보이는 안내 페이지 (보통은 앱이 이 주소를 바로 엶)
app.get('/app/native-login', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const code = typeof req.query.code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(req.query.code) ? req.query.code : '';
    if (!code) return res.status(400).type('text/plain; charset=utf-8').send('로그인하지 못했어요. 앱에서 다시 시도해 주세요.');
    res.type('html').send(nativeAuth.fallbackPage(code));
});

app.post('/logout', ensureAuthenticated, requireCsrf, (req, res, next) => {
    req.logout((err) => {
        if (err) return next(err);
        req.session.destroy((error) => {
            if (error) return next(error);
            res.clearCookie(SESSION_COOKIE, cookieOptions);
            res.clearCookie('connect.sid', cookieOptions);
            res.sendStatus(204);
        });
    });
});

// 4. 속도 제한 및 교차 출처
// 로그인 사용자는 계정 단위, 아니면 접속 IP 단위. Cloudflare를 거치면 req.ip가 프록시 주소라
// 모든 방문자가 한 칸을 나눠 쓰게 되므로 Cloudflare가 넣어 주는 실제 접속 IP를 우선 쓴다
const clientKey = (req) => req.user?.id || req.get('cf-connecting-ip') || req.ip;
const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 240,
    keyGenerator: clientKey,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: '시스템 과부하 방지를 위해 요청이 제한되었습니다. 잠시 후 다시 시도해주세요.' }
});

// ✅ AI 전용 빡센 제한 (1분에 3회 허용 = 연타 방지 및 사용자 단위 격리)
const strictAiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 12, // 원클릭 파이프라인(장면별 이미지+영상 연속 호출) 대응
    keyGenerator: clientKey,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: '비정상적인 다중 요청(연타)이 잦습니다. 서버 보호를 위해 1분 뒤에 다시 시도해주세요.' }
});

// ✅ 일반 API 연타 방지 (1분에 10회 허용)
// 텍스트 생성(Groq, 무료 티어)은 기획→스토리보드→숏리스트를 연속 실행하므로 한도를 넉넉하게
const textAiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 15,
    keyGenerator: clientKey,
    message: { error: '요청이 너무 많습니다. 1분 후 다시 시도해 주세요.' }
});

const generalApiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 10,
    keyGenerator: clientKey,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: '단기간에 너무 많은 조회 요청이 발생했습니다. 잠시 대기해주세요.' }
});

// ✅ DB 및 설정 무한 연타 방지 (1분에 20회 허용 - 버튼 더블 클릭 보호 등)
const dbApiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 20,
    keyGenerator: clientKey,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: '데이터 저장 및 삭제 클릭이 너무 잦습니다. 연타를 멈추고 기다려주세요.' }
});

app.get('/api/me', generalApiLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ user: publicProfile(req.user), canUsePaid: canUsePaid(req), canUseSpicy: canUseSpicy(req),
        canUseSiray: canUseSiray(req), canSaveMedia: isGoogleOwner(req),
        csrfToken: req.user ? csrfToken(req) : null, mediaLibraryEnabled: Boolean(req.user && archive.enabled) });
});

// 응답 속도 측정용: DB·외부 서비스를 거치지 않고 바로 응답 (화면의 API LATENCY)
const pingLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, keyGenerator: clientKey, standardHeaders: 'draft-7', legacyHeaders: false });
app.get('/api/ping', pingLimiter, (req, res) => { res.set('Cache-Control', 'no-store'); res.sendStatus(204); });

// 앱이 일회용 코드 + verifier를 보내면 앱의 쿠키 저장소에 세션을 만들어 줌
const nativeExchangeLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, keyGenerator: clientKey, standardHeaders: 'draft-7', legacyHeaders: false });
app.post('/api/native/exchange', nativeExchangeLimiter, express.json({ limit: '2kb' }), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const user = nativeAuth.redeemCode(req.body?.code, req.body?.verifier);
    if (!user) return res.status(401).json({ error: '로그인 코드가 만료됐어요. 다시 로그인해 주세요.' });
    req.logIn(user, (err) => {
        if (err) return next(err);
        res.json({ user: publicProfile(req.user), canUsePaid: canUsePaid(req), canUseSpicy: canUseSpicy(req), canUseSiray: canUseSiray(req), csrfToken: csrfToken(req) });
    });
});


// 4. 교차 출처 및 파싱 제한
const corsOptions = {
    origin: process.env.ALLOWED_ORIGIN || 'http://localhost:3000',
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'], // DELETE 및 사전 요청용 OPTIONS 누락분 선제적 보충
    credentials: true, // 세션 및 쿠키 기반 인증 정보를 CORS 요청에서도 안전하게 전달
    optionsSuccessStatus: 200
};
app.use(cors(corsOptions));
const accountApiQuota = quota(pool, 'api', 1, 120);
const generationQuotaAll = quota(pool, 'generation', 1440, 60);
// 관리자(소유자 구글 계정)는 하루 생성 횟수 제한 없음: 비용은 SpicyAPI 키 지출 한도·Kie 충전 크레딧이 따로 막음.
// 1분 120번(accountApiQuota) 제한은 관리자도 그대로 (앱이 잘못 반복 요청하는 경우 대비)
const generationQuota = (req, res, next) => isGoogleOwner(req) ? next() : generationQuotaAll(req, res, next);
// 기본 모델(Kie) 이미지: 로그인한 일반 계정도 쓰되 하루 개수 제한 (Koyeb KIE_DAILY_LIMIT, 기본 10장). 관리자는 제한 없음
const KIE_DAILY_LIMIT = Math.max(0, Number.parseInt(process.env.KIE_DAILY_LIMIT || '10', 10) || 0);
const kieImageQuotaAll = quota(pool, 'kie-image', 1440, KIE_DAILY_LIMIT,
    `오늘 만들 수 있는 이미지 ${KIE_DAILY_LIMIT}장을 다 썼어요. 내일 다시 만들 수 있어요.`);
const kieImageQuota = (req, res, next) => isGoogleOwner(req) ? next() : kieImageQuotaAll(req, res, next);
app.use('/api', apiLimiter, (req, res, next) => {
    if (req.user) return accountApiQuota(req, res, next);
    next();
}, (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    ensureAuthenticated(req, res, () => requireCsrf(req, res, next));
});
app.use('/api/spicy-image', (req, res, next) => {
    if (!canUseSpicy(req)) return res.status(403).json({ error: '소유자 계정에서만 사용할 수 있습니다.' });
    next();
}, express.json({ limit: '14mb' }), spicyImageRouter(undefined, { pool, generationQuota }));
// Seedream 5.5 (Siray): 관리자 전용, 관리자 기본 모델. 참고 이미지는 data URL로 그대로 보냄 (최대 10장·10 MiB)
app.use('/api/siray-image', (req, res, next) => {
    if (!canUseSiray(req)) return res.status(403).json({ error: '소유자 계정에서만 사용할 수 있습니다.' });
    next();
}, express.json({ limit: '14mb' }), sirayImageRouter(undefined, { pool, generationQuota }));
// Kie(기본 모델) 남은 크레딧: 서버 전체가 같이 쓰는 키라 관리자에게만
app.get('/api/kie-credit', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!isGoogleOwner(req)) return res.status(403).json({ error: '소유자 계정에서만 볼 수 있습니다.' });
    if (!process.env.KIE_API_KEY) return res.status(503).json({ error: 'KIE_API_KEY가 설정되지 않았습니다.' });
    try {
        const response = await fetch('https://api.kie.ai/api/v1/chat/credit', {
            headers: { Authorization: `Bearer ${process.env.KIE_API_KEY}` }, redirect: 'error', timeout: 15000
        });
        const body = await response.json().catch(() => ({}));
        const credits = Number(body?.data);
        if (!response.ok || !Number.isFinite(credits)) {
            console.warn('[KIE] 크레딧 조회 실패', response.status, JSON.stringify(body).slice(0, 200));
            return res.status(502).json({ error: 'Kie 크레딧을 확인하지 못했어요.' });
        }
        res.json({ credits });
    } catch (error) {
        console.warn('[KIE] 크레딧 조회 실패', error.message);
        res.status(502).json({ error: 'Kie 크레딧을 확인하지 못했어요.' });
    }
});
app.use('/api/video/create', ensurePaidAccess, express.json({ limit: '32mb' }));
app.use('/api/image-to-prompt', express.json({ limit: '8mb' }));   // 사진 1장(줄여서 보냄)
app.use('/api/reference-edit-prompt', express.json({ limit: '12mb' }));   // 사진 2장(줄여서 보냄)
app.use('/api/subject-lock', express.json({ limit: '8mb' }));   // Autopilot 기준 사진 1장
app.use('/api/generate-image', express.json({ limit: '8mb' }));   // Autopilot 기준 사진 1장(줄여서 보냄)
app.use('/api', express.json({ limit: '1mb' }));
app.use('/api/media-archive', archive.router);
// 🔄 캐시 문제 방지: 빌드 환경에서 파일 수정 시각이 1980년으로 고정돼 브라우저가 옛 파일을 재사용하는 일이 있어
//    HTML은 매번 새로 받게 하고(no-store), JS·CSS 주소에는 배포(서버 시작) 시각을 버전으로 붙인다
const ASSET_VERSION = String(SERVER_START_TIME);
let MAIN_HTML = null;
const renderMainHtml = () => {
    if (MAIN_HTML && process.env.NODE_ENV === 'production') return MAIN_HTML;
    const raw = fs_sync.readFileSync(path.join(__dirname, 'workflow_web.html'), 'utf8');
    MAIN_HTML = raw
        .replace(/src="script\.js"/g, `src="script.js?v=${ASSET_VERSION}"`)
        .replace(/src="prompt-rules\.js"/g, `src="prompt-rules.js?v=${ASSET_VERSION}"`)
        .replace(/src="prompt-catalog\.js"/g, `src="prompt-catalog.js?v=${ASSET_VERSION}"`)
        .replace(/src="ocr-core\.js"/g, `src="ocr-core.js?v=${ASSET_VERSION}"`)
        .replace(/src="image-normalize\.js"/g, `src="image-normalize.js?v=${ASSET_VERSION}"`)
        .replace(/href="style\.css(\?v=[^"]*)?"/g, `href="style.css?v=${ASSET_VERSION}"`)
        .replace(/src="supertonic\/tts\.js"/g, `src="supertonic/tts.js?v=${ASSET_VERSION}"`)
        .replace(/src="lighting-lab\.js"/g, `src="lighting-lab.js?v=${ASSET_VERSION}"`)
        .replace(/href="unslop\.css"/g, `href="unslop.css?v=${ASSET_VERSION}"`);
    return MAIN_HTML;
};
app.get(['/', '/index.html', '/workflow_web.html'], (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.type('html').send(renderMainHtml());
});
app.get('/app', (req, res) => {
    if (req.path !== '/app') return res.redirect(308, '/app');
    const appHtml = renderMainHtml()
        .replace('initial-scale=1.0', 'initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content')
        .replace('<title>Skill Studio — AI Pipeline Orchestration</title>', '<title>AI_PROD_OS</title>')
        .replace('</head>', `  <meta name="theme-color" content="#101528">\n  <link rel="manifest" href="/app.webmanifest">\n  <link rel="stylesheet" href="/app-view.css?v=${ASSET_VERSION}">\n</head>`)
        .replace('<body class="dark">', '<body class="dark app-view">')
        .replace('</body>', `  <script src="/app-view.js?v=${ASSET_VERSION}"></script>\n</body>`);
    res.set('Cache-Control', 'no-store, max-age=0');
    res.type('html').send(appHtml);
});
app.get('/app.webmanifest', (req, res) => {
    res.type('application/manifest+json').sendFile(path.join(__dirname, 'app.webmanifest'));
});
app.get('/.well-known/assetlinks.json', (req, res) => {
    res.type('application/json').sendFile(path.join(__dirname, 'android', 'assetlinks.json'), { maxAge: 300000 });
});

const staticOptions = {
    index: false,
    etag: false,          // 수정 시각이 1980년 고정이라 크기만으로 비교 → 내용이 바뀌어도 304가 나는 문제 방지
    lastModified: false,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store, max-age=0');
        else if (res.req && res.req.query && res.req.query.v) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');   // ?v=배포시각 주소는 내용이 안 바뀜
        else if (/\.(js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
        else res.setHeader('Cache-Control', 'public, max-age=86400');   // 아이콘·예시 사진: 하루 동안 다시 안 받음
    }
};
for (const dir of ['assets', 'ico', 'img', 'supertonic']) {
    app.use(`/${dir}`, express.static(path.join(__dirname, dir), staticOptions));
}
app.get(['/script.js', '/ocr-core.js', '/image-normalize.js', '/prompt-rules.js', '/prompt-catalog.js', '/lighting-lab.js', '/style.css', '/unslop.css', '/app-view.js', '/app-view.css'], (req, res, next) => {
    // ?v=배포시각 이 붙은 주소는 배포마다 바뀌므로 1년 캐시해도 안전, 버전 없는 주소는 매번 확인
    res.set('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache');
    res.sendFile(path.join(__dirname, path.basename(req.path)), { etag: false, lastModified: false }, error => {
        if (error) next(error);
    });
});

// --- ROUTES ---

// 메인 페이지 서빙


/**
 * Whisper STT API (Audio to Subtitles)
 * Only available for Authenticated Users + Rate Limiting
 */
app.post('/api/whisper', ensureAuthenticated, strictAiLimiter, generationQuota, upload.single('audio'), async (req, res, next) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No audio file' });

        // 🛡️ 멀티 키 도입 (6개 조합) - 50명 동시접속 방어용
        const groqKeys = [
            process.env.GROQ_API_KEY, process.env.GROQ_API_KEY_2, process.env.GROQ_API_KEY_3,
            process.env.GROQ_API_KEY_4, process.env.GROQ_API_KEY_5, process.env.GROQ_API_KEY_6
        ].filter(k => k && k.length > 10 && !k.includes('your-'));

        if (groqKeys.length === 0) {
            await fs.unlink(req.file.path).catch(() => { });
            return res.status(500).json({ error: 'GROQ_API_KEY is missing in .env' });
        }

        // 🛡️ 한글 파일명 인코딩 수정 (Multer/Windows 특유의 깨짐 방지)
        const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
        addLogServer(`[GROQ_WHISPER] Processing: ${originalName}`);
        const fileExt = path.extname(originalName) || '.mp3';

        let fetchSuccess = false;
        let srtData = "";

        // 여러 개의 키를 순서대로 시도하며 터지면 바로 다음 키로 릴레이 (로드밸런싱 및 폴백)
        for (const key of groqKeys) {
            try {
                const formData = new FormData();
                formData.append('file', fs_sync.createReadStream(req.file.path), {
                    filename: `audio${fileExt}`,
                    contentType: req.file.mimetype
                });
                formData.append('model', 'whisper-large-v3');
                formData.append('response_format', 'verbose_json');

                const response = await axios.post('https://api.groq.com/openai/v1/audio/transcriptions', formData, {
                    timeout: 45000,
                    headers: {
                        ...formData.getHeaders(),
                        'Authorization': `Bearer ${key}`
                    }
                });

                srtData = convertJsonToSrt(response.data.segments);
                fetchSuccess = true;
                console.log(`[GROQ_WHISPER_SUCCESS] STT Processed properly. Using a valid key.`);
                break; // 에러 안 나고 성공하면 반복문 종료
            } catch (err) {
                console.warn(`[GROQ_WHISPER_FAIL] Key exhausted. Trying next fallback key...`);
            }
        }

        // 사용 후 임시 파일 삭제
        await fs.unlink(req.file.path).catch(() => { });

        if (!fetchSuccess) {
            return res.status(500).json({ error: '모든 AI STT 노드가 혼잡합니다. 잠시 후 재시도하거나 관리자에게 문의하세요.' });
        }

        res.json({ result: srtData });
    } catch (err) {
        if (req.file) await fs.unlink(req.file.path).catch(() => { });
        console.error('[GROQ_ERROR_GLOBAL]', err.message);
        res.status(500).json({ error: 'STT 시스템 오류가 발생했습니다.' });
    }
});

// 🛠️ Helper: JSON을 SRT 자막 파일 형식으로 변환 (정밀 타임라인)
function convertJsonToSrt(segments) {
    if (!segments) return "자막을 추출할 수 없습니다.";
    return segments.map((seg, idx) => {
        const start = formatTime(seg.start);
        const end = formatTime(seg.end);
        return `${idx + 1}\n${start} --> ${end}\n${seg.text.trim()}\n`;
    }).join('\n');
}

function formatTime(seconds) {
    const date = new Date(0);
    date.setSeconds(seconds);
    const ms = Math.floor((seconds % 1) * 1000).toString().padStart(3, '0');
    return date.toISOString().substr(11, 8) + ',' + ms;
}

// 서버 로그 유틸
function addLogServer(msg) {
    console.log(`> ${new Date().toLocaleTimeString()} | ${msg}`);
}

/**
 * AI 엔지니어링 API
 */
// 🖼 이미지 → 프롬프트 (역프롬프트): Groq 비전 모델로 사진을 읽어
//    ① 지금 고른 출력 형식의 프롬프트 ② 02 파라미터 ③ 03 조명·04 렌즈 값을 JSON으로 돌려준다.
//    사진은 저장하지 않고 분석에만 쓴다. 실제 인물이 누구인지는 추정하지 않는다.
const { fieldGuide, PARAM_RULES, EXTRA_RULE, TEXT_RULE, withTextLayout, ocrLines, ocrHint, layoutHint } = require('./image-schema');
const promptCatalog = require('./prompt-catalog');
const VISION_MODELS = ['qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct', 'meta-llama/llama-4-maverick-17b-128e-instruct'];
const LIGHT_PRESET_IDS = ['natural', 'soft', 'hard', 'direct-flash', 'rim', 'rembrandt', 'butterfly', 'split', 'loop', 'neon', 'golden-hour', 'ambient', 'studio'];
// 🎯 요소 가져오기: 기준 사진(지킬 사진)은 그대로, 참고 사진에서 고른 요소만 가져오는 '편집 프롬프트'.
//    핵심: 두 사진을 한 모델 호출에 같이 넣지 않는다. 참고 사진은 고른 요소의 '레시피'만,
//    기준 사진은 '지킬 특징'만 따로 읽어서, 얼굴(쌍꺼풀·얼굴형 등)이 섞여 들어갈 통로를 없앤다.
const REF_ELEMENTS = {
    makeup: { ko: '메이크업', recipe: 'the MAKEUP only, written in three labelled parts. "Base:" skin finish (matte / semi-matte / dewy), coverage, blush color and exact placement, contour or highlight placement. "Eyes:" eyeshadow colors by precise name (e.g. rose-beige, warm taupe) and how far they spread, eyeliner style (tightlining, winged, smudged lower line) and where it sits, lashes, eyebrow makeup color and fill. "Lips:" color by precise name (e.g. muted rose-red, not just red), saturation, finish (matte / satin / gloss), edge (sharp or blurred), gradient. Separate makeup effects from natural features: NEVER describe eye shape, eyelids (single/double), face shape, nose or lip anatomy.' },
    outfit: { ko: '의상', recipe: 'the OUTFIT only, written in two labelled parts. "Clothing:" garment type, color, fabric and its sheen (matte / satin), fit, strap width (spaghetti / medium / wide), neckline construction (scoop, square, V, cowl / draped, halter), folds, length, sleeves, layering. "Accessories:" each necklace, earring, bag or other item with material, color, size, chain length (choker / collarbone / mid-chest), pendant shape and size, exact position. Describe the garment shape, never the wearer body.' },
    hair: { ko: '헤어', recipe: 'the HAIRSTYLE only: color, length relative to the body (chin / shoulder / chest / waist), parting position (center / left / right / none), bangs (none, straight, curtain, side-swept), volume at the roots, texture (straight / wavy / curly), shine level (matte / natural / glossy), and how the hair falls on EACH side (in front of the shoulder, behind the shoulder, tucked behind the ear). Never describe the face.' },
    background: { ko: '배경', recipe: 'the BACKGROUND/SETTING only: location type, objects, materials, depth, time of day, weather, how blurred it is. Ignore all people.' },
    lighting: { ko: '조명', recipe: 'the LIGHTING only: key light direction relative to camera (front/left/right/behind, high/low), softness, contrast, color temperature, rim/back light, practical lights, shadows on the subject.' },
    features: { ko: '이목구비', recipe: 'the FACIAL FEATURES as shapes only: eye shape and size, eyelid type (single / double / inner double and crease height), outer eye corner angle, eyebrow shape and thickness, nose shape (bridge height, tip, nostril width), lip shape and fullness. NEVER name or identify the person and never mention age, ethnicity, skin, face outline or hair.' },
    color: { ko: '색감', recipe: 'the COLOR GRADING only: overall palette, white balance, saturation, contrast curve, highlights/shadows tint, film-like or clean look.' }
};
async function groqVisionJSON(systemPrompt, image, userText, temperature = 0.2) {
    const keys = [process.env.GROQ_API_KEY, process.env.GROQ_API_KEY_2, process.env.GROQ_API_KEY_3]
        .filter(k => k && k.length > 10 && !k.includes('your-'));
    if (!keys.length) throw Object.assign(new Error('AI 키가 설정되지 않았습니다.'), { status: 503 });
    let lastErr = '';
    for (const key of keys) {
        for (const model of VISION_MODELS) {
            const body = {
                model, temperature, max_completion_tokens: 1800, response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: [{ type: 'text', text: userText }, { type: 'image_url', image_url: { url: image } }] }
                ]
            };
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
                        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body)
                    });
                    if (r.status === 400 && attempt === 0 && body.response_format) { delete body.response_format; continue; }
                    if (!r.ok) { lastErr = `${model} ${r.status}`; break; }
                    const data = await r.json();
                    const text = (data.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
                } catch (e) { lastErr = `${model} ${e.message}`; break; }
            }
        }
    }
    throw Object.assign(new Error(lastErr || 'vision failed'), { status: 502 });
}
const okImage = (v) => typeof v === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v) && v.length < 6 * 1024 * 1024;
const cleanList = (v, n) => (Array.isArray(v) ? v : []).filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 160)).slice(0, n);

// 메이크업은 항목별 구조로 뽑는다 (색 이름·발색·커버력·마감·위치·경계) — GPT 비교 테스트에서 '분위기만 비슷' 문제의 원인
const MAKEUP_PARTS = [
    ['foundation', 'Foundation and powder', 'color, coverage (sheer / medium / medium-high / full), finish (matte / semi-matte / satin / dewy)'],
    ['eyebrows', 'Eyebrows', 'color (e.g. ash brown, warm brown), pigmentation, edge (soft / defined), fill style'],
    ['upper_eyeshadow', 'Upper eyelids', 'color by precise name, pigmentation, placement and how far it spreads, where it is deepest'],
    ['lower_eyeshadow', 'Lower lash line', 'color, pigmentation, width of the band, where it is deepest'],
    ['under_eye_highlight', 'Under-eye highlight', 'color, intensity (write "none" if there is none)'],
    ['eyeliner', 'Eyeliner', 'color, thickness, extension (none / short horizontal / winged), placement (lash roots, tightline)'],
    ['mascara', 'Mascara', 'color, volume, length enhancement, curl'],
    ['blush', 'Blush', 'color, pigmentation, placement'],
    ['lipstick', 'Lips', 'hue_family (blue-red / rose-red / pink / coral / orange-red / brick / berry / nude), color (precise name), saturation, opacity, finish (matte / velvet / satin / gloss), edge (sharp / softly diffused), gradient']
];
// 헤어·의상도 칸을 나눠서 묻는다: 문장 한 덩어리로 받으면 '양쪽 다 앞으로', '얇은 끈', '작은 펜던트'처럼 뭉뚱그림
const HAIR_PARTS = [
    ['color', 'Color', 'precise color (e.g. jet black, dark brown, ash brown)'],
    ['length', 'Length', 'chin / shoulder / collarbone / chest / below chest / waist'],
    ['part', 'Part', 'center / left / right / none, and how sharp'],
    ['bangs', 'Bangs', 'none / straight / curtain / side-swept / face-framing strands'],
    ['viewer_left_side', "Viewer's left side", "where the hair on the VIEWER'S LEFT falls: in front of the shoulder / behind the shoulder / tucked behind the ear, and how much of the cheek it covers"],
    ['viewer_right_side', "Viewer's right side", "the same for the VIEWER'S RIGHT side; say if it differs from the left"],
    ['texture', 'Texture', 'pin-straight / straight / wavy / curly, smooth or frizzy'],
    ['volume_shine', 'Volume and shine', 'root volume (flat / natural / lifted) and shine (matte / natural / glossy)']
];
const OUTFIT_PARTS = [
    ['garment', 'Garment', 'type (camisole, slip top, bra top, t-shirt, blouse, dress...) and color'],
    ['fabric', 'Main fabric', 'material look, color and finish of the MAIN body of the garment only (matte jersey / satin / knit / lace / sheer); say "all-over lace" only if lace really covers the whole garment'],
    ['sections', 'Sections, top to bottom', 'if parts of the garment differ in fabric or color, list each zone in order with its own material and color, separated by "; " (e.g. "bust cups: white lace; under-bust band: black with small bow; skirt: plain black jersey; hem: white lace trim"), or "none" if the garment is uniform'],
    ['length', 'Length', 'crop / waist / hip / mini (upper thigh) / above knee / knee / midi / maxi'],
    ['straps', 'Straps', 'none / spaghetti (very thin) / thin / medium (about a finger wide) / wide; single or double'],
    ['neckline', 'Neckline', 'scoop / cowl-draped / V / square / sweetheart / straight / halter / deep center-front slit or placket opening, and how low'],
    ['neckline_detail', 'Neckline detail', 'trim, lace, folds, gathers, grommets, buttons, ties or bow, AND where they run (along the neckline edge / down the center front / on the straps), or "none"'],
    ['fit', 'Fit', 'tight / fitted / relaxed / loose'],
    ['necklace', 'Necklace', 'chain thickness and color, length (choker / collarbone / mid-chest / long), pendant SHAPE (flower, heart, bar, drop, geometric...), pendant size, or "none"'],
    ['earrings', 'Earrings', 'type, material, size, or "none" if not visible'],
    ['other_accessories', 'Other accessories', 'bracelet, rings, bag, glasses, hair clips, or "none"']
];
// 구도는 '촬영 방식'만 가져온다. 참고 사진이 분할·콜라주여도 레이아웃은 가져오지 않음
const FRAMING_PARTS = [
    ['panel_count', 'Panel count', 'how many SEPARATE photos are placed side by side or in a grid inside this one image, divided by visible borders or gaps: an integer. A normal single photograph is 1, even with blur, curtains, mirrors or reflections'],
    ['layout', 'Layout', '"single photo" or "multiple photos" (split screen, collage, grid, several frames or panels in one image)'],
    ['chosen_panel', 'Chosen panel', 'if multiple photos: which ONE panel you used and why; else "n/a"'],
    ['shot_size', 'Shot size', 'extreme close-up / close-up / head-and-shoulders / chest-up / waist-up / knee-up / full body'],
    ['camera_height', 'Camera height', 'low / chest level / eye level / high / overhead'],
    ['camera_angle', 'Camera angle', 'frontal / three-quarter / profile / from behind, and any tilt'],
    ['distance_perspective', 'Distance and perspective', 'close wide-angle (selfie distortion) / normal / far telephoto (compressed)'],
    ['subject_position', 'Subject position', 'where the subject sits in the frame (centered, left third, head near the top...)'],
    ['head_size', 'Head size in frame', 'how much of the frame HEIGHT the head (chin to top of head) fills, as a rough fraction like "about 1/3" or "about 1/5"'],
    ['crop_edges', 'Crop edges', 'exactly where the frame cuts: space above the head (none / tight / a little / a lot), where the bottom edge cuts the body (e.g. "just below the bust", "at the waist"), and whether the shoulders touch the side edges'],
    ['body_turn', 'Body and head turn', 'shoulders square to camera or turned (which way, how much), head tilt (none / slight left / slight right as seen by the viewer)'],
    ['body_coverage', 'Body coverage', 'from where to where the body is visible, e.g. "head to mid-thigh"; must agree with shot_size'],
    ['panel_aspect', 'Panel aspect', 'if multiple photos: aspect ratio of the chosen panel, one of 1:1, 4:5, 3:4, 2:3, 9:16, 5:4, 4:3, 3:2, 16:9; else "n/a"']
];
const FRAMING_SHOW = ['shot_size', 'camera_height', 'camera_angle', 'distance_perspective', 'subject_position', 'head_size', 'crop_edges', 'body_turn', 'body_coverage'];
// 기타 칸에 적은 게 '포즈'면 물건 추가가 아니라 포즈 변경으로 처리
const POSE_RX = /(포즈|자세|서\s*있|서서|일어|앉|누워|눕|걷|걸어|뛰|달리|점프|기대|팔짱|손을|손으로|팔을|다리를|무릎|뒤돌|돌아|옆모습|전신|\bpose\b|\bstanding\b|\bsitting\b|\blying\b|\bwalking\b|\brunning\b|\bjumping\b|\bleaning\b|full[- ]body)/i;
const COLLAGE_RX = /(분할|콜라주|네컷|4컷|여러\s*장|그리드|collage|grid|split[- ]?screen|panels?)/i;
const POSE_KEEP_RX = /\b(pose|posture|tilt(ed)?|seated|sitting|standing|leaning|crossed|arms?|hands?|turned|facing)\b/i;
const BODY_RX = /\b(body|build|shoulders?|chest|waist|torso|slim|broad|physique|neck)\b/i;
const FRAME_RX = /\b(framing|framed|crop(ped)?|close-?up|camera|angle|centered|composition|head-and-shoulders|selfie|tilt(ed|ing)?|turned)\b/i;   // 머리 기울기·몸 돌림도 구도에서 가져옴
const cleanVal = (v, max = 120) => String(v).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
function partLines(m, PARTS) {
    if (typeof m === 'string') return m.trim() ? [m.trim().slice(0, 1100)] : [];
    if (!m || typeof m !== 'object') return [];
    const out = [];
    for (const [key, label] of PARTS) {
        const v = m[key];
        if (!v) continue;
        if (key === 'bangs' && typeof v === 'string' && /^none\.?$/i.test(v.trim())) { out.push('- Bangs: none (forehead fully exposed, no fringe).'); continue; }   // '앞머리 없음'은 지워야 할 정보
        if (typeof v === 'string') { if (v.trim() && !/^none\.?$/i.test(v.trim())) out.push(`- ${label}: ${cleanVal(v, key === 'sections' ? 260 : 120)}`); continue; }
        if (typeof v !== 'object') continue;
        const parts = Object.entries(v).filter(([k, x]) => /^[a-z_]{2,30}$/.test(k) && (typeof x === 'string' || typeof x === 'number') && String(x).trim() && !/^(none|n\/a|-)\.?$/i.test(String(x).trim()))
            .slice(0, 8).map(([k, x]) => `${k.replace(/_/g, ' ')} ${cleanVal(x)}`);
        if (parts.length) out.push(`- ${label}: ${parts.join('; ')}.`);
    }
    return out;
}
const makeupLines = (m) => partLines(m, MAKEUP_PARTS);
// 이미지 AI는 '광택/매트' 같은 단어를 자주 무시한다. 립 질감을 눈에 보이는 모습으로 풀어서 한 줄 더 적어 줌
function lipCue(m, state) {
    const lips = m && typeof m === 'object' ? m.lipstick : null;
    const txt = typeof lips === 'string' ? lips : lips && typeof lips === 'object' ? Object.values(lips).join(' ') : '';
    if (!txt) return [];
    // 질감은 finish 칸을 먼저 본다 (opacity의 'semi-matte' 같은 말에 끌려가지 않게)
    const fin = lips && typeof lips === 'object' && typeof lips.finish === 'string' && lips.finish.trim() ? lips.finish : txt;
    const finish = /gloss|glassy|wet|shiny|shine/i.test(fin) ? 'clearly glossy and wet-looking: bright specular highlights on the center of the lower lip and a small reflection on the upper lip, never matte'
        : /velvet|blur/i.test(fin) ? 'soft velvet blur: no shine, softly diffused edges'
        : /matte/i.test(fin) ? 'flat matte: no shine or reflections'
        : /satin/i.test(fin) ? 'satin: a soft sheen with gentle highlights, neither flat matte nor wet gloss' : '';
    const grad = /gradient\s*(yes|:?\s*(deeper|darker|inner|center))|ombre|gradation|deeper in the center/i.test(txt) ? 'deepest color on the inner lip, fading outward toward the edges' : '';
    const out = [finish && `Lip finish must read as ${finish}.`, grad && `Lip color placement: ${grad}.`,
        (state === 'light' || state === 'full') ? 'Fully replace the source lipstick color and finish with this one; no trace of the original lip color.' : ''].filter(Boolean);
    return out;
}

app.post('/api/reference-edit-prompt', ensureAuthenticated, textAiLimiter, generationQuota, async (req, res) => {
    try {
        const { base, reference, elements } = req.body || {};
        if (!okImage(base) || !okImage(reference)) return res.status(400).json({ error: '기준 사진과 참고 사진(JPG·PNG·WEBP)이 모두 필요합니다.' });
        // 기타: 쉼표로 여러 개 적을 수 있음 (예: 서 있는 포즈, 창가의 화분). 따옴표·제어문자 제거, 100자까지
        const customRaw = typeof req.body.custom === 'string' ? req.body.custom.replace(/[\u0000-\u001f"`\\{}<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) : '';
        const wantsCustom = Array.isArray(elements) && elements.includes('custom') && !!customRaw;
        // 항목마다 따로 분류: 포즈 / 레이아웃(분할 요청) / 가져올 물건
        const items = wantsCustom ? customRaw.split(/\s*(?:[,，、;/]|\s그리고\s|\sand\s)\s*/).map(x => x.trim()).filter(Boolean).slice(0, 6) : [];
        const poseItems = items.filter(x => POSE_RX.test(x));
        const layoutItems = items.filter(x => !POSE_RX.test(x) && COLLAGE_RX.test(x));
        const custom = items.filter(x => !POSE_RX.test(x) && !COLLAGE_RX.test(x)).join(', ');   // 가져올 물건만
        const poseRequest = poseItems.join(', ');           // 우선순위 1: 사용자가 직접 적은 포즈
        const collageRequest = layoutItems.join(', ');      // 분할 사진은 명시적으로 요청했을 때만
        const picked = (Array.isArray(elements) ? elements : []).filter(e => REF_ELEMENTS[e] || (e === 'custom' && custom));
        if (!picked.length && !poseRequest) return res.status(400).json({ error: wantsCustom ? '레이아웃 말고 가져올 요소를 하나 이상 골라 주세요.' : '가져올 요소를 하나 이상 골라 주세요.' });
        // 구도·체형: 기본은 기준 사진 그대로
        const framing = req.body.framing === 'reference' ? 'reference' : 'source';
        const body = req.body.body === 'reference' ? 'reference' : 'source';
        const refAspect = typeof req.body.refAspect === 'string' && /^\d{1,2}:\d{1,2}$/.test(req.body.refAspect) ? req.body.refAspect : '';
        const baseAspect = typeof req.body.baseAspect === 'string' && /^\d{1,2}:\d{1,2}$/.test(req.body.baseAspect) ? req.body.baseAspect : '';
        const aspectChoice = req.body.aspect === 'reference' ? 'reference' : 'source';   // 비율 버튼: 기본은 기준 사진 비율

        // ① 참고 사진: 고른 요소의 레시피만 (얼굴 생김새는 절대 쓰지 않음)
        // 한 번에 너무 많이 물으면 모델이 일부만 답함(메이크업만 오고 헤어·의상 누락) → 메이크업 따로, 나머지 따로, 빠진 건 한 번 더
        const refSystemFor = (sel, wantFraming, wantBody, wantPose) => { const keys = sel.filter(e => e !== 'makeup'); return [
            'You extract transferable style recipes from a reference photo. You must NOT describe the identity of any person:',
            picked.includes('features')
                ? 'no name, identity, age, ethnicity, skin, face outline. Eye, eyelid, eyebrow, nose and lip SHAPES may be described ONLY inside the "features" recipe; every other recipe must not mention them.'
                : 'no face shape, eye shape, eyelids, nose, lips anatomy, skin features, age or ethnicity. Only what can be applied to someone else.',
            'Separate makeup effects from natural features, and garment shape from the wearer body.',
            'Return ONLY JSON with ALL of these keys (never skip one): ' + [...keys.map(e => ['hair', 'outfit'].includes(e) ? `"${e}": object (below)` : `"${e}": string`), ...(sel.includes('makeup') ? ['"makeup": object (below)'] : []),
                ...(wantFraming ? ['"framing": object (below)'] : []), ...(wantBody ? ['"body": string'] : []), ...(wantPose ? ['"pose": string'] : [])].join(', '),
            ...(() => {
                const other = { background: 'the background or setting (its color, darkness or objects)', hair: 'the hairstyle', outfit: 'the clothing', makeup: 'the makeup', lighting: 'the light direction', color: 'the overall color grading' };
                const off = Object.keys(other).filter(k => !picked.includes(k)).map(k => other[k]);
                return off.length ? [`Each recipe describes ONLY its own element. Never mention ${off.join(', ')} - those stay as in the other photo.`] : [];
            })(),
            'Describe only details you can directly see. No vague aesthetic words (elegant, stylish, chic). Do not invent details that are hidden or cropped; if a detail is unclear, add "(uncertain)".',
            'Left and right ALWAYS mean the VIEWER\'s left and right in the image.',
            ...keys.filter(e => e !== 'custom' && e !== 'hair' && e !== 'outfit').map(e => `- ${e}: describe ${REF_ELEMENTS[e].recipe} 2-5 precise English sentences with exact colors, shapes, positions and proportions.`),
            ...(keys.includes('hair') ? ['- hair: an object with these keys, each a short precise string: ' + HAIR_PARTS.map(([k, , f]) => `"${k}" (${f})`).join('; ') + '. Look at each side separately; do not assume symmetry.'] : []),
            ...(keys.includes('outfit') ? ['- outfit: an object with these keys, each a short precise string: ' + OUTFIT_PARTS.map(([k, , f]) => `"${k}" (${f})`).join('; ') + '. Pick the closest option for each; describe the garment, never the wearer body.'] : []),
            ...(sel.includes('makeup') ? [
                '- makeup: an object with these keys, each an object of short string fields (use "none" when absent): ' +
                MAKEUP_PARTS.map(([k, , f]) => `"${k}" {${f}}`).join('; ') + '. Describe products, colors and placement only, never eye shape, eyelid type or lip anatomy.'
            ] : []),
            ...(wantFraming ? [
                '- framing: an object with these keys, each a short precise string: ' + FRAMING_PARTS.map(([k, , f]) => `"${k}" (${f})`).join('; ') + '.',
                '  Framing means ONLY how the camera captured the subject. Ignore split screens, collages, grids, borders, gutters, stickers and text: they are layout, not framing.',
                `  If the image contains several photos or poses, choose exactly ONE panel${poseRequest ? ` that best matches this requested pose: "${poseRequest}"` : ' that shows the subject most completely'} and describe only that panel. Never merge or list several framings.`
            ] : []),
            ...(wantBody ? ['- body: overall build and silhouette only (shoulder width relative to the head, waist, overall slim / average / broad build). 1-2 sentences. Never describe chest or breasts, and never describe pose, posture, lean, arms or hands.'] : []),
            ...(wantPose ? [
                `- pose: the user requests this POSE for the subject (written by the user, may be Korean): "${poseRequest}".`,
                '  Write it as a precise English pose instruction for ONE person: body orientation, stance and weight, arms and hands, legs, head direction. Follow ONLY what the user wrote; for body parts the user did not mention use a neutral, natural default (arms relaxed at the sides, head facing the camera). Do not copy extra gestures from the reference photo. Never describe the reference person face or identity, and never add a second person.'
            ] : []),
            ...(sel.includes('custom') ? [
                `- custom: the user wants to take this from the reference photo (written by the user, may be Korean): "${custom}".`,
                '  Find that thing in the reference photo and describe it in English so it can be added to another photo: what it is, size relative to the frame, colors, materials/fur/markings, shape, pose or angle. If the user also wrote where to put it (e.g. "왼쪽에" = on the left), end with "Place it: <position in English>".',
                '  If it is a person, describe only clothing, pose and general look (no face or identity).',
                '  If that thing is NOT visible in the reference photo, return an empty string for custom.'
            ] : [])
        ].join('\n'); };
        // ② 기준 사진: 지킬 특징만 (바꿀 요소는 목록에서 뺌) + 지금 화장 상태
        const keepAreas = ['face', 'hair', 'outfit', 'pose', 'background', 'lighting'].filter(a => !picked.includes(a) && !(a === 'pose' && poseRequest));
        const replaced = ['hair', 'outfit', 'makeup', 'background', 'lighting'].filter(e => picked.includes(e));
        const baseSystem = [
            'You list the features of the main subject and photo that must be preserved exactly in an image edit.',
            'First decide what the main subject is: "person", "animal", "object" or "scene" (no clear subject).',
            'Never identify or name a person. Be precise and visual. Describe what is actually there; never assume typical features.',
            `Return ONLY JSON: {"subject": "person|animal|object|scene", "makeup_state": "bare|light|full|none", "build": "...", "keep": [8-14 short English phrases]} covering these areas where they exist: ${keepAreas.join(', ')}.`,
            'makeup_state (person only, else "none"): "bare" if the face shows no visible makeup, "light" for subtle makeup, "full" for clearly visible makeup.',
            'build (person only, else "none"): a neutral, non-sexual proportion note for keeping the body unchanged, measured against the head like a tailor would, only from what is visible: overall build (slim / average / curvy / broad); shoulder width as a multiple of the face width (e.g. "shoulders about 2.6x face width"); chest width at the bust as a fraction of shoulder width (e.g. "bust about 0.85x shoulder width"); how far the bust projects past the rib-cage outline when seen from the front (flat / slight / moderate / pronounced). Write "not visible" for anything outside the frame.',
            ...(replaced.length ? [`Do NOT mention these at all, they will be replaced: ${replaced.map(e => ({ hair: 'hair or bangs', outfit: 'clothing, shoulders, neckline or accessories', makeup: 'makeup', background: 'background', lighting: 'lighting' })[e]).join('; ')}.`] : []),
            picked.includes('features')
                ? 'If subject is person, for the face include ONLY: face shape and jawline, forehead and hairline, skin tone and texture, distinctive marks (moles, freckles). Do NOT list eyes, eyelids, eyebrows, nose or lips - those will be replaced.'
                : 'If subject is person, always include for the face: eyelid type (exactly one of: "monolid (no visible crease)", "inner double eyelid (crease hidden at the inner corner)", "double eyelid (visible crease across the lid)"; look closely at both eyes), eye shape and size, eyebrow shape, nose shape, lip shape and fullness, face shape and jawline, skin tone and texture, distinctive marks (e.g. "monolid eyes with no double eyelid crease", "oval face with soft jawline").',
            'If subject is animal: species/breed look, fur color and markings, eye color, ear and face shape, body pose.',
            'If subject is object: shape, proportions, materials, colors, labels/logos as printed, position and angle.',
            'If scene: layout, main structures, perspective and camera position.',
            picked.includes('makeup') ? 'For a person describe the face structure only, not the current makeup.' : ''
        ].join('\n');

        const others = picked.filter(e => e !== 'makeup');
        const wantF = framing === 'reference', wantB = body === 'reference';
        const wantP = !!poseRequest;
        const ask = (sel, f, b, p) => groqVisionJSON(refSystemFor(sel, f, b, p), reference, 'Extract only the requested recipes as JSON.', (f || p) ? 0 : 0.2);
        const [mkJ, otJ, baseJ] = await Promise.all([
            picked.includes('makeup') ? ask(['makeup'], false, false).catch(() => ({})) : {},
            (others.length || wantF || wantB || wantP) ? ask(others, wantF, wantB, wantP).catch(() => ({})) : {},
            groqVisionJSON(baseSystem, base, 'List what must be preserved as JSON.', 0)
        ]);
        // 객체로 답해도 글로 펴서 받음 ({"color": "...", "length": "..."} → "color ...; length ...")
        const flat = (v) => typeof v === 'string' ? v.trim()
            : v && typeof v === 'object' ? Object.entries(v).filter(([, x]) => typeof x === 'string' || typeof x === 'number').map(([k, x]) => `${k.replace(/_/g, ' ')}: ${cleanVal(x)}`).join('; ') : '';
        const refJ = { ...otJ, makeup: mkJ.makeup };
        let framingRaw = otJ.framing && typeof otJ.framing === 'object' ? { ...otJ.framing } : null;   // layout·panel_aspect 판단용 원본
        const structured = { hair: HAIR_PARTS, outfit: OUTFIT_PARTS, framing: FRAMING_PARTS.filter(([k]) => FRAMING_SHOW.includes(k)) };
        const toText = (k, v) => structured[k] ? partLines(v, structured[k]).join('\n') : flat(v);
        for (const k of [...others, 'framing', 'body', 'pose']) refJ[k] = toText(k, refJ[k]);
        const missing = [...others.filter(e => !refJ[e]), ...(wantF && !refJ.framing ? ['framing'] : []), ...(wantB && !refJ.body ? ['body'] : []), ...(wantP && !refJ.pose ? ['pose'] : [])];
        if (missing.length) {   // 빠진 것만 한 번 더
            const again = await ask(missing.filter(e => !['framing', 'body', 'pose'].includes(e)), missing.includes('framing'), missing.includes('body'), missing.includes('pose')).catch(() => ({}));
            for (const k of missing) if (toText(k, again[k])) refJ[k] = toText(k, again[k]);
            if (missing.includes('framing') && again.framing && typeof again.framing === 'object') framingRaw = { ...(framingRaw || {}), ...again.framing };
        }
        if (picked.includes('makeup') && !makeupLines(refJ.makeup).length) {
            const again = await ask(['makeup'], false, false).catch(() => ({}));
            refJ.makeup = again.makeup;
        }
        // 바꾸기로 한 요소가 '지킬 목록'에 섞이면 서로 부딪힘 → 서버에서 한 번 더 거름
        const CLASH = {
            hair: /\b(hair|bangs?|fringe|parting|ponytail|braid|bun)\b/i,
            outfit: /\b(shirt|top|dress|cloth(es|ing)?|outfit|garment|shoulders?|neckline|straps?|jacket|sleeves?|collar|necklace|earrings?|bracelet|jewel(le)?ry|accessor(y|ies)|bare)\b/i,
            makeup: /\b(makeup|make-up|lipstick|lip color|eyeliner|mascara|eyeshadow|blush|foundation)\b/i,
            background: /\b(background|backdrop|wall|door|room|indoor|outdoor|setting)\b/i,
            lighting: /\b(lighting|lit|shadows?|sunlight|daylight|backlight|rim light|key light|light source)\b/i,   // 'light skin'은 남김
            features: /\b(eyes?|eyelids?|eyebrows?|brows?|nose|lips?|mouth|crease)\b/i
        };
        const keep = cleanList(baseJ.keep, 16)
            .filter(k => !picked.some(e => CLASH[e] && CLASH[e].test(k)))
            .filter(k => !(body === 'reference' && BODY_RX.test(k)) && !(framing === 'reference' && FRAME_RX.test(k)) && !(poseRequest && POSE_KEEP_RX.test(k)));
        const subject = ['person', 'animal', 'object', 'scene'].includes(baseJ.subject) ? baseJ.subject : 'person';
        const makeupState = ['bare', 'light', 'full'].includes(baseJ.makeup_state) ? baseJ.makeup_state : 'unknown';
        const baseBuild = subject === 'person' && typeof baseJ.build === 'string' && !/^none\.?$/i.test(baseJ.build.trim()) ? cleanVal(baseJ.build, 260) : '';   // 프레임 밖 몸을 새로 그릴 때 기준 체형을 붙잡아 둘 기준
        // 기준 사진에 맞지 않는 요소는 뺌 (자전거 사진에 메이크업 등)
        const FITS = { makeup: ['person'], hair: ['person'], features: ['person'], outfit: ['person', 'animal'] };
        const skipped = picked.filter(e => FITS[e] && !FITS[e].includes(subject));
        const usable = picked.filter(e => !skipped.includes(e));
        const SUBJ_KO = { person: '사람', animal: '동물', object: '물건', scene: '풍경' };
        if (!usable.length && !poseRequest) {
            return res.status(422).json({ error: `기준 사진이 ${SUBJ_KO[subject]} 사진이라 고른 요소를 적용할 수 없어요. 배경·조명·색감·기타는 쓸 수 있어요.`, subject, skipped });
        }
        const recipes = {};
        for (const e of usable) {
            if (e === 'makeup') { const ml = makeupLines(refJ.makeup); if (ml.length) recipes.makeup = ml; continue; }
            if (typeof refJ[e] === 'string' && refJ[e].trim()) recipes[e] = refJ[e].trim().slice(0, 1100);
        }
        if (usable.includes('custom') && !recipes.custom && Object.keys(recipes).length === 0 && !poseRequest) {
            const c = custom.slice(-1).charCodeAt(0) - 0xac00;
            const eul = c >= 0 && c <= 11171 ? (c % 28 ? '을' : '를') : '을(를)';
            return res.status(422).json({ error: `참고 사진에서 '${custom}'${eul} 찾지 못했어요.` });
        }
        const missedCustom = usable.includes('custom') && !recipes.custom;
        // 포즈: 참고 사진에서 못 읽었으면 사용자가 적은 말 그대로라도 넣음
        if (poseRequest) recipes.pose = (refJ.pose || `The subject is ${poseRequest} (requested by the user).`).slice(0, 700);
        if (!Object.keys(recipes).length) throw Object.assign(new Error('참고 사진에서 고른 요소를 읽지 못했습니다.'), { status: 502 });
        const framingText = framing === 'reference' && typeof refJ.framing === 'string' ? refJ.framing.trim().slice(0, 900) : '';
        // 참고 사진이 여러 장 묶음이면 전체 비율(콜라주 비율)이 아니라 고른 한 칸의 비율을 씀
        const layoutTxt = String(framingRaw?.layout || '').trim();
        // '단일 사진(분할·패널 없음)'처럼 부정형으로 단어만 나와도 분할로 오인하지 않게: 'single'이 있으면 단일
        const panelCount = parseInt(String(framingRaw?.panel_count ?? ''), 10);
        // 모델이 분할이라고 우겨도 칸 수가 2 이상이라고 '숫자로' 답해야 분할로 인정
        const clientSingle = req.body.refLayout === 'single';   // 브라우저가 픽셀로 칸 사이 경계선을 못 찾았으면 한 장짜리
        const multiPanel = !clientSingle && panelCount >= 2 && !!layoutTxt && !/\b(single|one photo|not? (a )?(split|collage|grid|multiple))\b/i.test(layoutTxt) && /multiple|several|collage|grid|split|panels/i.test(layoutTxt);
        const panelAspect = framingRaw && /^\d{1,2}:\d{1,2}$/.test(String(framingRaw.panel_aspect || '').trim()) ? String(framingRaw.panel_aspect).trim() : '';
        const outAspect = aspectChoice === 'source' ? baseAspect : (multiPanel ? (panelAspect || refAspect) : (refAspect || panelAspect));
        // 비율 버튼이 '기준 사진 그대로'면 그 비율을 꼭 지킴(포즈 때문에 늘리지 않음)
        const aspectLine = !outAspect ? [] : aspectChoice === 'source' ? [`Output aspect ratio ${outAspect}, the same as the source photo. Fit the framing inside this ratio.`]
            : poseRequest ? [`Output aspect ratio ${outAspect}, or a taller portrait ratio if needed to fit the requested pose without cropping it awkwardly.`] : [`Output aspect ratio ${outAspect}.`];
        const bodyText = body === 'reference' && typeof refJ.body === 'string'
            // 체형에 포즈(팔·손·기울기)가 섞여 오면 그 문장은 버림: 포즈는 기타 칸에 적은 것만 따름
            ? refJ.body.split(/(?<=[.!?])\s+/).filter(x => !/\b(arms?|hands?|fingers?|chin|lean(s|ing)?|raised|posture|pose[sd]?|tilt(ed|s)?|gestur\w*)\b/i.test(x)).join(' ').trim().slice(0, 400) : '';

        // ③ 결정적으로 조립 (모델이 두 사진을 같이 보지 않음)
        const areas = subject === 'person' ? ['hair', 'outfit', 'background', 'lighting'] : subject === 'animal' ? ['outfit', 'background', 'lighting'] : ['background', 'lighting'];
        const notChanged = areas.filter(a => !picked.includes(a))
            .map(a => ({ hair: 'hairstyle, hair length and hair color', outfit: 'clothing and accessories', background: 'background and setting', lighting: 'lighting direction and color' })[a]);
        const person = subject === 'person';
        const featuresSwap = person && !!recipes.features;
        // 하네스 고정 문구: 인물과 상관없이 늘 같은 규칙
        const authority = ['facial anatomy', 'identity', ...(body === 'source' ? ['body proportions'] : []), 'expression', ...(poseRequest ? [] : ['pose']), ...(framing === 'source' && !poseRequest ? ['framing'] : []),
            ...(picked.includes('background') ? [] : ['background']), ...(picked.includes('lighting') ? [] : ['lighting'])];
        const head = person ? [
            'Edit the source photograph directly. Use it as the ONLY image source.',
            `The source photograph is the sole authority for the subject's ${authority.join(', ')}.`,
            'Apply only the requested appearance and styling modifications.',
            featuresSwap
                ? 'Preserve the subject\'s face outline, jaw, skin and identifiable characteristics; only the eyes, eyelids, eyebrows, nose and lips change as described under FEATURES.'
                : 'Preserve the subject\'s original facial geometry, proportions, anatomical features, natural asymmetry and identifiable characteristics.',
            'Adapt all styling to the subject\'s existing anatomy rather than modifying the anatomy to fit the styling.',
            'Do not transfer facial features, body proportions, perceived attractiveness or anatomical characteristics from any style reference' + (featuresSwap ? ' beyond the listed features' : '') + (bodyText ? ' beyond the listed body silhouette' : '') + '.',
            'Do not reconstruct, idealize, beautify, feminize or masculinize the underlying facial anatomy.',
            (framing === 'reference' ? 'Preserve the original photographic character; the re-framing below is requested.' : 'Preserve all unrequested image regions and the original photographic character.')
        ] : [({ animal: 'Edit the provided photo of this animal. This is the ONLY image to use. Keep the same animal, same markings, same pose.',
                object: 'Edit the provided photo of this object. This is the ONLY image to use. Keep the same object, same shape and details, same position.',
                scene: 'Edit the provided photo. This is the ONLY image to use. Keep the same scene layout and perspective.' })[subject]];
        const LABEL = { hair: 'HAIR', outfit: 'OUTFIT', features: 'FEATURES', background: 'BACKGROUND', lighting: 'LIGHTING', color: 'COLOR GRADING' };
        const change = [];
        for (const e of ['hair', 'features', 'outfit', 'background', 'lighting', 'color']) if (recipes[e]) change.push('', `${LABEL[e]}:`, recipes[e]);
        if (recipes.makeup) {
            change.push('', 'MAKEUP:',
                makeupState === 'bare' ? 'The source face appears makeup-free. Apply the makeup below from scratch as a complete, clearly visible cosmetic layer with the stated pigmentation and coverage, not a sheer tint.'
                : makeupState === 'unknown' ? 'Apply the makeup below as a clearly visible cosmetic layer, replacing any existing makeup.'
                : 'The source face already wears makeup. Remove it and replace it with the makeup below.',
                ...recipes.makeup,
                ...lipCue(refJ.makeup, makeupState),
                'Reproduce colors, coverage, pigment opacity, placement, blending and finish. Allow realistic changes achievable with real makeup (even complexion, covered blemishes and redness) while keeping skin texture, pores and moles visible. Do not confuse anatomical preservation with keeping the bare-faced look.',
                'Place eyeshadow, eyeliner and lipstick on the source\'s own eyelids, eye shape and lip outline: no new creases, no eye enlargement, no overlining.');
        }
        if (recipes.pose) change.push('', 'POSE (user request, highest priority):', `${recipes.pose.replace(/[.\s]*$/, '.')} This replaces the source pose. Keep the same single person, face and identity.`);
        if (recipes.custom) change.push('', 'ADD:', `${recipes.custom.replace(/[.\s]*$/, '.')} Blend it naturally with the photo's perspective, scale and lighting.`);
        const prompt = [
            ...head,
            '',
            'PRESERVE FROM THE SOURCE:',
            ...keep.map(k => `- ${k}`),
            ...(notChanged.length ? [`- ${notChanged.join('; ')}`] : []),
            '',
            'CHANGE ONLY:',
            ...change.slice(1),
            '',
            'FRAMING:',
            ...(framing === 'reference'
                ? [`Use the reference photo's camera framing${multiPanel ? ' (one panel of it; ignore its multi-photo layout)' : ''}:`, ...(framingText ? framingText.split('\n') : []),
                    ...aspectLine,
                    ...(poseRequest ? ['Adjust this framing so the requested pose fits naturally inside the frame; the pose wins over the reference framing.'] : []),
                    'This is a requested re-framing, not a light touch-up: do NOT keep the source crop. If the source shows less of the body than the coverage above (for example only the upper chest when the frame must reach below the bust), zoom out and extend the image downward and sideways until the bottom edge and body coverage match exactly, and scale the head down to the head size above. If the source shows more, crop in.',
                    'Draw the newly revealed body as a natural continuation of the source person\'s own build, skin tone and the requested outfit.',
                    'Keep the subject\'s own face and head proportions.']
                : poseRequest
                ? ['Keep the source camera angle, height, perspective and lighting. Widen or shift the crop only as much as needed to show the requested pose naturally.', ...aspectLine]
                : aspectChoice === 'reference' && outAspect
                ? ['Keep the source camera distance, angle, head position and head scale.', `Change only the output aspect ratio to ${outAspect}: extend the canvas with matching background (and continue the body or outfit naturally where needed); never stretch, squash or crop into the face.`]
                : ['Keep the source image dimensions, aspect ratio, crop, camera distance, angle, head position and head scale. Do not zoom, crop or extend the canvas.']),
            '',
            'OUTPUT:',
            collageRequest
                ? `Follow the user's layout request: "${collageRequest}".`
                : 'One single continuous photograph: one scene, one moment, one camera viewpoint, the subject appearing once. No split screen, collage, grid, panels, borders, frames within the image or multiple copies of the subject.',
            ...(person ? ['', 'BODY:',
                body === 'reference'
                    ? `Adjust the body silhouette to: ${bodyText || 'the reference build.'} Keep the source face, head size, skin tone and identity.`
                    : 'Keep the source body proportions, shoulder width, neck, bust size and build. Fit clothing to the existing body without changing its shape: a low or open neckline shows the source body as it is and never enlarges, lifts or reshapes the bust, waist or hips. Where the frame shows more of the body than the source photo does, continue the source build naturally instead of copying the reference body.' + (baseBuild ? ` Source build to keep: ${baseBuild}. Keep these ratios when the frame is widened or the outfit changes; do not make any part of the body larger or curvier than this, even under a low neckline.` : '')] : []),
            '',
            person
                ? 'PRIORITY: ' + ['the source person\'s facial identity and anatomy', ...(poseRequest ? ['the user\'s requested pose', 'the reference camera framing, adapted to that pose', 'a single continuous photograph'] : []), poseRequest ? 'expression and lighting as set above' : 'expression, pose, framing and lighting as set above',
                    ...(recipes.makeup ? ['accurate cosmetic colors, placement and finish'] : []), ...(recipes.hair ? ['hairstyle'] : []), ...(recipes.outfit ? ['clothing and accessories'] : [])]
                    .map((t, i) => `${i + 1}) ${t}`).join(', ') + '. If any styling conflicts with anatomical preservation, preserve the anatomy and adapt the styling.'
                : 'Change only what is listed above; do not reshape or replace the main subject and add nothing that is not listed.',
            person ? 'Photorealistic, natural skin microtexture, no beauty filter, no text or watermark.' : 'Photorealistic, no text or watermark.'
        ].join('\n');
        console.log(`[REF_EDIT] ok subject=${subject} makeup=${makeupState} elements=${Object.keys(recipes).join(',')} keep=${keep.length} framing=${framing}${multiPanel ? '(multi)' : ''} panels=${framingRaw ? `${String(framingRaw.panel_count ?? '-')}/${String(framingRaw.layout ?? '-').slice(0, 40)}` : '-'} aspect=${aspectChoice}:${outAspect || '-'} client=${req.body.refLayout || '-'} body=${body} pose=${poseRequest ? 'yes' : 'no'}`);
        const unread = usable.filter(e => e !== 'custom' && !recipes[e]);   // pose는 사용자 문장으로 항상 채워짐
        res.json({ prompt, keep, subject, makeupState, elements: Object.keys(recipes), skipped, unread, custom: recipes.custom ? custom : '', missedCustom: missedCustom ? custom : '' });
    } catch (err) {
        console.error('[REF_EDIT_FAIL]', err.message);
        res.status(err.status && err.status < 600 ? (err.status === 503 ? 503 : 502) : 500)
            .json({ error: err.status === 503 ? err.message : (err.message.startsWith('참고 사진') ? err.message : '사진 분석에 실패했습니다. 잠시 후 다시 시도해 주세요.') });
    }
});

// 🔒 Autopilot 기준 사진: 제품·캐릭터를 한 문장으로 고정해서 모든 장면에 같은 모습으로 나오게
app.post('/api/subject-lock', ensureAuthenticated, textAiLimiter, generationQuota, async (req, res) => {
    try {
        const { image } = req.body || {};
        if (!okImage(image)) return res.status(400).json({ error: 'JPG·PNG·WEBP 사진이 필요합니다.' });
        const system = [
            'You describe the main subject of a photo so an image model can redraw the SAME subject in new scenes.',
            'Decide the kind: "product" (an item for sale, food or drink, package), "person", "animal" or "object".',
            'description: ONE English sentence, max 280 characters, only stable visual identity: shape, proportions, colors, materials, textures, distinctive parts, text/labels exactly as printed.',
            'For a person: hairstyle and hair color, clothing and accessories, build. Never name or identify anyone, never guess ethnicity or exact age.',
            'Do not describe the background, lighting, pose or camera.',
            'summary_ko: the same description in natural Korean, max 60 characters.',
            'Return ONLY JSON: {"kind": string, "description": string, "summary_ko": string}'
        ].join('\n');
        const j = await groqVisionJSON(system, image, 'Describe the main subject as JSON.');
        const kind = ['product', 'person', 'animal', 'object'].includes(j.kind) ? j.kind : 'object';
        const description = typeof j.description === 'string' ? j.description.replace(/\s+/g, ' ').trim().slice(0, 320) : '';
        const summary = typeof j.summary_ko === 'string' ? j.summary_ko.trim().slice(0, 80) : '';
        if (!description) throw Object.assign(new Error('empty'), { status: 502 });
        console.log(`[SUBJECT_LOCK] ok kind=${kind}`);
        res.json({ kind, description, summary });
    } catch (err) {
        console.error('[SUBJECT_LOCK_FAIL]', err.message);
        res.status(err.status === 503 ? 503 : 502).json({ error: err.status === 503 ? err.message : '사진을 읽지 못했습니다. 잠시 후 다시 시도해 주세요.' });
    }
});

app.post('/api/image-to-prompt', ensureAuthenticated, textAiLimiter, generationQuota, async (req, res) => {
    try {
        const { image, mode, schema } = req.body || {};
        const m = typeof image === 'string' && /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(image);
        if (!m) return res.status(400).json({ error: 'JPG·PNG·WEBP 이미지가 필요합니다.' });
        if (m[2].length > 6 * 1024 * 1024) return res.status(413).json({ error: '이미지가 너무 큽니다.' });
        const outMode = mode === 'spec' ? 'spec' : 'zimage';

        // 02 파라미터 후보: 브라우저가 보낸 {selectId: [value...]} 중 안전한 것만
        const fields = {};
        if (schema && typeof schema === 'object') {
            for (const [id, values] of Object.entries(schema).slice(0, 40)) {
                if (!/^param-[a-z0-9-]{1,40}$/.test(id) || !Array.isArray(values)) continue;
                const vals = values.filter(v => typeof v === 'string' && /^[\w-]{1,40}$/.test(v)).slice(0, 120);
                if (vals.length) fields[id] = vals;
            }
        }

        const ocr = ocrLines(req.body.ocr);   // 폰·브라우저 OCR이 읽은 글자 (없으면 [])
        const formatRule = outMode === 'spec'
            ? 'prompt: four short paragraphs with bold headers exactly "**Identity & Style**", "**Physical Attributes**", "**Pose & Context**", "**Technical Architecture**", then a line "# Negative Prompts" with 3-6 "- " items.'
            : 'prompt: ONE English paragraph (70-140 words) usable directly as a text-to-image prompt: subject, appearance, clothing, pose, setting, composition and camera angle, lighting, color and mood. Concrete visual facts only.';
        const systemPrompt = [
            'You are a reverse prompt engineer. Look at the image and describe it so an image model can recreate a very similar picture.',
            'Rules: describe only what is visible. Never identify or name real people, brands are fine only if clearly printed. Do not guess identity, nationality or exact age; use broad terms like "young adult".',
            layoutHint(req.body.layout),
            'Return ONLY a JSON object with keys:',
            formatRule,
            TEXT_RULE,
            ocrHint(ocr),
            'intent_ko: a short Korean one-line summary of the image (max 40 chars), like "창가에 앉은 30대 남성, 오후 햇살".',
            EXTRA_RULE,
            `params: object choosing, for each field, ONE value from its allowed list (omit a field if none fits). Fields: ${JSON.stringify(fieldGuide(fields, promptCatalog))}`,
            PARAM_RULES,
            `lighting: {preset: one of ${JSON.stringify(LIGHT_PRESET_IDS)}, azimuth: 0-359 (0=light from camera side/front, 90=frame right, 180=behind subject, 270=frame left), elevation: -90..90, intensity: 0-100, colorTemperatureK: 2000-10000 or "auto"}`,
            'optics: {cameraType: one of ["smartphone","ccd-compact","dslr","mirrorless","cinema","film-35mm","medium-format"], focal: one of ["14","24","28","35","50","85","105","135","200"] (full-frame equivalent), aperture: one of ["1.2","1.4","1.8","2","2.8","4","5.6","8","11","16"]}',
        ].join('\n');

        const keys = [process.env.GROQ_API_KEY, process.env.GROQ_API_KEY_2, process.env.GROQ_API_KEY_3]
            .filter(k => k && k.length > 10 && !k.includes('your-'));
        if (!keys.length) return res.status(503).json({ error: 'AI 키가 설정되지 않았습니다.' });

        let parsed = null, lastErr = '';
        outer: for (const key of keys) {
            for (const model of VISION_MODELS) {
                const body = {
                    model,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: [
                            { type: 'text', text: 'Analyze this image and return the JSON.' },
                            { type: 'image_url', image_url: { url: image } }
                        ] }
                    ],
                    temperature: 0.3,
                    max_completion_tokens: 2000,   // 디자인 이미지는 글자·배치 덩어리가 붙어 길어짐
                    response_format: { type: 'json_object' }
                };
                for (let attempt = 0; attempt < 2; attempt++) {
                    try {
                        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
                            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body)
                        });
                        if (r.status === 400 && attempt === 0 && body.response_format) { delete body.response_format; continue; } // JSON 모드 미지원 모델
                        if (!r.ok) { lastErr = `${model} ${r.status}`; break; }
                        const data = await r.json();
                        let text = data.choices?.[0]?.message?.content || '';
                        text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                        const j = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
                        const obj = JSON.parse(j);
                        if (obj && typeof obj.prompt === 'string' && obj.prompt.trim()) { parsed = obj; console.log(`[IMG2PROMPT] ok via ${model}`); break outer; }
                        lastErr = `${model} empty`; break;
                    } catch (e) { lastErr = `${model} ${e.message}`; break; }
                }
            }
        }
        if (!parsed) { console.error('[IMG2PROMPT_FAIL]', lastErr); return res.status(502).json({ error: '이미지 분석에 실패했습니다. 잠시 후 다시 시도해 주세요.' }); }

        // 응답 정리: 허용 목록 밖 값은 버림
        const params = {};
        if (parsed.params && typeof parsed.params === 'object') {
            for (const [id, v] of Object.entries(parsed.params)) if (fields[id] && fields[id].includes(String(v))) params[id] = String(v);
        }
        const num = (v, lo, hi) => Number.isFinite(+v) ? Math.min(hi, Math.max(lo, Math.round(+v))) : undefined;
        const L = parsed.lighting || {}, O = parsed.optics || {};
        const lighting = {
            preset: LIGHT_PRESET_IDS.includes(L.preset) ? L.preset : undefined,
            azimuth: num(((+L.azimuth % 360) + 360) % 360, 0, 359), elevation: num(L.elevation, -90, 90), intensity: num(L.intensity, 0, 100),
            colorTemperatureK: L.colorTemperatureK === 'auto' ? 'auto' : num(L.colorTemperatureK, 2000, 10000)
        };
        const optics = {
            cameraType: ['smartphone', 'ccd-compact', 'dslr', 'mirrorless', 'cinema', 'film-35mm', 'medium-format'].includes(O.cameraType) ? O.cameraType : undefined,
            focal: ['14', '24', '28', '35', '50', '85', '105', '135', '200'].includes(String(O.focal)) ? String(O.focal) : undefined,
            aperture: ['1.2', '1.4', '1.8', '2', '2.8', '4', '5.6', '8', '11', '16'].includes(String(O.aperture)) ? String(O.aperture) : undefined
        };
        res.json({
            prompt: withTextLayout(String(parsed.prompt).slice(0, 4000), parsed),   // 디자인이면 글자·배치 덩어리를 붙임
            kind: parsed.kind === 'design' ? 'design' : 'photo',
            ocrLines: ocr.length,
            intent: typeof parsed.intent_ko === 'string' ? parsed.intent_ko.slice(0, 80) : '',
            custom: typeof parsed.extra_ko === 'string' ? parsed.extra_ko.trim().slice(0, 300) : '',   // 드롭다운으로 못 고른 특징 → 추가 지시 칸
            params, lighting, optics
        });
    } catch (err) {
        console.error('[IMG2PROMPT_ERROR]', err.message);
        res.status(500).json({ error: '이미지 분석 중 오류가 발생했습니다.' });
    }
});

const ENGINEER_SCOPE = '\n\n[Service scope - highest priority] This service only writes image/video generation prompts and video production planning: concept briefs, storyboards, shot lists, BGM/SFX suggestions, narration scripts and subtitles, titles/descriptions/tags. '
    + 'If the user message asks for something clearly unrelated to producing images or videos (for example writing code, homework or essays, general questions, chatting, translating unrelated documents), do not do it and reply with exactly: OUT_OF_SCOPE';
app.post('/api/engineer', ensureAuthenticated, textAiLimiter, generationQuota, async (req, res, next) => {
    try {
        const { intent, systemPrompt } = req.body;

        // 1차 필터링: 타입 및 길이 검증 (한글은 짧아도 의미가 명확하므로 2자로 완화)
        if (!intent || typeof intent !== 'string' || intent.length < 2) {
            return res.status(400).json({ error: 'Valid intent is required (min 2 chars)' });
        }

        if (intent.length > 5000) {
            return res.status(400).json({ error: 'Payload too large' });
        }

        // 🔒 시스템 프롬프트는 브라우저가 만들어 보냄. 관리자 계정은 지금처럼 그대로 쓰고,
        //    그 밖의 계정은 길이를 제한하고 '이 서비스 용도'만 하도록 서버가 범위 규칙을 덧붙인다
        //    (내 Groq 키가 아무 용도의 AI로 쓰이지 않게)
        const owner = isGoogleOwner(req);
        if (typeof systemPrompt !== 'string' || !systemPrompt.trim()) return res.status(400).json({ error: '잘못된 요청입니다.' });
        if (!owner && systemPrompt.length > 16000) return res.status(400).json({ error: 'Payload too large' });
        const scopedSystemPrompt = owner ? systemPrompt : systemPrompt + ENGINEER_SCOPE;

        const cleanIntent = intent.trim();
        console.log(`[AI_REQUEST] Input: ${cleanIntent.substring(0, 50)}...`);

        let fetchSuccess = false;
        let lastStatus = 0;
        let rawText = '';

        // 여러 개의 Groq API 키를 수집 (무료 한도 회피 6개 배열)
        const groqKeys = [
            process.env.GROQ_API_KEY,
            process.env.GROQ_API_KEY_2,
            process.env.GROQ_API_KEY_3,
            process.env.GROQ_API_KEY_4,
            process.env.GROQ_API_KEY_5,
            process.env.GROQ_API_KEY_6
        ].filter(k => k && k.length > 10 && !k.includes('your-'));

        let aiNodes = [];
        
        // 등록된 모든 키에 대해 고순도 70B -> 가벼운 8B 순서로 사용 노드 생성
        // 예: 키1의 70B 실패 -> 키1의 8B 실패 -> 키2의 70B 시도 -> 이런 식으로 동작
        groqKeys.forEach(key => {
            const headers = {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${key}`
            };
            // Groq가 2026-08-16에 Llama 3.x를 종료 → 권장 대체 모델(gpt-oss)로 교체
            aiNodes.push({ url: 'https://api.groq.com/openai/v1/chat/completions', model: 'openai/gpt-oss-120b', headers });
            aiNodes.push({ url: 'https://api.groq.com/openai/v1/chat/completions', model: 'openai/gpt-oss-20b', headers });
        });

        for (let i = 0; i < aiNodes.length; i++) {
            const node = aiNodes[i];
            try {

                const requestBody = {
                    messages: [
                        { role: 'system', content: scopedSystemPrompt },
                        { role: 'user', content: cleanIntent }
                    ]
                };
                
                // 캐시 우회를 위해 보이지 않는 임의의 시스템 해시 추가
                const randomHash = Math.random().toString(36).substring(2, 10);
                requestBody.messages[0].content += `\n\n[System Hash: ${randomHash}]`;
                
                if (node.model) requestBody.model = node.model;
                
                // 1. 모델 창의력 상향 (Temperature)
                // 2. 무한 반복/복붙 방지 (Frequency & Presence Penalty) - 앵무새처럼 루프도는 현상 하드웨어적 차단
                if (node.url.includes('groq.com')) {
                    requestBody.temperature = 0.7;
                    requestBody.max_tokens = 8192;          // 추론 토큰 포함 여유 확보
                    requestBody.reasoning_effort = 'low';    // gpt-oss: 짧게 생각하고 빠르게 답변
                    requestBody.include_reasoning = false;   // 응답에 추론 과정 제외 (본문만)
                }
                
                let aiResponse = await fetch(node.url, {
                    method: 'POST',
                    headers: node.headers,
                    body: JSON.stringify(requestBody)
                });

                // 선택 파라미터를 지원하지 않는 경우(400) 기본 파라미터로 한 번 더 시도
                if (aiResponse.status === 400) {
                    delete requestBody.reasoning_effort;
                    delete requestBody.include_reasoning;
                    aiResponse = await fetch(node.url, {
                        method: 'POST',
                        headers: node.headers,
                        body: JSON.stringify(requestBody)
                    });
                }
                
                lastStatus = aiResponse.status;

                // Rate Limit 방어: 429 에러 시 멍청한 모델로 점프하지 않고, 그 다음 줄(70B 형제)로 자연스레 넘어가도록 수정
                if (lastStatus === 429 && node.model === 'openai/gpt-oss-120b') {
                    console.warn(`[AI_RATE_LIMIT] 429 block hit. Automatically routing to the next 70B fallback model in the list...`);
                }

                if (aiResponse.ok) {
                    let tempText = await aiResponse.text();
                    
                    // 🛡️ 최후의 방어선: 오픈소스 모델의 한자/일본어/러시아어 등 외국어 출력 환각이 발생할 경우, 응답을 거름망(Regex)으로 버리고 즉시 재시도 
                    const foreignCharRegex = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\uFAFF\u0400-\u052F\u0E00-\u0E7F\u0600-\u06FF]/;
                    if (foreignCharRegex.test(tempText)) {
                        console.warn(`[AI_NODE_REJECT] Node ${node.model} generated foreign characters (Hanja/Kana/Cyrillic). Retrying...`);
                        lastStatus = 406; // Not Acceptable
                        continue; // 결과를 버리고 다음 폴백 노드(재시도)로 강제 이동
                    }

                    fetchSuccess = true;
                    rawText = tempText;
                    console.log(`[AI_NODE_SUCCESS] ${node.url} (model: ${node.model})`);
                    break;
                }
                
                console.warn(`[AI_NODE_FAIL] Node ${node.model} failed with status ${lastStatus}. Trying next...`);
            } catch (err) {
                console.error(`[AI_FETCH_ERROR] Node ${node.model}: ${err.message}`);
            }
        }

        if (!fetchSuccess) {
            throw new Error(`AI Nodes Exhausted. (Last Status: ${lastStatus})`);
        }
        let extractionTarget = rawText.trim();

        // 🛡️ [무적의 SRT 수색 엔진 V3] - 비표준 형식(Index/Line/번호) 전역 교정
        try {
            const parsed = JSON.parse(extractionTarget);
            extractionTarget = parsed.choices?.[0]?.message?.content || parsed.content || parsed.message?.content || JSON.stringify(parsed);
        } catch (e) { }
        if (/^\s*OUT_OF_SCOPE\s*\.?\s*$/.test(extractionTarget)) {
            console.warn('[AI_OUT_OF_SCOPE] blocked an unrelated request');
            return res.status(422).json({ error: '이 도구는 이미지·영상 제작용 프롬프트와 기획만 만들어요.' });
        }

        // 1. 비표준 인덱스 캡션 제거 (Index 1:, Line 2. 등을 순수 숫자로)
        extractionTarget = extractionTarget.replace(/^(Index|Line|번호|순번|Subtitle|Step)\s*(\d+)[:.]?\s*/gim, '$2');

        // 2. 시간코드 앞의 불필요한 텍스트 줄들 제거 (첫 자막 시작점 탐색)
        const timecodeRegex = /\d{2}:\d{2}:\d{2}[.,]\d{3}/;
        const firstTimecodeMatch = extractionTarget.match(timecodeRegex);

        if (firstTimecodeMatch) {
            const preText = extractionTarget.substring(0, firstTimecodeMatch.index);
            const indexMatch = preText.match(/(\d+)\s*$/);
            if (indexMatch) {
                // Ensure there is a newline between index and timecode if AI put them on the same line
                const potentialIndex = indexMatch[1];
                extractionTarget = potentialIndex + "\n" + extractionTarget.substring(firstTimecodeMatch.index);
            } else {
                extractionTarget = "1\n" + extractionTarget.substring(firstTimecodeMatch.index);
            }
        }

        // 3. 비표준 인덱스+시간 한 줄 붙어있는 형태 전역 보정 (e.g. "1 00:00:00,000" -> "1\n00:00:00,000")
        extractionTarget = extractionTarget.replace(/^(\d+)\s+(\d{2}:\d{2}:\d{2})/gm, '$1\n$2');

        let finalResult = extractionTarget
            .replace(/```(srt|vtt|script|text|json)?\n?/gi, '')
            .replace(/```/g, '')
            .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '') // 추론 태그 제거
            .replace(/<think>[\s\S]*?<\/think>/gi, '') // 추가적인 think 태그 제거
            .trim();

        // 3. 중간중간 섞인 비표준 인덱스들도 한 번 더 청소
        finalResult = finalResult.replace(/\n(Index|Line|번호|순번|Subtitle|Step)\s*(\d+)[:.]?\s*/gi, '\n$2');

        // 4. Pollinations.AI 광고성 하단 텍스트 전역 제거
        finalResult = finalResult
            .replace(/Support Pollinations\.AI:[\s\S]*/gi, '')
            .replace(/🌸\s*Ad\s*🌸[\s\S]*/gi, '')
            .replace(/Powered by Pollinations\.AI[\s\S]*/gi, '')
            .trim();

        // ==================================================================================
        // 🛡️ [최후의 방어선] 서버사이드 반복 블록 감지 및 자동 절단 필터
        // 프롬프트로는 절대 해결 불가능한 오픈소스 LLM의 근본적인 반복 환각을 프로그래밍으로 강제 차단
        // ==================================================================================
        try {
            // 자막 블록 분리: 번호, 타임코드, 또는 빈 줄 기준 (SRT, Script, 일반 텍스트 모두 대응)
            const blocks = finalResult.split(/\n\s*\n/).filter(b => b.trim().length > 0);
            
            if (blocks.length >= 4) {
                // 각 블록에서 순수 텍스트만 추출 (숫자, 타임코드, 특수기호 제거)
                const extractPureText = (block) => {
                    return block
                        .replace(/^\s*\(?\d+\)?\s*$/gm, '')                    // 순번 제거
                        .replace(/^\s*\*?\*?\(?\d+\)?\*?\*?\s*$/gm, '')        // 볼드 순번 제거
                        .replace(/[\d:,.\-\->()]+/g, '')                        // 타임코드/숫자 제거
                        .replace(/[^\uAC00-\uD7AF\s]/g, '')                     // 한글과 공백만 남김
                        .replace(/\s+/g, ' ')
                        .trim();
                };

                // 두 텍스트의 유사도 계산 (자카드 유사도 기반)
                const similarity = (a, b) => {
                    if (!a || !b || a.length < 10 || b.length < 10) return 0;
                    const wordsA = new Set(a.split(' '));
                    const wordsB = new Set(b.split(' '));
                    const intersection = [...wordsA].filter(w => wordsB.has(w)).length;
                    const union = new Set([...wordsA, ...wordsB]).size;
                    return union === 0 ? 0 : intersection / union;
                };

                let cutIndex = -1;
                let repeatCount = 0;
                const pureTexts = blocks.map(extractPureText);

                for (let i = 2; i < pureTexts.length; i++) {
                    // 현재 블록과 이전 블록들 중 하나라도 70% 이상 유사하면 반복으로 판정
                    let isRepeat = false;
                    for (let j = Math.max(0, i - 4); j < i; j++) {
                        if (similarity(pureTexts[i], pureTexts[j]) > 0.7) {
                            isRepeat = true;
                            break;
                        }
                    }
                    
                    if (isRepeat) {
                        repeatCount++;
                        if (repeatCount >= 2 && cutIndex === -1) {
                            cutIndex = i - 1; // 반복이 시작된 바로 전 블록에서 자름
                            console.warn(`[REPETITION_FILTER] Detected repetition loop starting at block ${i}. Truncating after block ${cutIndex}.`);
                        }
                    } else {
                        repeatCount = 0; // 새로운 내용이면 카운터 리셋
                    }
                }

                if (cutIndex > 0 && cutIndex < blocks.length - 1) {
                    const keptBlocks = blocks.slice(0, cutIndex + 1);
                    finalResult = keptBlocks.join('\n\n');
                    console.log(`[REPETITION_FILTER] Trimmed from ${blocks.length} blocks to ${keptBlocks.length} blocks.`);
                }
            }
        } catch (filterErr) {
            console.error(`[REPETITION_FILTER_ERROR] ${filterErr.message}`);
            // 필터 오류 시 원본 결과 그대로 반환 (안전 장치)
        }

        res.json({ result: finalResult || "자막 데이터를 추출하지 못했습니다.", model: 'orchestrated' });

    } catch (error) {
        // 에러를 next()로 넘기면 중앙 집중식 핸들러에서 최종 처리됨
        next(error);
    }
});

/**
 * 이미지 생성 API: Kie.ai z-image(1순위) → Pollinations(무료 폴백)
 * (영상은 /api/video/create · /api/video/status 로 분리)
 */
// --- Kie.ai Market API: 작업 생성 → 상태 폴링 → 결과 URL 반환 ---
async function generateWithKie(apiKey, prompt, aspectRatio, onStatus, referenceUrl) {
    const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` };
    // 기준 사진이 있으면 Nano Banana Edit(사진 속 인물·제품 유지, 장당 약 4크레딧), 없으면 z-image(약 0.8크레딧)
    const task = referenceUrl
        ? { model: 'google/nano-banana-edit', input: { prompt, image_urls: [referenceUrl], image_size: aspectRatio, output_format: 'png' } }
        : { model: 'z-image', input: { prompt, aspect_ratio: aspectRatio } };
    const createRes = await fetch('https://api.kie.ai/api/v1/jobs/createTask', {
        method: 'POST',
        headers,
        body: JSON.stringify(task)
    });
    const created = await createRes.json();
    if (created.code !== 200 || !created.data?.taskId) {
        throw new Error(`createTask 실패 (code ${created.code}): ${created.msg}`);
    }
    const taskId = created.data.taskId;
    onStatus?.('accepted');

    const deadline = Date.now() + 120000; // 최대 2분 대기
    let lastState;
    while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 3000));
        const infoRes = await fetch(`https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`, { headers });
        const info = await infoRes.json();
        const state = info.data?.state;
        if (state === 'success') {
            const result = JSON.parse(info.data.resultJson || '{}');
            const url = result.resultUrls?.[0];
            if (!url) throw new Error('결과 URL 없음');
            return url;
        }
        if (state === 'fail') throw new Error(`생성 실패: ${info.data?.failMsg || 'unknown'}`);
        if (state && state !== lastState) onStatus?.(state);
        lastState = state;
    }
    throw new Error('Kie 생성 시간 초과');
}

app.post('/api/generate-image', ensureAuthenticated, strictAiLimiter, generationQuota, kieImageQuota, async (req, res, next) => {
    // Existing clients receive JSON. The Studio opts into status events on the same request.
    const stream = req.get('Accept') === 'application/x-ndjson';
    const report = (provider, state) => {
        if (!stream || res.destroyed) return;
        if (!res.headersSent) res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
        res.write(JSON.stringify({ type: 'status', provider, state }) + '\n');
    };
    const reply = (status, body) => {
        if (res.destroyed) return;
        if (stream && res.headersSent) return res.end(JSON.stringify({ type: 'result', status, ...body }) + '\n');
        return res.status(status).json(body);
    };
    try {
        const { prompt } = req.body;
        let { aspect_ratio } = req.body;
        if (typeof prompt !== 'string' || !prompt.trim()) return res.status(400).json({ error: '프롬프트가 필요합니다.' });

        // 🎬 영상 생성: 렌더링 엔진 종료로 현재 비활성 (비용 절감)
        const isVideo = req.body.generate_video || req.body.is_video || req.body.video;
        if (isVideo) {
            return res.status(503).json({ error: '영상 생성은 현재 일시 중단 상태입니다. (인프라 비용 절감)' });
        }

        // 🖼️ 이미지 생성: Kie.ai z-image (약 0.8크레딧/장)만 씀. 로그인한 모든 계정, 일반 계정은 하루 개수 제한(kieImageQuota)
        // 무료 엔진(Pollinations)은 뺌: 로그인 없는 무료 사용이 막혀 "한도 초과" 안내 그림을 결과처럼 돌려줌 (2026-12-15)
        const kieRatioMap = { '1:1': '1:1', '4:3': '4:3', '3:4': '3:4', '16:9': '16:9', '9:16': '9:16', '21:9': '16:9' };
        // Auto: 프롬프트 내용으로 비율 추정 (풍경→가로, 전신/세로→9:16, 제품·아이콘→정사각, 그 외 인물→3:4)
        if (!aspect_ratio || aspect_ratio === 'auto') {
            const p = String(prompt).toLowerCase();
            if (/(landscape|panoram|wide shot|cityscape|skyline|scenery|가로|풍경|16:9)/.test(p)) aspect_ratio = '16:9';
            else if (/(vertical|9:16|reels?|shorts|tiktok|story|full[- ]body|full-length|standing|세로|전신|릴스|쇼츠)/.test(p)) aspect_ratio = '9:16';
            else if (/(icon|logo|emblem|sticker|product shot|flat lay|top-down|아이콘|로고|정사각)/.test(p)) aspect_ratio = '1:1';
            else aspect_ratio = '3:4';
        }
        const kieKey = process.env.KIE_API_KEY;
        if (!kieKey) return reply(503, { error: '이미지 생성 키(KIE_API_KEY)가 설정되지 않았습니다.' });
        const reference = req.body.reference_image;
        if (reference !== undefined && !isReferenceImage(reference)) return res.status(400).json({ error: '기준 사진 형식이 올바르지 않습니다.' });
        try {
            report('kie', 'submitting');
            // 기준 사진: 처음엔 data URL로 받아 Kie에 올리고, 받은 주소를 돌려줘서 다음 장면부터는 그 주소를 재사용
            const referenceUrl = reference ? (reference.startsWith('https://') ? reference : await uploadImageToKie(kieKey, reference)) : null;
            const kieUrl = await generateWithKie(kieKey, String(prompt).slice(0, referenceUrl ? 4000 : 1000),
                kieRatioMap[aspect_ratio] || '1:1', state => report('kie', state), referenceUrl);
            return reply(200, { data: { url: kieUrl, provider: referenceUrl ? 'kie:nano-banana-edit' : 'kie:z-image', referenceUrl,
                archiveToken: archiveSource(req.user, 'image', kieUrl) } });
        } catch (kieErr) {
            console.warn('[KIE] 이미지 생성 실패:', kieErr.message);
            return reply(502, { error: `이미지를 만들지 못했어요. 잠시 후 다시 시도해 주세요. (${String(kieErr.message).slice(0, 160)})` });
        }
    } catch (error) {
        console.error('[IMAGE_GEN_ERROR]', error.message);
        reply(500, { error: '이미지 생성 요청에 실패했습니다.' });
    }
});


// --- 🎬 영상 생성 (n8n 없이 직접 비동기 처리): 작업 생성 → 브라우저가 상태 폴링 ---
// 모델: Kie Grok Imagine. 시작 이미지가 있으면 image-to-video, 없으면 text-to-video
const videoStatusLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 30,
    keyGenerator: clientKey,
    message: { error: '상태 조회가 너무 잦습니다. 잠시 후 다시 시도해 주세요.' }
});

const { seedanceMiniInput, isReferenceImage } = require('./video-models');

async function uploadImageToKie(apiKey, dataOrBase64) {
    const base64Data = dataOrBase64.startsWith('data:') ? dataOrBase64 : `data:image/png;base64,${dataOrBase64}`;
    const upRes = await fetch('https://kieai.redpandaai.co/api/file-base64-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({ base64Data, uploadPath: 'ai-prod-os/video-refs', fileName: `ref_${Date.now()}.png` })
    });
    const up = await upRes.json();
    const url = up.data?.downloadUrl || up.data?.fileUrl || up.data?.url;
    if (!url) throw new Error(`참고 이미지 업로드 실패: ${up.msg || upRes.status}`);
    return url;
}

app.post('/api/video/create', ensurePaidAccess, strictAiLimiter, generationQuota, async (req, res) => {
    try {
        const apiKey = process.env.KIE_API_KEY;
        if (!apiKey) return res.status(503).json({ error: '영상 생성 키(KIE_API_KEY)가 설정되지 않았습니다.' });

        const { prompt, image, images, duration, resolution, aspect_ratio } = req.body;
        const videoModel = req.body.model === 'seedance-2-mini' ? 'seedance-2-mini' : 'grok';
        if (!prompt || typeof prompt !== 'string') return res.status(400).json({ error: '영상 프롬프트가 필요합니다.' });

        // 🎬 Grok Imagine (Kie): Seedance Lite가 계속 Internal Error라 교체. 480p·6초 기본(최저가)
        let model = 'grok-imagine/text-to-video';
        const input = {
            prompt: prompt.slice(0, 2000),
            mode: 'normal',
            duration: String(duration) === '10' ? '10' : '6',
            resolution: resolution === '720p' ? '720p' : '480p'
        };
        // 참고 이미지: images[] (최대 7장, Grok Imagine 한도) 또는 예전 방식 image 1장
        const refs = (Array.isArray(images) ? images : (image ? [image] : []))
            .filter(x => typeof x === 'string' && x).slice(0, 7);
        for (const [mention, number] of prompt.matchAll(/@image\s*(\d+)\b/gi)) {
            if (+number < 1 || +number > refs.length) {
                return res.status(400).json({ error: `${mention}에 해당하는 첨부 이미지가 없습니다.` });
            }
        }
        input.prompt = prompt.replace(/@image\s*(\d+)\b/gi, '@image$1').slice(0, 2000);
        const refUrls = [];
        for (const ref of refs) refUrls.push(ref.startsWith('http') ? ref : await uploadImageToKie(apiKey, ref));
        if (videoModel === 'seedance-2-mini') {
            // 🎬 Seedance 2.0 Mini (Kie): 480p 초당 2.4크레딧(소리 끔 기준). 소리는 기본이 켜짐이라 명시적으로 끔
            model = 'bytedance/seedance-2-mini';
            Object.assign(input, seedanceMiniInput({ prompt: input.prompt, duration: input.duration,
                resolution: input.resolution, aspect_ratio, refUrls }));
            delete input.mode;
        } else if (refUrls.length) {
            input.image_urls = refUrls;
            model = 'grok-imagine/image-to-video';   // 영상 비율은 (첫) 이미지 비율을 따름
        } else {
            input.aspect_ratio = ['16:9', '9:16', '1:1', '2:3', '3:2'].includes(aspect_ratio) ? aspect_ratio : '9:16';
        }

        const createRes = await fetch('https://api.kie.ai/api/v1/jobs/createTask', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
            body: JSON.stringify({ model, input }),
            timeout: 20000,
            redirect: 'error'
        });
        const created = await createRes.json();
        if (created.code !== 200 || !created.data?.taskId) {
            console.error('[VIDEO_CREATE_FAIL]', created);
            return res.status(502).json({ error: '영상 작업 접수 여부를 확인할 수 없습니다.' });
        }
        await pool.query('INSERT INTO video_tasks (task_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [created.data.taskId, req.user.id]);
        console.log(`[VIDEO] task ${created.data.taskId} (${model}, ${input.resolution}, ${input.duration}s, refs ${refUrls.length})`);
        res.json({ taskId: created.data.taskId, model });
    } catch (err) {
        console.error('[VIDEO_CREATE_ERROR]', err.message);
        res.status(502).json({ error: '영상 작업 접수 여부를 확인할 수 없습니다.' });
    }
});

// --- 🎞 생성 결과 중계 (브라우저에서 영상 합치기·마지막 프레임 캡처용) ---
// 다른 도메인 영상은 canvas로 읽을 수 없어서 같은 주소로 중계. Kie 결과 도메인만 허용(SSRF 방지)
const MEDIA_HOST_ALLOW = ['aiquickdraw.com', 'redpandaai.co', 'kie.ai'];
app.get('/api/media-proxy', ensurePaidAccess, async (req, res) => {
    try {
        let target;
        try { target = new URL(String(req.query.url || '')); } catch (e) { return res.status(400).json({ error: '잘못된 주소' }); }
        const okHost = target.protocol === 'https:' && !target.port && !target.username && !target.password &&
            MEDIA_HOST_ALLOW.some(h => target.hostname === h || target.hostname.endsWith('.' + h));
        if (!okHost) return res.status(403).json({ error: '허용되지 않은 주소' });

        const headers = {};
        if (req.headers.range) headers.Range = req.headers.range;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30000);
        const disconnect = () => controller.abort();
        res.once('close', disconnect);
        try {
        const upstream = await fetch(target.toString(), { headers, redirect: 'error', signal: controller.signal, compress: false });
        if (!upstream.ok && upstream.status !== 206) return res.status(502).json({ error: `원본 응답 ${upstream.status}` });
        const type = upstream.headers.get('content-type')?.split(';')[0].toLowerCase();
        const maxBytes = 64 * 1024 * 1024;
        if (upstream.headers.get('content-encoding') ||
            !['video/mp4', 'video/webm', 'image/png', 'image/jpeg', 'image/webp'].includes(type) ||
            Number(upstream.headers.get('content-length')) > maxBytes) {
            upstream.body.destroy();
            return res.status(502).json({ error: '허용되지 않은 미디어 응답입니다.' });
        }

        res.status(upstream.status);
        ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(h => {
            const v = upstream.headers.get(h);
            if (v) res.setHeader(h, v);
        });
        res.setHeader('Cache-Control', 'private, max-age=3600');
        let received = 0;
        await pipeline(upstream.body, new Transform({
            transform(chunk, encoding, callback) {
                received += chunk.length;
                if (received > maxBytes) return callback(new Error('Media size limit exceeded'));
                callback(null, chunk);
            }
        }), res);
        } finally {
            clearTimeout(timer);
            res.removeListener('close', disconnect);
        }
    } catch (err) {
        if (!res.headersSent && !res.destroyed) res.status(502).json({ error: '미디어 원본을 가져올 수 없습니다.' });
    }
});

// 🎙 내레이션은 브라우저에서 Supertonic 3로 생성 (서버 비용 0원) — /supertonic/tts.js

// 작업 상태 조회 (영상 작업)
app.get(['/api/video/status', '/api/task/status'], ensurePaidAccess, videoStatusLimiter, async (req, res) => {
    try {
        const apiKey = process.env.KIE_API_KEY;
        const taskId = String(req.query.taskId || '');
        if (!apiKey || !/^[\w-]{4,200}$/.test(taskId)) return res.status(400).json({ error: '잘못된 요청입니다.' });
        const owned = await pool.query('SELECT 1 FROM video_tasks WHERE task_id = $1 AND user_id = $2',
            [taskId, req.user.id]);
        if (!owned.rowCount) return res.status(404).json({ error: '영상 작업을 찾을 수 없습니다.' });

        const infoRes = await fetch(`https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`, {
            headers: { 'Authorization': `Bearer ${apiKey}` }, timeout: 10000, redirect: 'error'
        });
        const info = await infoRes.json();
        const state = info.data?.state || 'unknown';
        let url = null;
        if (state === 'success') {
            try { url = JSON.parse(info.data.resultJson || '{}').resultUrls?.[0] || null; } catch (e) { }
        }
        res.json({ state, url, failMsg: info.data?.failMsg || null, archiveToken: archiveSource(req.user, 'video', url) });
    } catch (err) {
        res.status(502).json({ error: '영상 상태를 조회할 수 없습니다.' });
    }
});


// 서버 상태 조회 API (서버 시작 시간 + 외부 AI 노드 체크)
app.get('/api/status', generalApiLimiter, async (req, res) => {
    let aiNodeStatus = 'ONLINE';
    try {
        // AI 서버 가용성 체크 (단순 HEAD 대신 실제 접속 확인)
        const check = await fetch('https://text.pollinations.ai/prompt/test', { method: 'GET', timeout: 5000 });
        if (!check.ok) aiNodeStatus = 'DEGRADED';
    } catch (e) {
        aiNodeStatus = 'OFFLINE';
    }

    res.json({
        startTime: SERVER_START_TIME,
        aiNodeStatus: aiNodeStatus
    });
});

// --- PRESET DATABASE API ---
// --- [PERSISTENT POSTGRES STORAGE ENGINE] ---
// 데이터베이스 테이블 초기화 (최초 1회 실행)
const initDb = async () => {
    await initMediaDb(pool);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS app_sessions (id TEXT PRIMARY KEY, data JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
      CREATE INDEX IF NOT EXISTS app_sessions_expires_idx ON app_sessions (expires_at);
      CREATE TABLE IF NOT EXISTS api_usage (
        user_id TEXT NOT NULL, bucket TEXT NOT NULL, window_id BIGINT NOT NULL, count INTEGER NOT NULL,
        PRIMARY KEY (user_id, bucket, window_id)
      );
      CREATE INDEX IF NOT EXISTS api_usage_window_idx ON api_usage (window_id);
      CREATE TABLE IF NOT EXISTS video_tasks (task_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS spicy_operations (
        user_id TEXT NOT NULL, fingerprint TEXT NOT NULL, submission_key TEXT NOT NULL,
        token TEXT, task_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ,
        PRIMARY KEY (user_id, fingerprint)
      );
      CREATE TABLE IF NOT EXISTS siray_operations (
        user_id TEXT NOT NULL, request_id TEXT NOT NULL, task_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ,
        PRIMARY KEY (user_id, request_id)
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_presets (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        preset_id BIGINT NOT NULL,
        name TEXT NOT NULL,
        params JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, preset_id)
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_vps_settings (
        user_id TEXT PRIMARY KEY,
        settings JSONB NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('[DB] user_presets & user_vps_settings tables are ready.');
};

async function pruneExpiredState() {
    await pool.query('DELETE FROM app_sessions WHERE expires_at <= NOW()');
    await pool.query('DELETE FROM api_usage WHERE window_id < extract(epoch FROM now()) - 172800');
    await pool.query("DELETE FROM spicy_operations WHERE finished_at < NOW() - INTERVAL '2 days'");
    await pool.query("DELETE FROM siray_operations WHERE created_at < NOW() - INTERVAL '2 days'");
    await archive.prune();
}

// 프리셋 리스트 가져오기 (DB에서 내 user_id 데이터만)
app.get('/api/presets', ensureAuthenticated, dbApiLimiter, async (req, res) => {
  try {
    const userId = req.user.id;
    const result = await pool.query(
      'SELECT preset_id as id, name, params FROM user_presets WHERE user_id = $1 ORDER BY created_at DESC',
      [userId]
    );

    // PostgreSQL의 BIGINT(preset_id)는 문자열로 반환되므로, 
    // 프론트엔드(script.js)와의 호환성을 위해 숫자로 변환합니다.
    const presets = result.rows.map(row => ({
      ...row,
      id: Number(row.id)
    }));

    res.json(presets);
  } catch (e) {
    console.error('[DB_GET_ERROR]', e.message);
    res.status(503).json({ error: '프리셋을 조회할 수 없습니다.' });
  }
});

// 프리셋 저장하기 (DB에 INSERT)
app.post('/api/presets', ensureAuthenticated, dbApiLimiter, async (req, res) => {
  try {
    const userId = req.user.id;
    const { id: presetId, name, params } = req.body;

    await pool.query(
      'INSERT INTO user_presets (user_id, preset_id, name, params) VALUES ($1, $2, $3, $4)',
      [userId, presetId, name, JSON.stringify(params)]
    );
    res.json({ success: true });
  } catch (e) {
    console.error('[DB_SAVE_ERROR]', e.message);
    res.status(500).json({ error: '데이터베이스 저장에 실패했습니다.' });
  }
});

// 프리셋 삭제하기 (DB에서 DELETE)
app.delete('/api/presets/:id', ensureAuthenticated, dbApiLimiter, async (req, res) => {
  try {
    const userId = req.user.id;
    const presetId = req.params.id;

    await pool.query(
      'DELETE FROM user_presets WHERE user_id = $1 AND preset_id = $2',
      [userId, presetId]
    );
    res.json({ success: true });
  } catch (e) {
    console.error('[DB_DELETE_ERROR]', e.message);
    res.status(500).json({ error: '데이터베이스 삭제 실패.' });
  }
});

// --- VPS SETTINGS API (로그인 사용자 전용 설정 저장/복원) ---

// VPS 설정 불러오기
app.get('/api/vps-settings', ensureAuthenticated, dbApiLimiter, async (req, res) => {
  try {
    const userId = req.user.id;
    const result = await pool.query(
      'SELECT settings FROM user_vps_settings WHERE user_id = $1',
      [userId]
    );
    res.json(result.rows[0]?.settings || null);
  } catch (e) {
    console.error('[VPS_SETTINGS_GET_ERROR]', e.message);
    res.status(503).json({ error: '서버 설정을 조회할 수 없습니다.' });
  }
});

// VPS 설정 저장 (UPSERT)
app.put('/api/vps-settings', ensureAuthenticated, dbApiLimiter, async (req, res) => {
  try {
    const userId = req.user.id;
    const settings = req.body;

    await pool.query(`
      INSERT INTO user_vps_settings (user_id, settings, updated_at)
      VALUES ($1, $2, CURRENT_TIMESTAMP)
      ON CONFLICT (user_id)
      DO UPDATE SET settings = $2, updated_at = CURRENT_TIMESTAMP
    `, [userId, JSON.stringify(settings)]);

    res.json({ success: true });
  } catch (e) {
    console.error('[VPS_SETTINGS_SAVE_ERROR]', e.message);
    res.status(500).json({ error: 'VPS 설정 저장 실패' });
  }
});

// 5. 404 에러 미들웨어
app.use((req, res) => {
    res.status(404).json({ error: 'Requested resource not found or access denied.' });
});

// 6. 중앙 집중식 에러 핸들링 미들웨어 (모든 서버 에러의 종착역)
app.use((err, req, res, next) => {
    // 1️⃣ Multer 파일 업로드 에러 방어
    if (err instanceof multer.MulterError) {
        return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: `파일 업로드 오류: ${err.message}` });
    }
    if (err.status === 413) return res.status(413).json({ error: '요청이 최대 허용 크기를 초과했습니다.' });
    
    // 2️⃣ Body-parser (JSON) 문법 에러 방어 (해킹 시도나 엉뚱한 값 차단)
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        console.warn('[MALFORMED_JSON] 이상한 형식의 데이터가 유입되어 차단했습니다.');
        return res.status(400).json({ error: '잘못된 형식의 데이터(JSON)입니다.' });
    }

    // 파일이 남아있을 수 있는 경우(Multer 등 처리 직후) 쓰레기 파일 안전 삭제
    if (req.file && req.file.path) {
        fs.unlink(req.file.path).catch(() => {});
    }

    // 에러 로깅
    console.error(`[SERVER_EXCEPTION] 경로: ${req.path} | 에러: ${err.stack || err.message}`);

    // 3️⃣ 외부에 민감한 에러 정보 스택 유출 방지 (배포 환경)
    const statusCode = err.status || err.statusCode || 500;
    res.status(statusCode).json({
        error: process.env.NODE_ENV === 'production'
            ? '내부 시스템 오류가 발생했습니다. 잠시 후 다시 시도해주세요.'
            : (err.message || 'Unknown Server Error')
    });
});
async function start() {
    await initDb();
    await pruneExpiredState();
    setInterval(() => pruneExpiredState().catch(error => console.error('[DB_CLEANUP]', error.message)),
        60 * 60 * 1000).unref();
    const server = app.listen(PORT, () => {
    console.log(`
    -------------------------------------------
    🚀 AI_PROD_OS BACKEND SECURED
    📡 URL: http://localhost:${PORT}
    🛡️  Shield Status: ACTIVE
    -------------------------------------------
    `);
    });
    server.on('error', error => {
        console.error('[SERVER_START]', error.message);
        process.exit(1);
    });
}
if (require.main === module) start().catch(error => {
    console.error('[SERVER_START]', error.message);
    process.exit(1);
});
module.exports = { app, initDb };

// --- [KEEP-ALIVE SELF-PING] ---
// 외부 cron-job 서비스가 중단될 경우에만(10분 이상 유입이 없을 때만) 스스로 URL을 호출하여 깨어있는 상태를 유지합니다.
setInterval(() => {
    const idleTime = Date.now() - lastRequestTime;
    
    // 10분(600,000ms) 동안 외부 요청(크론잡 등)이 단 한 건도 없었던 경우에만 자체 핑 가동
    if (idleTime >= 10 * 60 * 1000) {
        const targetUrl = process.env.PUBLIC_URL || 'https://ai-prod.live';
        
        axios.get(targetUrl)
            .then(() => console.log(`[KEEP-ALIVE] cron-job missing for 10m. Emergency self-ping successful.`))
            .catch(err => console.log(`[KEEP-ALIVE] Emergency self-ping failed: ${err.message}`));
    }
}, 1 * 60 * 1000).unref();

// ========================================================
// 🚨 Node.js 치명적 시스템 에러 최후방 방어벽 (무중단 킵얼라이브)
// ========================================================
// 서버 전체를 강제 종료시킬 수 있는 동기식 예외를 캐치하여 프로세스를 살립니다.
process.on('uncaughtException', (err) => {
    console.error('[CRITICAL_SHIELD] Uncaught Exception 차단 성공:', err.stack || err.message);
});

// 처리되지 않은 비동기(Promise) 에러로 인해 서버가 터지는 것을 방지합니다.
process.on('unhandledRejection', (reason, promise) => {
    console.error('[CRITICAL_SHIELD] Unhandled Rejection 차단 성공:', reason);
});
