const { randomUUID } = require('crypto');
const { getRedisConfig } = require('./telegramUserStore');

const CACHE_PREFIX = 'stockradar:response:v1:';
const REDIS_TIMEOUT_MS = 2500;
const LOCK_TTL_SECONDS = 12;
const FOLLOWER_WAIT_MS = 1500;
const localCache = new Map();
const localInflight = new Map();

class SharedCacheError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'SharedCacheError';
        this.code = code;
    }
}

function cleanKey(key) {
    const normalized = String(key || '').trim();
    if (!normalized || normalized.length > 400) throw new Error('Invalid shared cache key');
    return `${CACHE_PREFIX}${normalized}`;
}

function isEnvelope(value) {
    return value && value.version === 1 && Number.isFinite(value.cachedAt) && value.value !== undefined;
}

function withLocalExpiry(envelope, ttlSeconds, staleSeconds) {
    return { ...envelope, staleUntil: envelope.cachedAt + (ttlSeconds + staleSeconds) * 1000 };
}

function pruneLocalCache() {
    const now = Date.now();
    for (const [key, envelope] of localCache) {
        if (!envelope || (Number.isFinite(envelope.staleUntil) && envelope.staleUntil <= now)) localCache.delete(key);
    }
    while (localCache.size > 1000) localCache.delete(localCache.keys().next().value);
}

function isFresh(envelope, ttlSeconds, now = Date.now()) {
    return isEnvelope(envelope) && now < envelope.cachedAt + ttlSeconds * 1000;
}

function isWithinStaleWindow(envelope, ttlSeconds, staleSeconds, now = Date.now()) {
    return isEnvelope(envelope) && staleSeconds > 0 && now < envelope.cachedAt + (ttlSeconds + staleSeconds) * 1000;
}

function localPeek(key, ttlSeconds, staleSeconds = 0, { allowStale = false } = {}) {
    pruneLocalCache();
    const envelope = localCache.get(cleanKey(key));
    if (isFresh(envelope, ttlSeconds)) return { envelope, state: 'fresh' };
    if (allowStale && isWithinStaleWindow(envelope, ttlSeconds, staleSeconds)) return { envelope, state: 'stale' };
    return null;
}

async function redisCommand(command, config = getRedisConfig()) {
    if (!config) throw new SharedCacheError('CACHE_UNAVAILABLE', 'Shared cache is not configured');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REDIS_TIMEOUT_MS);
    try {
        const response = await fetch(config.url, {
            method: 'POST',
            signal: controller.signal,
            headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(command)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload.error) throw new SharedCacheError('CACHE_UNAVAILABLE', 'Shared cache request failed');
        return payload.result;
    } catch (error) {
        if (error instanceof SharedCacheError) throw error;
        throw new SharedCacheError('CACHE_UNAVAILABLE', 'Shared cache request failed');
    } finally {
        clearTimeout(timer);
    }
}

async function readSharedCache(redisKey, config) {
    const result = await redisCommand(['GET', redisKey], config);
    if (typeof result !== 'string') return null;
    try {
        const envelope = JSON.parse(result);
        return isEnvelope(envelope) ? envelope : null;
    } catch {
        return null;
    }
}

function buildResult(envelope, state) {
    const ageSeconds = Math.max(0, Math.floor((Date.now() - envelope.cachedAt) / 1000));
    return {
        value: envelope.value,
        dataFreshness: {
            state,
            asOf: new Date(envelope.cachedAt).toISOString(),
            ageSeconds
        }
    };
}

function readEmbeddedFreshness(value) {
    const freshness = value && typeof value === 'object' ? value.dataFreshness : null;
    const cachedAt = Date.parse(freshness?.asOf || '');
    if (!freshness || !Number.isFinite(cachedAt) || freshness.state === 'fresh') return null;
    return { state: freshness.state, cachedAt };
}

function validateValue(value, validate) {
    if (typeof validate === 'function' && !validate(value)) {
        throw new SharedCacheError('UPSTREAM_UNAVAILABLE', 'Data provider did not return a valid response');
    }
}

