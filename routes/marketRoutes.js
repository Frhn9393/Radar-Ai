const express = require('express');
const router = express.Router();
const {
    runScreener,
    fetch_market_news,
    fetch_ma_deals,
    get_market_indices
} = require('../services/stockService');
const { isSameOriginRequest, allowRateLimitedRequest } = require('../services/requestGuard');
const { respondWithSharedCache } = require('../services/sharedCache');

// API: Run Screener (Superfast Multi-factor Engine)
router.get('/screener', async (req, res) => {
    return respondWithSharedCache(req, res, {
        cacheKey: 'screener:all',
        route: 'screener',
        limit: 10,
        ttlSeconds: 180,
        validate: value => Boolean(value && typeof value === 'object' && Array.isArray(value.swing) && Array.isArray(value.bsjp))
    }, () => runScreener({ sendAlerts: false }));
});

// Trigger Telegram delivery using the same cached, deduplicated screener result as the UI.
router.post('/screener/telegram-alerts', async (req, res) => {
    if (!isSameOriginRequest(req)) return res.status(403).json({ ok: false, error: 'Origin tidak diizinkan.' });
    try {
        if (!await allowRateLimitedRequest(req, 'screener-telegram-alerts', { limit: 5, windowSeconds: 60 })) {
            return res.status(429).json({ ok: false, error: 'Terlalu banyak permintaan notifikasi. Coba lagi sebentar.' });
        }
    } catch {
        return res.status(503).json({ ok: false, error: 'Layanan pembatasan permintaan sementara tidak tersedia.' });
    }
    try {
        const data = await runScreener({ sendAlerts: true });
        return res.json({ ok: true, screenerUpdated: Boolean(data) });
    } catch (error) {
        console.error('[screener:telegram-alerts] failed', error.message || error);
        return res.status(502).json({ ok: false, error: 'Screener selesai, tetapi notifikasi Telegram belum dapat dipicu.' });
    }
});

// API: Market News (Realtime Indonesian Market News)
router.get('/market-news', async (req, res) => {
    return respondWithSharedCache(req, res, {
        cacheKey: 'market-news',
        route: 'market-news',
        limit: 20,
        ttlSeconds: 60,
        staleSeconds: 300,
        allowStale: true,
        validate: value => Boolean(value && Array.isArray(value.news) && !value.error)
    }, fetch_market_news);
});

// API: Radar Saham Akuisisi & M&A Deals
router.get('/deals', async (req, res) => {
    return respondWithSharedCache(req, res, {
        cacheKey: 'market-deals',
        route: 'market-deals',
        limit: 20,
        ttlSeconds: 60,
        staleSeconds: 300,
        allowStale: true,
        validate: value => Boolean(value && Array.isArray(value.deals) && !value.error)
    }, fetch_ma_deals);
});

// API: Live Market Indices (IHSG, USD/IDR, etc.)
router.get('/market-indices', async (req, res) => {
    return respondWithSharedCache(req, res, {
        cacheKey: 'market-indices',
        route: 'market-indices',
        limit: 30,
        ttlSeconds: 30,
        staleSeconds: 300,
        allowStale: true,
        validate: value => Boolean(value && value.is_live === true && Array.isArray(value.indices))
    }, get_market_indices);
});

module.exports = router;
