// Radar-AI Automated Test Suite
// Keep the suite deterministic and runnable in offline/restricted CI environments.
// Individual tests may temporarily replace global.fetch to exercise integrations.
require('./tests/offlineFixtures').installOfflineFixtures();
const { sanitizeTicker } = require('./services/utils');
const { search_stocks } = require('./services/searchService');
const { get_stock_price, get_market_indices, _clearMarketDataCacheForTests } = require('./services/marketDataService');
const { get_technical_indicators } = require('./services/technicalService');
const { fetch_market_news, fetch_ma_deals, extractNewsTicker } = require('./services/newsService');
const { classifyNewsSentiment, enqueueNewsAlerts, filterAutomaticNewsWindow, findNewNewsItems, formatNewsAlert, formatNewsAlertBatch, isAutomaticNewsAlert, isStrategicCorporateAction } = require('./services/newsAlertService');
const { claimAlert, releaseAlert } = require('./services/alertDedupeStore');
const { formatJakartaDate, formatJakartaDateTime } = require('./services/dateTime');
const { listTelegramUsers, recordTelegramUser } = require('./services/telegramUserStore');
const { isStrictBsjpEligible, isStrictBpjpEligible, isStrictIntradayEligible, isScalpingOpeningSurgeEligible, isBullishIntradaySurgeEligible } = require('./services/strictScreenerFilters');
const { formatScreenerAlertBatch } = require('./services/screenerAlertFormatter');
const { processTelegramUpdate, formatRadarSummary, formatScreenerRows, STRICT_EMPTY_ALERT, RADAR_BUSY_MESSAGE } = require('./services/telegramWebhookService');
const { TELEGRAM_COMMANDS } = require('./services/telegramService');
const { analyzeCandlesticks, getCandlePatterns, FEATURE_NAMES } = require('./services/candlestickAiEngine');
const { fetchBrokerTop, requestBrokerTop, parseStockbitResponse, _clearCacheForTests } = require('./services/customMarketFeed');
const { fetchBroksum } = require('./services/broksumService');
const { validateDatasetQuality, findUnderSupportedPatterns } = require('./scripts/candlestickDataset');
const { analyzeStock, runScreener, hasUsableRealtimeData } = require('./services/stockService');
const { isSameOriginRequest, getClientIdentity, allowRateLimitedRequest } = require('./services/requestGuard');
const { getOrLoadShared, respondWithSharedCache, clearSharedCacheForTests } = require('./services/sharedCache');
const { csvRow } = require('./public/js/modules/csvExport');

let totalTests = 0;
let passedTests = 0;
let failedTests = [];

function assert(condition, testName, details = '') {
    totalTests++;
    if (condition) {
        passedTests++;
        console.log(`  ✅ PASS: ${testName}`);
    } else {
        failedTests.push({ testName, details });
        console.error(`  ❌ FAIL: ${testName} - ${details}`);
    }
}

async function testEmptyTelegramCommands() {
    const sentMessages = [];
    for (const command of ['/screener', '/bsjp', '/bpjs', '/bpjp', '/scalping', '/intraday', '/daytrade']) {
        await processTelegramUpdate({ message: { chat: { id: 555 }, from: { id: 555 }, text: command } }, {
            sendTelegramMessage: async (_chatId, text) => sentMessages.push(text),
            runScreener: async () => { throw new Error('Legacy screener command should not run'); }
        });
    }
    return sentMessages;
}

async function testTelegramUserStore() {
    const previousUrl = process.env.KV_REST_API_URL;
    const previousToken = process.env.KV_REST_API_TOKEN;
    const previousFetch = global.fetch;
    const commands = [];
    process.env.KV_REST_API_URL = 'https://redis.example.test';
    process.env.KV_REST_API_TOKEN = 'test-kv-secret';
    global.fetch = async (url, options) => {
        commands.push({ url: String(url), options, command: JSON.parse(options.body) });
        const [name] = JSON.parse(options.body);
        return { ok: true, json: async () => ({ result: name === 'HGETALL' ? ['101', JSON.stringify({ userId: '101', username: 'sample', firstName: 'Sample', lastName: 'Trader', lastInteractionAt: '2026-09-24T00:00:00.000Z' })] : null }) };
    };
    try {
        const nowSeconds = Math.floor(Date.now() / 1000);
        const stored = await recordTelegramUser({ from: { id: 101, username: 'sample', first_name: 'Sample', last_name: 'Trader' }, date: nowSeconds });
        const listed = await listTelegramUsers();
        assert(stored.persisted && stored.user.userId === '101', 'Telegram interaction is persisted with a unique user ID');
        assert(stored.user.username === 'sample' && stored.user.firstName === 'Sample' && stored.user.lastName === 'Trader', 'Telegram profile name and username are normalized');
        assert(stored.user.lastInteractionAt === new Date(nowSeconds * 1000).toISOString(), 'Telegram interaction time is derived from msg.date');
        assert(listed.available && listed.users.length === 1 && listed.users[0].username === 'sample', 'Admin directory reads persistent unique user records');
        assert(commands.every(call => call.options.headers.Authorization === 'Bearer test-kv-secret') && commands.every(call => !call.url.includes('test-kv-secret')), 'KV credentials are sent only in Authorization headers');
    } finally {
        global.fetch = previousFetch;
        if (previousUrl === undefined) delete process.env.KV_REST_API_URL; else process.env.KV_REST_API_URL = previousUrl;
        if (previousToken === undefined) delete process.env.KV_REST_API_TOKEN; else process.env.KV_REST_API_TOKEN = previousToken;
    }
}

async function testRadarCommand() {
    const sent = [];
    let commandsRegistered = false;
    let radarOptions;
    const radar = {
        sendTelegramMessage: async (chatId, text) => { sent.push({ chatId: String(chatId), text }); return true; },
        setTelegramCommands: async () => { commandsRegistered = true; return true; },
        runScreener: async options => { radarOptions = options; return ({
            scalpingSesi1: [{ ticker: 'BBCA', price: 9000 }], scalpingSesi2: [],
            daytrade: [{ ticker: 'BBRI', price: 4000 }], bsjp: [{ ticker: 'TLKM', price: 3000 }],
            bpjs: [{ ticker: 'ASII', price: 5000 }], swing: [{ ticker: 'BMRI', price: 6000 }],
            candlestickAi: [{ score: 70, item: { ticker: 'UNTR', candlestickAi: { decision: 'BUY', confidencePct: 70, targetPrice: 1100, stopLoss: 950, patterns: ['Hammer'] } } }]
        }); }
    };
    await processTelegramUpdate({ message: { chat: { id: 321 }, from: { id: 321 }, text: '/radar' } }, radar);
    const text = sent[0]?.text || '';
    assert(sent.length === 1 && sent[0].chatId === '321', '/radar replies in a single Telegram message');
    assert(radarOptions?.sendAlerts === false, '/radar suppresses the separate background ticker alert and returns one Master Radar message');
    assert(['Scalping / Intraday', 'Daytrade', 'BSJP', 'BPJP', 'Swing Trade'].every(section => text.includes(section)), '/radar summarizes every requested screener strategy');
    assert(['BBCA', 'BBRI', 'TLKM', 'ASII', 'BMRI'].every(ticker => text.includes(ticker)), '/radar includes qualifying ticker rows');
    assert(text.includes('AI Candlestick') && text.includes('$UNTR') && text.includes('70%'), '/radar includes the trained candlestick model signal and confidence');
    const flattenedRadar = formatRadarSummary({ candlestickAi: [{ ticker: 'BBCA', candlestickAi: { decision: 'NEUTRAL', patterns: ['Hammer'] } }] });
    assert(flattenedRadar.includes('$BBCA') && flattenedRadar.includes('Hammer'), '/radar safely formats screener AI rows after rankAndPick flattens candidate items');
    await processTelegramUpdate({ message: { chat: { id: 321 }, from: { id: 321 }, text: '/help' } }, radar);
    const helpText = [
        'STOCKRADAR AI · Perintah Bot',
        '/radar — ringkasan seluruh rekomendasi screener (Master Radar)',
        '/news — hingga 5 berita akuisisi/merger terbaru hari ini',
        '/users — daftar pengguna unik (admin saja)',
        '/help — daftar perintah'
    ].join('\n');
    assert(commandsRegistered && sent.at(-1)?.text === helpText, '/help registers menu and replies with exactly the four official commands');
    await processTelegramUpdate({ message: { chat: { id: 321 }, from: { id: 321 }, text: '/start' } }, radar);
    assert(sent.at(-1)?.text === helpText, '/start replies with the same four-command help structure');
    assert(TELEGRAM_COMMANDS.length === 4 && TELEGRAM_COMMANDS.map(item => item.command).join(',') === 'radar,news,users,help', 'Telegram popup menu contains only the four official commands');

    const timeoutMessages = [];
    await processTelegramUpdate({ message: { chat: { id: 322 }, from: { id: 322 }, text: '/radar' } }, {
        sendTelegramMessage: async (chatId, message) => { timeoutMessages.push({ chatId: String(chatId), message }); return true; },
        runScreener: () => new Promise(() => {}),
        radarTimeoutMs: 10
    });
    assert(timeoutMessages.length === 1 && timeoutMessages[0].message === RADAR_BUSY_MESSAGE, '/radar sends a friendly Telegram reply when screener execution times out');
}

function testCandlestickAiEngine() {
    const candles = [];
    let close = 1000;
    for (let i = 0; i < 230; i++) {
        const open = close;
        close += 1 + (i % 3) * 0.1;
        candles.push({ date: new Date(Date.UTC(2025, 0, i + 1)), open, high: close + 2, low: open - 2, close, volume: 100_000 + i * 10 });
    }
    const prediction = analyzeCandlesticks(candles);
    assert(FEATURE_NAMES.length === 11, 'Candlestick engine uses the declared OHLCV, volume, pattern and trend feature schema');
    assert(['STRONG BUY', 'BUY', 'NEUTRAL'].includes(prediction.decision), 'Candlestick engine returns a supported decision label');
    assert(prediction.decision === 'NEUTRAL' && prediction.confidencePct === null, 'Candlestick model without validated edge suppresses buy signal and unverified confidence');
    assert(prediction.targetPrice > candles.at(-1).close && prediction.stopLoss < candles.at(-1).close, 'Candlestick engine computes TP and SL from latest close');
    assert(prediction.targetRule.includes('10 sesi bursa'), 'Candlestick engine exposes its forward-label horizon');
    const reversal = candles.slice(0, 200).concat([
        { date: new Date(), open: 1002, high: 1004, low: 989, close: 990, volume: 100_000 },
        { date: new Date(), open: 988, high: 1006, low: 987, close: 1005, volume: 180_000 }
    ]);
    assert(getCandlePatterns(reversal, reversal.length - 1).bullishEngulfing === 1, 'Candlestick feature extractor detects a bullish engulfing pattern');
}