async function loadAndStore(redisKey, config, options, staleEnvelope, loader) {
    const { ttlSeconds, staleSeconds, allowStale, validate } = options;
    try {
        const value = await loader();
        validateValue(value, validate);
        const embeddedFreshness = readEmbeddedFreshness(value);
        if (embeddedFreshness && embeddedFreshness.state !== 'fresh') {
            const embeddedAgeMs = Date.now() - embeddedFreshness.cachedAt;
            const embeddedWithinWindow = embeddedAgeMs >= 0 && embeddedAgeMs < (ttlSeconds + staleSeconds) * 1000;
            if (allowStale && embeddedWithinWindow) {
                return {
                    value,
                    dataFreshness: {
                        state: embeddedFreshness.state,
                        asOf: new Date(embeddedFreshness.cachedAt).toISOString(),
                        ageSeconds: Math.max(0, Math.floor((Date.now() - embeddedFreshness.cachedAt) / 1000))
                    }
                };
            }
            throw new SharedCacheError('UPSTREAM_UNAVAILABLE', 'Data provider returned stale data');
        }

        const envelope = withLocalExpiry({ version: 1, cachedAt: Date.now(), value }, ttlSeconds, staleSeconds);
        localCache.set(redisKey, envelope);
        pruneLocalCache();
        if (config) {
            try {
                await redisCommand(['SET', redisKey, JSON.stringify(envelope), 'EX', Math.max(1, ttlSeconds + staleSeconds)], config);
            } catch {
                // A successfully fetched value can serve this warm function while KV recovers.
            }
        }
        return buildResult(envelope, 'fresh');
    } catch (error) {
        if (allowStale && isWithinStaleWindow(staleEnvelope, ttlSeconds, staleSeconds)) {
            const localEnvelope = withLocalExpiry(staleEnvelope, ttlSeconds, staleSeconds);
            localCache.set(redisKey, localEnvelope);
            return buildResult(localEnvelope, 'stale');
        }
        throw error;
    }
}

async function fillSharedCache(redisKey, config, options, staleEnvelope, loader) {
    const lockKey = `${redisKey}:lock`;
    const lockToken = randomUUID();
    let lockResult;
    try {
        lockResult = await redisCommand(['SET', lockKey, lockToken, 'NX', 'EX', LOCK_TTL_SECONDS], config);
    } catch (error) {
        if (options.allowStale && isWithinStaleWindow(staleEnvelope, options.ttlSeconds, options.staleSeconds)) {
            return buildResult(staleEnvelope, 'stale');
        }
        throw error;
    }

    if (lockResult !== 'OK') {
        if (options.allowStale && isWithinStaleWindow(staleEnvelope, options.ttlSeconds, options.staleSeconds)) {
            return buildResult(staleEnvelope, 'stale');
        }
        const deadline = Date.now() + FOLLOWER_WAIT_MS;
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 100));
            try {
                const envelope = await readSharedCache(redisKey, config);
                if (isFresh(envelope, options.ttlSeconds)) {
                    localCache.set(redisKey, withLocalExpiry(envelope, options.ttlSeconds, options.staleSeconds));
                    return buildResult(envelope, 'fresh');
                }
            } catch (error) {
                if (options.allowStale && isWithinStaleWindow(staleEnvelope, options.ttlSeconds, options.staleSeconds)) {
                    return buildResult(staleEnvelope, 'stale');
                }
                throw error;
            }
        }
        throw new SharedCacheError('CACHE_BUSY', 'A refresh for this data is already running');
    }

    try {
        return await loadAndStore(redisKey, config, options, staleEnvelope, loader);
    } finally {
        redisCommand([
            'EVAL',
            "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
            1,
            lockKey,
            lockToken
        ], config).catch(() => {});
    }
}

