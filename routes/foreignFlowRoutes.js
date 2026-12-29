const express = require('express');
const router = express.Router();
const {
    getForeignFlowData,
    getTickerForeignFlow
} = require('../services/stockService');
const { respondWithSharedCache } = require('../services/sharedCache');

// API: Pelacakan Top Foreign Buy & Sell (Harian, Mingguan, Bulanan, Streak)
router.get('/', async (req, res) => {
    const forceRefresh = req.query.force === 'true';

    // Support ?ticker= query param for single ticker lookup.
    if (req.query.ticker) {
        const cleanTicker = String(req.query.ticker).trim().toUpperCase().replace(/\.JK$/i, '');
        if (!/^[A-Z0-9]{2,5}$/.test(cleanTicker)) return res.status(400).json({ error: 'Kode emiten tidak valid.' });
        return respondWithSharedCache(req, res, {
            cacheKey: `foreign-flow:ticker:${cleanTicker}`,
            route: 'foreign-flow-ticker',
            limit: 20,
            ttlSeconds: 180,
            staleSeconds: 900,
            allowStale: true,
            refresh: forceRefresh,
            validate: value => Boolean(value && value.ticker === cleanTicker)
        }, async () => {
            const singleData = await getTickerForeignFlow(cleanTicker);
            if (!singleData) throw new Error('Foreign flow ticker unavailable');
            return { ticker: cleanTicker, ...singleData };
        });
    }

    const supportedTimeframes = new Set(['all', 'daily', 'weekly', 'monthly', 'streak']);
    const requestedTimeframe = String(req.query.timeframe || 'all').toLowerCase();
    if (!supportedTimeframes.has(requestedTimeframe)) return res.status(400).json({ error: 'Timeframe foreign flow tidak valid.' });
    const fullSnapshot = requestedTimeframe === 'all';
    return respondWithSharedCache(req, res, {
        cacheKey: `foreign-flow:${requestedTimeframe}`,
        route: fullSnapshot ? 'foreign-flow-full' : 'foreign-flow-summary',
        limit: fullSnapshot ? 5 : 20,
        ttlSeconds: 180,
        staleSeconds: 900,
        allowStale: true,
        refresh: forceRefresh,
        validate: value => Boolean(value && typeof value === 'object' && !value.error)
    }, async () => {
        const data = await getForeignFlowData(forceRefresh);
        if (requestedTimeframe === 'daily') {
            return { macro: data.macro, daily: data.daily, ...data.daily, methodologyMetadata: data.methodologyMetadata, dataCoverage: data.dataCoverage };
        }
        if (requestedTimeframe === 'weekly') {
            return { macro: data.macro, weekly: data.weekly, ...data.weekly, methodologyMetadata: data.methodologyMetadata, dataCoverage: data.dataCoverage };
        }
        if (requestedTimeframe === 'monthly') {
            return { macro: data.macro, monthly: data.monthly, ...data.monthly, methodologyMetadata: data.methodologyMetadata, dataCoverage: data.dataCoverage };
        }
        if (requestedTimeframe === 'streak') {
            return { macro: data.macro, streak: data.streak, ...data.streak, methodologyMetadata: data.methodologyMetadata, dataCoverage: data.dataCoverage };
        }
        return data;
    });
});

// API: Detail Foreign Flow Single Ticker
router.get('/:ticker', async (req, res) => {
    const ticker = String(req.params.ticker || '').trim().toUpperCase().replace(/\.JK$/i, '');
    if (!/^[A-Z0-9]{2,5}$/.test(ticker)) return res.status(400).json({ error: 'Kode emiten tidak valid.' });
    return respondWithSharedCache(req, res, {
        cacheKey: `foreign-flow:ticker:${ticker}`,
        route: 'foreign-flow-ticker',
        limit: 20,
        ttlSeconds: 180,
        staleSeconds: 900,
        allowStale: true,
        validate: value => Boolean(value && value.ticker === ticker)
    }, async () => {
        const data = await getTickerForeignFlow(ticker);
        if (!data) throw new Error('Foreign flow ticker unavailable');
        return { ticker, ...data };
    });
});

module.exports = router;