function testTelegramWebhookRequiresConfiguredSecret() {
    const previousSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    try {
        const router = require('./routes/stockRoutes');
        const routeLayer = router.stack.find(layer => layer.route?.path === '/telegram-webhook');
        let statusCode = 200;
        let responseBody = '';
        const response = {
            status(code) { statusCode = code; return this; },
            send(body) { responseBody = body; return this; }
        };
        routeLayer.route.stack[0].handle({ body: {}, get: () => undefined }, response);
        assert(statusCode === 401 && responseBody === 'Unauthorized', 'Telegram webhook fails closed when its required secret is missing');
    } finally {
        if (previousSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
        else process.env.TELEGRAM_WEBHOOK_SECRET = previousSecret;
    }
}

function testBacktestQuickRouteRejectsInvalidTicker() {
    const router = require('./routes/backtestRoutes');
    const routeLayer = router.stack.find(layer => layer.route?.path === '/quick/:ticker');
    let statusCode = 200;
    let body = null;
    const response = {
        status(code) { statusCode = code; return this; },
        json(value) { body = value; return this; }
    };
    routeLayer.route.stack[0].handle({ params: { ticker: '<script>' } }, response);
    assert(statusCode === 400 && body?.error === 'Kode emiten tidak valid.', 'Quick backtest API rejects malformed ticker codes before running the audit');
}

async function testTelegramConnectionGuards() {
    const sameOriginRequest = {
        ip: '127.0.0.1',
        get: name => ({ origin: 'http://localhost:3000', host: 'localhost:3000' }[name.toLowerCase()])
    };
    const crossOriginRequest = {
        get: name => ({ origin: 'https://attacker.example', host: 'radar-ai-beta.vercel.app' }[name.toLowerCase()])
    };
    const missingOriginRequest = { get: name => ({ host: 'radar-ai-beta.vercel.app' }[name.toLowerCase()]) };
    assert(isSameOriginRequest(sameOriginRequest), 'Telegram alert endpoints accept a request from the same origin');
    assert(!isSameOriginRequest(crossOriginRequest), 'Telegram alert endpoints reject cross-origin requests');
    assert(!isSameOriginRequest(missingOriginRequest), 'Telegram alert endpoints reject requests without an Origin header');
    assert(csvRow(['normal', 'say "hello"', 'line\nbreak']) === '"normal","say ""hello""","line break"\n', 'CSV export quotes cells and normalizes embedded line breaks');
    assert(csvRow(['=1+1', '+SUM(A1:A2)', '-cmd|x', '@formula', -125, '12.5%']) === `"'=1+1","'+SUM(A1:A2)","'-cmd|x","'@formula","-125","12.5%"\n`, 'CSV export neutralizes spreadsheet formulas while preserving numeric values');

    const priorVercel = process.env.VERCEL;
    try {
        delete process.env.VERCEL;
        const spoofedForwardedRequest = { get: name => name.toLowerCase() === 'x-forwarded-for' ? '198.51.100.9' : '', ip: '203.0.113.4', socket: { remoteAddress: '203.0.113.4' } };
        const actualAddressRequest = { get: () => '', ip: '203.0.113.4', socket: { remoteAddress: '203.0.113.4' } };
        assert(getClientIdentity(spoofedForwardedRequest) === getClientIdentity(actualAddressRequest), 'Rate-limit identity ignores untrusted X-Forwarded-For outside Vercel');
        process.env.VERCEL = '1';
        const trustedVercelRequest = { get: name => name.toLowerCase() === 'x-forwarded-for' ? '198.51.100.9' : '', ip: '203.0.113.4' };
        assert(getClientIdentity(trustedVercelRequest) !== getClientIdentity(actualAddressRequest), 'Rate-limit identity uses a valid Vercel forwarded client IP');
    } finally {
        if (priorVercel === undefined) delete process.env.VERCEL;
        else process.env.VERCEL = priorVercel;
    }

    const rateLimitKey = `test-${Date.now()}-${Math.random()}`;
    assert(await allowRateLimitedRequest(sameOriginRequest, rateLimitKey, { limit: 1, windowSeconds: 60 }), 'Telegram side-effect rate limiter allows the first request');
    assert(!await allowRateLimitedRequest(sameOriginRequest, rateLimitKey, { limit: 1, windowSeconds: 60 }), 'Telegram side-effect rate limiter blocks repeated requests');

    const router = require('./routes/stockRoutes');
    const setupRoute = router.stack.find(layer => layer.route?.path === '/telegram/configure-webhook');
    let setupStatus = 200;
    const setupResponse = { status(code) { setupStatus = code; return this; }, json() { return this; } };
    await setupRoute.route.stack[0].handle({ get: () => undefined }, setupResponse);
    assert(setupStatus === 401, 'Telegram webhook setup endpoint fails closed without CRON_SECRET authorization');
}

async function testSharedResponseCache() {
    const previousUrl = process.env.KV_REST_API_URL;
    const previousToken = process.env.KV_REST_API_TOKEN;
    const previousVercel = process.env.VERCEL;
    const previousNodeEnv = process.env.NODE_ENV;
    const previousFetch = global.fetch;
    const sharedValues = new Map();
    const rateCounts = new Map();
    process.env.KV_REST_API_URL = 'https://redis.example.test';
    process.env.KV_REST_API_TOKEN = 'test-kv-secret';
    delete process.env.VERCEL;
    process.env.NODE_ENV = 'test';
    clearSharedCacheForTests();

    global.fetch = async (url, options) => {
        const command = JSON.parse(options.body);
        let result = null;
        if (command[0] === 'GET') {
            result = sharedValues.get(command[1]) ?? null;
        } else if (command[0] === 'SET') {
            const key = command[1];
            if (command.includes('NX')) {
                if (!sharedValues.has(key)) {
                    sharedValues.set(key, command[2]);
                    result = 'OK';
                }
            } else {
                sharedValues.set(key, command[2]);
                result = 'OK';
            }
        } else if (command[0] === 'EVAL' && String(command[1]).includes('INCR')) {
            const key = command[3];
            const count = (rateCounts.get(key) || 0) + 1;
            rateCounts.set(key, count);
            result = count <= Number(command[5]) ? 1 : 0;
        } else if (command[0] === 'EVAL') {
            const key = command[3];
            if (sharedValues.get(key) === command[4]) sharedValues.delete(key);
            result = 1;
        }
        return { ok: true, json: async () => ({ result }), url: String(url) };
    };

    try {
        let loads = 0;
        const first = await getOrLoadShared('tests:shared-cache-fresh', { ttlSeconds: 30 }, async () => ({ value: ++loads }));
        const second = await getOrLoadShared('tests:shared-cache-fresh', { ttlSeconds: 30 }, async () => ({ value: ++loads }));
        assert(first.value.value === 1 && second.value.value === 1 && loads === 1, 'Shared response cache reuses a fresh result across repeated reads');
        assert(first.dataFreshness.state === 'fresh' && Number.isFinite(Date.parse(first.dataFreshness.asOf)), 'Shared cache returns explicit freshness metadata');
        clearSharedCacheForTests();
        const crossInstance = await getOrLoadShared('tests:shared-cache-fresh', { ttlSeconds: 30 }, async () => ({ value: ++loads }));
        assert(crossInstance.value.value === 1 && loads === 1, 'A cold function instance can reuse the value persisted in shared Redis');

        const staleKey = 'tests:shared-cache-stale';
        await getOrLoadShared(staleKey, { ttlSeconds: 1, staleSeconds: 60, allowStale: true }, async () => ({ price: 123 }));
        const realNow = Date.now;
        Date.now = () => realNow() + 2000;
        try {
            const stale = await getOrLoadShared(staleKey, { ttlSeconds: 1, staleSeconds: 60, allowStale: true, refresh: true }, async () => { throw new Error('provider down'); });
            assert(stale.dataFreshness.state === 'stale' && stale.value.price === 123, 'Context cache can return stale data with an explicit stale marker during provider failure');
            let stalePriceRejected = false;
            try {
                await getOrLoadShared(staleKey, { ttlSeconds: 1, staleSeconds: 0, allowStale: false, refresh: true }, async () => { throw new Error('provider down'); });
            } catch { stalePriceRejected = true; }
            assert(stalePriceRejected, 'Stale data is rejected when a route does not allow stale values');
        } finally {
            Date.now = realNow;
        }

        let embeddedStaleRejected = false;
        try {
            await getOrLoadShared('tests:embedded-stale-too-old', { ttlSeconds: 60, staleSeconds: 300, allowStale: true }, async () => ({
                news: [{ title: 'Old item' }],
                dataFreshness: { state: 'stale', asOf: new Date(Date.now() - 10 * 60 * 1000).toISOString() }
            }));
        } catch { embeddedStaleRejected = true; }
        assert(embeddedStaleRejected, 'Embedded stale data older than the configured stale window is rejected');

        const mockRequest = { ip: '203.0.113.77', get: () => '' };
        function mockResponse() {
            return {
                statusCode: 200,
                body: null,
                headers: {},
                status(code) { this.statusCode = code; return this; },
                set(name, value) { this.headers[name] = value; return this; },
                json(body) { this.body = body; return this; }
            };
        }
        const limitedOptions = { cacheKey: 'tests:route-rate-limit', route: 'tests-shared-route', limit: 1, ttlSeconds: 30 };
        const firstResponse = mockResponse();
        await respondWithSharedCache(mockRequest, firstResponse, limitedOptions, async () => ({ rows: [1] }));
        const secondResponse = mockResponse();
        await respondWithSharedCache(mockRequest, secondResponse, limitedOptions, async () => ({ rows: [2] }));
        assert(firstResponse.statusCode === 200 && secondResponse.statusCode === 429 && secondResponse.headers['Retry-After'] === '60', 'Per-IP route limiting still applies when the shared response is cached');

        const networkBrokenFetch = global.fetch;
        global.fetch = async () => { throw new Error('Redis unavailable'); };
        const localKey = 'tests:local-fresh-fallback';
        clearSharedCacheForTests();
        global.fetch = networkBrokenFetch;
        await getOrLoadShared(localKey, { ttlSeconds: 30 }, async () => ({ ok: true }));
        global.fetch = async () => { throw new Error('Redis unavailable'); };
        const localFresh = await getOrLoadShared(localKey, { ttlSeconds: 30 }, async () => ({ ok: false }));
        assert(localFresh.value.ok === true && localFresh.dataFreshness.state === 'fresh', 'A valid fresh local cache survives a temporary KV outage');
        const forcedLocalFresh = await getOrLoadShared(localKey, { ttlSeconds: 30, refresh: true }, async () => ({ ok: false }));
        assert(forcedLocalFresh.value.ok === true && forcedLocalFresh.dataFreshness.state === 'fresh', 'A forced refresh still serves a fresh local copy when KV is unreachable');

        clearSharedCacheForTests();
        process.env.VERCEL = '1';
        let closedOnColdKvFailure = false;
        try {
            await getOrLoadShared('tests:production-kv-failure', { ttlSeconds: 30 }, async () => ({ ok: true }));
        } catch (error) {
            closedOnColdKvFailure = error?.code === 'CACHE_UNAVAILABLE';
        }
        assert(closedOnColdKvFailure, 'Production cache fails closed when KV is unavailable and no fresh local copy exists');
    } finally {
        clearSharedCacheForTests();
        global.fetch = previousFetch;
        if (previousUrl === undefined) delete process.env.KV_REST_API_URL; else process.env.KV_REST_API_URL = previousUrl;
        if (previousToken === undefined) delete process.env.KV_REST_API_TOKEN; else process.env.KV_REST_API_TOKEN = previousToken;
        if (previousVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = previousVercel;
        if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv;
    }
}

async function testAutomaticCorporateNewsAlerts() {
    const now = Date.now();
    const recentAcquisition = { title: 'Emiten akuisisi perusahaan energi', ticker: 'ABCD', source: 'Media A', link: 'https://example.com/a', pubDate: new Date(now - 60_000).toISOString() };
    const recentRightsIssue = { title: 'Perseroan umumkan HMETD rights issue', ticker: 'EFGH', source: 'Media B', link: 'https://example.com/b', pubDate: new Date(now - 2 * 60 * 60 * 1000).toISOString() };
    const oldMerger = { title: 'Rencana merger dua emiten', pubDate: new Date(now - 48 * 60 * 60 * 1000).toISOString() };
    const unrelated = { title: 'Emiten umumkan buyback saham', pubDate: new Date(now - 60_000).toISOString() };
    assert(isAutomaticNewsAlert(recentAcquisition), 'Automatic Telegram news accepts acquisition headlines');
    assert(isAutomaticNewsAlert(recentRightsIssue), 'Automatic Telegram news accepts HMETD and rights issue headlines');
    assert(!isAutomaticNewsAlert(unrelated), 'Automatic Telegram news excludes buyback and unrelated corporate actions');
    const filtered = filterAutomaticNewsWindow([recentAcquisition, recentRightsIssue, oldMerger, unrelated], now);
    assert(filtered.length === 2 && filtered.every(isAutomaticNewsAlert), 'Automatic Telegram news keeps only eligible items published within the scan window');
    const batch = formatNewsAlertBatch([recentAcquisition, recentRightsIssue, unrelated]);
    assert(batch.includes('AKUISISI & RIGHTS ISSUE (2)') && batch.includes('$ABCD') && batch.includes('$EFGH') && !batch.includes('buyback'), 'Automatic news formatter groups only eligible headlines into one compact Telegram message');

    const previousUrl = process.env.KV_REST_API_URL;
    const previousToken = process.env.KV_REST_API_TOKEN;
    const previousFetch = global.fetch;
    const redisCommands = [];
    process.env.KV_REST_API_URL = 'https://redis.example.test';
    process.env.KV_REST_API_TOKEN = 'test-kv-secret';
    global.fetch = async (_url, options) => {
        const command = JSON.parse(options.body);
        redisCommands.push(command);
        const result = command[0] === 'SET' ? (redisCommands.filter(row => row[0] === 'SET').length === 1 ? 'OK' : null) : 1;
        return { ok: true, json: async () => ({ result }) };
    };
    try {
        const key = `test:auto-news:${now}`;
        assert(await claimAlert(key), 'Automatic alert dedupe claims a news item using shared Redis');
        assert(!(await claimAlert(key)), 'Automatic alert dedupe suppresses an already claimed news item');
        await releaseAlert(key);
        assert(redisCommands.some(command => command[0] === 'SET' && command.includes('NX') && command.includes('EX')) && redisCommands.some(command => command[0] === 'DEL'), 'Automatic alert dedupe uses atomic Redis SET NX EX and supports release');
    } finally {
        global.fetch = previousFetch;
        if (previousUrl === undefined) delete process.env.KV_REST_API_URL; else process.env.KV_REST_API_URL = previousUrl;
        if (previousToken === undefined) delete process.env.KV_REST_API_TOKEN; else process.env.KV_REST_API_TOKEN = previousToken;
    }
}

async function testTelegramAdminAndCorporateNews() {
    const previousAdminId = process.env.TELEGRAM_ADMIN_CHAT_ID;
    process.env.TELEGRAM_ADMIN_CHAT_ID = '900';
    const sent = [];
    const tracked = [];
    const dependencies = {
        recordTelegramUser: async message => tracked.push(message.from.id),
        sendTelegramMessage: async (chatId, text) => { sent.push({ chatId: String(chatId), text }); return true; },
        listTelegramUsers: async () => ({ available: true, users: [{ userId: '900', username: 'admin', firstName: 'Bot', lastName: 'Admin', lastInteractionAt: '2026-09-24T00:00:00.000Z' }] })
    };
    const makeUpdate = (id, text, date = Math.floor(Date.now() / 1000)) => ({ message: { chat: { id }, from: { id, username: `user${id}`, first_name: 'Test' }, date, text } });
    try {
        await processTelegramUpdate(makeUpdate(12, '/users'), dependencies);
        assert(sent.at(-1)?.chatId === '12' && sent.at(-1)?.text.includes('hanya tersedia untuk admin'), 'Non-admin /users request is politely denied');

        await processTelegramUpdate(makeUpdate(900, '/users'), dependencies);
        assert(sent.at(-1)?.text.includes('Total pengguna unik: 1') && sent.at(-1)?.text.includes('@admin'), 'Admin /users lists the unique user directory');
        assert(sent.at(-1)?.text.includes(`${formatJakartaDateTime('2026-09-24T00:00:00.000Z')} WIB`), 'Admin user list includes last interaction time in WIB');

        const today = formatJakartaDate();
        const todayAt = new Date(`${today}T12:00:00+07:00`).toISOString();
        const yesterdayAt = new Date(Date.now() - 2 * 86400000).toISOString();
        dependencies.fetchMarketNews = async () => ({ news: [
            { ticker: 'BBCA', title: 'Akuisisi bisnis strategis diumumkan', pubDate: todayAt, link: 'https://example.test/acquisition' },
            { ticker: 'BBRI', title: 'Laba kuartalan meningkat', pubDate: todayAt, link: 'https://example.test/earnings' }
        ] });
        dependencies.fetchMaDeals = async () => ({ deals: [
            { tickers: ['TLKM'], title: 'Rencana tender offer untuk emiten', pubDate: yesterdayAt, link: 'https://example.test/old' }
        ] });
        await processTelegramUpdate(makeUpdate(12, '/news'), dependencies);
        assert(sent.at(-1)?.text.includes('$BBCA') && sent.at(-1)?.text.includes('Akuisisi') && !sent.at(-1)?.text.includes('Laba kuartalan'), '/news includes only today’s strategic corporate-action headlines');
        assert(!sent.at(-1)?.text.includes('$TLKM'), '/news excludes strategic corporate-action headlines from prior Jakarta dates');

        dependencies.fetchMarketNews = async () => ({ news: [{ title: 'Pasar bergerak stabil', pubDate: todayAt }] });
        dependencies.fetchMaDeals = async () => ({ deals: [] });
        await processTelegramUpdate(makeUpdate(12, '/news'), dependencies);
        assert(sent.at(-1)?.text === 'Saat ini belum ada berita akuisisi atau rights issue terbaru hari ini.', '/news distinguishes an empty acquisition and rights issue result');

        dependencies.fetchMarketNews = async () => { throw new Error('market feed unavailable'); };
        dependencies.fetchMaDeals = async () => { throw new Error('deals feed unavailable'); };
        await processTelegramUpdate(makeUpdate(12, '/news'), dependencies);
        assert(sent.at(-1)?.text.includes('Sumber berita sedang mengalami kendala'), '/news reports provider failures instead of claiming there is no news');
        assert(tracked.length === 5 && tracked[0] === 12 && tracked[1] === 900, 'Each incoming command is tracked before access control');

        const redisTimeoutMessages = [];
        await processTelegramUpdate(makeUpdate(900, '/users'), {
            recordTelegramUser: () => new Promise(() => {}),
            listTelegramUsers: async () => ({ available: true, users: [] }),
            sendTelegramMessage: async (chatId, text) => { redisTimeoutMessages.push(text); return true; }
        });
        assert(redisTimeoutMessages.some(message => message.includes('Total pengguna unik: 0')), 'Telegram admin command continues after a stalled Redis user-record operation times out');
    } finally {
        if (previousAdminId === undefined) delete process.env.TELEGRAM_ADMIN_CHAT_ID;
        else process.env.TELEGRAM_ADMIN_CHAT_ID = previousAdminId;
    }
}

async function testStockbitFeed() {
    const previousToken = process.env.SEKURITAS_AUTH_TOKEN;
    const previousFetch = global.fetch;
    const requests = [];
    process.env.SEKURITAS_AUTH_TOKEN = 'unit-test-bearer';
    _clearCacheForTests();
    global.fetch = async (url, options) => {
        requests.push({ url: String(url), options });
        const parsedUrl = new URL(String(url));
        assert(parsedUrl.origin === 'https://exodus.stockbit.com' && parsedUrl.pathname === '/order-trade/broker/top', 'Stockbit feed uses the configured broker-top endpoint');
        return { ok: true, status: 200, json: async () => ({ data: {
            symbol: 'BBCA', date: '2026-09-23',
            brokers_buy: [
                { code: 'YP', net_value: 600, lot: 100, avg_price: 1000 },
                { code: 'CC', net_value: 300, lot: 50, avg_price: 1000 },
                { code: 'MG', net_value: 100, lot: 20, avg_price: 1000 }
            ],
            brokers_sell: [
                { code: 'AK', net_value: 500, lot: 80, avg_price: 1000 },
                { code: 'ZP', net_value: 200, lot: 40, avg_price: 1000 },
                { code: 'BK', net_value: 200, lot: 40, avg_price: 1000 }
            ],
            order_book: { total_bid_volume: 300, total_offer_volume: 100 },
            running_trade_frequency_per_minute: 60,
            average_daily_turnover: 21_000_000_000
        } }) };
    };
    try {
        const feed = await fetchBrokerTop('bbca');
        assert(feed?.dataSource === 'STOCKBIT' && feed.ticker === 'BBCA' && feed.status === 'BIG ACCUMULATION', 'Stockbit broker feed parses real-schema data and classifies accumulation');
        assert(feed?.orderBook?.totalBidVolume === 300 && feed.runningTradeFrequencyPerMinute === 60, 'Stockbit microstructure metrics are normalized for strict strategy filters');
        assert(requests[0].options.headers.Authorization === 'Bearer unit-test-bearer', 'Stockbit requests use the Bearer Authorization header');
        assert(!requests[0].url.includes('unit-test-bearer'), 'Stockbit bearer token is never placed in the request URL');
        assert(new URL(requests[0].url).searchParams.get('symbol') === 'BBCA', 'Stockbit broker-top request is scoped to the validated ticker');
        const periodSummary = await fetchBroksum('BBCA', { startDate: '2026-09-22', endDate: '2026-09-23' });
        assert(periodSummary.dataSource === 'STOCKBIT' && periodSummary.buyers.length > 0 && periodSummary.sellers.length > 0, 'Broksum route response maps Stockbit buyers and sellers');
        assert(parseStockbitResponse({ data: { symbol: 'BBRI', brokers_buy: [], brokers_sell: [] } }, 'BBCA') === null, 'Stockbit feed rejects a response for a different issuer');
        assert(parseStockbitResponse({ data: { brokers_buy: [], brokers_sell: [] } }, 'BBCA') === null, 'Stockbit feed rejects broker data without issuer identity');
    } finally {
        global.fetch = previousFetch;
        if (previousToken === undefined) delete process.env.SEKURITAS_AUTH_TOKEN;
        else process.env.SEKURITAS_AUTH_TOKEN = previousToken;
        _clearCacheForTests();
    }
    const token = process.env.SEKURITAS_AUTH_TOKEN;
    delete process.env.SEKURITAS_AUTH_TOKEN;
    try {
        assert(await fetchBrokerTop('BBCA') === null, 'Stockbit feed fails closed when Bearer token is missing');
        const emptyResponse = await fetchBroksum('BBCA', { startDate: '2026-09-22', endDate: '2026-09-23' });
        assert(emptyResponse.dataSource === 'STOCKBIT_UNAVAILABLE' && emptyResponse.buyers.length === 0, 'Missing token returns empty broksum arrays for UI Wait & See');
    } finally {
        if (token !== undefined) process.env.SEKURITAS_AUTH_TOKEN = token;
    }

    process.env.SEKURITAS_AUTH_TOKEN = 'invalid-test-bearer';
    global.fetch = async () => ({ ok: false, status: 401 });
    try {
        assert(await fetchBrokerTop('BBCA') === null, 'Stockbit 401/expired token returns empty data instead of throwing');
    } finally {
        global.fetch = previousFetch;
        if (previousToken === undefined) delete process.env.SEKURITAS_AUTH_TOKEN;
        else process.env.SEKURITAS_AUTH_TOKEN = previousToken;
        _clearCacheForTests();
    }
}

async function runAllTests() {
    console.log('════════════════════════════════════════════════════════════════');
    console.log('   RADAR-AI COMPREHENSIVE AUTOMATED VERIFICATION TEST SUITE     ');
    console.log('════════════════════════════════════════════════════════════════\n');

    await testTelegramConnectionGuards();
    await testSharedResponseCache();
    await testAutomaticCorporateNewsAlerts();

    // ── 1. Unit Tests: sanitizeTicker ───────────────────────────
    console.log('▶ [1/7] Testing utils.sanitizeTicker...');
    assert(sanitizeTicker('$BBCA') === 'BBCA', 'Strips $ prefix ($BBCA -> BBCA)');
    assert(sanitizeTicker('bbca') === 'BBCA', 'Uppercases ticker (bbca -> BBCA)');
    assert(sanitizeTicker('^JKSE') === 'IHSG', 'Maps ^JKSE to IHSG');
    assert(sanitizeTicker('IHSG.JK') === 'IHSG', 'Maps IHSG.JK to IHSG');
    assert(sanitizeTicker('  $tlkm  ') === 'TLKM', 'Trims whitespace and $ (  $tlkm   -> TLKM)');
    assert(sanitizeTicker('ASII.JK') === 'ASII', 'Strips .JK suffix (ASII.JK -> ASII)');
    assert(sanitizeTicker('') === '', 'Handles empty string gracefully');

    // ── 2. Unit Tests: searchService ─────────────────────────────
    console.log('\n▶ [2/7] Testing searchService.search_stocks...');
    const bbcaSuggest = search_stocks('$BBCA');
    assert(bbcaSuggest.length > 0 && bbcaSuggest[0].ticker === 'BBCA', 'Search with $ prefix ($BBCA) finds BBCA');

    const ihsgSuggest = search_stocks('IHSG');
    assert(ihsgSuggest.length > 0 && ihsgSuggest[0].ticker === 'IHSG' && ihsgSuggest[0].name.includes('Indeks Harga Saham Gabungan'), 'Search for IHSG returns market index metadata, not fake PT');

    const unknownSuggest = search_stocks('ZZZZNOTEXIST');
    assert(unknownSuggest.length === 0, 'Unknown query returns empty array instead of fake emiten');

    console.log('\n▶ Testing Telegram news alert formatting...');
    assert(classifyNewsSentiment({ title: 'Laba tumbuh dan dividen meningkat' }).label === 'Bullish', 'News alert recognizes positive headline sentiment');
    assert(classifyNewsSentiment({ title: 'Emiten catat rugi dan saham turun' }).label === 'Bearish', 'News alert recognizes negative headline sentiment');
    assert(classifyNewsSentiment({ title: 'Emiten umumkan akuisisi' }).label === 'Netral / perlu verifikasi', 'News alert avoids assuming M&A is bullish');
    for (const keyword of ['akuisisi', 'acquisition', 'merger', 'pengambilalihan', 'tender offer', 'buyback', 'divestasi', 'right issue', 'rights issue']) {
        assert(isStrategicCorporateAction({ title: `Berita ${keyword} emiten` }), `Strategic news filter accepts keyword: ${keyword}`);
    }
    assert(!isStrategicCorporateAction({ title: 'Laba meningkat dan dividen dibagikan', category: 'Aksi Korporasi' }), 'Strategic news filter rejects non-M&A sentiment even under broad corporate category');
    assert(findNewNewsItems([{ title: 'existing' }], []).length === 0, 'Cold-start feed establishes a baseline without sending a notification burst');
    assert(findNewNewsItems([{ title: 'new' }, { title: 'old' }], [{ title: 'old' }]).length === 1, 'Only items added since the previous feed poll trigger alerts');
    assert(extractNewsTicker('Kredit Bank Tumbuh Agustus, BI Sebut Permintaan Naik!') === null, 'Ticker parser ignores ordinary title-case words');
    assert(extractNewsTicker('Buka Suara, Guna Memperkuat Sektor') === null, 'Ticker parser does not treat short common words as issuer names');
    assert(extractNewsTicker('Astra (ASII) Bakal Fokus ke 3 Segmen') === 'ASII', 'Ticker parser resolves an explicitly formatted issuer code');
    const formattedAlert = formatNewsAlert({ ticker: 'BBRI', title: 'Laba tumbuh', link: 'https://example.com/news' });
    assert(formattedAlert.includes('Emiten: $BBRI') && formattedAlert.includes('Link: https://example.com/news'), 'News alert includes issuer and source link');
    const { generateScreenerSignal, resolveEntryFillPrice, resolveIntradayExit, advanceTrailingStop } = require('./services/backtestEngine');
    const historicalBars = Array.from({ length: 20 }, (_, index) => ({ date: `2026-01-${String(index + 1).padStart(2, '0')}`, open: 100, high: 105, low: 99, close: index === 19 ? 104 : 100, volume: index === 19 ? 200 : 100 }));
    assert(generateScreenerSignal('DAYTRADE', historicalBars, 19), 'Historical screener backtest accepts positive change above +2% with volatility and volume');
    assert(!generateScreenerSignal('DAYTRADE', historicalBars.map((bar, index) => index === 19 ? { ...bar, close: 90 } : bar), 19), 'Historical daytrade backtest rejects negative price change');
    assert(!generateScreenerSignal('DAYTRADE', historicalBars.map((bar, index) => index === 19 ? { ...bar, close: 102 } : bar), 19), 'Historical daytrade backtest rejects change exactly +2%');
    assert(generateScreenerSignal('DAYTRADE', historicalBars.map((bar, index) => index === 19 ? { ...bar, close: 102.01 } : bar), 19), 'Historical daytrade backtest accepts change strictly above +2%');
    assert(!generateScreenerSignal('DAYTRADE', historicalBars.map((bar, index) => index === 19 ? { ...bar, volume: 180 } : bar), 19), 'Historical screener backtest respects strict volume threshold');
    assert(generateScreenerSignal('SWING', historicalBars.map((bar, index) => ({ ...bar, high: 110, close: index === 19 ? 106 : 100 })), 19), 'Historical swing backtest uses only available moving-average and volume data');

    const signalBar = { date: '2026-01-20', close: 100 };
    const nextSession = { date: '2026-01-21', open: 108, high: 109, low: 107, close: 108 };
    assert(resolveEntryFillPrice(signalBar, nextSession) === 108, 'Backtest enters at the next session open, not the signal candle close');
    assert(resolveEntryFillPrice(signalBar, null) === null && resolveEntryFillPrice(signalBar, { open: 0 }) === null, 'Backtest refuses a missing or invalid next-session fill');
    const collisionPosition = { entryPrice: 100, stopLoss: 95, takeProfit: 105 };
    const collisionBar = { high: 106, low: 94 };
    const collisionExit = resolveIntradayExit(collisionPosition, collisionBar, 5, 5);
    assert(collisionExit?.exitPrice === 95 && collisionExit.exitReason.startsWith('STOP LOSS'), 'Backtest resolves same-day stop/target collision conservatively as stop loss');
    assert(resolveIntradayExit(collisionPosition, { open: 90, high: 93, low: 89 }, 5, 5)?.exitPrice === 90, 'Backtest models a stop gap at the worse next-session open');
    assert(resolveIntradayExit(collisionPosition, { open: 106, high: 108, low: 105 }, 5, 5)?.exitPrice === 106, 'Backtest models a take-profit gap at the next-session open');
    const trailingPosition = { entryPrice: 100, stopLoss: 95, takeProfit: 120, highestPriceSinceEntry: 100 };
    const highThenLowUnknownBar = { high: 110, low: 97 };
    assert(resolveIntradayExit(trailingPosition, highThenLowUnknownBar, 20, 5) === null, 'A new same-candle trailing stop is not retroactively applied to that candle low');
    assert(advanceTrailingStop(trailingPosition, highThenLowUnknownBar, 5) === 104.5, 'Intraday high advances the trailing stop for subsequent candles');
    assert(resolveIntradayExit(trailingPosition, { high: 106, low: 104 }, 20, 5)?.exitPrice === 104.5, 'Advanced trailing stop is enforced on the following candle');

    console.log('\n▶ Testing strict screener eligibility and null-data handling...');
    const strictBsjp = { isCurrentJakartaDay: true, close: 98, high: 100, tickSize: 1, volumeToday: 151, ma5Volume: 100, rsi: 60 };
    assert(isStrictBsjpEligible(strictBsjp), 'BSJP accepts Yahoo candle, 1.5x volume spike, and RSI 50-70');
    assert(isStrictBsjpEligible({ ...strictBsjp, broksum: null }), 'BSJP does not require broker-summary data');
    assert(!isStrictBsjpEligible({ ...strictBsjp, volumeToday: 150 }), 'BSJP requires volume strictly greater than 1.5x MA5');
    assert(!isStrictBsjpEligible({ ...strictBsjp, rsi: 49.9 }), 'BSJP rejects RSI below 50');
    assert(!isStrictBsjpEligible({ ...strictBsjp, rsi: 70.1 }), 'BSJP rejects RSI above 70');
    assert(!isStrictBsjpEligible({ ...strictBsjp, close: 97.9 }), 'BSJP rejects a close more than two ticks below the high');
    assert(!isStrictBsjpEligible(null), 'BSJP safely rejects null market data');
    const strictBpjp = { isCurrentJakartaDay: true, open: 101, previousClose: 100, close: 103 };
    assert(isStrictBpjpEligible(strictBpjp), 'BPJP accepts 1% gap-up with bullish candle without order-book/news data');
    assert(!isStrictBpjpEligible({ ...strictBpjp, open: 100.99 }), 'BPJP rejects a gap below 1%');
    assert(!isStrictBpjpEligible({ ...strictBpjp, open: 104 }), 'BPJP rejects a gap above 3%');
    assert(!isStrictBpjpEligible({ ...strictBpjp, close: 100 }), 'BPJP rejects a non-bullish candle when change is not above 2%');
    assert(isStrictBpjpEligible({ ...strictBpjp, close: 102.01 }), 'BPJP accepts change greater than 2%');
    assert(!isStrictBpjpEligible(undefined), 'BPJP safely rejects missing market data');
    const strictIntraday = { isCurrentJakartaDay: true, high: 104, low: 100, volumeToday: 181, ma5Volume: 100 };
    assert(isStrictIntradayEligible(strictIntraday), 'Scalping/Daytrade accepts >3% daily volatility and >1.8x MA5 volume');
    assert(isScalpingOpeningSurgeEligible(strictIntraday, 2.01), 'Opening Surge requires a valid intraday setup and change strictly above +2%');
    assert(!isScalpingOpeningSurgeEligible(strictIntraday, 2), 'Opening Surge rejects change exactly +2%');
    assert(!isScalpingOpeningSurgeEligible(strictIntraday, 0), 'Opening Surge rejects neutral change');
    assert(!isScalpingOpeningSurgeEligible(strictIntraday, -1), 'Opening Surge rejects negative change');
    assert(isBullishIntradaySurgeEligible(strictIntraday, 2.01), 'All intraday surge strategies accept only change strictly greater than +2%');
    assert(!isBullishIntradaySurgeEligible(strictIntraday, 2), 'All intraday surge strategies reject change exactly +2%');
    assert(!isBullishIntradaySurgeEligible(strictIntraday, 0), 'All intraday surge strategies reject a neutral change');
    assert(!isBullishIntradaySurgeEligible(strictIntraday, -8.55), 'All intraday surge strategies reject sharp negative change');
    assert(!isBullishIntradaySurgeEligible(strictIntraday, -6.32), 'All intraday surge strategies reject negative change');
    assert(!isStrictIntradayEligible({ ...strictIntraday, high: 103 }), 'Scalping/Daytrade requires volatility strictly above 3%');
    assert(!isStrictIntradayEligible({ ...strictIntraday, volumeToday: 180 }), 'Scalping/Daytrade requires volume strictly above 1.8x MA5');
    assert(!isStrictIntradayEligible([]), 'Intraday safely rejects empty-array market data');
    const datasetHeader = ['ticker', 'date', 'open', 'high', 'low', 'close', 'volume', 'labelWin'];
    const validDatasetRow = { ticker: 'BBCA', date: '2026-01-02', open: 100, high: 110, low: 95, close: 105, volume: 1000, labelWin: 1 };
    const datasetQuality = validateDatasetQuality([validDatasetRow, { ...validDatasetRow }], datasetHeader, { minimumRows: 1, minimumTickers: 1, minimumBytes: 1 });
    assert(!datasetQuality.ok && datasetQuality.duplicateKeys === 1, 'Candlestick dataset quality gate rejects duplicate ticker/date bars');
    const invalidDatasetQuality = validateDatasetQuality([{ ...validDatasetRow, high: 90 }], datasetHeader, { minimumRows: 1, minimumTickers: 1, minimumBytes: 1 });
    assert(!invalidDatasetQuality.ok && invalidDatasetQuality.invalidRows === 1, 'Candlestick dataset quality gate rejects impossible OHLC ranges');
    const patternHeader = [...datasetHeader, 'hammer', 'morningStar'];
    const unsupportedPatternQuality = validateDatasetQuality([{ ...validDatasetRow, hammer: 1, morningStar: 0 }], patternHeader, { minimumRows: 1, minimumTickers: 1, minimumBytes: 1, minimumPatternSamples: 2 });
    assert(!unsupportedPatternQuality.ok && unsupportedPatternQuality.issues.some(issue => issue.includes('pattern samples below')), 'Candlestick quality gate blocks publication when a pattern sample count is under minimum');
    assert(findUnderSupportedPatterns({ hammer: 2200, threeWhiteSoldiers: 906 }, 2000).map(([pattern]) => pattern).join(',') === 'threeWhiteSoldiers', 'Retraining reports under-supported patterns without publishing an unqualified model');
    assert(!isStrictBsjpEligible({ ...strictBsjp, isCurrentJakartaDay: false }), 'BSJP rejects stale Yahoo daily candle');
    assert(!isStrictBpjpEligible({ ...strictBpjp, isCurrentJakartaDay: false }), 'BPJP rejects stale Yahoo daily candle');
    assert(!isStrictIntradayEligible({ ...strictIntraday, isCurrentJakartaDay: false }), 'Scalping/Daytrade rejects stale Yahoo daily candle');
    const emptyCommandMessages = await testEmptyTelegramCommands();
    const batchMessage = formatScreenerAlertBatch([
        { strategy: 'BSJP', row: { ticker: 'BBCA', price: 1000, changePct: '2.10', targetProfit: 1050, stopLoss: 980 } },
        { strategy: 'BSJP', row: { ticker: 'BBRI', price: 2000, changePct: '2.50', targetProfit: 2100, stopLoss: 1950 } },
        { strategy: 'DAYTRADE', row: { ticker: 'TLKM', price: 3000, changePct: '3.00', targetProfit: 3150, stopLoss: 2900 } }
    ]);
    assert(batchMessage.includes('MASTER RADAR') && batchMessage.includes('BSJP') && batchMessage.includes('DAYTRADE') && ['BBCA', 'BBRI', 'TLKM'].every(ticker => batchMessage.includes(ticker)), 'Screener Telegram alert formatter groups multiple tickers and strategies into one Master Radar message');
    await testRadarCommand();
    testCandlestickAiEngine();
    testTelegramWebhookRequiresConfiguredSecret();
    testBacktestQuickRouteRejectsInvalidTicker();
    await testTelegramUserStore();
    await testTelegramAdminAndCorporateNews();
    assert(emptyCommandMessages.length === 0, 'Legacy standalone screener commands are no longer handled');
    assert(formatScreenerRows('test', null) === STRICT_EMPTY_ALERT && formatScreenerRows('test', [null]) === STRICT_EMPTY_ALERT, 'Telegram formatting handles null and malformed candidate arrays');

    // ── 3. Unit Tests: marketDataService ─────────────────────────
    console.log('\n▶ [3/7] Testing marketDataService...');
    const bbcaQuote = await get_stock_price('BBCA');
    assert(bbcaQuote && bbcaQuote.lastPrice > 0, `Fetch quote for BBCA (price: Rp ${bbcaQuote?.lastPrice})`);

    const ihsgQuote = await get_stock_price('IHSG');
    assert(ihsgQuote && ihsgQuote.lastPrice > 0, `Fetch quote for IHSG index (quote: ${ihsgQuote?.lastPrice})`);

    const YahooFinance = require('yahoo-finance2').default;
    const quoteFixture = YahooFinance.prototype.quote;
    _clearMarketDataCacheForTests();
    YahooFinance.prototype.quote = async () => { throw new Error('Mock Yahoo Finance outage'); };
    try {
        const degradedIndices = await get_market_indices();
        assert(degradedIndices.is_live === false && degradedIndices.status === 'degraded' && Number.isFinite(Date.parse(degradedIndices.last_updated)), 'Yahoo Finance outage returns explicit degraded index state with last-updated timestamp');
    } finally {
        YahooFinance.prototype.quote = quoteFixture;
        _clearMarketDataCacheForTests();
    }

    const indices = await get_market_indices();
    assert(indices && indices.ihsg && indices.ihsg.price > 0, `Fetch market indices (IHSG: ${indices?.ihsg?.price})`);
    assert(indices && indices.usdidr && indices.usdidr.price > 0, `Market indices contains valid USD/IDR: ${indices?.usdidr?.price}`);

    // ── 4. Unit Tests: technicalService ──────────────────────────
    console.log('\n▶ [4/7] Testing technicalService (Node.js engine)...');
    const startTa = Date.now();
    const taBbca = await get_technical_indicators('BBCA');
    const taDuration = Date.now() - startTa;
    assert(taBbca && taBbca.supertrend && taBbca.rsi14 > 0 && taBbca.macd_line !== undefined, `Calculate indicators for BBCA completed in ${taDuration}ms`);
    assert(taBbca.supertrend.direction === 1 || taBbca.supertrend.direction === -1, `Supertrend direction is valid: ${taBbca.supertrend.direction} (isBullish: ${taBbca.supertrend.isBullish})`);
    assert(taBbca.engine === 'nodejs' || taBbca.engine === 'python', `Engine used: ${taBbca.engine}`);

    // ── 5. Integration Tests: stockService ───────────────────────
    console.log('\n▶ [5/7] Testing stockService.analyzeStock...');
    const validModalQuote = { lastPrice: 100, high: 105, low: 95, volume: 1000 };
    assert(hasUsableRealtimeData(validModalQuote), 'Detail modal accepts complete, positive OHLCV quote data');
    assert(!hasUsableRealtimeData({ ...validModalQuote, lastPrice: 0 }), 'Detail modal rejects zero last price');
    assert(!hasUsableRealtimeData({ ...validModalQuote, lastPrice: null }), 'Detail modal rejects null last price');
    assert(!hasUsableRealtimeData({ ...validModalQuote, high: null }), 'Detail modal rejects missing OHLC data');
    assert(!hasUsableRealtimeData({ ...validModalQuote, volume: 0 }), 'Detail modal rejects missing/zero market volume');
    assert(hasUsableRealtimeData({ ...validModalQuote, volume: 0 }, { allowZeroVolume: true }), 'Market index quotes may legitimately have no traded volume');
    assert(!hasUsableRealtimeData({ ...validModalQuote, high: 90, low: 95 }), 'Detail modal rejects inconsistent high/low range');
    const analysisBbca = await analyzeStock('$BBCA');
    assert(analysisBbca && analysisBbca.realtime && analysisBbca.trend, 'Full stock analysis for $BBCA returns realtime + trend data');

    const analysisIhsg = await analyzeStock('IHSG');
    assert(analysisIhsg && analysisIhsg.realtime && analysisIhsg.valuation && analysisIhsg.valuation.status.includes('INDEX'), 'Full stock analysis for IHSG completes without corporate balance sheet crash');

    // ── 6. Screener Performance Test ─────────────────────────────
    console.log('\n▶ [6/7] Testing screener speed and categorization...');
    const startScreener = Date.now();
    const screenerResult = await runScreener();
    const screenerDuration = Date.now() - startScreener;
    console.log(`  ⏱️ Screener finished in ${screenerDuration}ms (Target: < 10000ms cold start)`);
    assert(screenerDuration < 60000, `Screener completes quickly (${screenerDuration}ms vs former 61,000ms)`);
    assert(screenerResult && Array.isArray(screenerResult.scalping), 'Strict scalping result is always an array');
    assert(screenerResult && Array.isArray(screenerResult.daytrade), 'Strict intraday result is always an array');
    assert(screenerResult && Array.isArray(screenerResult.swing) && screenerResult.swing.length > 0, `Screener swing has ${screenerResult?.swing?.length} recommendations`);
    assert(screenerResult && Array.isArray(screenerResult.bsjp), 'Strict BSJP result is always an array');
    assert(screenerResult && Array.isArray(screenerResult.bpjp) && Array.isArray(screenerResult.bpjs), 'Strict BPJP/BPJS aliases are arrays');
    assert(screenerResult.technicalScoreMetadata?.property === 'heuristic_trend_score' && screenerResult.technicalScoreMetadata.interpretation.includes('bukan win rate'), 'Screener response documents the technical heuristic score semantics');
    assert(screenerResult.swing[0]?.heuristic_trend_score !== undefined && screenerResult.swing[0]?.confidence === undefined, 'Screener rows expose heuristic_trend_score instead of generic confidence');
    assert(screenerResult && Array.isArray(screenerResult.longterm) && screenerResult.longterm.length > 0, `Screener longterm has ${screenerResult?.longterm?.length} recommendations`);

    // ── 7. News & Deals Feeds ────────────────────────────────────
    console.log('\n▶ [7/7] Testing newsService...');
    const news = await fetch_market_news();
    assert(news && Array.isArray(news.news) && news.news.length > 0, `Market news fetched successfully (${news?.news?.length} items)`);
    assert(news?.news?.length > 0 && news.news[0].link && news.news[0].link.startsWith('http'), `Market news items have valid direct URLs (Sample: ${news?.news?.[0]?.link})`);

    const deals = await fetch_ma_deals();
    assert(deals && Array.isArray(deals.deals) && deals.deals.length > 0, `M&A deals fetched successfully (${deals?.deals?.length} items)`);
    assert(deals?.deals?.length > 0 && deals.deals[0].link && deals.deals[0].link.startsWith('http'), `M&A deal items have valid direct URLs (Sample: ${deals?.deals?.[0]?.link})`);

    const { fetch_corporate_news } = require('./services/newsService');
    const corpNews = await fetch_corporate_news('BBRI');
    assert(Array.isArray(corpNews) && corpNews.length > 0, `Corporate news fetched for BBRI (${corpNews.length} items)`);
    assert(corpNews.length > 0 && corpNews[0].link && corpNews[0].link.startsWith('http'), `Corporate news has direct URL (Sample: ${corpNews[0]?.link})`);

    // ── 8. Foreign Flow Engine Test ─────────────────────────────
    console.log('\n▶ [8/8] Testing foreignFlowService...');
    const { getTickerForeignFlow, getForeignFlowData, rankStreaks, buildDataCoverage } = require('./services/foreignFlowService');
    const bbcaForeign = await getTickerForeignFlow('BBCA');
    assert(bbcaForeign && bbcaForeign.daily && bbcaForeign.weekly && bbcaForeign.monthly, 'getTickerForeignFlow(BBCA) returns daily, weekly, monthly attributes');
    assert(typeof bbcaForeign.daily.ffpi === 'number', `BBCA daily FFPI is a valid number: ${bbcaForeign?.daily?.ffpi}`);
    assert(typeof bbcaForeign.weekly.weeklyNetVal === 'number', `BBCA weekly net val is a valid number: ${bbcaForeign?.weekly?.weeklyNetVal}`);
    assert(bbcaForeign.monthly.foreignVWAP > 0, `BBCA monthly foreign VWAP is valid price: ${bbcaForeign?.monthly?.foreignVWAP}`);

    const allForeign = await getForeignFlowData();
    assert(allForeign && allForeign.macro && allForeign.daily && allForeign.weekly && allForeign.monthly, 'getForeignFlowData() returns complete multi-timeframe dataset');
    assert(allForeign.methodologyMetadata?.auditStatus === 'ESTIMATED_PROXY' && allForeign.macro.dataDisclaimer?.includes('bukan data transaksi'), 'Foreign-flow response identifies its values as an estimate rather than actual foreign transactions');
    assert(allForeign.macro.totalEmitenTracked > 0, `Macro tracking ${allForeign?.macro?.totalEmitenTracked} liquid stocks`);
    assert(allForeign.dataCoverage?.status === 'complete' && allForeign.dataCoverage.successfulTickerFetches === allForeign.dataCoverage.requestedTickers, 'Foreign-flow scan reports complete ticker coverage for a successful fixture run');
    assert(buildDataCoverage(6, 10, true).status === 'partial' && buildDataCoverage(6, 10, true).coveragePct === 60, 'Foreign-flow coverage metadata reports timed-out scans as partial');
    assert(Array.isArray(allForeign.daily.topBuy) && allForeign.daily.topBuy.length > 0, `Daily Top Buy has ${allForeign?.daily?.topBuy?.length} emiten`);
    assert(Array.isArray(allForeign.daily.topSell) && allForeign.daily.topSell.length > 0, `Daily Top Sell has ${allForeign?.daily?.topSell?.length} emiten`);
    assert(Array.isArray(allForeign.streak?.streaks) && allForeign.streak.streaks.length > 0, `Active streak tracker detected ${allForeign?.streak?.streaks?.length} consecutive inflow emiten`);
    const mixedCapStreakFixture = [
        { ticker: 'BIG1', streakDays: 3, streakTotalVal: 90_000_000_000 },
        { ticker: 'BIG2', streakDays: 4, streakTotalVal: 120_000_000_000 },
        { ticker: 'SMALL1', streakDays: 6, streakTotalVal: 12_000_000_000 },
        { ticker: 'SMALL2', streakDays: 4, streakTotalVal: 8_000_000_000 },
        { ticker: 'ONE1', streakDays: 1, streakTotalVal: 150_000_000_000 }
    ];
    const rankedFixtureStreaks = rankStreaks(mixedCapStreakFixture);
    assert(rankedFixtureStreaks.map(item => item.ticker).join(',') === 'SMALL1,BIG2,SMALL2,BIG1' && !rankedFixtureStreaks.some(item => item.ticker === 'ONE1'), 'Streak ranking keeps all positive 2+ day candidates, prioritizes streak length over nominal inflow, and excludes streaks under 2 days');
    assert(allForeign.streak.streaks.every(item => item.streakDays >= 2), 'Streak payload contains only positive-proxy streaks of at least two days');
    assert(allForeign.streak.streaks.every(item => item.streakTotalVal > 0), 'Every streak item has positive accumulated inflow value');
    assert(allForeign.streak.streaks.every(item => typeof item.name === 'string' && item.name.length > 0), 'Every streak item includes resolved company name');

    // Verify streak ranking is strictly descending (primary: streakDays desc, secondary: streakTotalVal desc)
    let isProperlyRanked = true;
    for (let i = 0; i < allForeign.streak.streaks.length - 1; i++) {
        const curr = allForeign.streak.streaks[i];
        const next = allForeign.streak.streaks[i + 1];
        if (curr.streakDays < next.streakDays) {
            isProperlyRanked = false;
            break;
        } else if (curr.streakDays === next.streakDays && curr.streakTotalVal < next.streakTotalVal) {
            isProperlyRanked = false;
            break;
        }
    }
    assert(isProperlyRanked, 'All streak items are sorted strictly by streakDays descending with streakTotalVal as tie-breaker');

    // Verify deterministic tie-breaker (same days, different totalVal; same days & totalVal, alphabetical)
    const tieBreakerFixture = [
        { ticker: 'ZETA', streakDays: 5, streakTotalVal: 10_000_000_000 },
        { ticker: 'ALPHA', streakDays: 5, streakTotalVal: 10_000_000_000 },
        { ticker: 'BETA', streakDays: 5, streakTotalVal: 20_000_000_000 },
        { ticker: 'ONE_DAY', streakDays: 1, streakTotalVal: 99_000_000_000 },
        { ticker: 'ZERO_VAL', streakDays: 5, streakTotalVal: 0 },
        { ticker: 'NEG_VAL', streakDays: 5, streakTotalVal: -500 }
    ];
    const rankedTie = rankStreaks(tieBreakerFixture);
    assert(rankedTie.length === 3, 'Streak ranking rejects streaks < 2 days or totalVal <= 0');
    assert(rankedTie[0].ticker === 'BETA', 'Higher streakTotalVal breaks streakDays tie');
    assert(rankedTie[1].ticker === 'ALPHA' && rankedTie[2].ticker === 'ZETA', 'Alphabetical tie-breaker applies when streakDays and streakTotalVal are identical');

    // Test dynamic fallback: if streak >= 3 days is < 10 emiten, includes 2-day streaks
    const fewTier3Fixture = [
        { ticker: 'T3_A', streakDays: 3, streakTotalVal: 10_000_000_000 },
        { ticker: 'T3_B', streakDays: 4, streakTotalVal: 20_000_000_000 },
        { ticker: 'T2_A', streakDays: 2, streakTotalVal: 30_000_000_000 },
        { ticker: 'T2_B', streakDays: 2, streakTotalVal: 15_000_000_000 }
    ];
    const rankedFewTier3 = rankStreaks(fewTier3Fixture);
    assert(rankedFewTier3.length === 4 && rankedFewTier3.some(item => item.streakDays === 2), 'Fallback dynamically includes 2-day streaks when tier 3+ has fewer than 10 emiten');

    // Direct unit test of streak calculation logic with synthetic OHLCV bars
    const { processQuotesForForeignFlow: testProcessQuotes } = require('./services/foreignFlowService');
    function makeTestBars(count, pattern) {
        const bars = [];
        const now = Date.now();
        for (let i = 0; i < count; i++) {
            const date = new Date(now - (count - i) * 86400000);
            const isUp = pattern[i] === '+';
            const close = 1000 + (isUp ? (i + 1) * 10 : -(i + 1) * 10);
            const open = isUp ? close - 5 : close + 5;
            const high = Math.max(open, close) + 2;
            const low = Math.min(open, close) - 2;
            bars.push({ date, open, high, low, close, volume: 100000 });
        }
        return bars;
    }
    // 4 consecutive positive days at the end
    const pat4 = ['+','+','+','+','+','+','+','+','+','+','+','-','+','+','+','+'];
    const res4 = testProcessQuotes('BBCA', makeTestBars(16, pat4));
    assert(res4 && res4.streak && res4.streak.streakDays === 4, 'Streak engine accurately identifies unbroken 4-day inflow sequence');
    assert(res4.streak.name === 'Bank Central Asia Tbk', 'Streak item contains accurate emiten name');

    // 3 consecutive positive days at the end (valid streak >= 2 days)
    const pat3 = ['+','+','+','+','+','+','+','+','+','+','+','+','-','+','+','+'];
    const res3 = testProcessQuotes('BBCA', makeTestBars(16, pat3));
    assert(res3 && res3.streak && res3.streak.streakDays === 3, 'Streak engine accurately identifies unbroken 3-day inflow sequence');

    // 2 consecutive positive days at the end (valid streak >= 2 days)
    const pat2 = ['+','+','+','+','+','+','+','+','+','+','+','+','+','-','+','+'];
    const res2 = testProcessQuotes('BBCA', makeTestBars(16, pat2));
    assert(res2 && res2.streak && res2.streak.streakDays === 2, 'Streak engine accurately identifies unbroken 2-day inflow sequence');

    // 1 positive day at the end (< 2 days -> disqualified)
    const pat1 = ['+','+','+','+','+','+','+','+','+','+','+','+','+','+','-','+'];
    const res1 = testProcessQuotes('BBCA', makeTestBars(16, pat1));
    assert(res1 && res1.streak === null, 'Streak engine rejects sequences of only 1 positive day');

    // Latest day is negative (disqualified even if prior days were positive)
    const patDown = ['+','+','+','+','+','+','+','+','+','+','+','+','+','+','+','-'];
    const resDown = testProcessQuotes('BBCA', makeTestBars(16, patDown));
    assert(resDown && resDown.streak === null, 'Streak breaks immediately when latest day has non-positive inflow');

    // ── 9. Enhanced Financial Health & AI Summary (6 Core Rules) ──
    console.log('\n▶ [9/9] Testing Enhanced Financial Health & AI Summary (6 Core Rules)...');
    const { get_financial_report } = require('./services/marketDataService');

    // Rule 1, 2, 4, 5, 6: BIPI Turnaround, Cost Efficiency, Currency Context & PER Footnote
    const bipiFin = await get_financial_report('BIPI');
    assert(bipiFin && bipiFin.financials, 'get_financial_report(BIPI) returns complete financial dataset');
    assert(bipiFin.financials.isTurnaround === true, 'Rule 2: BIPI is detected as turnaround (isTurnaround: true)');
    assert(bipiFin.financials.sentimentLabel === 'TURNAROUND / PEMULIHAN', `Rule 2: BIPI has sentiment label TURNAROUND / PEMULIHAN (Got: ${bipiFin.financials.sentimentLabel})`);
    assert(bipiFin.financials.isCostEfficient === true, 'Rule 1: BIPI detected COGS drop > Revenue drop with improved bottom line (isCostEfficient: true)');
    assert(bipiFin.financials.cogsGrowth < bipiFin.financials.revenueGrowth, `Rule 1: COGS growth (${(bipiFin.financials.cogsGrowth*100).toFixed(1)}%) dropped deeper than revenue growth (${(bipiFin.financials.revenueGrowth*100).toFixed(1)}%)`);
    assert(bipiFin.financials.healthStatus === 'TURNAROUND / PEMULIHAN', `Rule 4: Prioritas Laba Bersih > Pendapatan menilai BIPI sebagai sinyal POSITIF/TURNAROUND (Got: ${bipiFin.financials.healthStatus})`);
    assert(bipiFin.financials.currency === 'USD', `Rule 5: BIPI reporting currency identified as USD`);
    assert(typeof bipiFin.valuation.perFootnote === 'string' && bipiFin.valuation.perFootnote.includes('turnaround'), `Rule 6: High trailing PER has educational footnote noting low past EPS basis`);
    assert(bipiFin.financials.summary.includes('TURNAROUND') && bipiFin.financials.summary.includes('Efisiensi Beban Pokok'), 'Rule 3: AI Summary narrative synchronizes turnaround, cost efficiency, and net profit priority');

    // Rule 5: ITMG USD currency normalization
    const itmgFin = await get_financial_report('ITMG');
    assert(itmgFin && itmgFin.valuation, 'get_financial_report(ITMG) returns valid valuation data');
    assert(itmgFin.valuation.bvps > 5000, `Rule 5: ITMG BVPS properly normalized from USD to Rupiah (BVPS: Rp ${itmgFin.valuation.bvps})`);
    assert(parseFloat(itmgFin.valuation.pbv) < 2.0, `Rule 5: ITMG PBV correctly calculated on normalized basis (${itmgFin.valuation.pbv}x vs former buggy 15496x)`);

    // Sektor Perbankan (BBCA) leverage consistency
    const bbcaFin = await get_financial_report('BBCA');
    assert(bbcaFin && bbcaFin.financials, 'get_financial_report(BBCA) returns valid financial dataset');
    const bbcaSummary = bbcaFin.financials.summary;
    const hasContradiction = bbcaSummary.includes('struktur modal sehat') && bbcaSummary.includes('Utang tinggi');
    assert(!hasContradiction, 'AI Summary for banking sector does not contain contradictory DER claims');
    assert(bbcaSummary.includes('sektor perbankan') || bbcaSummary.includes('DPK'), 'Banking sector leverage properly recognized as funding/DPK gearing');

    // ── 10. Automated Quantitative Backtest Engine ────────────────
    console.log('\n▶ [10/11] Testing Automated Quantitative Backtest Engine...');
    const { runBacktest, getAvailableStrategies, quickAudit } = require('./services/backtestEngine');

    const strats = getAvailableStrategies();
    assert(Array.isArray(strats) && strats.length >= 5, `Backtest engine loaded ${strats.length} institutional quantitative strategies`);

    const startBt = Date.now();
    const btResult = await runBacktest({ ticker: 'BBCA', strategyKey: 'COMPOSITE_QUANT', period: '1y' });
    const btDuration = Date.now() - startBt;
    assert(btResult && btResult.metrics, `runBacktest(BBCA) executed successfully in ${btDuration}ms`);
    assert(typeof btResult.metrics.totalTrades === 'number' && btResult.metrics.totalTrades >= 0, `BBCA backtest calculated ${btResult.metrics.totalTrades} simulated trades`);
    assert(typeof btResult.metrics.winRate === 'string' && btResult.metrics.winRate.endsWith('%'), `BBCA winRate formatted properly: ${btResult.metrics.winRate}`);
    assert(Array.isArray(btResult.tradeLog), `BBCA tradeLog generated (${btResult.tradeLog.length} trade records)`);
    assert(Array.isArray(btResult.equityCurve) && btResult.equityCurve.length > 20, `BBCA equityCurve generated (${btResult.equityCurve.length} data points)`);

    const quickAuditBbca = await quickAudit('BBRI');
    assert(quickAuditBbca && quickAuditBbca.ticker === 'BBRI' && (quickAuditBbca.unavailable || quickAuditBbca.winRate), 'quickAudit(BBRI) returns computed backtest metrics or an explicit unavailable state, never fabricated fallback metrics');

    // ── 11. Currency Formatting, Non-Bank Financial Logic & Suspended Stock Guardrails ──
    console.log('\n▶ [11/11] Testing Currency Formatting, Non-Bank Financial Logic & Suspended Stock Guardrails...');
    const { formatCurrency } = require('./utils/formatter');
    const { formatCurrency: feFormatCurrency } = require('./public/js/modules/utils');
    const { processTechnicalData } = require('./services/technicalService');
    const { processQuotesForForeignFlow } = require('./services/foreignFlowService');

    // 1. Centralized Currency Formatter
    assert(formatCurrency(2_000_000_000_000) === 'Rp 2,00 T', 'formatCurrency formats >= 1 Triliun as Rp X,XX T');
    assert(formatCurrency(372_600_000_000) === 'Rp 372,60 M', 'formatCurrency formats >= 1 Miliar as Rp X,XX M');
    assert(formatCurrency(500_000_000) === 'Rp 500.000.000', 'formatCurrency formats < 1 Miliar as Rp X');
    assert(formatCurrency(1500) === 'Rp 1.500', 'formatCurrency formats base thousands properly');
    assert(formatCurrency(0) === 'Rp 0', 'formatCurrency formats zero as Rp 0');
    assert(formatCurrency(null) === 'Rp 0', 'formatCurrency handles null gracefully by defaulting to Rp 0');
    assert(formatCurrency(undefined) === 'Rp 0', 'formatCurrency handles undefined gracefully by defaulting to Rp 0');
    assert(formatCurrency(NaN) === 'Rp 0', 'formatCurrency handles NaN gracefully by defaulting to Rp 0');
    assert(formatCurrency(null, { fallback: '-' }) === '-', 'formatCurrency supports custom fallback');

    // String normalization and legacy hardcoded replacement
    assert(formatCurrency('RP 2 TRILIUN') === 'Rp 2,00 T', 'formatCurrency normalizes uppercase "RP 2 TRILIUN"');
    assert(formatCurrency('Rp372,6 MILIAR') === 'Rp 372,60 M', 'formatCurrency normalizes "Rp372,6 MILIAR"');
    assert(formatCurrency('Rp 700 Miliar') === 'Rp 700,00 M', 'formatCurrency normalizes "Rp 700 Miliar"');
    assert(formatCurrency('Rp 500 Juta') === 'Rp 500.000.000', 'formatCurrency normalizes "Rp 500 Juta"');
    assert(feFormatCurrency(2e12) === 'Rp 2,00 T', 'Frontend utils.formatCurrency behaves consistently with backend formatter');

    // 2. Non-bank vs Banking Financial Logic & COGS Exemption
    assert(bbcaFin.financials.isBanking === true, 'BBCA is categorized as banking sector (isBanking: true)');
    assert(bbcaFin.financials.cogsExempt === true, 'BBCA banking sector is exempted from COGS (cogsExempt: true)');
    assert(bbcaFin.financials.debtToEquity === null, 'BBCA banking sector suppresses misleading non-financial DER');

    assert(bipiFin.financials.isBanking === false, 'BIPI is categorized as non-bank (isBanking: false)');
    assert(bipiFin.financials.cogsExempt === false, 'BIPI non-bank sector requires COGS evaluation (cogsExempt: false)');
    assert(bipiFin.financials.cogsGrowth !== null, 'BIPI non-bank sector calculates COGS growth correctly');

    // 3. Suspended Stock Guardrails (Technical Indicator & Foreign VWAP)
    const mockQuotes = [];
    const mockNow = Date.now();
    for (let i = 0; i < 30; i++) {
        mockQuotes.push({
            date: new Date(mockNow - (30 - i) * 86400000),
            open: 1000 + i * 10,
            high: 1020 + i * 10,
            low: 990 + i * 10,
            close: 1010 + i * 10,
            volume: 500000
        });
    }

    const activeTech = processTechnicalData(mockQuotes);
    assert(typeof activeTech.rsi14 === 'number' && activeTech.is_suspended === false, 'Active stock computes standard numerical RSI(14) with is_suspended: false');

    const suspendedQuotes = mockQuotes.map((q, idx) => {
        if (idx >= 25) {
            return { ...q, open: 1250, high: 1250, low: 1250, close: 1250, volume: 0 };
        }
        return q;
    });

    const suspTech = processTechnicalData(suspendedQuotes);
    assert(suspTech.is_suspended === true, 'Suspended stock detected automatically from zero-volume and flat-price series');
    assert(suspTech.rsi14 === 'N/A (Suspended)', 'Suspended stock overrides RSI(14) to "N/A (Suspended)"');
    assert(suspTech.rsi_status === 'N/A (Suspended)', 'Suspended stock sets rsi_status to "N/A (Suspended)"');

    const manualSuspTech = processTechnicalData(mockQuotes, { is_suspended: true });
    assert(manualSuspTech.is_suspended === true && manualSuspTech.rsi14 === 'N/A (Suspended)', 'Explicit options.is_suspended overrides RSI(14) safely');

    const activeFf = processQuotesForForeignFlow('BBCA', mockQuotes);
    assert(activeFf.is_suspended === false && activeFf.monthly.is_stale_vwap === false, 'Active stock foreign flow marks is_stale_vwap: false');

    const suspFf = processQuotesForForeignFlow('TRUK', suspendedQuotes);
    assert(suspFf.is_suspended === true, 'Suspended stock in foreign flow detected as is_suspended: true');
    assert(suspFf.is_stale_vwap === true && suspFf.monthly.is_stale_vwap === true, 'Suspended stock foreign VWAP is flagged with is_stale_vwap: true');

    // 4. BEI Suspended State Logic & UI Component Integration (Chart & AI Technical Overlay)
    const fs = require('fs');
    const { checkIsSuspended, hasUsableHistoricalData } = require('./public/js/modules/analysisModal');

    // State detection: Volume = 0 & Ada Berita Suspensi
    const suspendedEmitenData = {
        ticker: 'SRIL',
        realtime: { lastPrice: 50, high: 50, low: 50, volume: 0 },
        trend: {
            close: 50,
            ema20: 50,
            rsi14: 'N/A (Suspended)',
            rvol: 0,
            supertrend: { isBullish: false },
            status: 'SUSPENDED'
        },
        news: [
            { title: 'Pengumuman Penghentian Sementara Perdagangan (Suspensi) Efek PT Sri Rejeki Isman Tbk', pubDate: new Date().toISOString() }
        ]
    };
    const checkSuspended = checkIsSuspended(suspendedEmitenData);
    assert(checkSuspended.isSuspended === true, 'checkIsSuspended identifies suspension when Volume = 0 and news mentions suspensi');
    assert(checkSuspended.reason && checkSuspended.reason.includes('Suspensi'), 'checkIsSuspended provides informative suspension reason');

    const activeEmitenData = {
        ticker: 'BBCA',
        realtime: { lastPrice: 9800, high: 9900, low: 9750, volume: 25000000 },
        trend: {
            close: 9800,
            ema20: 9700,
            rsi14: 58.2,
            rvol: 1.2,
            supertrend: { isBullish: true },
            status: 'BULLISH'
        },
        news: [
            { title: 'BCA Bukukan Laba Bersih Tumbuh Positif Kuartal Ini', pubDate: new Date().toISOString() }
        ]
    };
    const checkActive = checkIsSuspended(activeEmitenData);
    assert(checkActive.isSuspended === false, 'checkIsSuspended returns false for active stock with normal volume and news');

    // Historical data guard for suspended stocks
    assert(hasUsableHistoricalData(activeEmitenData.trend) === true, 'hasUsableHistoricalData validates normal numerical RSI');
    assert(hasUsableHistoricalData(suspendedEmitenData.trend) === true, 'hasUsableHistoricalData accepts "N/A (Suspended)" RSI without breaking modal cards');
    assert(hasUsableHistoricalData({ rsi14: 'INVALID' }) === false, 'hasUsableHistoricalData rejects invalid RSI strings');

    // UI Structure & Responsive Styling for AI Technical Card & Suspended State
    const indexHtml = fs.readFileSync('public/index.html', 'utf8');
    const styleCss = fs.readFileSync('public/css/style.css', 'utf8');

    assert(indexHtml.includes('id="modal-suspended-badge"') && indexHtml.includes('PERDAGANGAN DISUSPENSI (BEI)'), 'index.html contains modal-suspended-badge with "PERDAGANGAN DISUSPENSI (BEI)"');
    assert(indexHtml.includes('id="modal-suspended-banner"') && indexHtml.includes('PERDAGANGAN DISUSPENSI (BEI)'), 'index.html contains modal-suspended-banner for emiten header notification');
    assert(indexHtml.includes('id="modal-technical-ai-card"'), 'index.html identifies AI technical card with id modal-technical-ai-card');
    assert(indexHtml.includes('id="modal-technical-suspended-overlay"') && indexHtml.includes('Sinyal Ditangguhkan (Saham Disuspensi)'), 'index.html provides transparent overlay on AI technical indicators with text "Sinyal Ditangguhkan (Saham Disuspensi)"');

    assert(styleCss.includes('#modal-technical-ai-card') && styleCss.includes('min-height: 420px'), 'style.css enforces min-height: 420px on modal-technical-ai-card to prevent content clipping');
    assert(styleCss.includes('padding-bottom: 28px !important'), 'style.css enforces generous padding-bottom on modal-technical-ai-card so target/stop loss is never cut off');
    assert(styleCss.includes('#modal-technical-suspended-overlay'), 'style.css styles the transparent suspension overlay with smooth blur and visual cues');

    // 5. Emiten Detail Modal Card Header & Badge Stacking + Footnote Spacing
    assert(indexHtml.includes('class="modal-card-header flex flex-col items-start gap-1 pb-2.5"'), 'index.html organizes modal analysis card headers with vertical flex-col layout to avoid overlap');
    assert(indexHtml.includes('id="modal-val-status"') && indexHtml.includes('modal-card-badge mt-1 self-start'), 'index.html includes self-start badge with top margin on valuation card');
    assert(indexHtml.includes('id="modal-trend-status"') && indexHtml.includes('modal-card-badge mt-1 self-start'), 'index.html includes self-start badge with top margin on technical card');
    assert(indexHtml.includes('id="modal-fin-badge"') && indexHtml.includes('modal-card-badge mt-1 self-start'), 'index.html includes self-start badge with top margin on financial card');
    assert(indexHtml.includes('id="modal-foreign-status"') && indexHtml.includes('modal-card-badge mt-1 self-start'), 'index.html includes self-start badge with top margin on proxy card');
    assert(indexHtml.includes('id="modal-val-per-footnote"') && indexHtml.includes('text-xs') && indexHtml.includes('leading-tight') && indexHtml.includes('max-h-[75px]'), 'index.html adjusts PER footnote with compact text and max-height');
    assert(styleCss.includes('.modal-card-header') && styleCss.includes('flex-direction: column !important'), 'style.css enforces vertical flex-col layout on modal-card-header');
    assert(styleCss.includes('.modal-card-badge') && styleCss.includes('margin-top: 4px !important'), 'style.css enforces margin-top: 4px on modal card badges to prevent text collision');
    assert(styleCss.includes('#modal-val-per-footnote') && styleCss.includes('max-height: 75px !important'), 'style.css enforces max-height and scroll on valuation PER footnote');

    // ── Summary ──────────────────────────────────────────────────
    console.log('\n════════════════════════════════════════════════════════════════');
    console.log(`TEST SUMMARY: ${passedTests} passed / ${totalTests} total`);
    if (failedTests.length === 0) {
        console.log('🎉 ALL TESTS PASSED WITH 0 FAILURES!');
    } else {
        console.error(`💥 FAILURES (${failedTests.length}):`);
        failedTests.forEach(f => console.error(`  - ${f.testName}: ${f.details}`));
    }
    console.log('════════════════════════════════════════════════════════════════');

    if (failedTests.length > 0) process.exit(1);
}

runAllTests().catch(err => {
    console.error('Unhandled test suite error:', err);
    process.exit(1);
});