async function getOrLoadShared(key, options, loader) {
    const normalizedOptions = {
        ttlSeconds: Math.max(1, Math.floor(Number(options?.ttlSeconds) || 1)),
        staleSeconds: Math.max(0, Math.floor(Number(options?.staleSeconds) || 0)),
        allowStale: options?.allowStale === true,
        validate: options?.validate
    };
    const redisKey = cleanKey(key);
    const local = localPeek(key, normalizedOptions.ttlSeconds, normalizedOptions.staleSeconds, normalizedOptions);
    const localFreshEnvelope = local?.state === 'fresh' ? local.envelope : null;
    if (local?.state === 'fresh' && !options?.refresh) return buildResult(local.envelope, 'fresh');
    let staleEnvelope = local?.state === 'stale' ? local.envelope : null;

    const config = getRedisConfig();
    if (!config) {
        if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
            if (localFreshEnvelope) return buildResult(localFreshEnvelope, 'fresh');
            if (staleEnvelope && normalizedOptions.allowStale) return buildResult(staleEnvelope, 'stale');
            throw new SharedCacheError('CACHE_UNAVAILABLE', 'Shared cache is not configured');
        }
        if (localInflight.has(redisKey) && !options?.refresh) return localInflight.get(redisKey);
        const task = loadAndStore(redisKey, null, normalizedOptions, staleEnvelope, loader)
            .finally(() => localInflight.delete(redisKey));
        localInflight.set(redisKey, task);
        return task;
    }

    try {
        const shared = await readSharedCache(redisKey, config);
        if (shared) {
            const localEnvelope = withLocalExpiry(shared, normalizedOptions.ttlSeconds, normalizedOptions.staleSeconds);
            localCache.set(redisKey, localEnvelope);
            if (isFresh(shared, normalizedOptions.ttlSeconds) && !options?.refresh) return buildResult(shared, 'fresh');
            if (normalizedOptions.allowStale && isWithinStaleWindow(shared, normalizedOptions.ttlSeconds, normalizedOptions.staleSeconds)) {
                staleEnvelope = localEnvelope;
            }
        }
    } catch (error) {
        if (localFreshEnvelope) return buildResult(localFreshEnvelope, 'fresh');
        if (staleEnvelope && normalizedOptions.allowStale) return buildResult(staleEnvelope, 'stale');
        throw error;
    }

    if (localInflight.has(redisKey) && !options?.refresh) {
        try {
            return await localInflight.get(redisKey);
        } catch (error) {
            if (normalizedOptions.allowStale && staleEnvelope) return buildResult(staleEnvelope, 'stale');
            throw error;
        }
    }

    const task = fillSharedCache(redisKey, config, normalizedOptions, staleEnvelope, loader);
    if (!options?.refresh) localInflight.set(redisKey, task);
    try {
        return await task;
    } finally {
        if (localInflight.get(redisKey) === task) localInflight.delete(redisKey);
    }
}

function peekFreshLocal(key, ttlSeconds) {
    const result = localPeek(key, ttlSeconds, 0);
    return result ? buildResult(result.envelope, 'fresh') : null;
}

function attachDataFreshness(value, dataFreshness) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { data: value, dataFreshness };
    if (dataFreshness?.state === 'stale' && typeof value.is_live === 'boolean') {
        return { ...value, status: 'stale', dataFreshness };
    }
    return { ...value, dataFreshness };
}

async function respondWithSharedCache(req, res, options, loader) {
    const {
        cacheKey,
        route,
        limit,
        windowSeconds = 60,
        ttlSeconds,
        staleSeconds = 0,
        allowStale = false,
        refresh = false,
        validate,
        onError,
        errorPayload
    } = options;

    try {
        const { allowRateLimitedRequest } = require('./requestGuard');
        const allowed = await allowRateLimitedRequest(req, route, { limit, windowSeconds });
        if (!allowed) {
            if (typeof res.set === 'function') res.set('Retry-After', String(windowSeconds));
            return res.status(429).json({ error: 'Terlalu banyak permintaan. Coba lagi sebentar.', dataFreshness: { state: 'unavailable' } });
        }
    } catch {
        const cached = peekFreshLocal(cacheKey, ttlSeconds);
        if (cached) return res.json(attachDataFreshness(cached.value, cached.dataFreshness));
        return res.status(503).json({ error: 'Layanan cache dan pembatasan permintaan sementara tidak tersedia.', dataFreshness: { state: 'unavailable' } });
    }

    try {
        const result = await getOrLoadShared(cacheKey, { ttlSeconds, staleSeconds, allowStale, refresh, validate }, loader);
        return res.json(attachDataFreshness(result.value, result.dataFreshness));
    } catch (error) {
        if (typeof onError === 'function') {
            try { onError(error, req, res); } catch { /* Logging hooks cannot break the response. */ }
        }
        const status = error?.code === 'CACHE_UNAVAILABLE' || error?.code === 'CACHE_BUSY' ? 503 : 502;
        const state = status === 503 ? 'unavailable' : 'stale';
        const payload = typeof errorPayload === 'function'
            ? errorPayload(error, state)
            : { error: 'Data sementara tidak tersedia. Coba lagi sebentar.', dataFreshness: { state } };
        return res.status(status).json(payload);
    }
}

function clearSharedCacheForTests() {
    localCache.clear();
    localInflight.clear();
}

module.exports = { SharedCacheError, getOrLoadShared, peekFreshLocal, respondWithSharedCache, clearSharedCacheForTests };
