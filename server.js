const localPosModeRequested = process.env.CAFE_POS_LOCAL_MODE === "true";
if (localPosModeRequested) {
    for (const key of [
        "DATABASE_URL", "DATABASE_SSL_CA", "DATABASE_SSL_CA_FILE",
        "SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY",
        "VERCEL", "VERCEL_ENV", "VERCEL_URL", "VERCEL_TARGET_ENV",
        "FAST2SMS_API_KEY", "FAST2SMS_OTP_ID",
        "VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY", "VAPID_SUBJECT"
    ]) delete process.env[key];
    const localEnv = require("dotenv").config({ path: require("path").join(__dirname, ".env.localdev"), override: true });
    if (localEnv.error) throw localEnv.error;
    if (
        process.env.NODE_ENV !== "development" ||
        process.env.DATABASE_URL ||
        process.env.DB_HOST !== "127.0.0.1" ||
        process.env.DB_PORT !== "5433" ||
        process.env.D1_STAGING_WORKER_URL !== "http://127.0.0.1:8787" ||
        process.env.D1_STAGING_POS_BUSINESS_IDS !== "1" ||
        process.env.D1_STAGING_POS_ENABLED !== "true"
    ) {
        throw new Error("Local POS mode is restricted to local databases, the local Worker, and business ID 1.");
    }
} else {
    require("dotenv").config();
}

// Dedicated localhost mode for the existing Cloudflare Production D1 Worker.
// It deliberately disables the PostgreSQL/Supabase connection and only enables
// active businesses returned by the authenticated Production Worker directory.
const localProductionD1Mode = process.env.CAFE_POS_LOCAL_D1_MODE === "true";
if (localProductionD1Mode) {
    if (localPosModeRequested) {
        throw new Error("Choose either CAFE_POS_LOCAL_MODE or CAFE_POS_LOCAL_D1_MODE, not both.");
    }
    const workerUrl = (() => {
        try { return new URL(String(process.env.D1_STAGING_WORKER_URL || "").trim()); }
        catch (_) { return null; }
    })();
    const allowAllBusinessIds = String(process.env.D1_STAGING_POS_BUSINESS_IDS || "").trim() === "*";
    if (process.env.NODE_ENV !== "development" || process.env.VERCEL ||
        !workerUrl || workerUrl.origin !== "https://slash-pos-full-d1-prod.anshulkashyap6464.workers.dev" ||
        workerUrl.pathname !== "/" || workerUrl.search || workerUrl.hash ||
        String(process.env.D1_STAGING_POS_ENABLED || "").trim().toLowerCase() !== "true" ||
        !allowAllBusinessIds ||
        String(process.env.D1_STAGING_BRIDGE_SECRET || "").length < 32) {
        throw new Error("Local Production D1 mode needs NODE_ENV=development, the production Worker URL, D1 enabled, D1_STAGING_POS_BUSINESS_IDS=*, and the existing bridge secret.");
    }
    for (const key of [
        "DATABASE_URL", "DATABASE_SSL_CA", "DATABASE_SSL_CA_FILE",
        "SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY",
        "FAST2SMS_API_KEY", "FAST2SMS_OTP_ID",
        "VAPID_PRIVATE_KEY", "VAPID_PUBLIC_KEY", "VAPID_SUBJECT"
    ]) delete process.env[key];
    // Any accidental PostgreSQL fallback now targets loopback port 1 and fails
    // closed; production DB credentials are never used by this local process.
    process.env.DB_HOST = "127.0.0.1";
    process.env.DB_PORT = "1";
}

const fs = require("fs");
const express = require("express");
const cors = require("cors");
const pg = require("pg");
const { Pool } = pg;
// PostgreSQL TIMESTAMP columns in this app store UTC wall-clock values. The
// default pg parser interprets timezone-less values in the Node host timezone,
// which shifts them when the browser later formats them for Asia/Kolkata.
pg.types.setTypeParser(1114, value => {
    const timestamp = String(value).replace(" ", "T").replace(/\.(\d{3})\d+$/, ".$1");
    return new Date(`${timestamp}Z`);
});
const crypto = require("crypto");
const QRCode = require("qrcode");
const os = require("os");
const path = require("path");
const { AsyncLocalStorage } = require("async_hooks");
const { createNetworkMonitoring } = require("./network-monitoring");
let networkMonitoring;
const net = require("net");

const app = express();
// Trust only the single Vercel proxy hop so rate limits use the visitor IP.
app.set("trust proxy", process.env.VERCEL ? 1 : false);
const PORT = Number(process.env.PORT || 3000);

function getLocalNetworkMenuUrl() {
    const candidates = [];
    const interfaces = os.networkInterfaces() || {};
    for (const [name, addresses] of Object.entries(interfaces)) {
        if (/(virtual|vEthernet|docker|wsl|vmware|virtualbox|loopback|vpn)/i.test(name)) continue;
        for (const item of addresses || []) {
            if (item.internal || (item.family !== "IPv4" && item.family !== 4)) continue;
            const parts = String(item.address || "").split(".").map(Number);
            if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) continue;
            const [a, b] = parts;
            const isPrivate = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
            if (!isPrivate) continue;
            const priority = /(wi-?fi|wireless|wlan|ethernet)/i.test(name) ? 0 : 1;
            candidates.push({ address: item.address, priority });
        }
    }
    candidates.sort((left, right) => left.priority - right.priority);
    return candidates.length ? `http://${candidates[0].address}:${PORT}` : null;
}




// =====================================================
// MIDDLEWARE
// =====================================================

const corsAllowedOrigins = new Set([
    "https://cafe-pos-six-gamma.vercel.app",
    "https://cafe-pos-pos-cafe.vercel.app",
    "cafe-pos://app",
    "https://localhost",
    "http://localhost",
    "capacitor://localhost",
    ...String(process.env.CORS_ALLOWED_ORIGINS || "").split(",").map(origin => origin.trim()).filter(Boolean)
]);
app.use(cors({
    origin(origin, callback) {
        if (!origin) return callback(null, false);
        return callback(null, corsAllowedOrigins.has(origin) ? origin : false);
    },
    credentials: true,
    exposedHeaders: ["X-Orders-Server-Time"]
}));
app.use((req, res, next) => networkMonitoring ? networkMonitoring.middleware(req, res, next) : next());
const publicRateLimitBuckets = new Map();
const loginLockoutFallback = new Map();
let persistentPublicRateLimitAvailable = false;
let persistentLoginLockoutAvailable = false;
function createPublicRateLimiter(scope, windowMs, limit) {
    return async (req, res, next) => {
        const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
        const key = crypto.createHash('sha256').update(scope + ':' + ip).digest('hex');
        if (persistentPublicRateLimitAvailable) {
            try {
                const result = await rawPoolQuery(`
                    INSERT INTO api_rate_limits(bucket_key,scope,window_started_at,hit_count)
                    VALUES($1,$2,CURRENT_TIMESTAMP,1)
                    ON CONFLICT(bucket_key) DO UPDATE SET
                        window_started_at=CASE
                            WHEN api_rate_limits.window_started_at <= CURRENT_TIMESTAMP - ($3::double precision * INTERVAL '1 millisecond') THEN CURRENT_TIMESTAMP
                            ELSE api_rate_limits.window_started_at
                        END,
                        hit_count=CASE
                            WHEN api_rate_limits.window_started_at <= CURRENT_TIMESTAMP - ($3::double precision * INTERVAL '1 millisecond') THEN 1
                            ELSE api_rate_limits.hit_count+1
                        END
                    RETURNING hit_count,window_started_at
                `, [key, scope, windowMs]);
                const bucket = result.rows[0];
                if (Number(bucket.hit_count) > limit) {
                    const resetAt = new Date(bucket.window_started_at).getTime() + windowMs;
                    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
                    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
                }
                return next();
            } catch (error) {
                persistentPublicRateLimitAvailable = false;
                console.warn('Persistent rate limit unavailable; using process-local fallback:', error.message);
            }
        }
        const now = Date.now();
        const fallbackKey = scope + ':' + ip;
        let bucket = publicRateLimitBuckets.get(fallbackKey);
        if (!bucket || bucket.resetAt <= now) {
            bucket = { count: 0, resetAt: now + windowMs };
            publicRateLimitBuckets.set(fallbackKey, bucket);
        }
        bucket.count += 1;
        if (publicRateLimitBuckets.size > 50000) {
            for (const [entryKey, entry] of publicRateLimitBuckets) if (entry.resetAt <= now) publicRateLimitBuckets.delete(entryKey);
        }
        if (bucket.count > limit) {
            res.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
            return res.status(429).json({ error: 'Too many requests. Please try again later.' });
        }
        return next();
    };
}
const publicRateLimiters = {
    supportLogin: createPublicRateLimiter('support-login', 15 * 60 * 1000, 5),
    registration: createPublicRateLimiter('registration', 60 * 60 * 1000, 5),
    qrOrder: createPublicRateLimiter('qr-order', 10 * 60 * 1000, 20),
    qrFeedback: createPublicRateLimiter('qr-feedback', 60 * 60 * 1000, 10),
    qrOtpSend: createPublicRateLimiter('qr-otp-send', 10 * 60 * 1000, 5),
    qrOtpVerify: createPublicRateLimiter('qr-otp-verify', 10 * 60 * 1000, 20),
    qrAnalytics: createPublicRateLimiter('qr-analytics', 10 * 60 * 1000, 240),
    qrTracking: createPublicRateLimiter('qr-tracking', 60 * 1000, 60),
    deviceRegistration: createPublicRateLimiter('device-registration', 60 * 60 * 1000, 10)
};
const publicRateLimitCleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of publicRateLimitBuckets) if (bucket.resetAt <= now) publicRateLimitBuckets.delete(key);
    for (const [key, bucket] of loginLockoutFallback) if (bucket.lockedUntil <= now && bucket.windowStartedAt <= now - 15 * 60 * 1000) loginLockoutFallback.delete(key);
    if (!localProductionD1Mode) {
        rawPoolQuery("DELETE FROM api_rate_limits WHERE window_started_at < CURRENT_TIMESTAMP - INTERVAL '2 days'").catch(() => {});
        rawPoolQuery("DELETE FROM auth_login_attempts WHERE updated_at < CURRENT_TIMESTAMP - INTERVAL '30 days'").catch(() => {});
    }
}, 5 * 60 * 1000);
publicRateLimitCleanup.unref?.();
app.use((req, res, next) => {
    const method = req.method.toUpperCase();
    const route = req.path;
    let limiter = null;
    if (method === 'POST' && route === '/api/support/login') limiter = publicRateLimiters.supportLogin;
    else if (method === 'POST' && route === '/api/public/register-business') limiter = publicRateLimiters.registration;
    else if (method === 'POST' && route === '/api/public/device/register') limiter = publicRateLimiters.deviceRegistration;
    else if (method === 'POST' && /^\/public-menu\/[a-f0-9]{48}\/orders$/i.test(route)) limiter = publicRateLimiters.qrOrder;
    else if (method === 'POST' && /^\/public-menu\/[a-f0-9]{48}\/orders\/\d+\/feedback$/i.test(route)) limiter = publicRateLimiters.qrFeedback;
    else if (method === 'POST' && /^\/public-menu\/[a-f0-9]{48}\/otp\/send$/i.test(route)) limiter = publicRateLimiters.qrOtpSend;
    else if (method === 'POST' && /^\/public-menu\/[a-f0-9]{48}\/otp\/verify$/i.test(route)) limiter = publicRateLimiters.qrOtpVerify;
    else if (method === 'POST' && /^\/public-menu\/[a-f0-9]{48}\/analytics$/i.test(route)) limiter = publicRateLimiters.qrAnalytics;
    else if (method === 'GET' && /^\/public-menu\/[a-f0-9]{48}\/orders\/\d+$/i.test(route)) limiter = publicRateLimiters.qrTracking;
    return limiter ? limiter(req, res, next) : next();
});
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https: wss: http://127.0.0.1:18181 http://localhost:18181; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
    next();
});
const standardJsonParser = express.json({ limit: "100kb" });
const menuImportJsonParser = express.json({ limit: "25mb" });
const menuCategoryJsonParser = express.json({ limit: "300kb" });
const businessLogoJsonParser = express.json({ limit: "300kb" });
const settingsJsonParser = express.json({ limit: "4mb" });
const publicMenuSettingsJsonParser = express.json({ limit: "4mb" });
app.use((req, res, next) => {
    const parser = req.path === "/api/menu/import" ? menuImportJsonParser
        : /^\/api\/menu\/categories(?:\/\d+)?$/.test(req.path) ? menuCategoryJsonParser
        : req.path === "/api/business/profile/logo" ? businessLogoJsonParser
        : req.path === "/api/settings" ? settingsJsonParser
        : req.path === "/api/menu/public-settings" ? publicMenuSettingsJsonParser
        : standardJsonParser;
    parser(req, res, next);
});
app.use(express.static(path.join(__dirname, "public")));


// =====================================================
// POSTGRESQL
// =====================================================

const poolOptions = {
    max: Number(process.env.DB_POOL_MAX || (process.env.VERCEL ? 2 : 10)),
    min: 0,
    idleTimeoutMillis: Number(process.env.DB_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(process.env.DB_CONNECTION_TIMEOUT_MS || 8000),
    allowExitOnIdle: true
};

function loadDatabaseSslCa() {
    const certificatePath = String(process.env.DATABASE_SSL_CA_FILE || "").trim();
    if (certificatePath) {
        try {
            return fs.readFileSync(path.resolve(certificatePath), "utf8");
        } catch (error) {
            throw new Error(`Unable to read DATABASE_SSL_CA_FILE: ${error.message}`);
        }
    }
    const certificate = String(process.env.DATABASE_SSL_CA || "").trim();
    return certificate ? certificate.replace(/\\n/g, "\n") : undefined;
}

const databaseSslCa = loadDatabaseSslCa();
const poolConfig = process.env.DATABASE_URL
    ? {
        ...poolOptions,
        connectionString: process.env.DATABASE_URL,
        ssl: {
            ...(databaseSslCa ? { ca: databaseSslCa } : {}),
            rejectUnauthorized: true
        }
    }
    : {
        ...poolOptions,
        user: process.env.DB_USER,
        host: process.env.DB_HOST,
        database: process.env.DB_NAME,
        password: process.env.DB_PASSWORD,
        port: process.env.DB_PORT
    };

const pool = new Pool(poolConfig);

// =====================================================
// MULTI-BUSINESS TENANT CONTEXT (PHASE 2A)
// =====================================================
const tenantContext = new AsyncLocalStorage();
let tenantSystemMode = false;
let systemBusinessId = null;

const rawPoolConnect = localProductionD1Mode
    ? async function localProductionD1PostgresDisabled() { throw new Error("PostgreSQL is disabled in local Production D1 mode."); }
    : pool.connect.bind(pool);

const rawPoolQuery = async function (text, values) {
    const client = await rawPoolConnect();
    try {
        return await (networkMonitoring ? networkMonitoring.measureDatabaseQuery(text, () => client.query(text, values)) : client.query(text, values));
    } finally {
        client.release();
    }
};

function tenantDatabaseContext(store = tenantContext.getStore()) {
    const requestBusinessId = store?.businessId ? Number(store.businessId) : null;
    const requestSystemMode = store?.systemMode === true;
    const effectiveSystemMode = requestSystemMode || tenantSystemMode;
    const effectiveBusinessId = requestBusinessId || (effectiveSystemMode ? Number(systemBusinessId || 0) : null);
    return {
        businessId: effectiveBusinessId ? String(effectiveBusinessId) : '',
        systemMode: effectiveSystemMode ? 'on' : 'off'
    };
}

async function applyTenantDbContext(client, store = tenantContext.getStore()) {
    const context = tenantDatabaseContext(store);
    await client.query(
        "SELECT set_config('app.business_id', $1, true), set_config('app.system_mode', $2, true)",
        [context.businessId, context.systemMode]
    );
}

function queryCommand(query) {
    const sql = typeof query === 'string' ? query : String(query?.text || '');
    return sql.trim().match(/^(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK)\b/i)?.[1]?.toUpperCase() || '';
}

function wrapTenantAwareClient(client, store) {
    const rawQuery = client.query.bind(client);
    const rawRelease = client.release.bind(client);
    let transactionOpen = false;

    client.query = async (...args) => {
        const sql = typeof args[0] === 'string' ? args[0] : String(args[0]?.text || '');
        const command = queryCommand(args[0]);
        if (command === 'BEGIN' || command.startsWith('START')) {
            const result = await rawQuery(...args);
            transactionOpen = true;
            await applyTenantDbContext({ query: (...contextArgs) => rawQuery(...contextArgs) }, store);
            return result;
        }
        if ((command === 'COMMIT' || command === 'END' || command === 'ROLLBACK') && !/^ROLLBACK\s+TO\b/i.test(sql)) {
            const result = await rawQuery(...args);
            transactionOpen = false;
            return result;
        }
        if (transactionOpen) return networkMonitoring ? networkMonitoring.measureDatabaseQuery(args[0], () => rawQuery(...args)) : rawQuery(...args);

        await rawQuery('BEGIN');
        transactionOpen = true;
        try {
            await applyTenantDbContext({ query: (...contextArgs) => rawQuery(...contextArgs) }, store);
            const result = await (networkMonitoring ? networkMonitoring.measureDatabaseQuery(args[0], () => rawQuery(...args)) : rawQuery(...args));
            await rawQuery('COMMIT');
            transactionOpen = false;
            return result;
        } catch (error) {
            try { await rawQuery('ROLLBACK'); } catch (_) {}
            transactionOpen = false;
            throw error;
        }
    };

    client.release = error => {
        if (!transactionOpen) return rawRelease(error);
        transactionOpen = false;
        rawQuery('ROLLBACK').then(() => rawRelease(error), () => rawRelease(error || new Error('Could not roll back tenant transaction')));
    };
    return client;
}

function runSystemContext(fn) {
    return tenantContext.run({ systemMode: true }, fn);
}

networkMonitoring = createNetworkMonitoring({ pool, runSystemContext });

pool.query = async function (text, values) {
    const client = await rawPoolConnect();
    try {
        await client.query('BEGIN');
        await applyTenantDbContext(client);
        const result = await (networkMonitoring ? networkMonitoring.measureDatabaseQuery(text, () => client.query(text, values)) : client.query(text, values));
        await client.query('COMMIT');
        return result;
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw error;
    } finally {
        client.release();
    }
};

pool.connect = async function () {
    const client = await rawPoolConnect();
    return wrapTenantAwareClient(client, tenantContext.getStore());
};

pool.on("connect", client => {
    // Keep an error listener on checked-out clients too. node-postgres removes
    // its idle-client listener while a client is checked out, so a dropped
    // socket could otherwise emit an unhandled EventEmitter error and crash
    // the POS process even when the query itself is caught by its caller.
    client.on("error", error => {
        console.error("❌ PostgreSQL client connection error:", error.message);
    });
    console.log("✅ PostgreSQL connected");
});

pool.on(
    "error",
    e => console.error(
        "❌ PostgreSQL error:",
        e.message
    )
);

// =====================================================
// AUTHENTICATION / SESSION / PERMISSION HELPERS
// =====================================================

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
function hashSessionToken(token) {
    return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function createD1StagingBridgeToken(userId, businessId, scope, deviceId = null, capabilities = null) {
    const secret = String(process.env.D1_STAGING_BRIDGE_SECRET || "");
    if (secret.length < 32) throw new Error("D1 staging bridge is not configured");
    const issuedAt = Math.floor(Date.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "HS256", typ: "JWT" });
    const payload = encode({
        iss: "slash-pos-api",
        aud: "slash-pos-d1-staging",
        sub: Number(userId),
        business_id: Number(businessId),
        scope: String(scope),
        can_override_charge: capabilities?.overrideCharge === true,
        device_id: String(deviceId || "").trim().slice(0, 128) || null,
        notification_types: ["notifications.connect", "notifications.catchup"].includes(scope) && Array.isArray(capabilities?.notificationTypes)
            ? [...new Set(capabilities.notificationTypes.map(value => String(value)))].filter(value => ["orders", "kitchen", "service", "print", "reservations"].includes(value))
            : undefined,
        notification_origin: scope === "notifications.connect" ? String(capabilities?.notificationOrigin || "").slice(0, 512) : undefined,
        iat: issuedAt,
        exp: issuedAt + 90
    });
    const content = `${header}.${payload}`;
    const signature = crypto.createHmac("sha256", secret).update(content).digest("base64url");
    return `${content}.${signature}`;
}

const D1_STAGING_AUTH_SCOPES = new Set([
    "auth.device.read", "auth.users.read", "auth.login.read", "auth.login.write",
    "auth.session.read", "auth.session.write", "auth.device.register",
    "auth.support.view", "auth.support.business.write", "auth.support.user.write",
    "auth.support.license.write", "auth.support.device.write", "auth.support.key.write",
    "auth.support.login", "auth.public.registration", "auth.public.device.read", "auth.public.device.register",
    "auth.public.session.read", "auth.public.session.write", "auth.public.business.read"
]);

const d1OnboardedBusinessIds = new Set();
let d1ActiveBusinessIdsCache = [];

function createD1StagingAuthServiceToken(businessId, scope) {
    const secret = String(process.env.D1_STAGING_BRIDGE_SECRET || "");
    const id = Number(businessId);
    if (secret.length < 32 || !Number.isSafeInteger(id) || id <= 0 || !D1_STAGING_AUTH_SCOPES.has(String(scope))) {
        throw new Error("D1 staging authentication bridge is not configured");
    }
    const issuedAt = Math.floor(Date.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "HS256", typ: "JWT" });
    const payload = encode({
        iss: "slash-pos-api", aud: "slash-pos-d1-staging", sub: 0,
        business_id: id, scope: String(scope), device_id: null,
        iat: issuedAt, exp: issuedAt + 60
    });
    const content = `${header}.${payload}`;
    const signature = crypto.createHmac("sha256", secret).update(content).digest("base64url");
    return `${content}.${signature}`;
}

function createD1StagingPublicAuthServiceToken(scope) {
    const secret = String(process.env.D1_STAGING_BRIDGE_SECRET || "");
    const safeScope = String(scope || "");
    if (secret.length < 32 || !D1_STAGING_AUTH_SCOPES.has(safeScope) || !safeScope.startsWith("auth.public.")) {
        throw new Error("D1 public onboarding bridge is not configured");
    }
    const issuedAt = Math.floor(Date.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "HS256", typ: "JWT" });
    const payload = encode({ iss: "slash-pos-api", aud: "slash-pos-d1-staging", sub: 0, business_id: 0, scope: safeScope, device_id: null, iat: issuedAt, exp: issuedAt + 60 });
    const content = `${header}.${payload}`;
    return `${content}.${crypto.createHmac("sha256", secret).update(content).digest("base64url")}`;
}

async function ensureSessionTable() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS app_sessions (
            token VARCHAR(128) PRIMARY KEY,
            token_hash VARCHAR(64),
            user_id INTEGER NOT NULL,
            business_id INTEGER,
            device_id VARCHAR(128),
            expires_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`ALTER TABLE app_sessions ADD COLUMN IF NOT EXISTS business_id INTEGER`);
    await pool.query(`ALTER TABLE app_sessions ADD COLUMN IF NOT EXISTS device_id VARCHAR(128)`);
    await pool.query(`ALTER TABLE app_sessions ADD COLUMN IF NOT EXISTS token_hash VARCHAR(64)`);

    const legacySessions = await pool.query(`SELECT token FROM app_sessions WHERE token_hash IS NULL`);
    for (const row of legacySessions.rows) {
        const tokenHash = hashSessionToken(row.token);
        await pool.query(`UPDATE app_sessions SET token=$1,token_hash=$1 WHERE token=$2`, [tokenHash, row.token]);
    }
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_app_sessions_token_hash ON app_sessions(token_hash)`);
    await pool.query(`ALTER TABLE app_sessions ALTER COLUMN token_hash SET NOT NULL`);

    await pool.query(`DELETE FROM app_sessions older USING app_sessions newer WHERE older.user_id=newer.user_id AND (older.created_at<newer.created_at OR (older.created_at=newer.created_at AND older.token<newer.token))`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_app_sessions_one_per_user ON app_sessions(user_id)`);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_app_sessions_expires_at
        ON app_sessions(expires_at)
    `);

    await pool.query(`DROP INDEX IF EXISTS idx_app_sessions_user_id`);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_app_sessions_device_id
        ON app_sessions(device_id)
    `);
}

function derivePasswordHash(password, salt) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(String(password), salt, 64, (error, key) => error ? reject(error) : resolve(key));
    });
}

async function hashPassword(password) {
    const value = String(password);
    if (value.length > 1024) throw new Error("Password must be 1024 characters or fewer");
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = (await derivePasswordHash(value, salt)).toString("hex");
    return `${salt}:${hash}`;
}


async function ensureBusinessTable() {
    // Create the table first, then backfill any columns that may be missing
    // from an older/partially-created Phase 1 database.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS businesses (
            id SERIAL PRIMARY KEY,
            business_code VARCHAR(100) NOT NULL,
            business_name VARCHAR(200) NOT NULL,
            business_type VARCHAR(80) NOT NULL DEFAULT 'Cafe',
            owner_name VARCHAR(150),
            phone VARCHAR(40),
            email VARCHAR(180),
            address TEXT,
            city VARCHAR(100),
            state VARCHAR(100),
            gstin VARCHAR(40),
            logo_url TEXT,
            currency VARCHAR(10) NOT NULL DEFAULT '₹',
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);

    const columnMigrations = [
        { column: 'business_code', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS business_code VARCHAR(100)` },
        { column: 'business_name', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS business_name VARCHAR(200)` },
        { column: 'business_type', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS business_type VARCHAR(80) DEFAULT 'Cafe'` },
        { column: 'owner_name', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS owner_name VARCHAR(150)` },
        { column: 'phone', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS phone VARCHAR(40)` },
        { column: 'email', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS email VARCHAR(180)` },
        { column: 'address', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS address TEXT` },
        { column: 'city', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS city VARCHAR(100)` },
        { column: 'state', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS state VARCHAR(100)` },
        { column: 'gstin', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS gstin VARCHAR(40)` },
        { column: 'logo_url', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS logo_url TEXT` },
        { column: 'currency', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS currency VARCHAR(10) DEFAULT '₹'` },
        { column: 'active', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT TRUE` },
        { column: 'created_at', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP` },
        { column: 'updated_at', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP` },
        // Some earlier Phase 1 experiments added authentication fields directly
        // to businesses. Keep the column for compatibility but do not require it;
        // authentication now belongs to app_users.
        { column: 'password_hash', sql: `ALTER TABLE businesses ADD COLUMN IF NOT EXISTS password_hash TEXT` }
    ];
    const businessColumnResult = await pool.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema='public' AND table_name='businesses'
    `);
    const existingBusinessColumns = new Set(businessColumnResult.rows.map(row => String(row.column_name).toLowerCase()));
    for (const migration of columnMigrations) {
        if (existingBusinessColumns.has(migration.column)) continue;
        try {
            await pool.query(migration.sql);
            existingBusinessColumns.add(migration.column);
        } catch (error) {
            console.error(`Business table migration failed for businesses.${migration.column}:`, error.message);
            throw error;
        }
    }

    // Compatibility migration for older business schemas: any legacy required
    // columns outside the current canonical business model must not block a new
    // registration. This specifically handles old fields such as password_hash.
    const canonicalColumns = new Set([
        'id','business_code','business_name','business_type','owner_name','phone',
        'email','address','city','state','gstin','logo_url','currency','active',
        'created_at','updated_at'
    ]);
    const legacyRequired = await pool.query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema='public'
          AND table_name='businesses'
          AND is_nullable='NO'
          AND column_default IS NULL
    `);
    for (const row of legacyRequired.rows) {
        if (canonicalColumns.has(row.column_name)) continue;
        const identifier = String(row.column_name).replace(/"/g, '""');
        await pool.query(`ALTER TABLE businesses ALTER COLUMN "${identifier}" DROP NOT NULL`);
    }

    // Older Phase 1 databases may already have a business_code column with no
    // default. Backfill blank codes before any new registration can occur.
    await pool.query(`
        UPDATE businesses
        SET business_code = 'CAFE-' || id::text
        WHERE business_code IS NULL OR BTRIM(business_code) = ''
    `);
    await pool.query(`ALTER TABLE businesses ALTER COLUMN business_code SET NOT NULL`);
    await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_businesses_business_code
        ON businesses(business_code)
    `);

    // Existing installs may have been created before business_id existed.
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS business_id INTEGER REFERENCES businesses(id) ON DELETE SET NULL`);

    const existing = await pool.query(`SELECT id FROM businesses ORDER BY id LIMIT 1`);
    let defaultBusinessId;
    if (!existing.rows.length) {
        const created = await pool.query(`
            INSERT INTO businesses (business_code, business_name, business_type, owner_name, currency)
            VALUES ($1,$2,'Cafe','Administrator','₹')
            RETURNING id
        `, ['CAFE-DEFAULT','My Cafe']);
        defaultBusinessId = created.rows[0].id;
    } else {
        defaultBusinessId = existing.rows[0].id;
    }

    await pool.query(`UPDATE businesses SET business_type=COALESCE(NULLIF(business_type,''),'Cafe'), currency=COALESCE(NULLIF(currency,''),'₹'), active=COALESCE(active,TRUE), updated_at=COALESCE(updated_at,CURRENT_TIMESTAMP)`);
    await pool.query(`UPDATE app_users SET business_id=$1 WHERE business_id IS NULL`, [defaultBusinessId]);
}

function makeBusinessCode(businessName = '') {
    const base = String(businessName || 'CAFE')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 70) || 'CAFE';
    return `${base}-${Date.now().toString(36).toUpperCase().slice(-8)}`;
}

function cleanBusinessPayload(body = {}) {
    return {
        businessName: String(body.businessName || '').trim(),
        businessType: String(body.businessType || 'Cafe').trim() || 'Cafe',
        ownerName: String(body.ownerName || '').trim(),
        phone: String(body.phone || '').trim(),
        email: String(body.email || '').trim(),
        address: String(body.address || '').trim(),
        city: String(body.city || '').trim(),
        state: String(body.state || '').trim(),
        gstin: String(body.gstin || '').trim(),
        logoUrl: String(body.logoUrl || '').trim(),
        currency: String(body.currency || '₹').trim() || '₹'
    };
}

async function verifyPassword(password, stored) {
    if (!stored || !String(stored).includes(":")) return false;
    const [salt, expectedHex] = String(stored).split(":");
    try {
        const a = await derivePasswordHash(password, salt);
        const b = Buffer.from(expectedHex, "hex");
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch (_) { return false; }
}

function loginIdentityKey(scope, businessId, username) {
    return crypto.createHash("sha256").update(`${scope}:${Number(businessId) || 0}:${String(username || "").trim().toLowerCase()}`).digest("hex");
}

async function ensureLoginAttemptTable() {
    await rawPoolQuery(`CREATE TABLE IF NOT EXISTS api_rate_limits (
        bucket_key VARCHAR(64) PRIMARY KEY,
        scope VARCHAR(80) NOT NULL,
        window_started_at TIMESTAMPTZ NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 0
    )`);
    await rawPoolQuery(`CREATE TABLE IF NOT EXISTS auth_login_attempts (
        identity_key CHAR(64) PRIMARY KEY,
        window_started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        failure_count INTEGER NOT NULL DEFAULT 0,
        locked_until TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await rawPoolQuery(`CREATE INDEX IF NOT EXISTS idx_auth_login_attempts_updated_at ON auth_login_attempts(updated_at)`);
    persistentPublicRateLimitAvailable = true;
    persistentLoginLockoutAvailable = true;
}

async function getLoginLockout(identityKey) {
    if (!persistentLoginLockoutAvailable) {
        const bucket = loginLockoutFallback.get(identityKey);
        return bucket && bucket.lockedUntil > Date.now() ? bucket.lockedUntil : 0;
    }
    try {
        const result = await rawPoolQuery(`SELECT locked_until FROM auth_login_attempts WHERE identity_key=$1`, [identityKey]);
        const lockedUntil = result.rows[0]?.locked_until ? new Date(result.rows[0].locked_until).getTime() : 0;
        return lockedUntil > Date.now() ? lockedUntil : 0;
    } catch (error) {
        persistentLoginLockoutAvailable = false;
        console.warn("Persistent login lockout unavailable:", error.message);
        const bucket = loginLockoutFallback.get(identityKey);
        return bucket && bucket.lockedUntil > Date.now() ? bucket.lockedUntil : 0;
    }
}

async function recordFailedLogin(identityKey) {
    if (!persistentLoginLockoutAvailable) return recordFailedLoginLocally(identityKey);
    try {
        const result = await rawPoolQuery(`
            INSERT INTO auth_login_attempts(identity_key,window_started_at,failure_count,locked_until,updated_at)
            VALUES($1,CURRENT_TIMESTAMP,1,NULL,CURRENT_TIMESTAMP)
            ON CONFLICT(identity_key) DO UPDATE SET
                failure_count=CASE
                    WHEN auth_login_attempts.window_started_at <= CURRENT_TIMESTAMP - INTERVAL '15 minutes' THEN 1
                    ELSE auth_login_attempts.failure_count+1
                END,
                window_started_at=CASE
                    WHEN auth_login_attempts.window_started_at <= CURRENT_TIMESTAMP - INTERVAL '15 minutes' THEN CURRENT_TIMESTAMP
                    ELSE auth_login_attempts.window_started_at
                END,
                locked_until=CASE
                    WHEN (CASE WHEN auth_login_attempts.window_started_at <= CURRENT_TIMESTAMP - INTERVAL '15 minutes' THEN 1 ELSE auth_login_attempts.failure_count+1 END) >= 5
                        THEN CURRENT_TIMESTAMP + INTERVAL '15 minutes'
                    ELSE NULL
                END,
                updated_at=CURRENT_TIMESTAMP
            RETURNING locked_until
        `, [identityKey]);
        const lockedUntil = result.rows[0]?.locked_until ? new Date(result.rows[0].locked_until).getTime() : 0;
        return lockedUntil > Date.now() ? lockedUntil : 0;
    } catch (error) {
        persistentLoginLockoutAvailable = false;
        console.warn("Persistent login lockout unavailable:", error.message);
        return recordFailedLoginLocally(identityKey);
    }
}

function recordFailedLoginLocally(identityKey) {
    const now = Date.now();
    const bucket = loginLockoutFallback.get(identityKey);
    const next = !bucket || bucket.windowStartedAt <= now - 15 * 60 * 1000
        ? { windowStartedAt: now, failureCount: 1, lockedUntil: 0 }
        : { ...bucket, failureCount: bucket.failureCount + 1 };
    if (next.failureCount >= 5) next.lockedUntil = now + 15 * 60 * 1000;
    loginLockoutFallback.set(identityKey, next);
    return next.lockedUntil > now ? next.lockedUntil : 0;
}

async function clearLoginFailures(identityKey) {
    loginLockoutFallback.delete(identityKey);
    if (!persistentLoginLockoutAvailable) return;
    try { await rawPoolQuery(`DELETE FROM auth_login_attempts WHERE identity_key=$1`, [identityKey]); }
    catch (error) { persistentLoginLockoutAvailable = false; console.warn("Could not clear login failure state:", error.message); }
}

async function createSession(user, device) {
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const businessId = Number(user.business_id || 0) || null;
    const deviceId = device?.device_id ? String(device.device_id) : null;

    const created = await tenantContext.run({ businessId }, () => pool.query(`
        WITH eligible_user AS (
            UPDATE app_users
            SET failed_login_attempts=0,updated_at=CURRENT_TIMESTAMP
            WHERE id=$3::integer AND business_id=$4::integer AND active=TRUE AND is_blocked=FALSE
            RETURNING id,business_id
        )
        INSERT INTO app_sessions (token, token_hash, user_id, business_id, device_id, expires_at)
        SELECT $1,$2,eligible_user.id,eligible_user.business_id,$5,$6
        FROM eligible_user
        ON CONFLICT (user_id) DO UPDATE SET token=EXCLUDED.token, token_hash=EXCLUDED.token_hash, business_id=EXCLUDED.business_id, device_id=EXCLUDED.device_id, expires_at=EXCLUDED.expires_at, created_at=CURRENT_TIMESTAMP
        RETURNING user_id
    `, [hashSessionToken(token), hashSessionToken(token), user.id, businessId, deviceId, expiresAt]));
    if (!created.rows.length) return null;

    return {
        token,
        userId: user.id,
        businessId,
        deviceId,
        expiresAt: expiresAt.getTime()
    };
}

function getCookie(req, name) {
    const header = String(req.headers.cookie || "");
    for (const part of header.split(";")) {
        const idx = part.indexOf("=");
        if (idx < 0) continue;
        const key = part.slice(0, idx).trim();
        if (key !== name) continue;
        return decodeURIComponent(part.slice(idx + 1).trim());
    }
    return null;
}

function setCookie(res, name, value, options = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path || "/"}`];
    if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
    if (options.httpOnly !== false) parts.push("HttpOnly");
    if (options.sameSite) parts.push(`SameSite=${options.sameSite}`);
    if (options.secure !== false && (process.env.NODE_ENV === "production" || options.sameSite === "None")) parts.push("Secure");
    res.append("Set-Cookie", parts.join("; "));
}

function clearCookie(res, name) {
    setCookie(res, name, "", { maxAge: 0, httpOnly: true, sameSite: "None", secure: true });
}

async function getSessionUser(req) {
    if (req._verifiedSessionContext) return req._verifiedSessionContext;
    const auth = String(req.headers.authorization || "");
    let token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) token = getCookie(req, "cafe_session") || "";
    if (!token) return null;

    if (token.startsWith("d1stg_")) {
        const result = await findD1StagingSession(token);
        if (result.status === 401 || result.status === 404) return null;
        if (result.status < 200 || result.status >= 300) {
            throw Object.assign(new Error(result.body?.error || "D1 session verification is unavailable"), { status: result.status });
        }
        const session = result.body;
        return {
            token, userId: Number(session.user_id), businessId: Number(session.business_id),
            deviceId: session.device_id, expiresAt: new Date(session.expires_at).getTime(),
            d1Staging: true, user: session.user, device: session.device, license: session.license
        };
    }

    if (localProductionD1Mode) return null;

    const result = await pool.query(
        `
        SELECT token, user_id, business_id, device_id, expires_at
        FROM app_sessions
        WHERE token_hash = $1
        LIMIT 1
        `,
        [hashSessionToken(token)]
    );

    const session = result.rows[0];
    if (!session) return null;

    if (d1StagingBusinessIdAllowed(session.business_id)) {
        await pool.query(`DELETE FROM app_sessions WHERE token_hash = $1`, [hashSessionToken(token)]);
        return null;
    }

    const expiresAt = new Date(session.expires_at).getTime();
    if (expiresAt < Date.now()) {
        await pool.query(`DELETE FROM app_sessions WHERE token_hash = $1`, [hashSessionToken(token)]);
        return null;
    }

    return {
        token,
        userId: session.user_id,
        businessId: session.business_id,
        deviceId: session.device_id,
        expiresAt
    };
}

async function loadSessionUser(session) {
    if (session?.d1Staging) return session.user || null;
    const businessId = Number(session.businessId || 0);
    if (!businessId) return null;

    return tenantContext.run({ businessId }, async () => {
        const result = await pool.query(`
            SELECT u.id, u.display_name, u.username, u.profile_id, u.business_id, u.active,u.permissions_override,
                   u.is_owner,u.is_blocked,
                   b.business_name, b.business_type, b.owner_name, b.phone AS business_phone,
                   b.email AS business_email, b.address AS business_address, b.city, b.state, b.gstin,
                   b.logo_url, b.currency, b.active AS business_active,
                   p.name AS profile_name, COALESCE(u.permissions_override, p.permissions, '{}'::jsonb) AS permissions
            FROM app_users u
            LEFT JOIN businesses b ON b.id = u.business_id
            LEFT JOIN access_profiles p ON p.id = u.profile_id AND p.business_id = u.business_id
            WHERE u.id = $1 AND u.business_id = $2
        `, [session.userId, businessId]);
        const user = result.rows[0];
        return user && user.active && user.is_blocked !== true ? user : null;
    });
}

async function getRegisteredDevice(deviceId) {
    if (!deviceId) return null;
    const result = await runSystemContext(() => pool.query(`
        SELECT d.*, row_to_json(l) AS license_data
        FROM registered_devices d
        LEFT JOIN business_licenses l ON l.id = d.license_id
        WHERE d.device_id = $1
        LIMIT 1
    `, [deviceId]));
    return result.rows[0] || null;
}

async function getEffectiveLicense(businessId) {
    const result = await runSystemContext(() => pool.query(`
        SELECT * FROM business_licenses
        WHERE business_id = $1
        ORDER BY id DESC
        LIMIT 1
    `, [Number(businessId)]));
    const license = result.rows[0] || null;
    if (!license) return null;

    const now = Date.now();
    const starts = new Date(license.starts_at).getTime();
    const expires = new Date(license.expires_at).getTime();

    if (license.status === "active" && expires < now) {
        await runSystemContext(() => pool.query(`UPDATE business_licenses SET status='expired', updated_at=CURRENT_TIMESTAMP WHERE id=$1`, [license.id]));
        license.status = "expired";
    }

    if (license.status !== "active") return license;
    if (starts > now || expires < now) return license;
    return license;
}

const SUPPORT_LICENSE_TYPES = ['Trial', 'Sales'];

const SUPPORT_LICENSE_ADDONS = ["Marketing", "Table QR"];

function parseSupportLicenseAddons(value) {
    const source = Array.isArray(value) ? value : String(value || "").split(/[;,]/);
    const selected = new Set();
    for (const entry of source) {
        const normalized = String(entry || "").trim().toLowerCase();
        const canonical = SUPPORT_LICENSE_ADDONS.find(addOn => addOn.toLowerCase() === normalized);
        if (canonical) selected.add(canonical);
        else if (normalized && normalized !== "none") {
            throw Object.assign(new Error(`Unknown license add-on: ${String(entry).slice(0, 60)}`), { status: 400 });
        }
    }
    return SUPPORT_LICENSE_ADDONS.filter(addOn => selected.has(addOn));
}

function normalizeSupportLicenseSelection(licenseTypeInput, addOnInput, fallbackType = "Sales", fallbackAddOn = null) {
    const rawType = String(licenseTypeInput === undefined ? fallbackType : licenseTypeInput || fallbackType).trim();
    const legacyMarketing = rawType.toLowerCase() === "marketing";
    const licenseType = legacyMarketing ? "Sales" : rawType;
    const rawAddons = addOnInput === undefined ? (legacyMarketing ? ["Marketing"] : fallbackAddOn) : addOnInput;
    const addOns = parseSupportLicenseAddons(rawAddons);
    return { licenseType, addOn: addOns.length ? addOns.join(", ") : null };
}

function licenseHasAddon(license, addon) {
    try { return parseSupportLicenseAddons(license?.add_on).includes(addon); }
    catch (_) { return false; }
}

async function businessHasLicenseAddon(businessId, addon) {
    const result = await runSystemContext(() => pool.query(
        `SELECT add_on FROM business_licenses WHERE business_id=$1 AND status='active'
            AND starts_at<=CURRENT_TIMESTAMP AND expires_at>=CURRENT_TIMESTAMP
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [Number(businessId)]
    ));
    return licenseHasAddon(result.rows[0], addon);
}

function normalizeSupportLicenseTerm(licenseTypeInput, durationInput, fallbackPlan = 'Sales', fallbackDuration = null) {
    const rawType = licenseTypeInput === undefined ? fallbackPlan : licenseTypeInput;
    const normalized = String(rawType || 'Sales').trim().toLowerCase();
    const licenseType = SUPPORT_LICENSE_TYPES.find(type => type.toLowerCase() === normalized);
    if (!licenseType) throw Object.assign(new Error('License type must be Trial or Sales'), { status: 400 });

    const allowedDurations = licenseType === 'Trial' ? [1] : [3, 6, 12];
    const durationMonths = Number(durationInput === undefined || durationInput === null || durationInput === ''
        ? (fallbackDuration || (licenseType === 'Trial' ? 1 : 12))
        : durationInput);
    if (!allowedDurations.includes(durationMonths)) {
        throw Object.assign(new Error(licenseType === 'Trial'
            ? 'Trial licenses are valid for 1 month'
            : 'Sales licenses must be valid for 3, 6, or 12 months'), { status: 400 });
    }
    return { licenseType, durationMonths };
}

function addUtcMonthsClamped(date, months) {
    const result = new Date(date.getTime());
    const day = result.getUTCDate();
    result.setUTCDate(1);
    result.setUTCMonth(result.getUTCMonth() + months);
    const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
    result.setUTCDate(Math.min(day, lastDay));
    return result;
}

async function assertActiveDeviceAndLicense(deviceId, expectedBusinessId = null) {
    const device = await getRegisteredDevice(deviceId);
    if (!device) throw Object.assign(new Error("Device is not registered"), { code: "DEVICE_NOT_REGISTERED" });
    if (device.status !== "active") throw Object.assign(new Error("Device registration has been revoked"), { code: "DEVICE_REVOKED" });
    if (expectedBusinessId && Number(device.business_id) !== Number(expectedBusinessId)) {
        throw Object.assign(new Error("Device is registered to a different business"), { code: "DEVICE_BUSINESS_MISMATCH" });
    }

    let license = device.license_data || null;
    if (!license) throw Object.assign(new Error("No license is assigned to this business"), { code: "LICENSE_MISSING" });

    const now = Date.now();
    const starts = new Date(license.starts_at).getTime();
    const expires = new Date(license.expires_at).getTime();

    if (license.status === "active" && expires < now) {
        await runSystemContext(() => pool.query(
            `UPDATE business_licenses SET status='expired', updated_at=CURRENT_TIMESTAMP WHERE id=$1`,
            [license.id]
        ));
        license = { ...license, status: "expired" };
    }

    if (license.status !== "active") throw Object.assign(new Error(`Business license is ${license.status}`), { code: "LICENSE_INACTIVE" });
    if (starts > now) throw Object.assign(new Error("Business license has not started yet"), { code: "LICENSE_NOT_STARTED" });
    if (expires < now) throw Object.assign(new Error("Business license has expired"), { code: "LICENSE_EXPIRED" });

    if (!device.last_seen_at || Date.now() - new Date(device.last_seen_at).getTime() > 60000) {
        await runSystemContext(() => pool.query(`UPDATE registered_devices SET last_seen_at=CURRENT_TIMESTAMP WHERE id=$1`, [device.id]));
    }
    delete device.license_data;
    return { device, license };
}

function permissionForRequest(req) {
    const rawPath = String(req.path || "");
    const path = rawPath.startsWith("/api/") ? rawPath.slice(4) : rawPath;
    const method = req.method.toUpperCase();
    const restoreBody = req.body && typeof req.body === "object" ? req.body : {};
    if (/^\/orders\/\d+$/.test(path) && ["PUT", "PATCH"].includes(method) &&
        (restoreBody.restoreCancelled === true || restoreBody.restore_cancelled === true || restoreBody.restoreVoided === true || restoreBody.restore_voided === true)) {
        return "orders.view";
    }
    if (path === '/auth/me' && method === 'GET') return 'auth.session';
    if (path === '/auth/heartbeat' && method === 'GET') return 'auth.session';
    if (path === '/notifications/stream-ticket' && method === 'POST') return 'notifications.connect';
    if (path.startsWith('/auth/')) return null;
    if (path === '/d1-staging/menu' || path === '/d1-staging/menu/categories') return 'menu.view';
    if (path === '/d1-staging/business') return 'settings.view';
    if (path === '/d1-staging/orders' && method === 'POST') return 'new_order.create';
    if (/^\/d1-staging\/orders\/\d+\/settle$/.test(path) && method === 'POST') return 'payments.create';
    if (path.startsWith('/d1-staging/orders')) return method === 'GET' ? 'orders.view' : null;
    if (path === '/dashboard/stats') return 'dashboard.view';
    if (path === '/reports/advanced') return req.query?.export === '1' ? 'advanced_reports.export' : 'advanced_reports.view';
    if (path === '/reports/order-categories') return req.query?.export === '1' ? 'reports.export' : 'reports.view';
    if (path === '/reports/sales-summary') return req.query?.export === '1' ? 'reports.export' : 'reports.view';
    if (path === '/customers' && req.query?.export === '1') return 'customers.export';
    if (path.startsWith('/reports/')) return 'reports.view';
    if (path === '/settings') return method === 'GET' ? 'settings.view' : 'settings.edit';
    if (path === '/business/profile/logo') return method === 'PUT' ? 'settings.edit' : 'settings.view';
    if (path.startsWith('/image-storage/')) {
        const entity = path.split('/')[2];
        if (!['POST', 'DELETE'].includes(method)) return null;
        return entity === 'logo' ? 'settings.edit' : ['item', 'category'].includes(entity) ? 'menu.edit' : null;
    }
    if (path === '/settings/sales-channels') return method === 'GET' ? 'settings.view' : 'settings.edit';
    if (path === '/menu-option-sets') return method === 'GET' ? 'menu.view' : 'menu.edit';
    if (path === '/billing-adjustments' || path.startsWith('/billing-adjustments/')) return method === 'GET' ? 'settings.view' : 'settings.edit';
    if (path.startsWith('/system/')) return 'deployment.view';
    if (path === '/license/status') return 'settings.view';
    if (path.startsWith('/kot-print-jobs/')) return 'kitchen.print';
    if (path === '/kot-device-print-settings') return method === 'GET' ? 'kot_groups.view' : 'kot_groups.edit';
    if (path === '/kot-printing-mode') {
        if (req.user?.permissions?.['new_order.create'] === true) return 'new_order.create';
        if (req.user?.permissions?.['kitchen.print'] === true) return 'kitchen.print';
        return 'orders.view';
    }
    if (path === '/qr-service-requests' || path.startsWith('/qr-service-requests/')) return method === 'GET' ? 'qr_service_requests.view' : 'qr_service_requests.manage';
    if (path === '/printers' || path.startsWith('/printers/')) {
        if (path.endsWith('/test') || path.endsWith('/print')) return req.query?.source === 'kot' ? 'kitchen.print' : req.query?.source === 'order' ? 'orders.print_open' : 'printer.print';
        if (method === 'GET') return req.query?.source === 'order' ? 'orders.print_open' : 'printer.view';
        if (method === 'POST') return 'printer.create';
        if (['PUT','PATCH'].includes(method)) return 'printer.edit';
        if (method === 'DELETE') return 'printer.delete';
    }
    if (path === '/orders/qr-notifications') return req.user?.permissions?.['orders.view'] === true ? 'orders.view' : 'kitchen.view';
    if (path === '/notifications/catchup' && method === 'GET') return 'notifications.catchup';
    if (path === '/access' || path.startsWith('/access/')) {
        if (method === 'GET') return 'access.view';
        if (method === 'POST') return 'access.create';
        if (['PUT','PATCH'].includes(method)) return 'access.edit';
        if (method === 'DELETE') return 'access.delete';
    }
    const groups = [
        ['marketing','marketing'], ['kot-groups','kot_groups'], ['expenses','expenses'], ['loyalty','loyalty'],
        ['advanced-reports','advanced_reports'], ['deployment','deployment'], ['menu','menu'], ['customers','customers'],
        ['tables','tables'], ['devices','devices'], ['reservations','reservations'], ['kot','kitchen'], ['payments','payments'], ['invoices','payments']
    ];
    for (const [prefix,module] of groups) {
        if (path === '/' + prefix || path.startsWith('/' + prefix + '/')) {
            if (module === 'kitchen') {
                if (req.query?.print === '1') return 'kitchen.print';
                if (method === 'GET' && req.query?.orderId !== undefined) return 'orders.view';
                if (method === 'GET' && req.query?.range === 'all' && req.user?.permissions?.['orders.print_open'] === true) return 'orders.print_open';
                return method === 'GET' ? 'kitchen.view' : 'kitchen.edit';
            }
            if (method === 'GET') return module + '.view';
            if (method === 'POST') return module + '.create';
            if (['PUT','PATCH'].includes(method)) return module + '.edit';
            if (method === 'DELETE') return module + '.delete';
        }
    }
    if (path.endsWith('/payment-summary')) return 'payments.view';
    if (/^\/orders\/\d+\/settle$/.test(path) && method === 'POST') return 'payments.create';
    if (/^\/orders\/\d+\/qr-status$/.test(path) && method === 'PUT') return 'kitchen.edit';
    if (path === '/orders' || path.startsWith('/orders/')) {
        if (/^\/orders\/\d+\/cancel$/.test(path) && method === 'PUT') return 'orders.cancel';
        if (/^\/orders\/\d+\/printed$/.test(path)) return 'orders.print_open';
        if (/^\/orders\/\d+\/kot$/.test(path)) return 'kitchen.print';
        if (method === 'GET') return 'orders.view';
        if (method === 'POST') return 'new_order.create';
        if (['PUT','PATCH'].includes(method)) return /^\/orders\/\d+$/.test(path) ? 'orders.edit_open' : 'orders.edit';
        if (method === 'DELETE') return 'orders.delete';
    }
    return null;
}

function isAdminPOSUser(req) {
    return req?.user?.is_owner === true || String(req?.user?.profile_name || "").trim().toLocaleLowerCase() === "admin";
}

async function featurePermissionsForRequest(req) {
    const path = String(req.path || "").replace(/^\/api(?=\/)/, "").replace(/^\/d1-staging(?=\/)/, "");
    const method = String(req.method || "GET").toUpperCase();
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const required = [];
    const add = key => required.push("pos_feature." + key);
    const isWrite = method !== "GET" && method !== "HEAD";
    const checkout = body.checkout && typeof body.checkout === "object" ? body.checkout : {};
    const isNonChargeable = [body.paymentMethod, body.payment_method, body.paymentMode, body.payment_mode, body.saleType, body.sale_type,
        checkout.paymentMethod, checkout.paymentMode]
        .some(value => /non[ -]?chargeable/i.test(String(value || ""))) || body.nonChargeable === true || body.non_chargeable === true || checkout.nonChargeable === true;
    const hasManualDiscountOverride = body.discountOverride === true || body.discount_override === true || checkout.discountOverride === true || checkout.discount_override === true;
    const hasDiscountRule = Boolean(body.discountAdjustmentId || body.marketingDealId || checkout.discountAdjustmentId || checkout.marketingDealId)
        || [body.items, checkout.items].some(items => Array.isArray(items) && items.some(item => item && (item.itemDiscountRuleId || item.item_discount_rule_id)));
    // Manual amounts are authorized by Override Discount and independently
    // checked by the D1 order handler. Apply Discount is for selecting a saved
    // discount or item-discount rule; requiring both blocked override-only staff.
    const requiresApplyDiscount = hasDiscountRule;
    const orderIdPath = /^\/orders\/\d+(?:\/|$)/.test(path);
    // QR workflow transitions are authorized by kitchen.edit and handled by D1.
    // They do not edit bill contents, so do not query PostgreSQL for order state.
    const isQrWorkflowStatusUpdate = method === "PUT" && /^\/orders\/\d+\/qr-status$/.test(path);

    // Production D1 order writes verify this capability against the signed-in
    // actor's current effective permissions in D1. Keep this Node-side check
    // only for legacy PostgreSQL orders, which do not pass through that worker.
    if (hasManualDiscountOverride && !d1StagingPosEnabledForRequest(req)) add("override_discount");
    if (body.chargeOverride === true || body.charge_override === true || checkout.chargeOverride === true) add("override_charge");

    if (path === "/settings" && isWrite) add("pos_preferences");
    if ((path === "/printers" || path.startsWith("/printers/")) && isWrite) add("manage_printers");
    if ((path === "/qr-service-requests" || path.startsWith("/qr-service-requests/")) && isWrite) add("edit_service_ticket");
    if ((path === "/billing-adjustments" || path.startsWith("/billing-adjustments/")) && isWrite) add("edit_charge");
    if (path.startsWith("/loyalty/") && isWrite) {
        add("manage_rista_cards");
        if (path.includes("/adjust")) add("modify_prepaid_balance");
    }
    if (/^\/menu\/\d+\/qr-stock$/.test(path) && isWrite) {
        add("manage_sold_out_items");
        if (body.inStock === false) add("mark_out_of_stock");
    }

    if (path === "/orders" && method === "POST") {
        add("create_new_order");
        if (checkout && Object.keys(checkout).length) add("record_payment_and_settle_order");
        if (/^open$/i.test(String(body.initialStatus || body.status || "")) || checkout.keepOpen === true || body.keepOpen === true) add("save_or_hold_an_order");
        if (isNonChargeable) {
            add("apply_non_chargeable_sales");
            add("create_non_chargeable_sales");
        }
        if (requiresApplyDiscount) add("apply_discount");
        if (String(checkout.paymentMode || body.paymentMode || "").toLowerCase() === "split" || (Array.isArray(checkout.payments) && checkout.payments.length > 1)) add("split_bill");
    }
    if (/^\/orders\/\d+\/settle$/.test(path) && method === "POST") {
        add("record_payment_and_settle_order");
        if (isNonChargeable) add("apply_non_chargeable_sales");
        if (String(body.paymentMode || body.payment_mode || "").toLowerCase() === "partial" && body.keepOpen !== true) add("close_order_with_balance_amount");
        if (String(body.paymentMode || body.payment_mode || "").toLowerCase() === "split" || (Array.isArray(body.payments) && body.payments.length > 1)) add("split_bill");
        if (requiresApplyDiscount) add("apply_discount");
    }
    if (/^\/orders\/\d+\/cancel$/.test(path) && isWrite) add("cancel_sale");
    if ((path === "/orders" || path.startsWith("/orders/")) && method === "GET" && /^(closed|completed|settled)$/i.test(String(req.query?.status || req.query?.tab || ""))) add("view_closed_orders");
    if (orderIdPath && ["PUT", "PATCH"].includes(method) && !isQrWorkflowStatusUpdate) {
        const restoreRequest = /^\/orders\/\d+$/.test(path) && ["PUT", "PATCH"].includes(String(req.method || "").toUpperCase()) &&
            (req.body?.restoreCancelled === true || req.body?.restore_cancelled === true || req.body?.restoreVoided === true || req.body?.restore_voided === true);
        if (body.checkout && typeof body.checkout === "object") add("record_payment_and_settle_order");
        if (body.status && /cancel/i.test(String(body.status))) add("cancel_sale");
        if (body.status && /void/i.test(String(body.status))) add("void_sale");
        if (body.restoreCancelled === true || body.restore_cancelled === true) add("uncancel_sale");
        if (body.restoreVoided === true || body.restore_voided === true) add("unvoid_sale");
        if (requiresApplyDiscount || body.itemDiscounts || body.item_discounts) add("apply_discount");
        if (body.chargeAdjustmentId || body.charge_amount !== undefined) add("edit_charge");
        const orderId = Number(path.match(/^\/orders\/(\d+)/)?.[1]);
        let state = null;
        if (Number.isInteger(orderId) && orderId > 0 && Number(req.user?.business_id) > 0 && !restoreRequest) {
            if (d1StagingPosEnabledForRequest(req)) {
                // D1-routed orders may not exist in PostgreSQL. Read from the same
                // Worker that handles the write so feature checks use the right state.
                const d1Order = await fetchD1StagingPos(req, "pos/orders/" + orderId, "orders.view");
                if (d1Order.status >= 200 && d1Order.status < 300) state = d1Order.body?.order || null;
                else if (d1Order.status !== 404) throw new Error("Could not verify order permissions in D1.");
            } else {
                state = (await pool.query(
                    "SELECT status,bill_printed_at,customer_id,public_tracking_token FROM orders WHERE id=$1 AND business_id=$2",
                    [orderId, Number(req.user.business_id)]
                )).rows[0] || null;
            }
        }
        const isClosed = String(state?.status || "").toLowerCase() === "completed";
        const billPrinted = Boolean(state?.bill_printed_at);
        let transferItemsPrinted = billPrinted;
        const destinationOrderId = Number(body.destinationOrderId || body.destination_order_id || 0);
        if ((body.transferItems === true || body.transfer_items === true) && Number.isSafeInteger(destinationOrderId) && destinationOrderId > 0) {
            if (d1StagingPosEnabledForRequest(req)) {
                const destinationState = await fetchD1StagingPos(req, "pos/orders/" + destinationOrderId, "orders.view");
                if (destinationState.status >= 200 && destinationState.status < 300) transferItemsPrinted = transferItemsPrinted || Boolean(destinationState.body?.order?.bill_printed_at);
                else if (destinationState.status !== 404) throw new Error("Could not verify the destination order permissions in D1.");
            } else {
                const destinationState = await pool.query("SELECT bill_printed_at FROM orders WHERE id=$1 AND business_id=$2", [destinationOrderId, Number(req.user.business_id)]);
                transferItemsPrinted = transferItemsPrinted || Boolean(destinationState.rows[0]?.bill_printed_at);
            }
        }
        if (isClosed) add("update_closed_orders");
        if (billPrinted) {
            if (body.items !== undefined || body.orderType !== undefined || body.tableNumber !== undefined) add("edit_order_after_print");
            if (body.customerId !== undefined && Number(body.customerId || 0) !== Number(state?.customer_id || 0)) add("edit_customer_after_bill_print");
            if (hasDiscount || body.marketingDealId !== undefined) add("edit_coupons_offers_after_bill_print");
            if (body.chargeAdjustmentId || body.charge_amount !== undefined || body.chargeOverride === true || body.charge_override === true) add("edit_charge_after_bill_print");
        }
        if (body.transferItems === true || body.transfer_items === true) add(transferItemsPrinted ? "transfer_items_after_bill_print" : "transfer_items_before_bill_print");
        if (state?.public_tracking_token && body.items !== undefined) add("edit_online_orders_uneditable_sale_items");
    }
    if (path === "/settings/sales-channels" && isWrite) add("pos_preferences");
    return [...new Set(required)];
}

async function requireAuth(req, res, next) {
    try {
        if (req.path === "/public/device/register" || req.path.startsWith("/support/")) return next();
        const authHeader = String(req.headers.authorization || "");
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : (getCookie(req, "cafe_session") || "");
        if (!token) return res.status(401).json({ error: "Authentication required" });

        let row;
        if (token.startsWith("d1stg_")) {
            const staging = await findD1StagingSession(token);
            if (staging.status === 401 || staging.status === 404) return res.status(401).json({ error: "Authentication required" });
            if (staging.status < 200 || staging.status >= 300) {
                const status = [400, 403].includes(staging.status) ? staging.status : 503;
                return res.status(status).json({ error: staging.body?.error || "D1 session verification is unavailable", code: staging.body?.code || "D1_AUTH_UNAVAILABLE" });
            }
            const session = staging.body || {};
            const signedInUser = session.user || {};
            row = {
                token: session.token_hash, user_id: session.user_id, business_id: session.business_id,
                device_id: session.device_id, expires_at: session.expires_at,
                id: signedInUser.id, display_name: signedInUser.display_name, username: signedInUser.username,
                profile_id: signedInUser.profile_id, user_business_id: signedInUser.business_id,
                active: signedInUser.active, is_blocked: signedInUser.is_blocked,
                permissions_override: signedInUser.permissions_override, is_owner: signedInUser.is_owner,
                business_name: signedInUser.business_name, business_type: signedInUser.business_type,
                owner_name: signedInUser.owner_name, business_phone: signedInUser.business_phone,
                business_email: signedInUser.business_email, business_address: signedInUser.business_address,
                city: signedInUser.city, state: signedInUser.state, gstin: signedInUser.gstin,
                currency: signedInUser.currency, business_active: signedInUser.business_active,
                profile_name: signedInUser.profile_name, permissions: signedInUser.permissions,
                device_data: session.device, license_data: session.license
            };
        } else {
        if (localProductionD1Mode) return res.status(401).json({ error: "Sign in with a Production D1 session." });
        // Resolve authentication context in one indexed query instead of three serial lookups.
        const result = await runSystemContext(() => pool.query(`
            WITH device_activity AS (
                UPDATE registered_devices
                SET last_seen_at=CURRENT_TIMESTAMP
                WHERE device_id=(SELECT device_id FROM app_sessions WHERE token_hash=$1 AND expires_at>CURRENT_TIMESTAMP LIMIT 1)
                  AND business_id <> ALL($2::integer[])
                  AND (last_seen_at IS NULL OR last_seen_at < CURRENT_TIMESTAMP - INTERVAL '1 minute')
                RETURNING id
            )
            SELECT s.token_hash AS token, s.user_id, s.business_id, s.device_id, s.expires_at,
                   u.id, u.display_name, u.username, u.profile_id, u.business_id AS user_business_id,
                   u.active, u.is_blocked, u.permissions_override, u.is_owner,
                   b.business_name, b.business_type, b.owner_name, b.phone AS business_phone,
                   b.email AS business_email, b.address AS business_address, b.city, b.state, b.gstin,
                   b.currency, b.active AS business_active,
                   p.name AS profile_name, COALESCE(u.permissions_override, p.permissions, '{}'::jsonb) AS permissions,
                   row_to_json(d) AS device_data, row_to_json(l) AS license_data
            FROM app_sessions s
            JOIN app_users u ON u.id=s.user_id AND u.business_id=s.business_id
            LEFT JOIN businesses b ON b.id=u.business_id
            LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
            LEFT JOIN registered_devices d ON d.device_id=s.device_id
            LEFT JOIN business_licenses l ON l.id=d.license_id
            CROSS JOIN (SELECT COUNT(*) FROM device_activity) activity_touch
            WHERE s.token_hash=$1
            LIMIT 1
        `, [hashSessionToken(token), d1StagingAuthBusinessIds()]));
        row = result.rows[0];
        if (row && d1StagingBusinessIdAllowed(row.user_business_id)) {
            await runSystemContext(() => pool.query("DELETE FROM app_sessions WHERE token_hash=$1", [hashSessionToken(token)]));
            return res.status(401).json({ error: "This business now signs in through D1 staging. Please sign in again." });
        }
        }
        if (!row || new Date(row.expires_at).getTime() < Date.now()) {
            if (row) await runSystemContext(() => pool.query("DELETE FROM app_sessions WHERE token_hash=$1", [hashSessionToken(token)]));
            return res.status(401).json({ error: "Authentication required" });
        }
        const user = {
            id: row.id, display_name: row.display_name, username: row.username, profile_id: row.profile_id,
            business_id: row.user_business_id, active: row.active, is_blocked: row.is_blocked === true, permissions_override: row.permissions_override, is_owner: row.is_owner === true,
            business_name: row.business_name, business_type: row.business_type, owner_name: row.owner_name,
            business_phone: row.business_phone, business_email: row.business_email, business_address: row.business_address,
            city: row.city, state: row.state, gstin: row.gstin, currency: row.currency,
            business_active: row.business_active, profile_name: row.profile_name, permissions: row.permissions
        };
        if (!user.active) return res.status(401).json({ error: "Session is invalid or user is inactive" });
        if (user.is_blocked) {
            await runSystemContext(() => pool.query("DELETE FROM app_sessions WHERE token_hash=$1", [hashSessionToken(token)]));
            return res.status(401).json({ error: "This account is blocked. Ask an Admin or Manager to unblock it." });
        }
        if (!user.business_id || user.business_active === false) return res.status(403).json({ error: "Business account is inactive or not assigned" });

        const device = row.device_data;
        const license = row.license_data;
        let invalid = null;
        if (!device) invalid = { code: "DEVICE_NOT_REGISTERED", message: "Device is not registered" };
        else if (device.status !== "active") invalid = { code: "DEVICE_REVOKED", message: "Device registration has been revoked" };
        else if (Number(device.business_id) !== Number(user.business_id)) invalid = { code: "DEVICE_BUSINESS_MISMATCH", message: "Device is registered to a different business" };
        else if (!license) invalid = { code: "LICENSE_MISSING", message: "No license is assigned to this business" };
        if (!invalid && license.status === "active" && new Date(license.expires_at).getTime() < Date.now()) {
            await runSystemContext(() => pool.query("UPDATE business_licenses SET status='expired', updated_at=CURRENT_TIMESTAMP WHERE id=$1", [license.id]));
            license.status = "expired";
        }
        if (!invalid && license.status !== "active") invalid = { code: "LICENSE_INACTIVE", message: "Business license is " + license.status };
        if (!invalid && new Date(license.starts_at).getTime() > Date.now()) invalid = { code: "LICENSE_NOT_STARTED", message: "Business license has not started yet" };
        if (!invalid && new Date(license.expires_at).getTime() < Date.now()) invalid = { code: "LICENSE_EXPIRED", message: "Business license has expired" };
        if (invalid) {
            const map = {
                DEVICE_NOT_REGISTERED: [403, "This device is not registered. Enter a valid registration key first."],
                DEVICE_REVOKED: [403, "This device registration has been revoked."],
                DEVICE_BUSINESS_MISMATCH: [403, "This device belongs to a different business."],
                LICENSE_MISSING: [403, "No license is assigned to this business."],
                LICENSE_INACTIVE: [403, "Business license is " + (license?.status || "inactive") + "."],
                LICENSE_NOT_STARTED: [403, "Business license has not started yet."],
                LICENSE_EXPIRED: [403, "Business license has expired. Please contact support."]
            };
            const [status, message] = map[invalid.code] || [403, invalid.message];
            return res.status(status).json({ error: message, code: invalid.code });
        }
        req.user = user;
        req.sessionToken = row.token;
        req.sessionRawToken = token;
        req.sessionExpiresAt = new Date(row.expires_at).getTime();
        req.device = device;
        networkMonitoring?.attachIdentity(req, { businessId: user.business_id, userId: user.id, deviceId: row.device_id });
        req.license = license;
        req._verifiedSessionContext = {
            token, userId: Number(row.user_id), businessId: Number(user.business_id), deviceId: row.device_id,
            expiresAt: req.sessionExpiresAt, d1Staging: token.startsWith("d1stg_"), user, device, license
        };
        const restrictedAddon = req.path.startsWith("/marketing") || req.path.startsWith("/loyalty")
            ? "Marketing"
            : (req.path === "/menu/public-settings" || req.path.startsWith("/menu/public-settings/") || /^\/menu\/\d+\/qr-stock$/.test(req.path)
                ? "Table QR" : null);
        if (restrictedAddon && !licenseHasAddon(req.license, restrictedAddon)) {
            return res.status(403).json({ error: restrictedAddon + " is a paid add-on that is not active for this business", code: "LICENSE_ADDON_REQUIRED", addon: restrictedAddon });
        }
        return tenantContext.run({ businessId: Number(user.business_id) }, async () => {
            const required = permissionForRequest(req);
            if (!required) return res.status(403).json({ error: 'Permission denied: no permission mapping exists for this endpoint' });
            const permissions = user.permissions && typeof user.permissions === "object" ? user.permissions : {};
            const hasRequestedPermission = ["auth.session", "notifications.connect"].includes(required)
                ? true
                : required === "notifications.catchup"
                ? ["orders.view", "kitchen.view", "qr_service_requests.view", "reservations.view"].some(key => permissions[key] === true)
                : required === "orders.cancel"
                ? ["orders.edit_open", "orders.edit", "orders.cancel_closed"].some(key => permissions[key] === true)
                : required === "qr_service_requests.view"
                    ? ["orders.view", "tables.view", "kitchen.view", "new_order.view", "dashboard.view"].some(key => permissions[key] === true)
                    : permissions[required] === true || (required === "orders.edit_open" && ["orders.edit", "orders.edit_after_print", "orders.edit_closed"].some(key => permissions[key] === true));
            const ownerDefaults = user.is_owner === true && user.permissions_override === null;
            if (!ownerDefaults && !hasRequestedPermission) {
                return res.status(403).json({ error: "Permission denied: " + required });
            }
            if (!ownerDefaults) {
                const deniedFeature = (await featurePermissionsForRequest(req)).find(key => permissions[key] !== true);
                if (deniedFeature) return res.status(403).json({ error: "Permission denied: " + deniedFeature });
            }
            return next();
        });
    } catch (e) {
        console.error("Auth middleware error:", e);
        res.status(500).json({ error: "Authentication service error" });
    }
}
// =====================================================
// INVOICE DATABASE SETUP
// =====================================================

async function ensureInvoiceTables() {
    console.log("2/7 ensureInvoiceTables");

    await pool.query(`CREATE TABLE IF NOT EXISTS invoice_number_counters (
        business_id INTEGER PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
        next_number BIGINT NOT NULL DEFAULT 1 CHECK(next_number > 0),
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);

    await pool.query(`CREATE TABLE IF NOT EXISTS business_sequence_counters (
        business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        series_key VARCHAR(20) NOT NULL,
        next_number BIGINT NOT NULL DEFAULT 1 CHECK(next_number > 0),
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (business_id, series_key)
    )`);

    const check = await pool.query(`
        SELECT
            to_regclass('public.invoice_number_seq') AS sequence,
            to_regclass('public.invoices') AS invoices
    `);

    const existing = check.rows[0];

    if (existing?.sequence && existing?.invoices) {
        console.log("✅ Invoice tables already exist");
        console.log("✅ ensureInvoiceTables complete");
        return;
    }

    console.log("🔧 Creating invoice database objects...");

    await pool.query(`
        CREATE SEQUENCE IF NOT EXISTS invoice_number_seq
        START WITH 1
        INCREMENT BY 1
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS invoices (
            id SERIAL PRIMARY KEY,
            invoice_number VARCHAR(50) NOT NULL,
            order_id INTEGER NOT NULL UNIQUE
                REFERENCES orders(id)
                ON DELETE RESTRICT,
            customer_id INTEGER
                REFERENCES customers(id)
                ON DELETE SET NULL,
            invoice_date TIMESTAMP NOT NULL
                DEFAULT CURRENT_TIMESTAMP,
            subtotal NUMERIC(12,2) NOT NULL
                DEFAULT 0,
            gst NUMERIC(12,2) NOT NULL
                DEFAULT 0,
            total NUMERIC(12,2) NOT NULL
                DEFAULT 0,
            payment_method VARCHAR(50),
            status VARCHAR(30) NOT NULL
                DEFAULT 'Generated',
            created_at TIMESTAMP NOT NULL
                DEFAULT CURRENT_TIMESTAMP
        )
    `);

    console.log("✅ Invoice tables created");
    console.log("✅ ensureInvoiceTables complete");
}

// =====================================================
// BUSINESS EXTENSIONS (STEP 15-19)
// =====================================================

async function ensureBusinessTables() {

    
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pax INTEGER`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS sales_channel_key VARCHAR(64)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS sales_channel_name VARCHAR(120)`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS gstin VARCHAR(40)`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS birth_date DATE`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS address TEXT`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS city VARCHAR(100)`);
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS state VARCHAR(100)`);
    await pool.query(`ALTER TABLE menu_categories ADD COLUMN IF NOT EXISTS image_url TEXT`);

    // Menu master enhancements: item nature, unit, item-level tax and channel pricing.
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS nature VARCHAR(20) NOT NULL DEFAULT 'Goods'`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS unit VARCHAR(20) NOT NULL DEFAULT 'ea'`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(6,2) NOT NULL DEFAULT 5`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS cgst_rate NUMERIC(6,2) NOT NULL DEFAULT 2.5`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS sgst_rate NUMERIC(6,2) NOT NULL DEFAULT 2.5`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS igst_rate NUMERIC(6,2) NOT NULL DEFAULT 5`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS tax_mode VARCHAR(20) NOT NULL DEFAULT 'exclusive'`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS tax_label VARCHAR(60) NOT NULL DEFAULT 'GST 5%'`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS channel_prices JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS sales_channels JSONB`);
    await pool.query(`UPDATE menu m SET sales_channels=COALESCE((SELECT jsonb_agg(channel->>'key') FROM app_settings s CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.settings->'posSalesChannels')='array' THEN s.settings->'posSalesChannels' ELSE '[]'::jsonb END) channel WHERE s.business_id=m.business_id),'["dine_in","takeaway","delivery","online"]'::jsonb) WHERE m.sales_channels IS NULL`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS image_url TEXT`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS option_set_ids JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS qr_available BOOLEAN NOT NULL DEFAULT TRUE`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS sku VARCHAR(80)`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT ''`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS is_open_item BOOLEAN NOT NULL DEFAULT FALSE`);
    await pool.query(`UPDATE menu SET sku='SKU-' || LPAD(id::text,8,'0') WHERE sku IS NULL OR BTRIM(sku)=''`);
    await pool.query(`ALTER TABLE menu ALTER COLUMN sku SET NOT NULL`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_menu_business_sku_unique ON menu(business_id, upper(sku))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS menu_variants (
        id SERIAL PRIMARY KEY,
        menu_id INTEGER NOT NULL REFERENCES menu(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        sku VARCHAR(80),
        price NUMERIC(12,2) NOT NULL DEFAULT 0,
        unit VARCHAR(20) NOT NULL DEFAULT 'ea',
        channel_prices JSONB NOT NULL DEFAULT '{}'::jsonb,
        available BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query("ALTER TABLE menu_variants ADD COLUMN IF NOT EXISTS option_set_ids JSONB NOT NULL DEFAULT '[]'::jsonb");
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_menu_variants_menu ON menu_variants(menu_id)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS public_menu_settings (
        business_id INTEGER PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
        token VARCHAR(64) NOT NULL UNIQUE,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        price_channel VARCHAR(64) NOT NULL DEFAULT 'online',
        public_base_url TEXT,
        category_order JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`ALTER TABLE public_menu_settings ALTER COLUMN price_channel TYPE VARCHAR(64)`);
    await pool.query("ALTER TABLE public_menu_settings ADD COLUMN IF NOT EXISTS public_base_url TEXT");
    await pool.query("ALTER TABLE public_menu_settings ADD COLUMN IF NOT EXISTS category_order JSONB NOT NULL DEFAULT '[]'::jsonb");
    await pool.query("ALTER TABLE public_menu_settings ADD COLUMN IF NOT EXISTS outlet_open BOOLEAN NOT NULL DEFAULT TRUE");
    await pool.query("ALTER TABLE public_menu_settings ADD COLUMN IF NOT EXISTS hours_enabled BOOLEAN NOT NULL DEFAULT FALSE");
    await pool.query("ALTER TABLE public_menu_settings ADD COLUMN IF NOT EXISTS open_time VARCHAR(5) NOT NULL DEFAULT '09:00'");
    await pool.query("ALTER TABLE public_menu_settings ADD COLUMN IF NOT EXISTS close_time VARCHAR(5) NOT NULL DEFAULT '22:00'");
    await pool.query(`CREATE TABLE IF NOT EXISTS qr_menu_events (
        id BIGSERIAL PRIMARY KEY,
        business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE,
        session_key VARCHAR(64) NOT NULL,
        event_type VARCHAR(32) NOT NULL,
        item_count INTEGER NOT NULL DEFAULT 0,
        order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_qr_menu_events_business_time ON qr_menu_events(business_id,created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_qr_menu_events_business_session ON qr_menu_events(business_id,session_key,created_at DESC)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS qr_service_requests (
        id BIGSERIAL PRIMARY KEY,
        business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        table_number VARCHAR(80) NOT NULL,
        request_type VARCHAR(32) NOT NULL CHECK (request_type IN ('clean_table','call_waiter')),
        status VARCHAR(24) NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_qr_service_requests_business_time ON qr_service_requests(business_id,id DESC)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS public_menu_push_subscriptions (
        id SERIAL PRIMARY KEY,
        business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        subscription JSONB NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (business_id, endpoint)
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_public_menu_push_subscriptions_business ON public_menu_push_subscriptions(business_id, created_at DESC)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS marketing_push_campaigns (
        id SERIAL PRIMARY KEY,
        business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        title VARCHAR(120) NOT NULL,
        message VARCHAR(500) NOT NULL,
        target_url TEXT NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'sending',
        subscriber_count INTEGER NOT NULL DEFAULT 0,
        sent_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER REFERENCES app_users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        sent_at TIMESTAMP
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_marketing_push_campaigns_business ON marketing_push_campaigns(business_id, created_at DESC)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS public_tracking_token VARCHAR(64)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS public_session_key VARCHAR(64)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_orders_public_session_active ON orders(business_id,public_session_key,id DESC) WHERE public_session_key IS NOT NULL AND status NOT IN ('Completed','Cancelled')`);
    await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS variant_id INTEGER REFERENCES menu_variants(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit VARCHAR(20)`);
    await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(6,2) NOT NULL DEFAULT 5`);
    await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS tax_mode VARCHAR(20) NOT NULL DEFAULT 'exclusive'`);
    await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS item_discount_rule_id INTEGER`);
    await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS item_discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS item_discount_name VARCHAR(150)`);

    await pool.query(`CREATE TABLE IF NOT EXISTS kot_groups (id SERIAL PRIMARY KEY, name VARCHAR(120) NOT NULL UNIQUE, description TEXT, station VARCHAR(60) NOT NULL DEFAULT 'Kitchen', sort_order INTEGER NOT NULL DEFAULT 0, active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS kot_device_print_hosts (
        business_id INTEGER PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        host_device_id VARCHAR(128),
        last_heartbeat TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS kot_device_print_jobs (
        id BIGSERIAL PRIMARY KEY,
        business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        ticket_number INTEGER NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        claimed_by_device_id VARCHAR(128),
        lease_until TIMESTAMPTZ,
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        printed_at TIMESTAMPTZ,
        UNIQUE (business_id, order_id, ticket_number)
    )`);
    // The tenant migration creates this index as the table owner. Do not
    // recreate it here: the runtime database role may not own this table.
    await pool.query(`ALTER TABLE kot_groups ADD COLUMN IF NOT EXISTS printer_id INTEGER`);
    await pool.query(`ALTER TABLE kot_groups ADD COLUMN IF NOT EXISTS category_names JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE kot_groups ADD COLUMN IF NOT EXISTS item_ids JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS kot_group_id INTEGER REFERENCES kot_groups(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE kot ADD COLUMN IF NOT EXISTS kot_group_id INTEGER REFERENCES kot_groups(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE kot ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE kot ADD COLUMN IF NOT EXISTS order_item_id INTEGER`);
    await pool.query(`ALTER TABLE kot ADD COLUMN IF NOT EXISTS cancelled_quantity INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE kot ADD COLUMN IF NOT EXISTS ticket_number INTEGER NOT NULL DEFAULT 1`);
    await pool.query(`ALTER TABLE kot ADD COLUMN IF NOT EXISTS prep_started_at TIMESTAMP`);
    await pool.query(`ALTER TABLE kot ADD COLUMN IF NOT EXISTS prep_completed_at TIMESTAMP`);
    await pool.query(`DO $$ DECLARE constraint_name TEXT; BEGIN
        IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid='kot'::regclass AND confrelid='order_items'::regclass AND contype='f' AND confdeltype<>'n'
        ) THEN
            FOR constraint_name IN
                SELECT conname FROM pg_constraint
                WHERE conrelid='kot'::regclass AND confrelid='order_items'::regclass AND contype='f'
            LOOP EXECUTE format('ALTER TABLE kot DROP CONSTRAINT %I',constraint_name); END LOOP;
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid='kot'::regclass AND confrelid='order_items'::regclass AND contype='f' AND confdeltype='n'
        ) THEN
            ALTER TABLE kot ADD CONSTRAINT kot_order_item_id_fkey FOREIGN KEY(order_item_id) REFERENCES order_items(id) ON DELETE SET NULL;
        END IF;
    END $$`);
    await pool.query(`
        WITH ranked_kot AS (
            SELECT id,order_id,item_name,quantity,
                   ROW_NUMBER() OVER (PARTITION BY order_id,item_name,quantity ORDER BY id) AS rn
            FROM kot WHERE order_item_id IS NULL
        ), ranked_items AS (
            SELECT id,order_id,item_name,quantity,
                   ROW_NUMBER() OVER (PARTITION BY order_id,item_name,quantity ORDER BY id) AS rn
            FROM order_items
        )
        UPDATE kot k SET order_item_id=oi.id
        FROM ranked_kot rk JOIN ranked_items oi
          ON oi.order_id=rk.order_id AND oi.item_name=rk.item_name AND oi.quantity=rk.quantity AND oi.rn=rk.rn
        WHERE k.id=rk.id
    `);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS service_charge NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS bill_printed_at TIMESTAMP`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_settings_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS notes TEXT`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS non_chargeable_reason VARCHAR(120)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancellation_reason VARCHAR(300)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_by_user_id INTEGER`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP`);
    await pool.query(`CREATE TABLE IF NOT EXISTS order_activity (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        event_type VARCHAR(100) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        actor VARCHAR(160) NOT NULL DEFAULT 'System',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE
    )`);
    await pool.query(`ALTER TABLE order_activity ADD COLUMN IF NOT EXISTS actor_user_id INTEGER REFERENCES app_users(id) ON DELETE SET NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_order_activity_order_time ON order_activity(order_id, created_at DESC)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS order_cancellation_snapshots (
        id BIGSERIAL PRIMARY KEY,
        business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        previous_status VARCHAR(30) NOT NULL,
        kot_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        restored_at TIMESTAMPTZ
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_order_cancellation_snapshots_active ON order_cancellation_snapshots(business_id,order_id,id DESC) WHERE restored_at IS NULL`);
    await pool.query(`
        UPDATE orders o
        SET cancelled_at = COALESCE(
            (SELECT MAX(a.created_at) FROM order_activity a WHERE a.order_id=o.id AND a.event_type='Order cancelled'),
            o.updated_at,
            o.created_at
        )
        WHERE o.status='Cancelled' AND o.cancelled_at IS NULL
    `);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS marketing_deal_id VARCHAR(120)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS marketing_deal_name VARCHAR(120)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_adjustment_id VARCHAR(120)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_adjustment_name VARCHAR(120)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS charge_adjustment_id VARCHAR(120)`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS charge_adjustment_name VARCHAR(120)`);
    await pool.query(`UPDATE orders SET sales_channel_key=CASE WHEN public_tracking_token IS NOT NULL THEN 'online' WHEN LOWER(COALESCE(order_type,''))='dine-in' THEN 'dine_in' ELSE 'takeaway' END WHERE sales_channel_key IS NULL OR BTRIM(sales_channel_key)=''`);
    await pool.query(`UPDATE orders SET sales_channel_name=CASE WHEN sales_channel_key='dine_in' THEN 'Dine' WHEN sales_channel_key='takeaway' THEN 'Takeaway' WHEN sales_channel_key='delivery' THEN 'Delivery' WHEN sales_channel_key='online' OR public_tracking_token IS NOT NULL THEN 'Slash' ELSE COALESCE(NULLIF(sales_channel_name,''),order_type) END WHERE sales_channel_name IS NULL OR BTRIM(sales_channel_name)='' OR public_tracking_token IS NOT NULL OR sales_channel_key IN ('dine_in','takeaway','delivery','online')`);
    await pool.query(`
        UPDATE app_settings AS s
        SET settings=jsonb_set(
            s.settings,
            '{posSalesChannels}',
            (
                SELECT COALESCE(jsonb_agg(
                    CASE channel->>'key'
                        WHEN 'dine_in' THEN jsonb_set(channel, '{label}', '"Dine"'::jsonb, true)
                        WHEN 'takeaway' THEN jsonb_set(channel, '{label}', '"Takeaway"'::jsonb, true)
                        WHEN 'delivery' THEN jsonb_set(channel, '{label}', '"Delivery"'::jsonb, true)
                        WHEN 'online' THEN jsonb_set(channel, '{label}', '"Slash"'::jsonb, true)
                        ELSE channel
                    END ORDER BY ordinal
                ), '[]'::jsonb)
                FROM jsonb_array_elements(s.settings->'posSalesChannels') WITH ORDINALITY AS saved(channel, ordinal)
            ),
            true
        )
        WHERE jsonb_typeof(s.settings->'posSalesChannels')='array'
          AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(s.settings->'posSalesChannels') AS saved(channel)
              WHERE (channel->>'key'='dine_in' AND channel->>'label' IS DISTINCT FROM 'Dine')
                 OR (channel->>'key'='takeaway' AND channel->>'label' IS DISTINCT FROM 'Takeaway')
                 OR (channel->>'key'='delivery' AND channel->>'label' IS DISTINCT FROM 'Delivery')
                 OR (channel->>'key'='online' AND channel->>'label' IS DISTINCT FROM 'Slash')
          )
    `);


    await pool.query(`
        CREATE TABLE IF NOT EXISTS expense_categories (
            id SERIAL PRIMARY KEY,
            name VARCHAR(120) NOT NULL UNIQUE,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS expenses (
            id SERIAL PRIMARY KEY,
            category_id INTEGER REFERENCES expense_categories(id) ON DELETE SET NULL,
            amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
            payment_method VARCHAR(50) NOT NULL DEFAULT 'Cash',
            expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
            note TEXT,
            created_by INTEGER REFERENCES app_users(id) ON DELETE SET NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`ALTER TABLE expenses ALTER COLUMN expense_date SET DEFAULT ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date)`);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS loyalty_settings (
            id SERIAL PRIMARY KEY,
            business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE,
            points_per_currency NUMERIC(10,4) NOT NULL DEFAULT 1,
            currency_per_point NUMERIC(10,4) NOT NULL DEFAULT 1,
            min_redeem_points INTEGER NOT NULL DEFAULT 100,
            welcome_points INTEGER NOT NULL DEFAULT 0,
            enabled BOOLEAN NOT NULL DEFAULT TRUE,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`ALTER TABLE loyalty_settings ADD COLUMN IF NOT EXISTS business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE`);
    await pool.query(`ALTER TABLE loyalty_settings DROP CONSTRAINT IF EXISTS loyalty_settings_id_check`);
    await pool.query(`CREATE SEQUENCE IF NOT EXISTS loyalty_settings_id_seq`);
    await pool.query(`ALTER TABLE loyalty_settings ALTER COLUMN id SET DEFAULT nextval('loyalty_settings_id_seq')`);
    await pool.query(`SELECT setval('loyalty_settings_id_seq', GREATEST(COALESCE((SELECT MAX(id) FROM loyalty_settings),1),1))`);
    await pool.query(`UPDATE loyalty_settings SET business_id=$1 WHERE business_id IS NULL`, [Number(systemBusinessId)]);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_loyalty_settings_business_unique ON loyalty_settings(business_id)`);
    await pool.query(`
        INSERT INTO loyalty_settings(business_id,points_per_currency,currency_per_point,min_redeem_points,welcome_points,enabled)
        SELECT b.id,source.points_per_currency,source.currency_per_point,source.min_redeem_points,source.welcome_points,source.enabled
        FROM businesses b
        CROSS JOIN (SELECT points_per_currency,currency_per_point,min_redeem_points,welcome_points,enabled
                    FROM loyalty_settings WHERE business_id=$1 ORDER BY id LIMIT 1) source
        ON CONFLICT(business_id) DO NOTHING
    `, [Number(systemBusinessId)]);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS loyalty_transactions (
            id SERIAL PRIMARY KEY,
            customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
            points INTEGER NOT NULL,
            transaction_type VARCHAR(40) NOT NULL,
            reference_type VARCHAR(40),
            reference_id INTEGER,
            note TEXT,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(reference_type, reference_id, transaction_type)
        )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_loyalty_customer ON loyalty_transactions(customer_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date DESC)`);

        // Billing adjustments: discounts and service charges
    await pool.query(`
        CREATE TABLE IF NOT EXISTS billing_adjustments (
            id SERIAL PRIMARY KEY,
            name VARCHAR(150) NOT NULL UNIQUE,
            type VARCHAR(20) NOT NULL DEFAULT 'discount',
            value_type VARCHAR(20) NOT NULL DEFAULT 'amount',
            value NUMERIC(12,2) NOT NULL DEFAULT 0,
            applies_to VARCHAR(20) NOT NULL DEFAULT 'all',
            description TEXT,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            application_level VARCHAR(20) NOT NULL DEFAULT 'order',
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`ALTER TABLE billing_adjustments ADD COLUMN IF NOT EXISTS application_level VARCHAR(20) NOT NULL DEFAULT 'order'`);
    await pool.query(`ALTER TABLE billing_adjustments ADD COLUMN IF NOT EXISTS reason_required BOOLEAN NOT NULL DEFAULT TRUE`);

    console.log('✅ Business extensions ready');
}

async function getLoyaltySettings(businessId) {
    const r = await pool.query(`SELECT * FROM loyalty_settings WHERE business_id=$1 LIMIT 1`, [Number(businessId)]);
    return r.rows[0] || { points_per_currency: 1, currency_per_point: 1, min_redeem_points: 100, welcome_points: 0, enabled: true };
}

async function awardLoyaltyForPayment(paymentId, orderId, amount) {
    try {
        const order = (await pool.query(`SELECT customer_id,business_id FROM orders WHERE id=$1`, [orderId])).rows[0];
        if (!order?.customer_id) return;
        const settings = await getLoyaltySettings(order.business_id);
        if (!settings.enabled) return;
        const points = Math.max(0, Math.floor(Number(amount || 0) * Number(settings.points_per_currency || 0)));
        if (!points) return;
        await pool.query(`
            INSERT INTO loyalty_transactions(customer_id, points, transaction_type, reference_type, reference_id, note)
            VALUES($1,$2,'Earned','Payment',$3,'Points earned from bill')
            ON CONFLICT(reference_type, reference_id, transaction_type) DO NOTHING
        `, [order.customer_id, points, paymentId]);
    } catch (e) {
        console.error('Loyalty award failed:', e.message);
    }
}

// HOME
// =====================================================

app.get("/", (_, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.get("/device-registration", (_, res) => res.redirect("/"));
app.get("/devices", (_, res) => res.sendFile(path.join(__dirname, "public", "devices.html")));
app.get("/support", (_, res) => res.sendFile(path.join(__dirname, "public", "support.html")));
app.get("/support/network-monitoring", (_, res) => res.sendFile(path.join(__dirname, "public", "network-monitoring.html")));
app.get("/register-business", (_, res) => res.redirect("/?view=register-business"));



// =====================================================
// BUSINESS / REGISTRATION
// =====================================================
app.post('/api/public/register-business', async (req, res) => {
    if (process.env.PUBLIC_BUSINESS_REGISTRATION_ENABLED !== 'true') return res.status(404).json({ error: 'Public business registration is disabled' });
    if (localProductionD1Mode) return res.status(403).json({ error: 'Business registration is disabled in local Production D1 mode.' });
    if (process.env.D1_STAGING_REGISTRATION_ENABLED === 'true') {
        try {
            if (!d1StagingPublicEnabled()) return res.status(503).json({ error: 'D1 business registration is not enabled on this server.' });
            const b = cleanBusinessPayload(req.body);
            const username = String(req.body.username || '').trim().toLowerCase();
            const password = String(req.body.password || '');
            if (!b.businessName || !b.ownerName || !username || !password) return res.status(400).json({ error: 'Business name, owner name, username and password are required' });
            if (password.length < 6 || password.length > 1024) return res.status(400).json({ error: 'Password must be between 6 and 1024 characters' });
            if (!/^[a-z0-9._-]{3,100}$/.test(username)) return res.status(400).json({ error: 'Username may contain only letters, numbers, dot, underscore and hyphen' });
            if (b.logoUrl) return res.status(400).json({ error: 'Upload the café logo after the business profile is created.' });
            const rawKey = generateRegistrationKey();
            const keyExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
            const slashOpsPassword = String(process.env.INITIAL_SLASH_OPS_PASSWORD || '1222');
            const maxDevices = Math.max(1, Number(process.env.AUTO_TRIAL_MAX_DEVICES || 1));
            const result = await fetchD1StagingPublicAuth('register-business', 'auth.public.registration', {
                method: 'POST',
                body: {
                    business: b,
                    businessCode: makeBusinessCode(b.businessName),
                    username,
                    ownerPasswordHash: await hashPassword(password),
                    slashOpsPasswordHash: await hashPassword(slashOpsPassword),
                    profiles: builtInProfileDefinitions(),
                    keyHash: hashRegistrationKey(rawKey),
                    keyHint: `${rawKey.slice(0, 4)}…${rawKey.slice(-4)}`,
                    keyExpiresAt: keyExpiresAt.toISOString(),
                    deviceName: 'Initial Device',
                    maxDevices,
                }
            });
            if (result.status < 200 || result.status >= 300 || !result.body?.success || !result.body?.business?.id) {
                const status = [400, 409, 413, 429].includes(result.status) ? result.status : result.status >= 500 ? 503 : 502;
                return res.status(status).json({ error: String(result.body?.error || 'Could not create business profile in D1') });
            }
            const businessId = Number(result.body.business.id);
            d1OnboardedBusinessIds.add(businessId);
            return res.status(201).json({ ...result.body, initialRegistrationKey: rawKey });
        } catch (error) {
            console.error('D1 business registration error:', error?.name || 'Error');
            return res.status(error?.status || 503).json({ error: 'Could not create business profile in D1. The existing database was not changed.' });
        }
    }
    try {
        return await runSystemContext(async () => {
            const client = await pool.connect();
            try {
                const b = cleanBusinessPayload(req.body);
        const username = String(req.body.username || '').trim().toLowerCase();
        const password = String(req.body.password || '');
        if (!b.businessName || !b.ownerName || !username || !password) {
            return res.status(400).json({ error: 'Business name, owner name, username and password are required' });
        }
        if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
        if (!/^[a-z0-9._-]{3,100}$/.test(username)) return res.status(400).json({ error: 'Username may contain only letters, numbers, dot, underscore and hyphen' });

        await client.query('BEGIN');

        // Business authentication is handled by app_users. Legacy business.password_hash
        // columns are kept nullable by ensureBusinessTable() for backwards compatibility.
        const business = (await client.query(`
            INSERT INTO businesses (business_code,business_name,business_type,owner_name,phone,email,address,city,state,gstin,logo_url,currency)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
            RETURNING *
        `, [makeBusinessCode(b.businessName),b.businessName,b.businessType,b.ownerName,b.phone,b.email,b.address,b.city,b.state,b.gstin,b.logoUrl,b.currency])).rows[0];

        await seedBusinessAccessProfiles(business.id, client);
        const adminProfile = (await client.query(`SELECT id FROM access_profiles WHERE business_id=$1 AND name='Admin' LIMIT 1`, [business.id])).rows[0];
        const slashOpsProfile = (await client.query(`SELECT id FROM access_profiles WHERE business_id=$1 AND name='Slash ops' LIMIT 1`, [business.id])).rows[0];

        const user = (await client.query(`
            INSERT INTO app_users (display_name,username,password_hash,profile_id,business_id,active,is_owner)
            VALUES ($1,$2,$3,$4,$5,TRUE,TRUE)
            RETURNING id,display_name,username,profile_id,business_id,active
        `, [b.ownerName, username, await hashPassword(password), adminProfile.id, business.id])).rows[0];

        let slashOpsUsername = "slashops";
        for (let suffix = 2; ; suffix += 1) {
            const collision = await client.query(`SELECT 1 FROM app_users WHERE business_id=$1 AND LOWER(username)=LOWER($2) LIMIT 1`, [business.id, slashOpsUsername]);
            if (!collision.rows.length) break;
            slashOpsUsername = suffix === 2 ? `slashops-${business.id}` : `slashops-${business.id}-${suffix}`;
        }
        await client.query(`
            INSERT INTO app_users (display_name,username,password_hash,profile_id,business_id,active,is_owner)
            VALUES ('Slash ops',$1,$2,$3,$4,TRUE,FALSE)
        `, [slashOpsUsername, await hashPassword("1222"), slashOpsProfile.id, business.id]);

        await client.query('COMMIT');
        try { await seedTenantDefaults(business.id); }
        catch (seedError) { console.error('⚠️ Could not seed tenant defaults:', seedError.message); }
        const license = await ensureTrialLicense(business.id);
        const initialKey = await createDeviceRegistrationKey(business.id, {
            deviceName: 'Initial Device',
            createdByType: 'system',
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
        });
        res.status(201).json({ success: true, business, user, license, initialRegistrationKey: initialKey.rawKey });
            } catch (e) {
                try { await client.query('ROLLBACK'); } catch (_) {}
                console.error('Business registration error:', e);
                const detail = process.env.NODE_ENV === 'production'
                    ? 'Could not create business profile'
                    : `Could not create business profile: ${e.message}`;
                const status = e?.code === '23505' ? 409 : 500;
                res.status(status).json({ error: status === 409 ? 'Username already exists' : detail });
            } finally {
                client.release();
            }
        });
    } catch (e) {
        console.error('Business registration wrapper error:', e);
        if (!res.headersSent) res.status(500).json({ error: 'Could not create business profile' });
    }
});

app.get('/api/public/device-business', async (req,res)=>{
    try {
        const deviceId=getCookie(req,'cafe_device_id');
        if(!deviceId) return res.json({businessName:''});
        if (d1StagingPublicEnabled()) {
            const stagingDevice = await findD1StagingDevice(deviceId);
            if (stagingDevice.status >= 200 && stagingDevice.status < 300) {
                const { device, business } = stagingDevice.body || {};
                return res.json({ businessName: device?.status === 'active' && Number(business?.active) === 1 ? String(business?.business_name || '') : '' });
            }
            if (stagingDevice.status !== 404) return res.status(502).json({ error: 'D1 staging device lookup is unavailable' });
        }
        if (localProductionD1Mode) return res.json({ businessName: '' });
        const result=await runSystemContext(()=>pool.query(`
            SELECT b.business_name AS "businessName", b.id AS business_id
            FROM registered_devices d
            JOIN businesses b ON b.id=d.business_id
            WHERE d.device_id=$1 AND d.status='active' AND b.active=TRUE
            LIMIT 1
        `,[deviceId]));
        if (result.rows[0] && d1StagingBusinessIdAllowed(result.rows[0].business_id)) {
            return res.status(503).json({ error: 'This pilot device is not present in D1 staging yet.' });
        }
        res.json(result.rows[0] ? { businessName: result.rows[0].businessName } : { businessName: '' });
    } catch(e) {
        console.error('Device business lookup error:',e);
        res.status(500).json({error:'Could not load business name'});
    }
});
app.get('/api/public/device-users', async (req,res)=>{
    try {
        const deviceId=getCookie(req,'cafe_device_id');
        if(!deviceId) return res.status(403).json({error:'This device is not registered'});
        if (d1StagingPublicEnabled()) {
            const stagingDevice = await findD1StagingDevice(deviceId);
            if (stagingDevice.status >= 200 && stagingDevice.status < 300) {
                const { device, business } = stagingDevice.body || {};
                if (device?.status !== 'active' || Number(business?.active) !== 1) return res.status(403).json({ error: 'This device is not registered' });
                const users = await fetchD1StagingAuth(stagingDevice.businessId, 'users', 'auth.users.read', { query: { device_id: deviceId } });
                if (users.status < 200 || users.status >= 300) return res.status(users.status >= 500 ? 502 : users.status).json(users.body || { error: 'Could not load business users' });
                return res.json(users.body || { users: [] });
            }
            if (stagingDevice.status !== 404) return res.status(502).json({ error: 'D1 staging device lookup is unavailable' });
        }
        if (localProductionD1Mode) return res.status(403).json({ error: 'This device is not registered in Production D1' });
        const result=await runSystemContext(()=>pool.query(`
            SELECT u.display_name AS "displayName",u.username,p.name AS "profileName",u.is_blocked AS "isBlocked"
            FROM registered_devices d
            JOIN businesses b ON b.id=d.business_id AND b.active=TRUE
            JOIN app_users u ON u.business_id=b.id AND u.active=TRUE
            LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
            WHERE d.device_id=$1 AND d.status='active'
            ORDER BY u.is_owner DESC,LOWER(u.display_name),LOWER(u.username)
        `,[deviceId]));
        const registered = await getRegisteredDevice(deviceId);
        if (registered && d1StagingBusinessIdAllowed(registered.business_id)) return res.status(503).json({ error: 'This pilot device is not present in D1 staging yet.' });
        res.json({users:result.rows});
    } catch(e) {
        console.error('Device business users lookup error:',e);
        res.status(500).json({error:'Could not load business users'});
    }
});
// AUTH ROUTES
// =====================================================
app.post("/api/auth/login", async (req,res)=>{
    try {
        const username=String(req.body.username||"").trim().toLowerCase();
        const password=String(req.body.password||"");
        if(!username||!password) return res.status(400).json({error:"Username and password are required"});
        if(password.length>1024) return res.status(400).json({error:"Password must be 1024 characters or fewer"});

        const deviceId = getCookie(req, "cafe_device_id");
        if (!deviceId) {
            return res.status(403).json({ error: "This device is not registered. Enter a registration key first.", code: "DEVICE_NOT_REGISTERED" });
        }

        if (d1StagingPublicEnabled()) {
            const stagingDevice = await findD1StagingDevice(deviceId);
            if (stagingDevice.status >= 200 && stagingDevice.status < 300) {
                const { device, business, license } = stagingDevice.body || {};
                if (device?.status !== 'active') return res.status(403).json({ error: 'Device registration has been revoked', code: 'DEVICE_REVOKED' });
                if (Number(business?.active) !== 1) return res.status(403).json({ error: 'Business account is inactive', code: 'BUSINESS_INACTIVE' });
                if (!license) return res.status(403).json({ error: 'No license is assigned to this business', code: 'LICENSE_MISSING' });
                const startsAt = Date.parse(license.starts_at);
                const expiresAt = Date.parse(license.expires_at);
                if (license.status !== 'active') return res.status(403).json({ error: `Business license is ${license.status}`, code: 'LICENSE_INACTIVE' });
                if (!Number.isFinite(startsAt) || startsAt > Date.now()) return res.status(403).json({ error: 'Business license has not started yet', code: 'LICENSE_NOT_STARTED' });
                if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return res.status(403).json({ error: 'Business license has expired', code: 'LICENSE_EXPIRED' });

                const login = await fetchD1StagingAuth(stagingDevice.businessId, 'login-user', 'auth.login.read', {
                    method: 'POST', body: { username, deviceId }
                });
                if (login.status < 200 || login.status >= 300) return res.status(login.status >= 500 ? 502 : login.status).json(login.body || { error: 'Could not verify this account' });
                const user = login.body?.user;
                if (!user || !user.active) return res.status(401).json({ error: 'Invalid username or password' });
                if (user.is_blocked) return res.status(423).json({ error: 'This account is blocked. Ask an Admin or Manager to unblock it.' });
                const passwordValid = await verifyPassword(password, user.password_hash);
                if (!passwordValid) {
                    const failed = await fetchD1StagingAuth(stagingDevice.businessId, 'login-failure', 'auth.login.write', {
                        method: 'POST', body: { userId: Number(user.id) }
                    });
                    if (failed.status < 200 || failed.status >= 300) return res.status(503).json({ error: 'D1 could not save the failed sign-in attempt. Please retry.' });
                    if (failed.body?.blocked) return res.status(423).json({ error: 'This account was blocked after five failed sign-in attempts. Ask an Admin or Manager to unblock it.' });
                    return res.status(401).json({ error: 'Invalid username or password' });
                }
                delete user.password_hash;
                const token = 'd1stg_' + crypto.randomBytes(32).toString('hex');
                const expiresAtDate = new Date(Date.now() + SESSION_TTL_MS);
                const savedSession = await fetchD1StagingAuth(stagingDevice.businessId, 'session', 'auth.session.write', {
                    method: 'POST', body: {
                        userId: Number(user.id), tokenHash: hashSessionToken(token), deviceId,
                        expiresAt: expiresAtDate.toISOString()
                    }
                });
                if (savedSession.status < 200 || savedSession.status >= 300) {
                    return res.status(savedSession.status >= 500 ? 502 : savedSession.status).json(savedSession.body || { error: 'Could not create a D1 session' });
                }
                setCookie(res, 'cafe_session', token, { maxAge: Math.floor(SESSION_TTL_MS / 1000), httpOnly: true, sameSite: 'None', secure: true });
                return res.json({ success: true, user, device, license, expiresAt: expiresAtDate.getTime() });
            }
            if (stagingDevice.status !== 404) return res.status(502).json({ error: 'D1 staging sign-in is unavailable' });
        }

        if (localProductionD1Mode) {
            return res.status(403).json({ error: 'This device is not registered in Production D1.', code: 'DEVICE_NOT_REGISTERED' });
        }

        const legacyDevice = await getRegisteredDevice(deviceId);
        if (legacyDevice && d1StagingBusinessIdAllowed(legacyDevice.business_id)) {
            return res.status(503).json({ error: 'This pilot device is not present in D1 staging yet.', code: 'D1_DEVICE_NOT_MIGRATED' });
        }
        let deviceLicense;
        try {
            deviceLicense = await assertActiveDeviceAndLicense(deviceId);
        } catch (e) {
            return res.status(403).json({
                error: e.message || "Device or license validation failed",
                code: e.code || "AUTH_VALIDATION_FAILED"
            });
        }

        const businessId = Number(deviceLicense.device.business_id);
        const r = await tenantContext.run({ businessId }, () => pool.query(`
            SELECT u.id,u.display_name,u.username,u.profile_id,u.business_id,u.active,u.password_hash,u.permissions_override,u.is_owner,
                u.failed_login_attempts,u.is_blocked,
                b.business_code,b.business_name,b.business_type,b.owner_name,b.phone AS business_phone,b.email AS business_email,
                b.address AS business_address,b.city,b.state,b.gstin,b.logo_url,b.currency,b.active AS business_active,
                p.name AS profile_name,COALESCE(u.permissions_override,p.permissions,'{}'::jsonb) AS permissions
            FROM app_users u
            LEFT JOIN businesses b ON b.id=u.business_id
            LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
            WHERE LOWER(u.username)=$1 AND u.business_id=$2
            LIMIT 1`,[username,businessId]));
        const user=r.rows[0];
        if (user?.is_blocked) {
            return res.status(423).json({ error: "This account is blocked. Ask an Admin or Manager to unblock it." });
        }
        const passwordValid = user?.active ? await verifyPassword(password,user.password_hash) : false;
        if(!passwordValid) {
            let accountAttempt = null;
            if (user?.active) {
                accountAttempt = await tenantContext.run({ businessId }, () => pool.query(`
                    UPDATE app_users
                    SET failed_login_attempts=failed_login_attempts+1,
                        is_blocked=(failed_login_attempts+1)>=5,
                        blocked_at=CASE WHEN failed_login_attempts+1>=5 THEN COALESCE(blocked_at,CURRENT_TIMESTAMP) ELSE blocked_at END,
                        blocked_by_user_id=NULL,
                        blocked_by_support_user_id=NULL,
                        block_reason=CASE WHEN failed_login_attempts+1>=5 THEN 'failed_attempts' ELSE block_reason END,
                        updated_at=CURRENT_TIMESTAMP
                    WHERE id=$1 AND business_id=$2 AND is_blocked=FALSE
                    RETURNING failed_login_attempts,is_blocked
                `, [Number(user.id), businessId])).then(result => result.rows[0] || null);
            }
            if (accountAttempt?.is_blocked) {
                await tenantContext.run({ businessId }, () => pool.query(
                    "DELETE FROM app_sessions WHERE user_id=$1 AND business_id=$2",
                    [Number(user.id), businessId]
                ));
                return res.status(423).json({ error: "This account was blocked after five failed sign-in attempts. Ask an Admin or Manager to unblock it." });
            }
            return res.status(401).json({error:"Invalid username or password"});
        }
        delete user.password_hash;
        const session = await createSession(user, deviceLicense.device);
        if (!session) {
            return res.status(423).json({ error: "This account is blocked or inactive. Ask an Admin or Manager to restore access." });
        }
        setCookie(res, "cafe_session", session.token, { maxAge: Math.floor(SESSION_TTL_MS / 1000), httpOnly: true, sameSite: "None", secure: true });
        res.json({ success: true, user, device: deviceLicense.device, license: deviceLicense.license, expiresAt: session.expiresAt });
    }catch(e){console.error("Login error:",e);res.status(500).json({error:"Login failed"});}
});

app.get("/api/auth/heartbeat", requireAuth, async (req, res) => {
    res.set("Cache-Control","private, no-store");
    if (!req._verifiedSessionContext) return res.status(401).json({ error: "Session is no longer active" });
    return res.json({ active: true, expiresAt: req._verifiedSessionContext.expiresAt });
});
app.get("/api/auth/me", requireAuth, async(req,res)=>{
    res.set("Cache-Control","private, no-store");
    const context=req._verifiedSessionContext;
    if(!context)return res.status(401).json({error:"Not logged in"});
    return res.json({user:req.user||context.user,device:req.device||context.device,license:req.license||context.license,expiresAt:context.expiresAt});
});

app.post("/api/auth/logout", async (req, res) => {
    try {
        const token = req.sessionRawToken || getCookie(req, "cafe_session") || "";
        if (token.startsWith("d1stg_")) {
            const deleted = await deleteD1StagingSession(token);
            clearCookie(res, "cafe_session");
            if (deleted.status < 200 || deleted.status >= 300) return res.status(502).json({ error: "Signed out locally, but D1 could not revoke the session." });
            return res.json({ success: true });
        }
        if (req._verifiedSessionContext) await pool.query(`DELETE FROM app_sessions WHERE token_hash = $1`, [hashSessionToken(token)]);
        clearCookie(res, "cafe_session");
        res.json({ success: true });
    } catch (e) {
        console.error("Logout error:", e);
        res.status(500).json({ error: "Logout failed" });
    }
});

// The opaque URL exposes only a published guest menu. POS controls remain behind authentication.
app.get("/restaurant/:token", (req, res) => {
    if (!/^[a-f0-9]{48}$/i.test(String(req.params.token || ""))) return res.status(404).send("Menu not found");
    res.sendFile(path.join(__dirname, "public", "restaurant-menu.html"));
});

app.get("/restaurant/:token/manifest.webmanifest", async (req, res) => {
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    try {
const handledByD1 = await sendD1StagingPublicResponse(req, res, `/public-menu/${token}/manifest`, "GET", null, token);
if (handledByD1) return;
        if (localProductionD1Mode) return res.status(404).json({ error: "Menu not found in Production D1" });
        const result = await runSystemContext(() => pool.query(
            "SELECT s.business_id, s.enabled, b.business_name FROM public_menu_settings s JOIN businesses b ON b.id=s.business_id WHERE s.token=$1 LIMIT 1",
            [token]
        ));
        const publication = result.rows[0];
        if (!publication?.enabled || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) return res.status(404).json({ error: "Menu not found" });
        const name = String(publication.business_name || "Cafe & Restaurant").slice(0, 80);
        res.set("Cache-Control", "public, max-age=0, must-revalidate").type("application/manifest+json").json({
            id: `/restaurant/${token}`,
            name: `${name} · Slash QR Menu`,
            short_name: name.slice(0, 30),
            description: `Browse the menu at ${name}, powered by Slash.`,
            start_url: `/restaurant/${token}`,
            scope: "/",
            display: "standalone",
            background_color: "#f5f3ec",
            theme_color: "#25222f",
            icons: [
                { src: "/qr-menu-icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
                { src: "/qr-menu-icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
                { src: "/qr-menu-icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }
            ]
        });
    } catch (error) {
        console.error("Guest menu manifest error:", error);
        res.status(500).json({ error: "Could not load menu app details" });
    }
});

app.use("/public-menu", async (req, res, next) => {
    if (!d1StagingPublicEnabled()) return next();
    const requestUrl = new URL(String(req.originalUrl || req.url || "/"), "http://localhost");
    const match = requestUrl.pathname.match(/^\/public-menu\/([a-f0-9]{48})(?:\/([a-z0-9-]+(?:\/[a-z0-9-]+)*))?$/i);
    if (!match) return next();
    const token = match[1];
    const suffix = match[2] || "";
    const supported = (req.method === "GET" && (["", "push-config"].includes(suffix) || /^orders\/\d+$/.test(suffix)))
        || (req.method === "POST" && ["", "analytics", "service-requests", "push-subscriptions", "orders", "orders/statuses"].includes(suffix))
        || (req.method === "POST" && /^orders\/\d+\/feedback$/.test(suffix));
    if (!supported) {
        const marker = await fetchD1StagingPublicMenu(`/public-menu/${token}/route-status`, "GET");
        if (!localProductionD1Mode && !marker.tokenKnown && !d1StagingBusinessIdAllowed(await d1StagingPublicBusinessId(token))) return next();
        res.set("X-Data-Backend", "d1-staging-not-ported");
        return res.status(501).json({ error: "This QR menu feature is not connected to the D1 staging pilot yet." });
    }
    const handled = await sendD1StagingPublicResponse(req, res, requestUrl.pathname + requestUrl.search, req.method, req.body, token);
    if (handled) return;
    if (localProductionD1Mode) return res.status(404).json({ error: "Menu not found in Production D1" });
    return next();
});

app.get("/public-menu/:token/push-config", async (req, res) => {
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    try {
        const result = await runSystemContext(() => pool.query("SELECT business_id, enabled FROM public_menu_settings WHERE token=$1 LIMIT 1", [token]));
        const publication = result.rows[0];
        if (publication) networkMonitoring?.attachIdentity(req, { businessId: publication.business_id });
        if (!publication?.enabled || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) return res.status(404).json({ error: "Menu not found" });
        const marketingEnabled = await businessHasLicenseAddon(publication.business_id, "Marketing");
        const configured = marketingEnabled && Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT);
        res.set("Cache-Control", "no-store").json({ configured, marketingEnabled, publicKey: configured ? process.env.VAPID_PUBLIC_KEY : null });
    } catch (error) {
        console.error("Guest push configuration error:", error);
        res.status(500).json({ error: "Could not load notification settings" });
    }
});

app.post("/public-menu/:token/push-subscriptions", async (req, res) => {
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    const subscription = req.body?.subscription;
    const endpoint = String(subscription?.endpoint || "");
    let endpointUrl;
    try { endpointUrl = new URL(endpoint); } catch (_) { return res.status(400).json({ error: "Invalid push subscription" }); }
    const host = endpointUrl.hostname.toLowerCase();
    const allowedPushHost = host === "fcm.googleapis.com" || host.endsWith(".fcm.googleapis.com") ||
        host === "updates.push.services.mozilla.com" || host.endsWith(".push.services.mozilla.com") ||
        host === "web.push.apple.com" || host.endsWith(".web.push.apple.com") || host.endsWith(".notify.windows.com");
    if (endpointUrl.protocol !== "https:" || !allowedPushHost || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
        return res.status(400).json({ error: "Invalid push subscription" });
    }
    try {
        const access = await runSystemContext(() => pool.query("SELECT business_id, enabled FROM public_menu_settings WHERE token=$1 LIMIT 1", [token]));
        const publication = access.rows[0];
        if (!publication?.enabled || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) return res.status(404).json({ error: "Menu not found" });
        if (!(await businessHasLicenseAddon(publication.business_id, "Marketing"))) return res.status(403).json({ error: "Promotional messages are not enabled for this cafe" });
        const businessId = Number(publication.business_id);
        networkMonitoring?.attachIdentity(req, { businessId });
        await tenantContext.run({ businessId }, () => pool.query(`
            INSERT INTO public_menu_push_subscriptions(business_id, endpoint, subscription)
            VALUES($1,$2,$3::jsonb)
            ON CONFLICT(business_id, endpoint) DO UPDATE SET subscription=EXCLUDED.subscription, updated_at=CURRENT_TIMESTAMP
        `, [businessId, endpoint, JSON.stringify(subscription)]));
        res.status(201).json({ success: true });
    } catch (error) {
        console.error("Guest push subscription save error:", error);
        res.status(500).json({ error: "Could not save notification preference" });
    }
});
const MARKETING_SCHEDULE_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function marketingDealScheduleUnavailableReason(deal, now = new Date()) {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
        weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(now);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const dayKey = ({ Mon: "mon", Tue: "tue", Wed: "wed", Thu: "thu", Fri: "fri", Sat: "sat", Sun: "sun" })[values.weekday];
    const dayIndex = MARKETING_SCHEDULE_WEEKDAYS.indexOf(dayKey);
    const previousDay = MARKETING_SCHEDULE_WEEKDAYS[(dayIndex + 6) % 7];
    const today = values.year + "-" + values.month + "-" + values.day;
    if (deal?.startDate && String(deal.startDate) > today) return "The deal has not started yet.";
    if (deal?.endDate && String(deal.endDate) < today) return "The deal has ended.";

    const days = Array.isArray(deal?.days) && deal.days.length
        ? deal.days.map(day => String(day).toLowerCase()).filter(day => MARKETING_SCHEDULE_WEEKDAYS.includes(day))
        : MARKETING_SCHEDULE_WEEKDAYS;
    const startTime = String(deal?.startTime || "").trim();
    const endTime = String(deal?.endTime || "").trim();
    if (Boolean(startTime) !== Boolean(endTime)) return "Both deal times must be set.";
    if (!startTime) return days.includes(dayKey) ? "" : "The deal is not available today.";

    const parseTime = value => {
        const match = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(value);
        return match ? Number(match[1]) * 60 + Number(match[2]) : null;
    };
    const start = parseTime(startTime);
    const end = parseTime(endTime);
    if (start === null || end === null || start === end) return "Deal hours are invalid.";
    const minute = Number(values.hour) * 60 + Number(values.minute);
    const inWindow = start < end
        ? days.includes(dayKey) && minute >= start && minute < end
        : (days.includes(dayKey) && minute >= start) || (days.includes(previousDay) && minute < end);
    return inWindow ? "" : "The deal is outside its available days or hours.";
}

const DEFAULT_SALES_CHANNELS = [
    { key: "dine_in", label: "Dine in", orderType: "Dine-in", qrMenu: false },
    { key: "takeaway", label: "Takeaway", orderType: "Takeaway", qrMenu: false },
    { key: "delivery", label: "Delivery", orderType: "Takeaway", qrMenu: false },
    { key: "online", label: "Slash", orderType: "Takeaway", qrMenu: true }
];

function normalizeSalesChannels(value, fallbackBillCopies = 0, fallbackKotPrintMode = "never") {
    const source = Array.isArray(value) ? value : [];
    const defaultsByKey = new Map(DEFAULT_SALES_CHANNELS.map(channel => [channel.key, channel]));
    const sourceByKey = new Map(source.map(entry => [String(entry?.key || "").trim().toLowerCase(), entry]));
    const entries = [...DEFAULT_SALES_CHANNELS.map(channel => ({ ...channel, ...(sourceByKey.get(channel.key) || {}) })), ...source.filter(entry => !defaultsByKey.has(String(entry?.key || "").trim().toLowerCase()))].slice(0, 44);
    const channels = [];
    const seen = new Set();
    for (const entry of entries) {
        const key = String(entry?.key || "").trim().toLowerCase();
        const fixed = defaultsByKey.get(key);
        const label = String(fixed?.label || entry?.label || "").trim().slice(0, 60);
        const orderType = fixed?.orderType || (entry?.orderType === "Dine-in" ? "Dine-in" : entry?.orderType === "Takeaway" ? "Takeaway" : "");
        if (!/^[a-z][a-z0-9_]{1,19}$/.test(key) || !label || !orderType || seen.has(key)) continue;
        seen.add(key);
        const requestedCopies = Number(entry?.billCopies ?? fallbackBillCopies);
        const billCopies = Number.isFinite(requestedCopies) ? Math.min(20, Math.max(0, Math.floor(requestedCopies))) : 0;
        const qrMenu = fixed ? fixed.qrMenu === true : entry?.qrMenu === true;
        const validKotModes = qrMenu ? ["accepted", "never"] : ["never", "save", "checkout"];
        const fallbackMode = qrMenu ? "accepted" : (validKotModes.includes(fallbackKotPrintMode) ? fallbackKotPrintMode : "never");
        const kotPrintMode = validKotModes.includes(String(entry?.kotPrintMode || "")) ? String(entry.kotPrintMode) : fallbackMode;
        channels.push({ key, label, orderType, qrMenu, billCopies, kotPrintMode });
    }
    return channels;
}

function salesChannelsForSettings(settings) {
    const fallbackCopies = settings?.autoPrint === true ? settings?.billCopies : 0;
    return normalizeSalesChannels(settings?.posSalesChannels, fallbackCopies, settings?.kotPrintMode);
}

const BILLING_SNAPSHOT_KEYS = [
    "restaurantName", "businessLegalName", "businessType", "address", "phone", "gstin", "fssai",
    "header", "footer", "showInvoice", "showCustomer", "showCustomerPhone", "showOrder", "showOrderType",
    "showTable", "showTimestamp", "showGST", "showPayment", "showQR", "uppercaseItems", "wrapItems",
    "gstCalculationEnabled", "currency", "gstRate", "paperWidth", "autoPrint", "autoClose", "billCopies",
    "logoUrl", "upiId", "receiptFont", "customerMessage", "showItemNotes", "totalRoundingMode", "roundTotals",
    "designerShowNotes", "designerShowInvoiceMeta", "designerCompact", "accentLabel", "showPoweredByCafePilot"
];

function createBillingSettingsSnapshot(settings = {}, channel = null, logoUrl = "", showPoweredByCafePilot = true) {
    const snapshot = {};
    for (const key of BILLING_SNAPSHOT_KEYS) {
        if (Object.prototype.hasOwnProperty.call(settings || {}, key)) snapshot[key] = settings[key];
    }
    snapshot.billCopies = Math.min(20, Math.max(0, Math.floor(Number(channel?.billCopies ?? (settings?.autoPrint === true ? settings?.billCopies : 0)) || 0)));
    snapshot.businessLogoUrl = String(logoUrl || "");
    snapshot.showPoweredByCafePilot = showPoweredByCafePilot !== false;
    return snapshot;
}

async function backfillOrderBillingSettingsSnapshots() {
    await runSystemContext(async () => {
        let afterOrderId = 0;
        while (true) {
            const legacyOrders = await pool.query(`
                SELECT o.id,o.sales_channel_key,COALESCE(s.settings,'{}'::jsonb) AS settings,COALESCE(b.logo_url,'') AS business_logo_url,COALESCE(brand.show_powered_by_cafe_pilot,TRUE) AS show_powered_by_cafe_pilot
                FROM orders o
                LEFT JOIN app_settings s ON s.business_id=o.business_id
                LEFT JOIN businesses b ON b.id=o.business_id
                LEFT JOIN support_business_branding brand ON brand.business_id=o.business_id
                WHERE o.id>$1 AND COALESCE(o.billing_settings_snapshot,'{}'::jsonb)='{}'::jsonb
                ORDER BY o.id LIMIT 250
            `, [afterOrderId]);
            if (!legacyOrders.rows.length) break;
            const snapshotBatch = [];
            for (const legacyOrder of legacyOrders.rows) {
                const settings = legacyOrder.settings && typeof legacyOrder.settings === "object" ? legacyOrder.settings : {};
                const channel = salesChannelsForSettings(settings).find(entry => entry.key === legacyOrder.sales_channel_key) || null;
                const snapshot = createBillingSettingsSnapshot(settings, channel, legacyOrder.business_logo_url, legacyOrder.show_powered_by_cafe_pilot);
                snapshotBatch.push({ id: Number(legacyOrder.id), snapshot });
            }
            afterOrderId = Math.max(afterOrderId, ...snapshotBatch.map(entry => entry.id));
            await pool.query(`
                UPDATE orders AS o
                SET billing_settings_snapshot=input.snapshot
                FROM jsonb_to_recordset($1::jsonb) AS input(id INTEGER,snapshot JSONB)
                WHERE o.id=input.id AND COALESCE(o.billing_settings_snapshot,'{}'::jsonb)='{}'::jsonb
            `, [JSON.stringify(snapshotBatch)]);
        }
    });
}

function resolveSaleChannel(settings, channelKey, orderType = null) {
    const channels = salesChannelsForSettings(settings);
    const key = String(channelKey || "").trim().toLowerCase();
    const channel = channels.find(entry => entry.key === key);
    if (!channel) throw Object.assign(new Error("Choose an active sale channel."), { status: 400 });
    const qrChannelSupportsOrderType = channel.qrMenu === true && ["Dine-in", "Takeaway"].includes(orderType);
    if (orderType && channel.orderType !== orderType && !qrChannelSupportsOrderType) {
        throw Object.assign(new Error("This sale channel does not match the selected order type."), { status: 400 });
    }
    return channel;
}

function menuItemChannels(item, settings) {
    return normalizeStoredMenuSalesChannels(item?.sales_channels, settings);
}

function assertMenuItemAvailableOnChannel(item, settings, channelKey) {
    if (!menuItemChannels(item, settings).includes(String(channelKey || "").toLowerCase())) {
        throw Object.assign(new Error("This menu item is not available on the selected sale channel."), { status: 409 });
    }
}

function assertMarketingDealAvailableForBilling(settings, dealId, channelKey) {
    const id = String(dealId || "").replace(/^marketing:/, "");
    const deal = (Array.isArray(settings?.marketingDeals) ? settings.marketingDeals : [])
        .find(item => String(item?.id) === id);
    if (!deal || deal.active === false) throw new Error("The selected marketing deal is no longer available.");
    const dealChannels = Array.isArray(deal.channels) ? deal.channels.map(value => String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_")) : [];
    if (dealChannels.length && !dealChannels.includes(String(channelKey || "").toLowerCase())) {
        throw Object.assign(new Error("The selected marketing deal is not available on this sale channel."), { status: 400 });
    }
    const unavailable = marketingDealScheduleUnavailableReason(deal);
    if (unavailable) throw new Error("The selected marketing deal cannot be used now. " + unavailable);
}

async function assertBillingAdjustmentAvailableForChannel(db, businessId, adjustmentId, channelKey) {
    if (!adjustmentId) return;
    const id = Number(adjustmentId);
    if (!Number.isInteger(id) || id <= 0) throw Object.assign(new Error("The selected discount or charge is invalid."), { status: 400 });
    const result = await db.query("SELECT applies_to,active FROM billing_adjustments WHERE id=$1 AND business_id=$2 LIMIT 1", [id, Number(businessId)]);
    const rule = result.rows[0];
    if (!rule || rule.active === false) throw Object.assign(new Error("The selected discount or charge is no longer active."), { status: 400 });
    const applies = String(rule.applies_to || "all").toLowerCase().replace(/[\s-]+/g, "_");
    if (applies !== "all" && applies !== String(channelKey || "").toLowerCase()) {
        throw Object.assign(new Error("The selected discount or charge is not available on this sale channel."), { status: 400 });
    }
}

function defaultSaleChannelForOrderType(settings, orderType) {
    const channels = salesChannelsForSettings(settings).filter(channel => channel.orderType === orderType);
    const preferenceKey = orderType === "Dine-in" ? "tableView" : "newOrder";
    const preferred = settings?.posChannelPreferences?.[preferenceKey]?.defaultChannel;
    return channels.find(channel => channel.key === preferred)?.key || channels.find(channel => channel.key === (orderType === "Dine-in" ? "dine_in" : "takeaway"))?.key || channels[0]?.key;
}

function publicOnlinePromotions(settings, channelKey = "online") {
    const marketing = (Array.isArray(settings?.marketingDeals) ? settings.marketingDeals : []).filter(deal => {
        const channels = Array.isArray(deal.channels) ? deal.channels.map(value => String(value).toLowerCase().replace(/[\s-]+/g, "_")) : [];
        return String(deal?.id || "").trim() && deal?.active !== false && (!channels.length || channels.includes(String(channelKey).toLowerCase()));
    }).map(deal => ({
        id: `marketing:${String(deal.id)}`, source: "marketing", sourceId: String(deal.id), name: String(deal.name || "QR Menu offer").slice(0, 120),
        description: String(deal.description || "").slice(0, 240), type: String(deal.type || "Deal").slice(0, 80), valueType: String(deal.valueType || "amount"),
        value: Number.isFinite(Number(deal.value)) ? Number(deal.value) : 0,
        bundlePrice: Number.isFinite(Number(deal.bundlePrice)) && Number(deal.bundlePrice) > 0 ? Number(deal.bundlePrice) : null,
        buyQuantity: Math.max(1, Number(deal.buyQuantity) || 1), getQuantity: Math.max(1, Number(deal.getQuantity) || 1),
        rewardItemName: String(deal.rewardItemName || "").slice(0, 120),
        category: String(deal.category || ""), categories: Array.isArray(deal.categories) ? deal.categories.map(value => String(value || "").slice(0, 120)) : [],
        itemId: deal.itemId || null, itemIds: Array.isArray(deal.itemIds) ? deal.itemIds.map(String) : [],
        startDate: deal.startDate || null, endDate: deal.endDate || null,
        days: Array.isArray(deal.days) ? deal.days.map(day => String(day).toLowerCase()) : [],
        startTime: deal.startTime || null, endTime: deal.endTime || null
    }));
    return marketing;
}

function qrMenuClockTime(value, fallback) {
    const time = String(value || "");
    return /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time) ? time : fallback;
}
function qrMenuTimeLabel(value) {
    const [hour, minute] = qrMenuClockTime(value, "09:00").split(":").map(Number);
    return `${hour % 12 || 12}:` + String(minute).padStart(2, "0") + (hour >= 12 ? " PM" : " AM");
}
function qrMenuOrderingAvailability(publication = {}, restaurantName = "", now = new Date()) {
    const outletOpen = publication.outlet_open !== false;
    const hoursEnabled = publication.hours_enabled === true;
    const openTime = qrMenuClockTime(publication.open_time, "09:00");
    const closeTime = qrMenuClockTime(publication.close_time, "22:00");
    let withinHours = true;
    if (hoursEnabled) {
        const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
        const current = Number(parts.find(part => part.type === "hour")?.value || 0) * 60 + Number(parts.find(part => part.type === "minute")?.value || 0);
        const [oh, om] = openTime.split(":").map(Number), [ch, cm] = closeTime.split(":").map(Number);
        const start = oh * 60 + om, end = ch * 60 + cm;
        withinHours = start === end || (start < end ? current >= start && current < end : current >= start || current < end);
    }
    const orderingOpen = outletOpen && withinHours;
    const hours = hoursEnabled ? " We’re back " + qrMenuTimeLabel(openTime) + "–" + qrMenuTimeLabel(closeTime) + " IST." : "";
    return { orderingOpen, outletOpen, hoursEnabled, openTime, closeTime,
        closedMessage: orderingOpen ? "" : String(restaurantName || "The cafe") + " is closed rn 😴 — the kitchen’s on a lil break." + hours + " Catch us during open hours for the good stuff." };
}

app.get("/public-menu/:token", async (req, res) => {
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    try {
        const access = await runSystemContext(() => pool.query(
            `SELECT s.business_id, s.enabled, s.price_channel, s.category_order,
                    s.outlet_open, s.hours_enabled, s.open_time, s.close_time, b.business_name
             FROM public_menu_settings s JOIN businesses b ON b.id=s.business_id
             WHERE s.token=$1 LIMIT 1`,
            [token]
        ));
        const publication = access.rows[0];
        if (!publication || !publication.enabled || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) return res.status(404).json({ error: "Menu not found" });
        const businessId = Number(publication.business_id);
        networkMonitoring?.attachIdentity(req, { businessId });
        const data = await tenantContext.run({ businessId }, async () => {
            const [businessResult, settingsResult, categoryResult, menuResult, variantResult, tableResult] = await Promise.all([
                pool.query("SELECT business_name, logo_url, currency FROM businesses WHERE id=$1 LIMIT 1", [businessId]),
                pool.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]),
                pool.query("SELECT id, name, image_url FROM menu_categories WHERE business_id=$1 AND active=TRUE ORDER BY sort_order, name, id", [businessId]),
                pool.query("SELECT id, name, description, tags, category, price, channel_prices, sales_channels, image_url, qr_available, tax_rate, tax_mode, option_set_ids FROM menu WHERE business_id=$1 AND available=TRUE ORDER BY category, name, id", [businessId]),
                pool.query("SELECT id, menu_id, name, price, unit, channel_prices, option_set_ids FROM menu_variants WHERE business_id=$1 AND available=TRUE ORDER BY menu_id, id", [businessId]),
                pool.query("SELECT table_number FROM restaurant_tables WHERE business_id=$1 ORDER BY table_number", [businessId])
            ]);
            const business = businessResult.rows[0] || {};
            const settings = settingsResult.rows[0]?.settings || {};
            const activeCategoryNames = categoryResult.rows.map(row => String(row.name || "")).filter(Boolean);
            const activeCategoryByKey = new Map(categoryResult.rows.map(row => [String(row.name || "").toLocaleLowerCase(), row]));
            const preferredCategoryNames = Array.isArray(publication.category_order) ? publication.category_order : [];
            const orderedCategoryNames = preferredCategoryNames.map(name => activeCategoryByKey.get(String(name || "").trim().toLocaleLowerCase())?.name).filter(Boolean);
            activeCategoryNames.forEach(name => {
                if (!orderedCategoryNames.some(existing => existing.toLocaleLowerCase() === name.toLocaleLowerCase())) orderedCategoryNames.push(name);
            });
            let heroImages = [];
            try {
                heroImages = cleanQrMenuHeroImages(Array.isArray(settings.publicMenuHeroImages) ? settings.publicMenuHeroImages : []);
            } catch (_) {
                heroImages = [];
            }
            const qrChannels = salesChannelsForSettings(settings).filter(channel => channel.qrMenu);
            const priceChannel = qrChannels.find(channel => channel.key === publication.price_channel)?.key || qrChannels.find(channel => channel.key === "online")?.key || qrChannels[0]?.key || "online";
            const configuredOptionSets = Array.isArray(settings.menuOptionSets) ? settings.menuOptionSets : [];
            const optionSetsById = new Map(configuredOptionSets.map(set => [String(set.id), set]));
            const toPublicOptionSets = ids => (Array.isArray(ids) ? ids : []).map(id => optionSetsById.get(String(id))).filter(Boolean).map(set => ({
                id: String(set.id), name: String(set.name || "Options"), minSelections: Math.max(0, Number(set.minSelections) || 0),
                maxSelections: Math.max(1, Number(set.maxSelections) || 1),
                options: (Array.isArray(set.options) ? set.options : []).map(option => ({ id: String(option.id), name: String(option.name || "Choice"), price: Math.max(0, Number(option.price) || 0) }))
            }));
            const itemsById = new Map();
            const items = menuResult.rows.map(item => {
                if (!menuItemChannels(item, settings).includes(priceChannel)) return null;
                const prices = item.channel_prices && typeof item.channel_prices === "object" ? item.channel_prices : {};
                const entry = {
                    id: String(item.id),
                    name: item.name,

                    description: String(item.description || ""),
                    tags: cleanMenuTags(item.tags),
                    category: item.category || "Menu",
                    price: Number(prices[priceChannel] ?? item.price ?? 0),
                    imageUrl: item.image_url || "",
                    inStock: item.qr_available !== false,
                    taxRate: Number(item.tax_rate || 0),
                    taxMode: item.tax_mode === "inclusive" ? "inclusive" : "exclusive",
                    optionSets: toPublicOptionSets(item.option_set_ids),
                    variants: []
                };
                itemsById.set(Number(item.id), entry);
                return entry;
            }).filter(Boolean);
            for (const variant of variantResult.rows) {
                const item = itemsById.get(Number(variant.menu_id));
                if (!item) continue;
                const prices = variant.channel_prices && typeof variant.channel_prices === "object" ? variant.channel_prices : {};
                item.variants.push({
                    id: String(variant.id),
                    name: variant.name,
                    unit: variant.unit || "",
                    price: Number(prices[priceChannel] ?? variant.price ?? item.price),
                    optionSets: toPublicOptionSets([...new Set([...(item.optionSets || []).map(set => String(set.id)), ...(Array.isArray(variant.option_set_ids) ? variant.option_set_ids.map(String) : [])])])
                });
            }
            return {
                restaurantName: String(settings.restaurantName || business.business_name || "Cafe & Restaurant"),
                logoUrl: String(business.logo_url || settings.logoUrl || ""),
                heroImages,
                currency: String(settings.currency || business.currency || "₹"),
                priceChannel,
            priceChannelLabel: qrChannels.find(channel => channel.key === priceChannel)?.label || "Slash",
                gstCalculationEnabled: settings.gstCalculationEnabled !== false,
                onlinePromotions: publicOnlinePromotions(settings, priceChannel),
                categories: orderedCategoryNames.map(name => {
                    const category = activeCategoryByKey.get(name.toLocaleLowerCase());
                    return { name, imageUrl: String(category?.image_url || "") };
                }),
                items,
                ...qrMenuOrderingAvailability(publication, settings.restaurantName || business.business_name),
                tables: tableResult.rows.map(row => String(row.table_number))
            };
        });
        res.set("Cache-Control", "no-store");
        res.json(data);
    } catch (error) {
        console.error("Public restaurant menu error:", error);
        res.status(500).json({ error: "Could not load menu" });
    }
});

function normalizeQrGuestCustomer(value){
    const source=value&&typeof value==="object"?value:{};
    const name=String(source.name||"").trim();
    const rawPhone=String(source.phone||"").trim();
    const digits=rawPhone.replace(/\D/g,"");
    const phone=(rawPhone.startsWith("+")?"+":"")+digits;
    const email=String(source.email||"").trim();
    const birthDate=String(source.birthDate||source.birth_date||"").trim();
    if(!name||name.length>100)throw Object.assign(new Error("Enter your name (up to 100 characters)."),{status:400});
    if(!/^\+?[\d\s().-]+$/.test(rawPhone)||digits.length<6||digits.length>15)throw Object.assign(new Error("Enter a valid phone or WhatsApp number."),{status:400});
    if(email&&(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))throw Object.assign(new Error("Enter a valid email address or leave it blank."),{status:400});
    if(birthDate){
        const parsed=new Date(birthDate+"T00:00:00.000Z");
        if(!/^\d{4}-\d{2}-\d{2}$/.test(birthDate)||Number.isNaN(parsed.getTime())||parsed.toISOString().slice(0,10)!==birthDate||parsed.getTime()>Date.now())throw Object.assign(new Error("Enter a valid birthday or leave it blank."),{status:400});
    }
    return{name,phone,email:email||null,birthDate:birthDate||null};
}

async function upsertQrGuestCustomer(queryable,businessId,customer){
    const phoneDigits=customer.phone.replace(/\D/g,"");
    const existing=await queryable.query("SELECT id FROM customers WHERE business_id=$1 AND regexp_replace(phone,'[^0-9]','','g')=$2 ORDER BY id LIMIT 1",[businessId,phoneDigits]);
    if(existing.rows.length){
        const updated=await queryable.query(`UPDATE customers SET name=COALESCE(NULLIF(BTRIM(name),''),$1),email=COALESCE(NULLIF(BTRIM(email),''),$2),birth_date=COALESCE(birth_date,$3) WHERE id=$4 AND business_id=$5 RETURNING id,name,phone,email,birth_date`,[customer.name,customer.email,customer.birthDate,existing.rows[0].id,businessId]);
        return updated.rows[0];
    }
    const created=await queryable.query("INSERT INTO customers(name,phone,email,birth_date,business_id) VALUES($1,$2,$3,$4,$5) RETURNING id,name,phone,email,birth_date",[customer.name,customer.phone,customer.email,customer.birthDate,businessId]);
    return created.rows[0];
}

function qrAnalyticsSessionKey(businessId, menuToken, sessionId) {
    return crypto.createHash("sha256").update(`${Number(businessId)}:${String(menuToken)}:${String(sessionId)}`).digest("hex");
}

app.post("/public-menu/:token/analytics", async (req, res) => {
    const token = String(req.params.token || "");
    const sessionId = String(req.body?.sessionId || "").trim();
    const eventType = String(req.body?.eventType || "").trim();
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    if (!/^[a-f0-9]{32,64}$/i.test(sessionId) || !["menu_view", "cart_updated", "checkout_started"].includes(eventType)) {
        return res.status(400).json({ error: "Invalid menu analytics event" });
    }
    const itemCount = eventType === "cart_updated" ? Math.max(0, Math.min(100, Math.floor(Number(req.body?.itemCount) || 0))) : 0;
    try {
        const access = await runSystemContext(() => pool.query(
            "SELECT business_id,enabled FROM public_menu_settings WHERE token=$1 LIMIT 1", [token]
        ));
        const publication = access.rows[0];
        if (!publication || !publication.enabled || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) {
            return res.status(404).json({ error: "This QR menu is not currently available" });
        }
        const businessId = Number(publication.business_id);
        networkMonitoring?.attachIdentity(req, { businessId });
        const sessionKey = qrAnalyticsSessionKey(businessId, token, sessionId);
        await tenantContext.run({ businessId }, () => pool.query(
            `INSERT INTO qr_menu_events(business_id,session_key,event_type,item_count)
             VALUES($1,$2,$3,$4)`, [businessId, sessionKey, eventType, itemCount]
        ));
        res.status(204).end();
    } catch (error) {
        console.error("QR menu analytics event error:", error);
        res.status(500).json({ error: "Could not record menu activity" });
    }
});

app.post("/public-menu/:token/service-requests", async (req, res) => {
    const token = String(req.params.token || "");
    const tableNumber = String(req.body?.tableNumber || "").trim();
    const requestType = String(req.body?.requestType || "").trim();
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    if (!tableNumber || tableNumber.length > 60 || !["clean_table", "call_waiter"].includes(requestType)) {
        return res.status(400).json({ error: "Choose a valid table and service request." });
    }
    try {
        const access = await runSystemContext(() => pool.query(
            "SELECT business_id,enabled FROM public_menu_settings WHERE token=$1 LIMIT 1", [token]
        ));
        const publication = access.rows[0];
        if (!publication || !publication.enabled || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) {
            return res.status(404).json({ error: "This QR menu is not currently available" });
        }
        const businessId = Number(publication.business_id);
        networkMonitoring?.attachIdentity(req, { businessId });
        const request = await tenantContext.run({ businessId }, async () => {
            const table = await pool.query(
                "SELECT table_number FROM restaurant_tables WHERE business_id=$1 AND table_number::text=$2 LIMIT 1",
                [businessId, tableNumber]
            );
            if (!table.rows.length) throw Object.assign(new Error("This table QR is no longer active. Please ask the team for help."), { status: 409 });
            const result = await pool.query(
                `INSERT INTO qr_service_requests(business_id,table_number,request_type)
                 VALUES($1,$2,$3) RETURNING id,table_number,request_type,status,created_at`,
                [businessId, String(table.rows[0].table_number), requestType]
            );
            return result.rows[0];
        });
        res.status(201).json({ success: true, request });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        console.error("QR table service request error:", error);
        res.status(500).json({ error: "Could not notify the cafe team" });
    }
});

// QR GUEST WHATSAPP OTP + VERIFIED GUEST SESSION
// =====================================================
function qrGuestCookieName(token) {
    return "slash_qr_" + crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 16);
}
function qrGuestCookiePath(token) { return "/public-menu/" + String(token); }
function qrGuestPhone(value) {
    const digits = String(value || "").replace(/\D/g, "");
    if (!/^\d{10}$/.test(digits)) throw Object.assign(new Error("Enter a valid 10-digit Indian mobile number."), { status: 400 });
    return digits;
}
function qrGuestCookieOptions(token, maxAge) {
    return { path: qrGuestCookiePath(token), maxAge, httpOnly: true, sameSite: "Lax", secure: process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL) };
}
async function qrGuestPublication(token) {
    const result = await runSystemContext(() => pool.query("SELECT business_id,enabled FROM public_menu_settings WHERE token=$1 LIMIT 1", [token]));
    const publication = result.rows[0];
    if (!publication || !publication.enabled || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) throw Object.assign(new Error("This QR menu is not currently accepting orders"), { status: 404 });
    return publication;
}
async function fast2SmsRequest(endpoint, payload) {
    const apiKey = String(process.env.FAST2SMS_API_KEY || "").trim();
    if (!apiKey || !String(process.env.FAST2SMS_OTP_ID || "").trim()) throw Object.assign(new Error("WhatsApp OTP is not configured. Please ask the cafe team for help."), { status: 503 });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
        const response = await fetch("https://www.fast2sms.com/dev/otp/" + endpoint, {
            method: "POST", headers: { "authorization": apiKey, "content-type": "application/json", "accept": "application/json" },
            body: JSON.stringify(payload), signal: controller.signal
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.return !== true) {
            console.warn("Fast2SMS OTP provider rejected request", { endpoint, status: response.status, statusCode: data.status_code });
            throw Object.assign(new Error(endpoint === "send" ? "Could not send the OTP. Check your number and try again." : "OTP incorrect or expired. Check the code and try again."), { status: 502 });
        }
        return data;
    } catch (error) {
        if (error.status) throw error;
        console.warn("Fast2SMS OTP request failed", { endpoint, message: error.name === "AbortError" ? "timeout" : error.message });
        throw Object.assign(new Error("OTP service is temporarily unavailable. Please try again."), { status: 502 });
    } finally { clearTimeout(timeout); }
}
async function getQrGuestSession(req, res, token, businessId, tableNumber, phone) {
    const cookie = getCookie(req, qrGuestCookieName(token));
    if (!cookie || !/^[a-f0-9]{64}$/i.test(cookie)) return null;
    const tokenHash = crypto.createHash("sha256").update(cookie).digest("hex");
    const result = await runSystemContext(() => pool.query(
        `SELECT id,customer_id,phone FROM qr_guest_sessions
         WHERE session_token_hash=$1 AND business_id=$2 AND menu_token_hash=$3 AND table_number=$4
           AND phone=$5 AND expires_at>CURRENT_TIMESTAMP LIMIT 1`,
        [tokenHash, businessId, crypto.createHash("sha256").update(token).digest("hex"), tableNumber, phone]
    ));
    if (!result.rows.length) return null;
    await runSystemContext(() => pool.query("UPDATE qr_guest_sessions SET last_activity_at=CURRENT_TIMESTAMP,expires_at=CURRENT_TIMESTAMP+INTERVAL '2 hours' WHERE id=$1", [result.rows[0].id]));
    setCookie(res, qrGuestCookieName(token), cookie, qrGuestCookieOptions(token, 2 * 60 * 60));
    return result.rows[0];
}
app.post("/public-menu/:token/otp/send", async (req, res) => {
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    try {
        const phone = qrGuestPhone(req.body?.phone);
        const tableNumber = String(req.body?.tableNumber || "").trim();
        if (!tableNumber || tableNumber.length > 60) return res.status(400).json({ error: "Choose a valid table before verifying your number." });
        const publication = await qrGuestPublication(token);
        networkMonitoring?.attachIdentity(req, { businessId: publication.business_id });
        const table = await runSystemContext(() => pool.query("SELECT 1 FROM restaurant_tables WHERE business_id=$1 AND table_number::text=$2 LIMIT 1", [publication.business_id, tableNumber]));
        if (!table.rows.length) return res.status(400).json({ error: "This QR link does not match an active table." });
        const menuHash = crypto.createHash("sha256").update(token).digest("hex");
        const existing = await runSystemContext(() => pool.query(
            `SELECT id,resend_after FROM qr_guest_otp_challenges WHERE business_id=$1 AND menu_token_hash=$2 AND table_number=$3 AND phone=$4 AND verified_at IS NULL AND expires_at>CURRENT_TIMESTAMP ORDER BY created_at DESC LIMIT 1`,
            [publication.business_id, menuHash, tableNumber, phone]
        ));
        if (existing.rows[0] && new Date(existing.rows[0].resend_after).getTime() > Date.now()) return res.status(429).json({ error: "Please wait 60 seconds before requesting another OTP." });
        const recent = await runSystemContext(() => pool.query(
            `SELECT COUNT(*)::int AS count FROM qr_guest_otp_challenges WHERE business_id=$1 AND phone=$2 AND created_at>CURRENT_TIMESTAMP-INTERVAL '1 hour'`,
            [publication.business_id, phone]
        ));
        if (Number(recent.rows[0]?.count || 0) >= 5) return res.status(429).json({ error: "Too many OTP requests for this number. Please try again later." });
        const provider = await fast2SmsRequest("send", { mobile: phone, otp_id: String(process.env.FAST2SMS_OTP_ID).trim(), otp_expiry: 10, otp_length: 6 });
        const challengeId = crypto.randomUUID();
        await runSystemContext(() => pool.query(
            `INSERT INTO qr_guest_otp_challenges(id,business_id,menu_token_hash,table_number,phone,provider_request_id,expires_at,resend_after)
             VALUES($1,$2,$3,$4,$5,$6,CURRENT_TIMESTAMP+INTERVAL '10 minutes',CURRENT_TIMESTAMP+INTERVAL '60 seconds')`,
            [challengeId, publication.business_id, menuHash, tableNumber, phone, String(provider.request_id || "").slice(0, 200)]
        ));
        res.set("Cache-Control", "no-store");
        return res.json({ success: true, challengeId, expiresInSeconds: 600, resendInSeconds: 60, message: "OTP sent. Check WhatsApp messages." });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        console.error("QR guest OTP send error:", error.message);
        return res.status(500).json({ error: "Could not send OTP. Please try again." });
    }
});

app.post("/public-menu/:token/otp/verify", async (req, res) => {
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    try {
        const phone = qrGuestPhone(req.body?.phone);
        const tableNumber = String(req.body?.tableNumber || "").trim();
        const challengeId = String(req.body?.challengeId || "");
        const otp = String(req.body?.otp || "").trim();
        const details = normalizeQrGuestCustomer({ ...req.body?.customer, phone });
        if (!/^[0-9]{4,8}$/.test(otp)) return res.status(400).json({ error: "Enter the OTP sent to your WhatsApp." });
        const publication = await qrGuestPublication(token);
        networkMonitoring?.attachIdentity(req, { businessId: publication.business_id });
        const challengeResult = await runSystemContext(() => pool.query(
            `SELECT id,attempts FROM qr_guest_otp_challenges WHERE id=$1 AND business_id=$2 AND menu_token_hash=$3 AND table_number=$4 AND phone=$5 AND verified_at IS NULL AND expires_at>CURRENT_TIMESTAMP LIMIT 1`,
            [challengeId, publication.business_id, crypto.createHash("sha256").update(token).digest("hex"), tableNumber, phone]
        ));
        const challenge = challengeResult.rows[0];
        if (!challenge) return res.status(400).json({ error: "This OTP has expired. Request a new one." });
        if (Number(challenge.attempts) >= 5) return res.status(429).json({ error: "Too many incorrect attempts. Request a new OTP." });
        await runSystemContext(() => pool.query("UPDATE qr_guest_otp_challenges SET attempts=attempts+1 WHERE id=$1", [challengeId]));
        await fast2SmsRequest("verify", { mobile: phone, otp });
        const customer = await tenantContext.run({ businessId: Number(publication.business_id) }, () => upsertQrGuestCustomer(pool, Number(publication.business_id), details));
        const sessionToken = crypto.randomBytes(32).toString("hex");
        const sessionHash = crypto.createHash("sha256").update(sessionToken).digest("hex");
        await runSystemContext(async () => {
            await pool.query("UPDATE qr_guest_otp_challenges SET verified_at=CURRENT_TIMESTAMP WHERE id=$1", [challengeId]);
            await pool.query("DELETE FROM qr_guest_sessions WHERE business_id=$1 AND menu_token_hash=$2 AND table_number=$3 AND phone=$4", [publication.business_id, crypto.createHash("sha256").update(token).digest("hex"), tableNumber, phone]);
            await pool.query(
                `INSERT INTO qr_guest_sessions(business_id,menu_token_hash,table_number,phone,customer_id,session_token_hash,expires_at,last_activity_at)
                 VALUES($1,$2,$3,$4,$5,$6,CURRENT_TIMESTAMP+INTERVAL '2 hours',CURRENT_TIMESTAMP)`,
                [publication.business_id, crypto.createHash("sha256").update(token).digest("hex"), tableNumber, phone, customer.id, sessionHash]
            );
        });
        setCookie(res, qrGuestCookieName(token), sessionToken, qrGuestCookieOptions(token, 2 * 60 * 60));
        res.set("Cache-Control", "no-store");
        return res.json({ success: true, customer, expiresInSeconds: 7200 });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        console.error("QR guest OTP verify error:", error.message);
        return res.status(500).json({ error: "Could not verify OTP. Please try again." });
    }
});

app.get("/public-menu/:token/session", async (req, res) => {
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    try {
        const phone = qrGuestPhone(req.query?.phone);
        const tableNumber = String(req.query?.tableNumber || "").trim();
        const publication = await qrGuestPublication(token);
        networkMonitoring?.attachIdentity(req, { businessId: publication.business_id });
        const session = await getQrGuestSession(req, res, token, Number(publication.business_id), tableNumber, phone);
        res.set("Cache-Control", "no-store");
        if (!session) return res.status(401).json({ verified: false });
        return res.json({ verified: true, customerId: session.customer_id, expiresInSeconds: 7200 });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        console.error("QR guest session check error:", error.message);
        return res.status(500).json({ error: "Could not check verification session" });
    }
});

app.post("/public-menu/:token/customers", async (req,res)=>{
    return res.status(410).json({error:"Guest details are submitted with the QR order. No OTP is required."});
});

app.post("/public-menu/:token/orders", async (req, res) => {
    const token = String(req.params.token || "");
    if (!/^[a-f0-9]{48}$/i.test(token)) return res.status(404).json({ error: "Menu not found" });
    const linkTableNumber = String(req.query?.table || "").trim();
    const tableNumber = String(req.body?.tableNumber || req.body?.table_number || "").trim();
    const requestedOrderType = String(req.body?.orderType || "dine-in").toLowerCase();
    if (req.body?.promotionId || req.body?.marketingDealId || (req.body?.discount !== undefined && Number(req.body.discount) !== 0)) return res.status(400).json({ error: "Offers are display-only and cannot be applied to QR orders." });
    if (!['dine-in', 'takeaway'].includes(requestedOrderType)) return res.status(400).json({ error: "Choose Dine in or Takeaway" });
    const orderType = requestedOrderType === "takeaway" ? "Takeaway" : "Dine-in";
    const assignedTableNumber = orderType === "Dine-in" ? tableNumber : null;
    const trackingToken = crypto.randomBytes(24).toString("hex");
    const analyticsSessionId = String(req.body?.analyticsSessionId || "").trim();
    const analyticsSessionIdIsValid = /^[a-f0-9]{32,64}$/i.test(analyticsSessionId);
    const requestedItems = Array.isArray(req.body?.items) ? req.body.items : [];
    let guestCustomerDetails;
    try{guestCustomerDetails=normalizeQrGuestCustomer(req.body?.customer);}
    catch(error){return res.status(error.status||400).json({error:error.message||"Enter your details before ordering"});}
    if (!linkTableNumber || tableNumber !== linkTableNumber || !tableNumber || tableNumber.length > 60 || /[\u0000-\u001f\u007f]/.test(tableNumber)) {
        return res.status(400).json({ error: "This order link does not have a valid table number" });
    }
    if (!requestedItems.length || requestedItems.length > 30) {
        return res.status(400).json({ error: "Choose between 1 and 30 menu items" });
    }
    try {
        const access = await runSystemContext(() => pool.query(
            `SELECT s.business_id, s.enabled, s.price_channel, s.outlet_open, s.hours_enabled, s.open_time, s.close_time, b.business_name
             FROM public_menu_settings s JOIN businesses b ON b.id=s.business_id
             WHERE s.token=$1 LIMIT 1`,
            [token]
        ));
        const publication = access.rows[0];
        if (!publication || !publication.enabled || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) return res.status(404).json({ error: "This QR menu is not currently accepting orders" });
        const businessId = Number(publication.business_id);
        networkMonitoring?.attachIdentity(req, { businessId });
        const availability = qrMenuOrderingAvailability(publication, publication.business_name);
        if (!availability.orderingOpen) return res.status(403).json({ error: availability.closedMessage });
        const sessionKey = analyticsSessionIdIsValid ? qrAnalyticsSessionKey(businessId, token, analyticsSessionId) : null;
        const result = await tenantContext.run({ businessId }, async () => {
            const client = await rawPoolConnect();
            try {
                await client.query("BEGIN");
                await applyTenantDbContext(client);
                if (sessionKey) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [sessionKey]);
                const businessSettingsResult = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
                const businessSettings = businessSettingsResult.rows[0]?.settings || {};
                const livePublication = await client.query(
                    "SELECT outlet_open, hours_enabled, open_time, close_time FROM public_menu_settings WHERE business_id=$1 LIMIT 1",
                    [businessId]
                );
                const liveAvailability = qrMenuOrderingAvailability(livePublication.rows[0] || publication, businessSettings.restaurantName || publication.business_name);
                if (!liveAvailability.orderingOpen) throw Object.assign(new Error(liveAvailability.closedMessage), { status: 403 });
                const qrChannels = salesChannelsForSettings(businessSettings).filter(channel => channel.qrMenu);
                const priceChannel = qrChannels.find(channel => channel.key === publication.price_channel)?.key || qrChannels.find(channel => channel.key === "online")?.key || qrChannels[0]?.key || "online";
                const tableResult = await client.query(
                    "SELECT table_number FROM restaurant_tables WHERE business_id=$1 AND table_number::text=$2 FOR UPDATE",
                    [businessId, tableNumber]
                );
                if (!tableResult.rows.length) throw Object.assign(new Error("This QR link does not match a table in this POS"), { status: 400 });
                const guestCustomer=await upsertQrGuestCustomer(client,businessId,guestCustomerDetails);

                const linesByKey = new Map();
                for (const source of requestedItems) {
                    const itemId = Number(source?.itemId ?? source?.menuId);
                    const variantId = Number(source?.variantId) || null;
                    const quantity = Number(source?.quantity);
                    if (!Number.isInteger(itemId) || itemId <= 0 || !Number.isInteger(quantity) || quantity < 1 || quantity > 30 ||
                        (source?.variantId && (!Number.isInteger(variantId) || variantId <= 0))) {
                        throw Object.assign(new Error("One of the order items is invalid"), { status: 400 });
                    }
                    const selectedOptions = cleanOrderOptions(source?.options);
                    const optionSignature = JSON.stringify(selectedOptions.map(set => [set.setId, set.options.map(option => option.id).sort()]).sort((a, b) => a[0].localeCompare(b[0])));
                    const key = itemId + ":" + (variantId || 0) + ":" + optionSignature;
                    const current = linesByKey.get(key) || { itemId, variantId, quantity: 0, options: selectedOptions };
                    current.quantity += quantity;
                    if (current.quantity > 30) throw Object.assign(new Error("Choose up to 30 of each menu item"), { status: 400 });
                    linesByKey.set(key, current);
                }
                const requestedLines = [...linesByKey.values()];
                const itemIds = [...new Set(requestedLines.map(line => line.itemId))];
                const menuResult = await client.query(
                    "SELECT id,name,category,price,channel_prices,sales_channels,qr_available,unit,tax_rate,tax_mode,option_set_ids FROM menu WHERE business_id=$1 AND id=ANY($2::int[]) AND available=TRUE AND qr_available=TRUE",
                    [businessId, itemIds]
                );
                const menuById = new Map(menuResult.rows.map(item => [Number(item.id), item]));
                if (menuById.size !== itemIds.length) {
                    throw Object.assign(new Error("A selected menu item is no longer available"), { status: 409 });
                }
                const variantIds = requestedLines.map(line => line.variantId).filter(Boolean);
                const variantResult = variantIds.length ? await client.query(
                    "SELECT id,menu_id,name,price,unit,channel_prices,option_set_ids FROM menu_variants WHERE business_id=$1 AND id=ANY($2::int[]) AND available=TRUE",
                    [businessId, variantIds]
                ) : { rows: [] };
                const variantById = new Map(variantResult.rows.map(variant => [Number(variant.id), variant]));
                const orderLines = [];
                for (const line of requestedLines) {
                    const item = menuById.get(line.itemId);
                    if (item) assertMenuItemAvailableOnChannel(item, businessSettings, priceChannel);
                    const variant = line.variantId ? variantById.get(line.variantId) : null;
                    if (!item || (line.variantId && (!variant || Number(variant.menu_id) !== line.itemId))) {
                        throw Object.assign(new Error("A selected size is no longer available"), { status: 409 });
                    }
                    const prices = item.channel_prices && typeof item.channel_prices === "object" ? item.channel_prices : {};
                    const variantPrices = variant?.channel_prices && typeof variant.channel_prices === "object" ? variant.channel_prices : {};
                    const price = Number(variant ? (variantPrices[priceChannel] ?? variant.price) : (prices[priceChannel] ?? item.price));
                    if (!Number.isFinite(price) || price < 0) throw Object.assign(new Error("A menu price is invalid"), { status: 400 });
                    const optionSetIds = [...new Set([...(Array.isArray(item.option_set_ids) ? item.option_set_ids : []), ...(Array.isArray(variant?.option_set_ids) ? variant.option_set_ids : [])].map(String))];
                    const normalizedOptions = await normalizeOrderItemOptions(client, businessId, { ...item, option_set_ids: optionSetIds }, line.options, undefined, undefined);
                    const finalPrice = price + normalizedOptions.addOnPrice;
                    orderLines.push({
                        menuId: line.itemId,
                        variantId: variant ? line.variantId : null,
                        itemName: item.name + (variant ? " · " + variant.name : ""),
                        price: finalPrice,
                        quantity: line.quantity,
                        lineTotal: finalPrice * line.quantity,
                        options: normalizedOptions.options,
                        unit: variant?.unit || item.unit || "ea",
                        category: String(item.category || "Menu"),
                        taxRate: businessSettings.gstCalculationEnabled === false ? 0 : Math.max(0, Number(item.tax_rate || 0)),
                        taxMode: item.tax_mode === "inclusive" ? "inclusive" : "exclusive"
                    });
                }
                const lineNets = orderLines.map(line => { const gross = line.price * line.quantity; return line.taxMode === "inclusive" && line.taxRate ? gross / (1 + line.taxRate / 100) : gross; });
                const subtotal = lineNets.reduce((sum, value) => sum + value, 0);
                const discount = 0;
                const discounts = orderLines.map(() => 0);
                const gst = orderLines.reduce((sum, line, index) => sum + lineNets[index] * line.taxRate / 100, 0);
                const total = orderLines.reduce((sum, line, index) => sum + lineNets[index] + lineNets[index] * line.taxRate / 100, 0);
                const note = String(req.body?.notes || "").trim().slice(0, 300);
                const qrChannel = qrChannels.find(channel => channel.key === priceChannel);
                const businessLogoResult = await client.query("SELECT b.logo_url,COALESCE(brand.show_powered_by_cafe_pilot,TRUE) AS show_powered_by_cafe_pilot FROM businesses b LEFT JOIN support_business_branding brand ON brand.business_id=b.id WHERE b.id=$1", [businessId]);
                const billingSettingsSnapshot = createBillingSettingsSnapshot(businessSettings, qrChannel, businessLogoResult.rows[0]?.logo_url || "", businessLogoResult.rows[0]?.show_powered_by_cafe_pilot);
                const requestedCurrentOrder = req.body?.currentOrder && typeof req.body.currentOrder === "object" ? req.body.currentOrder : {};
                const tableOrderAction = String(req.body?.tableOrderAction || "").toLowerCase() === "append" ? "append" : "";
                const selectedTableOrderId = Number(req.body?.targetOrderId);
                const currentOrderId = Number(requestedCurrentOrder.orderId);
                const currentTrackingToken = String(requestedCurrentOrder.trackingToken || "");
                let existingOrder = null;
                if (tableOrderAction === "append") {
                    if (!Number.isSafeInteger(selectedTableOrderId) || selectedTableOrderId <= 0) {
                        throw Object.assign(new Error("Choose an active table order to add these items to."), { status: 400 });
                    }
                    const selectedResult = await client.query(`
                        SELECT id,order_number,order_type,table_number,total,status,customer_id,public_tracking_token
                        FROM orders
                        WHERE id=$1 AND business_id=$2 AND public_tracking_token IS NOT NULL
                          AND status NOT IN ('Completed','Cancelled')
                          AND LOWER(order_type)=LOWER($3)
                          AND table_number IS NOT DISTINCT FROM $4
                        FOR UPDATE
                    `, [selectedTableOrderId, businessId, orderType, assignedTableNumber]);
                    const selectedOrder = selectedResult.rows[0];
                    if (!selectedOrder) {
                        throw Object.assign(new Error("That table order is no longer open. Refresh and choose an active order."), { status: 409, code: "QR_TABLE_ORDER_NOT_AVAILABLE" });
                    }
                    const paidResult = await client.query(`
                        SELECT COALESCE(SUM(amount),0) AS amount_collected
                        FROM payments WHERE order_id=$1 AND business_id=$2 AND payment_status='Success'
                    `, [selectedOrder.id, businessId]);
                    if (Number(paidResult.rows[0]?.amount_collected || 0) >= Number(selectedOrder.total || 0) - 0.009) {
                        throw Object.assign(new Error("That table order has already been paid. Start a separate order."), { status: 409, code: "QR_TABLE_ORDER_NOT_AVAILABLE" });
                    }
                    existingOrder = selectedOrder;
                }
                if (!existingOrder && Number.isInteger(currentOrderId) && currentOrderId > 0 && /^[a-f0-9]{48}$/i.test(currentTrackingToken)) {
                    const currentResult = await client.query(`
                        SELECT id,order_number,order_type,table_number,total,status,customer_id,public_tracking_token
                        FROM orders
                        WHERE id=$1 AND business_id=$2 AND public_tracking_token=$3 AND customer_id=$4
                        FOR UPDATE
                    `, [currentOrderId, businessId, currentTrackingToken, guestCustomer.id]);
                    const candidate = currentResult.rows[0];
                    if (candidate && !["completed", "cancelled"].includes(String(candidate.status || "").toLowerCase()) &&
                        String(candidate.order_type || "").toLowerCase() === orderType.toLowerCase() &&
                        String(candidate.table_number || "") === String(assignedTableNumber || "")) {
                        const paidResult = await client.query(`
                            SELECT COALESCE(SUM(amount),0) AS amount_collected
                            FROM payments
                            WHERE order_id=$1 AND business_id=$2 AND payment_status='Success'
                        `, [candidate.id, businessId]);
                        if (Number(paidResult.rows[0]?.amount_collected || 0) < Number(candidate.total || 0) - 0.009) existingOrder = candidate;
                    }
                }
                if (!existingOrder) {
                    const sessionOrderResult = await client.query(`
                        SELECT id,order_number,order_type,table_number,total,status,customer_id,public_tracking_token
                        FROM orders
                        WHERE business_id=$1
                          AND customer_id=$2 AND public_tracking_token IS NOT NULL
                          AND status NOT IN ('Completed','Cancelled')
                          AND LOWER(order_type)=LOWER($4)
                          AND table_number IS NOT DISTINCT FROM $5
                        ORDER BY CASE WHEN $3::varchar IS NOT NULL AND public_session_key=$3 THEN 0 ELSE 1 END,id DESC
                        LIMIT 1
                        FOR UPDATE
                    `, [businessId, guestCustomer.id, sessionKey, orderType, assignedTableNumber]);
                    const candidate = sessionOrderResult.rows[0];
                    if (candidate && Number(candidate.customer_id || 0) === Number(guestCustomer.id)) {
                        const paidResult = await client.query(`
                            SELECT COALESCE(SUM(amount),0) AS amount_collected
                            FROM payments
                            WHERE order_id=$1 AND business_id=$2 AND payment_status='Success'
                        `, [candidate.id, businessId]);
                        if (Number(paidResult.rows[0]?.amount_collected || 0) < Number(candidate.total || 0) - 0.009) existingOrder = candidate;
                    }
                }
                if (!existingOrder && orderType === "Dine-in") {
                    const activeTableOrder = await client.query(`
                        SELECT o.id,o.order_number,o.order_type,o.table_number,o.total,o.status,o.customer_id,o.public_tracking_token,
                               COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.order_id=o.id AND p.business_id=o.business_id AND p.payment_status='Success'),0) AS amount_paid
                        FROM orders o
                        WHERE o.business_id=$1 AND o.status NOT IN ('Completed','Cancelled')
                          AND LOWER(o.order_type)=LOWER($2)
                          AND o.table_number IS NOT DISTINCT FROM $3
                        ORDER BY (o.public_tracking_token IS NOT NULL) DESC,o.id DESC
                        LIMIT 1
                        FOR UPDATE OF o
                    `, [businessId, orderType, assignedTableNumber]);
                    const activeTableOrderRow = activeTableOrder.rows[0] || null;
                    if (activeTableOrderRow && !activeTableOrderRow.public_tracking_token) {
                        throw Object.assign(new Error("This table already has an open POS order. Please ask the cafe team to add your items to it."), {
                            status: 409, code: "QR_TABLE_ORDER_ALREADY_OPEN"
                        });
                    }
                    if (activeTableOrderRow && Number(activeTableOrderRow.amount_paid || 0) >= Number(activeTableOrderRow.total || 0) - 0.009) {
                        throw Object.assign(new Error("This table's QR order is already paid but still open. Please ask the cafe team to close it before starting another order."), {
                            status: 409, code: "QR_TABLE_ORDER_ALREADY_OPEN"
                        });
                    }
                    existingOrder = activeTableOrderRow;
                }

                let order;
                let isAppendedOrder = false;
                let appendedTicketNumber = null;
                let shouldCreateFollowUpKOT = false;
                if (existingOrder) {
                    const addedSubtotal = Math.round(subtotal * 100) / 100;
                    const addedGst = Math.round(gst * 100) / 100;
                    const addedTotal = Math.round(total * 100) / 100;
                    shouldCreateFollowUpKOT = ["preparing", "ready"].includes(String(existingOrder.status || "").toLowerCase()) && businessSettings.kotEnabled !== false;
                    const updatedResult = await client.query(`
                        UPDATE orders
                        SET subtotal=ROUND(subtotal+$1,2),gst=ROUND(gst+$2,2),total=ROUND(total+$3,2),
                            status=CASE WHEN LOWER(status)='ready' AND $7::boolean THEN 'Preparing' ELSE status END,
                            public_session_key=COALESCE(public_session_key,$8),
                            notes=CASE WHEN $4='' THEN notes ELSE CONCAT_WS(E'\\n',NULLIF(notes,''),$4) END,
                            updated_at=CURRENT_TIMESTAMP
                        WHERE id=$5 AND business_id=$6
                        RETURNING id,order_number,table_number,total,status
                    `, [addedSubtotal, addedGst, addedTotal, note, existingOrder.id, businessId, shouldCreateFollowUpKOT, sessionKey]);
                    order = updatedResult.rows[0];
                    isAppendedOrder = true;
                } else {
                    const orderNumber = await nextOrderDisplayNumber(
                        client, businessId, "slash_order", String(businessSettings.qrOrderPrefix ?? "QR-").slice(0, 24),
                        Number(businessSettings.qrOrderSequenceStart || 1), Number(businessSettings.qrOrderNumberPadding || 4)
                    );
                    const orderResult = await client.query(
                        "INSERT INTO orders(order_number,order_type,table_number,subtotal,gst,total,payment_method,status,notes,pax,public_tracking_token,public_session_key,discount,marketing_deal_id,marketing_deal_name,discount_adjustment_id,discount_adjustment_name,customer_id,sales_channel_key,sales_channel_name,billing_settings_snapshot) VALUES($1,$2,$3,$4,$5,$6,'Unpaid','Pending',$7,1,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb) RETURNING id,order_number,table_number,total,status",
                        [orderNumber, orderType, assignedTableNumber, subtotal, gst, total, note || "QR order", trackingToken, sessionKey, 0, null, null, null, null, guestCustomer.id, priceChannel, qrChannel?.label || "Slash", JSON.stringify(billingSettingsSnapshot)]
                    );
                    order = orderResult.rows[0];
                }
                const itemValues = [];
                const itemRows = orderLines.map((line, index) => {
                    const offset = index * 11;
                    itemValues.push(order.id,line.menuId,line.variantId,line.itemName,line.price,line.quantity,line.lineTotal,line.unit,line.taxRate,line.taxMode,JSON.stringify(line.options || []));
                    return "($" + (offset+1) + ",$" + (offset+2) + ",$" + (offset+3) + ",$" + (offset+4) + ",$" + (offset+5) + ",$" + (offset+6) + ",$" + (offset+7) + ",$" + (offset+8) + ",$" + (offset+9) + ",$" + (offset+10) + ",$" + (offset+11) + "::jsonb)";
                });
                await client.query(
                    "INSERT INTO order_items(order_id,menu_id,variant_id,item_name,price,quantity,line_total,unit,tax_rate,tax_mode,options) VALUES " + itemRows.join(","),
                    itemValues
                );
                if (!isAppendedOrder) {
                    await client.query(`
                        INSERT INTO order_activity(order_id,event_type,description,actor,business_id)
                        VALUES($1,'QR order received','QR guest submitted an order.',$3,$2)
                    `, [order.id, businessId, `QR guest: ${guestCustomerDetails.name} · ••${guestCustomerDetails.phone.replace(/\D/g, "").slice(-4)}`]);
                }
                if (isAppendedOrder) {
                    const invoiceAmounts = await client.query("SELECT subtotal,gst,total FROM orders WHERE id=$1 AND business_id=$2", [order.id, businessId]);
                    const amounts = invoiceAmounts.rows[0];
                    await client.query("UPDATE invoices SET subtotal=$1,gst=$2,total=$3 WHERE order_id=$4", [amounts.subtotal, amounts.gst, amounts.total, order.id]);
                    if (shouldCreateFollowUpKOT) {
                        const ticket = await createKOTForOrder(client, businessId, order.id);
                        appendedTicketNumber = ticket.ticketNumber || null;
                    }
                    await client.query(`
                        INSERT INTO order_activity(order_id,event_type,description,actor,business_id)
                        SELECT id,'QR items added',$2,$4,$3
                        FROM orders WHERE id=$1 AND business_id=$3
                    `, [order.id, `${orderLines.reduce((sum, line) => sum + line.quantity, 0)} more item(s) added from the active QR session.`, businessId, `QR guest: ${guestCustomerDetails.name} · ••${guestCustomerDetails.phone.replace(/\D/g, "").slice(-4)}`]);
                }
                if (sessionKey) {
                    await client.query(`
                        INSERT INTO qr_menu_events(business_id,session_key,event_type,item_count,order_id)
                        VALUES($1,$2,'order_placed',$3,$4)
                    `, [businessId, sessionKey, orderLines.reduce((sum, line) => sum + line.quantity, 0), order.id]);
                }
                if (orderType === "Dine-in") {
                    await client.query("UPDATE restaurant_tables SET status='Occupied' WHERE business_id=$1 AND table_number::text=$2", [businessId, tableNumber]);
                }
                await client.query("COMMIT");
                return { success: true, appended: isAppendedOrder, ticketNumber: appendedTicketNumber, orderId: order.id, orderNumber: order.order_number, tableNumber: order.table_number, sourceTableNumber: tableNumber, orderType, total: Number(order.total), status: order.status, trackingToken: isAppendedOrder ? (existingOrder?.public_tracking_token || currentTrackingToken || trackingToken) : trackingToken };
            } catch (error) {
                await client.query("ROLLBACK");
                throw error;
            } finally {
                client.release();
            }
        });
        res.status(201).json(result);
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.orders ? { orders: error.orders } : {}) });
        console.error("Place QR table order error:", error);
        res.status(500).json({ error: "Could not place the QR order" });
    }
});

app.post("/public-menu/:token/orders/statuses", async (req,res)=>{
    const token=String(req.params.token||"");
    const submitted=req.body?.orders;
    if(!/^[a-f0-9]{48}$/i.test(token)||!Array.isArray(submitted)||submitted.length>30)return res.status(400).json({error:"Invalid order status request"});
    const orders=[];
    for(const item of submitted){
        const orderId=Number(item?.orderId),trackingToken=String(item?.trackingToken||"");
        if(!Number.isSafeInteger(orderId)||orderId<=0||!/^[a-f0-9]{48}$/i.test(trackingToken))return res.status(400).json({error:"Invalid order status request"});
        orders.push({orderId,trackingToken});
    }
    try{
        const access=await runSystemContext(()=>pool.query("SELECT business_id FROM public_menu_settings WHERE token=$1 LIMIT 1",[token]));
        const publication=access.rows[0];
        if(!publication||!(await businessHasLicenseAddon(publication.business_id,"Table QR")))return res.status(404).json({error:"Menu not found"});
        const businessId=Number(publication.business_id);
        networkMonitoring?.attachIdentity(req, { businessId });
        const result=await tenantContext.run({businessId},()=>pool.query(`
            WITH requested AS (
                SELECT * FROM jsonb_to_recordset($2::jsonb) AS x("orderId" bigint,"trackingToken" text)
            )
            SELECT o.id,o.order_number,o.order_type,o.table_number,o.status,o.total,o.created_at
            FROM requested r
            JOIN orders o ON o.id=r."orderId" AND o.business_id=$1 AND o.public_tracking_token=r."trackingToken"
            ORDER BY o.created_at DESC,o.id DESC
        `,[businessId,JSON.stringify(orders)]));
        res.set("Cache-Control","no-store").json({orders:result.rows});
    }catch(error){
        console.error("Public QR order statuses error:",error);
        res.status(500).json({error:"Could not refresh order statuses"});
    }
});

app.get("/public-menu/:token/orders/:orderId", async (req, res) => {
    const token = String(req.params.token || "");
    const orderId = Number(req.params.orderId);
    const trackingToken = String(req.query?.tracking || "");
    if (!/^[a-f0-9]{48}$/i.test(token) || !Number.isInteger(orderId) || orderId <= 0 || !/^[a-f0-9]{48}$/i.test(trackingToken)) {
        return res.status(404).json({ error: "Order not found" });
    }
    try {
        const access = await runSystemContext(() => pool.query("SELECT business_id, enabled FROM public_menu_settings WHERE token=$1 LIMIT 1", [token]));
        const publication = access.rows[0];
        if (!publication || !(await businessHasLicenseAddon(publication.business_id, "Table QR"))) return res.status(404).json({ error: "Order not found" });
        const businessId = Number(publication.business_id);
        networkMonitoring?.attachIdentity(req, { businessId });
        const data = await tenantContext.run({ businessId }, async () => {
            const orderResult = await pool.query(`SELECT o.id, o.order_number, o.order_type, o.table_number, o.status, o.subtotal, o.gst, o.total, o.created_at,
                    COALESCE(paid.amount_collected,0) AS amount_collected,
                    GREATEST(o.total-COALESCE(paid.amount_collected,0),0) AS amount_due,
                    COALESCE(paid.amount_collected,0) >= o.total AS is_paid
                FROM orders o
                LEFT JOIN LATERAL (
                    SELECT SUM(amount) AS amount_collected
                    FROM payments
                    WHERE business_id=o.business_id AND order_id=o.id AND payment_status='Success'
                ) paid ON TRUE
                WHERE o.business_id=$1 AND o.id=$2 AND o.public_tracking_token=$3 LIMIT 1`,
                [businessId, orderId, trackingToken]);
            const order = orderResult.rows[0];
            if (!order) return null;
            const lines = await pool.query("SELECT item_name, quantity, price, line_total, options FROM order_items WHERE business_id=$1 AND order_id=$2 ORDER BY id", [businessId, orderId]);
            return { ...order, items: lines.rows };
        });
        if (!data) return res.status(404).json({ error: "Order not found" });
        res.set("Cache-Control", "no-store").json({ order: { ...data, subtotal: Number(data.subtotal || 0), gst: Number(data.gst || 0), total: Number(data.total || 0), amount_collected: Number(data.amount_collected || 0), amount_due: Number(data.amount_due || 0), is_paid: data.is_paid === true, items: data.items.map(item => ({ ...item, quantity: Number(item.quantity || 0), price: Number(item.price || 0), line_total: Number(item.line_total || 0) })) } });
    } catch (error) {
        console.error("Public QR order status error:", error);
        res.status(500).json({ error: "Could not load this order" });
    }
});
app.use("/api",(req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
app.use("/api", requireAuth);

app.post("/api/notifications/stream-ticket", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const businessId = Number(req.user?.business_id);
    const userId = Number(req.user?.id);
    const permissions = req.user?.permissions && typeof req.user.permissions === "object" ? req.user.permissions : {};
    const notificationTypes = [];
    if (permissions["orders.view"] === true || permissions["kitchen.view"] === true) notificationTypes.push("orders");
    if (permissions["kitchen.view"] === true) notificationTypes.push("kitchen");
    if (["qr_service_requests.view", "orders.view", "tables.view", "kitchen.view", "new_order.view", "dashboard.view"].some(key => permissions[key] === true)) notificationTypes.push("service");
    if (permissions["kitchen.print"] === true) notificationTypes.push("print");
    if (permissions["reservations.view"] === true) notificationTypes.push("reservations");
    if (!notificationTypes.length) return res.status(403).json({ error: "No live notification permissions are enabled for this account." });
    if (!d1StagingBusinessIdAllowed(businessId)) return res.status(404).json({ error: "Live notifications are not enabled for this business." });
    if (!getD1StagingWorkerBaseUrl() || String(process.env.D1_STAGING_BRIDGE_SECRET || "").length < 32) {
        return res.status(503).json({ error: "Live notifications are not configured on this server." });
    }
    const host = String(req.get("host") || "").toLowerCase();
    let origin;
    try {
        const parsedOrigin = new URL(String(req.get("origin") || ""));
        if (!host || parsedOrigin.host.toLowerCase() !== host) return res.status(403).json({ error: "A same-origin notification connection is required." });
        origin = parsedOrigin.origin;
    } catch (_) {
        return res.status(403).json({ error: "A same-origin notification connection is required." });
    }
    try {
        const workerUrl = new URL(getD1StagingWorkerBaseUrl());
        workerUrl.protocol = workerUrl.protocol === "http:" ? "ws:" : "wss:";
        workerUrl.pathname = "/v1/pos/realtime";
        workerUrl.search = "";
        workerUrl.hash = "";
        const ticket = createD1StagingBridgeToken(userId, businessId, "notifications.connect", req.device?.device_id, {
            notificationTypes,
            notificationOrigin: origin,
        });
        return res.json({ url: workerUrl.toString(), ticket, expiresIn: 90 });
    } catch (error) {
        console.warn("Notification ticket creation failed:", error?.name || "Error");
        return res.status(503).json({ error: "Could not open live notifications." });
    }
});

const D1_STAGING_MAX_PAGE_SIZE = 99;
function getD1StagingWorkerBaseUrl() {
    try {
        const workerUrl = new URL(String(process.env.D1_STAGING_WORKER_URL || "").trim());
        const isLocalWorker = process.env.CAFE_POS_LOCAL_MODE === "true"
            && process.env.NODE_ENV === "development"
            && workerUrl.protocol === "http:"
            && ["127.0.0.1", "localhost"].includes(workerUrl.hostname)
            && workerUrl.port === "8787";
        const isHostedWorker = workerUrl.protocol === "https:" && workerUrl.hostname.endsWith(".workers.dev");
        if ((!isLocalWorker && !isHostedWorker) || workerUrl.pathname !== "/" || workerUrl.search || workerUrl.hash) return null;
        return workerUrl.origin;
    } catch (_) {
        return null;
    }
}

function parseD1StagingPage(req, res) {
    const rawLimit = req.query?.limit ?? D1_STAGING_MAX_PAGE_SIZE;
    const rawOffset = req.query?.offset ?? 0;
    const requestedLimit = Number(rawLimit);
    const offset = Number(rawOffset);
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
        res.status(400).json({ error: "limit must be a positive integer" });
        return null;
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
        res.status(400).json({ error: "offset must be a non-negative integer no greater than 1000000" });
        return null;
    }
    return { limit: Math.min(requestedLimit, D1_STAGING_MAX_PAGE_SIZE), offset };
}

async function proxyD1StagingRead(req, res, endpoint, scope, includePage = false) {
    const workerBaseUrl = getD1StagingWorkerBaseUrl();
    const bridgeSecret = String(process.env.D1_STAGING_BRIDGE_SECRET || "");
    if (!workerBaseUrl || bridgeSecret.length < 32) {
        return res.status(503).json({ error: "D1 staging bridge is not configured on this server" });
    }

    const businessId = Number(req.user?.business_id);
    const userId = Number(req.user?.id);
    if (!Number.isSafeInteger(businessId) || businessId <= 0 || !Number.isSafeInteger(userId) || userId <= 0) {
        return res.status(403).json({ error: "A valid signed-in business user is required" });
    }

    const query = new URLSearchParams({ business_id: String(businessId) });
    if (includePage) {
        const page = parseD1StagingPage(req, res);
        if (!page) return;
        query.set("limit", String(page.limit));
        query.set("offset", String(page.offset));
    }

    try {
        const bridgeToken = createD1StagingBridgeToken(userId, businessId, scope);
        const workerResponse = await fetch(`${workerBaseUrl}/v1/${endpoint}?${query.toString()}`, {
            method: "GET",
            headers: { "X-D1-Bridge-Token": bridgeToken, Accept: "application/json" },
            signal: AbortSignal.timeout(10000)
        });
        const responseText = await workerResponse.text();
        let responseBody;
        try { responseBody = JSON.parse(responseText); }
        catch (_) { return res.status(502).json({ error: "D1 staging service returned an invalid response" }); }
        if (!workerResponse.ok) {
            const status = [400, 401, 403, 404, 405, 503].includes(workerResponse.status) ? workerResponse.status : 502;
            return res.status(status).json({ error: String(responseBody?.error || "D1 staging request failed") });
        }
        return res.status(200).json(responseBody);
    } catch (error) {
        console.warn("D1 staging proxy unavailable:", error?.name || "Error");
        return res.status(502).json({ error: "D1 staging service is unavailable" });
    }
}

async function proxyD1StagingWrite(req, res, endpoint, scope) {
    const workerBaseUrl = getD1StagingWorkerBaseUrl();
    const bridgeSecret = String(process.env.D1_STAGING_BRIDGE_SECRET || "");
    if (!workerBaseUrl || bridgeSecret.length < 32) {
        return res.status(503).json({ error: "D1 staging bridge is not configured on this server" });
    }

    const businessId = Number(req.user?.business_id);
    const userId = Number(req.user?.id);
    if (!Number.isSafeInteger(businessId) || businessId <= 0 || !Number.isSafeInteger(userId) || userId <= 0) {
        return res.status(403).json({ error: "A valid signed-in business user is required" });
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (Buffer.byteLength(JSON.stringify(body), "utf8") > 65536) {
        return res.status(413).json({ error: "Order request is too large" });
    }

    try {
        const bridgeToken = createD1StagingBridgeToken(userId, businessId, scope);
        const query = new URLSearchParams({ business_id: String(businessId) });
        const workerResponse = await fetch(`${workerBaseUrl}/v1/${endpoint}?${query.toString()}`, {
            method: "POST",
            headers: { "X-D1-Bridge-Token": bridgeToken, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000)
        });
        const responseText = await workerResponse.text();
        let responseBody;
        try { responseBody = JSON.parse(responseText); }
        catch (_) { return res.status(502).json({ error: "D1 staging service returned an invalid response" }); }
        if (!workerResponse.ok) {
            const status = [400, 401, 403, 404, 405, 409, 413, 503].includes(workerResponse.status) ? workerResponse.status : 502;
            return res.status(status).json({ error: String(responseBody?.error || "D1 staging request failed") });
        }
        return res.status(workerResponse.status).json(responseBody);
    } catch (error) {
        console.warn("D1 staging write proxy unavailable:", error?.name || "Error");
        return res.status(502).json({ error: "D1 staging service is unavailable" });
    }
}

function d1StagingPosEnabledForRequest(req) {
    if (String(process.env.D1_STAGING_POS_ENABLED || "").trim().toLowerCase() !== "true") return false;
    const businessId = Number(req.user?.business_id);
    return Number.isSafeInteger(businessId) && d1StagingBusinessIdAllowed(businessId);
}

function d1StagingPublicEnabled() {
    return String(process.env.D1_STAGING_POS_ENABLED || "").trim().toLowerCase() === "true";
}

function d1StagingBusinessIdAllowed(businessId) {
    const id = Number(businessId);
    if (!d1StagingPublicEnabled() || !Number.isSafeInteger(id) || id <= 0) return false;
    if (localProductionD1Mode) return true;
    const allowed = new Set(String(process.env.D1_STAGING_POS_BUSINESS_IDS || "")
        .split(",").map(value => Number(String(value).trim())).filter(value => Number.isSafeInteger(value) && value > 0));
    return allowed.has(id) || d1OnboardedBusinessIds.has(id);
}

function d1StagingAuthBusinessIds() {
    if (!d1StagingPublicEnabled()) return [];
    const configured = String(process.env.D1_STAGING_POS_BUSINESS_IDS || "")
        .split(",").map(value => Number(String(value).trim())).filter(value => Number.isSafeInteger(value) && value > 0);
    return [...new Set([...configured, ...d1ActiveBusinessIdsCache, ...d1OnboardedBusinessIds])];
}

async function refreshD1StagingAuthBusinessIds() {
    const result = await fetchD1StagingPublicAuth("businesses", "auth.public.business.read");
    if (result.status < 200 || result.status >= 300 || !Array.isArray(result.body?.businessIds)) {
        throw new Error(`Could not load active businesses from Production D1 (HTTP ${result.status}).`);
    }
    d1ActiveBusinessIdsCache = [...new Set(result.body.businessIds
        .map(value => Number(value)).filter(value => Number.isSafeInteger(value) && value > 0))];
    return d1ActiveBusinessIdsCache.length;
}

async function fetchD1StagingAuth(businessId, endpoint, scope, { method = "GET", body = null, query = {} } = {}) {
    const workerBaseUrl = getD1StagingWorkerBaseUrl();
    const id = Number(businessId);
    if (!workerBaseUrl || String(process.env.D1_STAGING_BRIDGE_SECRET || "").length < 32) {
        return { status: 503, body: { error: "D1 staging authentication is not configured." } };
    }
    if (!d1StagingBusinessIdAllowed(id) || !D1_STAGING_AUTH_SCOPES.has(String(scope))) {
        return { status: 403, body: { error: "D1 staging authentication is not enabled for this business." } };
    }
    const endpointName = String(endpoint);
    const fixedEndpoints = new Set(["device", "users", "login-user", "login-failure", "login-failures", "session", "register-device", "support/business-summary", "support/business", "support/branding", "support/users", "support/slash-ops/reset-password", "support/devices", "support/licenses", "support/registration-keys", "system-support/login-user", "system-support/login-lockout", "system-support/login-failure", "system-support/login-failures", "system-support/session"]);
    const dynamicSupportEndpoint = /^support\/(?:licenses\/\d+|devices\/\d+(?:\/revoke)?|registration-keys\/\d+\/revoke|users\/\d+(?:\/block)?)$/.test(endpointName);
    if (!fixedEndpoints.has(endpointName) && !dynamicSupportEndpoint) return { status: 404, body: { error: "D1 authentication endpoint not found." } };

    const allowedQueryKeys = endpoint === "device" || endpoint === "users" ? new Set(["device_id"])
        : endpoint === "session" ? new Set(["token_hash"])
            : endpoint === "login-failures" ? new Set(["identity_key"])
                : endpointName === "system-support/session" ? new Set(["token_hash"])
                    : ["system-support/login-lockout", "system-support/login-failures"].includes(endpointName) ? new Set(["identity_key"]) : new Set();
    const params = new URLSearchParams({ business_id: String(id) });
    for (const [key, value] of Object.entries(query || {})) {
        if (!allowedQueryKeys.has(key) || value === undefined || value === null || typeof value === "object") continue;
        params.set(key, String(value));
    }

    const supportLicensePayload = endpointName === "support/licenses" && method === "POST"
        || /^support\/licenses\/\d+$/.test(endpointName) && method === "PATCH";
    const payloadKeys = endpointName === "register-device" && method === "POST" ? new Set(["keyHash", "deviceId", "deviceName", "deviceType", "ip", "userAgent"])
        : endpointName === "system-support/login-user" && method === "POST" ? new Set(["username"])
        : endpointName === "system-support/login-failure" && method === "POST" ? new Set(["identityKey"])
        : endpointName === "system-support/session" && method === "POST" ? new Set(["supportUserId", "tokenHash", "expiresAt"])
        : endpointName === "login-user" ? new Set(["username", "deviceId"])
        : endpointName === "login-failure" ? new Set(["userId"])
        : endpointName === "support/registration-keys" && method === "POST" ? new Set(["keyHash", "keyHint", "deviceName", "expiresAt", "createdByUserId"])
        : endpointName === "support/business" && method === "PATCH" ? new Set(["businessName"])
        : endpointName === "support/branding" && method === "PATCH" ? new Set(["showPoweredByCafePilot"])
        : endpointName === "support/users" && method === "POST" ? new Set(["displayName", "username", "passwordHash", "profileId", "active", "permissionsOverride"])
        : /^support\/users\/\d+$/.test(endpointName) && method === "PATCH" ? new Set(["displayName", "username", "passwordHash", "profileId", "active", "permissionsOverride"])
        : /^support\/users\/\d+\/block$/.test(endpointName) && method === "PATCH" ? new Set(["blocked", "supportUserId"])
        : endpointName === "support/slash-ops/reset-password" && method === "POST" ? new Set(["passwordHash"])
        : supportLicensePayload ? new Set(["licenseType", "addOn", "durationMonths", "status", "startsAt", "expiresAt", "maxDevices", "notes", "createdBySupportUserId"])
            : endpointName === "session" && method === "POST" ? new Set(["userId", "tokenHash", "deviceId", "expiresAt"]) : new Set();
    const headers = { Accept: "application/json", "X-D1-Bridge-Token": createD1StagingAuthServiceToken(id, scope) };
    const options = { method, headers, signal: AbortSignal.timeout(12000) };
    if (method === "POST" || method === "PATCH") {
        const safeBody = {};
        for (const key of payloadKeys) if (body && Object.hasOwn(body, key)) safeBody[key] = body[key];
        const text = JSON.stringify(safeBody);
        if (Buffer.byteLength(text, "utf8") > 16384) return { status: 413, body: { error: "D1 authentication request is too large." } };
        headers["Content-Type"] = "application/json";
        options.body = text;
    }
    try {
        const response = await fetch(`${workerBaseUrl}/v1/auth/${endpoint}?${params.toString()}`, options);
        const text = await response.text();
        let responseBody;
        try { responseBody = JSON.parse(text || "{}"); }
        catch (_) { return { status: 502, body: { error: "D1 authentication returned an invalid response." } }; }
        return { status: response.status, body: responseBody };
    } catch (error) {
        console.warn("D1 staging authentication request unavailable:", error?.name || "Error");
        return { status: 502, body: { error: "D1 staging authentication is unavailable." } };
    }
}

async function fetchD1StagingPublicAuth(endpoint, scope, { method = "GET", body = null, query = {} } = {}) {
    const workerBaseUrl = getD1StagingWorkerBaseUrl();
    if (!d1StagingPublicEnabled() || !workerBaseUrl || String(process.env.D1_STAGING_BRIDGE_SECRET || "").length < 32) {
        return { status: 503, body: { error: "D1 public onboarding is not configured." } };
    }
    const endpointName = String(endpoint || "");
    const allowedRoutes = new Map([
        ["register-business", ["POST", "auth.public.registration", new Set(["business", "businessCode", "username", "ownerPasswordHash", "slashOpsPasswordHash", "profiles", "keyHash", "keyHint", "keyExpiresAt", "deviceName", "maxDevices"]) ]],
        ["device", ["GET", "auth.public.device.read", new Set()]],
        ["register-device", ["POST", "auth.public.device.register", new Set(["keyHash", "deviceId", "deviceName", "deviceType", "ip", "userAgent"]) ]],
        ["session", [method === "GET" ? "GET" : "DELETE", method === "GET" ? "auth.public.session.read" : "auth.public.session.write", new Set()]],
        ["business-enabled", ["GET", "auth.public.business.read", new Set()]],
        ["businesses", ["GET", "auth.public.business.read", new Set()]],
    ]);
    const route = allowedRoutes.get(endpointName);
    if (!route || method !== route[0] || !D1_STAGING_AUTH_SCOPES.has(String(scope)) || scope !== route[1]) {
        return { status: 404, body: { error: "D1 public authentication endpoint not found." } };
    }
    const params = new URLSearchParams();
    const allowedQuery = endpointName === "device" ? new Set(["device_id"])
        : endpointName === "session" ? new Set(["token_hash"])
            : endpointName === "business-enabled" ? new Set(["target_business_id"]) : new Set();
    for (const [key, value] of Object.entries(query || {})) {
        if (allowedQuery.has(key) && value !== undefined && value !== null && typeof value !== "object") params.set(key, String(value));
    }
    const headers = { Accept: "application/json", "X-D1-Bridge-Token": createD1StagingPublicAuthServiceToken(scope) };
    const options = { method, headers, signal: AbortSignal.timeout(15000) };
    if (method === "POST") {
        const safeBody = {};
        for (const key of route[2]) if (body && Object.hasOwn(body, key)) safeBody[key] = body[key];
        const text = JSON.stringify(safeBody);
        if (Buffer.byteLength(text, "utf8") > 65536) return { status: 413, body: { error: "D1 onboarding request is too large." } };
        headers["Content-Type"] = "application/json";
        options.body = text;
    }
    try {
        const response = await fetch(`${workerBaseUrl}/v1/auth/public/${endpointName}${params.size ? `?${params}` : ""}`, options);
        const text = await response.text();
        let responseBody;
        try { responseBody = JSON.parse(text || "{}"); }
        catch { return { status: 502, body: { error: "D1 onboarding returned an invalid response." } }; }
        return { status: response.status, body: responseBody };
    } catch (error) {
        console.warn("D1 public onboarding request unavailable:", error?.name || "Error");
        return { status: 502, body: { error: "D1 onboarding is unavailable." } };
    }
}

async function findD1StagingDevice(deviceId) {
    const normalizedDeviceId = String(deviceId || "").trim().slice(0, 128);
    if (!normalizedDeviceId) return { status: 404, body: null };
    const result = await fetchD1StagingPublicAuth("device", "auth.public.device.read", { query: { device_id: normalizedDeviceId } });
    if (result.status >= 200 && result.status < 300) {
        const businessId = Number(result.body?.businessId || result.body?.device?.business_id || 0);
        if (!businessId || result.body?.device?.device_id !== normalizedDeviceId || Number(result.body?.device?.business_id) !== businessId) {
            return { status: 502, body: { error: "D1 returned mismatched device details." } };
        }
        d1OnboardedBusinessIds.add(businessId);
        return { ...result, businessId };
    }
    return result.status === 404 ? { status: 404, body: null } : result;
}

async function findD1StagingSession(token) {
    const tokenHash = hashSessionToken(token);
    const result = await fetchD1StagingPublicAuth("session", "auth.public.session.read", { query: { token_hash: tokenHash } });
    if (result.status >= 200 && result.status < 300) {
        const businessId = Number(result.body?.business_id || 0);
        if (!businessId || String(result.body?.token_hash || "") !== tokenHash) return { status: 502, body: { error: "D1 returned mismatched session details." } };
        d1OnboardedBusinessIds.add(businessId);
        return { ...result, businessId };
    }
    return result.status === 404 ? { status: 404, body: null } : result;
}

async function deleteD1StagingSession(token) {
    const tokenHash = hashSessionToken(token);
    const result = await fetchD1StagingPublicAuth("session", "auth.public.session.write", { method: "DELETE", query: { token_hash: tokenHash } });
    if (result.status < 200 || result.status >= 300) return result;
    return result.body?.success === true ? result : { status: 502, body: { error: "D1 returned an invalid session revocation response." } };
}

async function d1StagingPublicBusinessId(token) {
    try {
        const result = await runSystemContext(() => pool.query(
            "SELECT business_id FROM public_menu_settings WHERE token=$1 LIMIT 1", [String(token || "")]
        ));
        return Number(result.rows?.[0]?.business_id || 0) || null;
    } catch (_) {
        return null;
    }
}

async function fetchD1StagingPublicMenu(path, method = "GET", body = null) {
    const workerBaseUrl = getD1StagingWorkerBaseUrl();
    if (!workerBaseUrl) return { status: 503, body: { error: "D1 staging service is not configured." }, tokenKnown: false };
    try {
        const headers = { Accept: "application/json" };
        const options = { method, headers, signal: AbortSignal.timeout(15000) };
        if (method !== "GET" && method !== "HEAD") {
            headers["Content-Type"] = "application/json";
            options.body = JSON.stringify(body && typeof body === "object" ? body : {});
        }
        const response = await fetch(workerBaseUrl + path, options);
        const text = await response.text();
        let responseBody = null;
        if (text) {
            try { responseBody = JSON.parse(text); }
            catch (_) { return { status: 502, body: { error: "D1 staging service returned an invalid response." }, tokenKnown: response.headers.get("X-D1-Staging-Token") === "known" }; }
        }
        return { status: response.status, body: responseBody, tokenKnown: response.headers.get("X-D1-Staging-Token") === "known" };
    } catch (error) {
        console.warn("D1 staging public menu request unavailable:", error?.name || "Error");
        return { status: 502, body: { error: "D1 staging service is unavailable." }, tokenKnown: false };
    }
}

async function sendD1StagingPublicResponse(req, res, routePath, method, body, token) {
    if (!d1StagingPublicEnabled()) return false;
    const result = await fetchD1StagingPublicMenu(routePath, method, body);
    if (routePath.endsWith("/push-config") && result.status >= 200 && result.status < 300 && result.body) {
        const marketingEnabled = Boolean(result.body.marketingEnabled);
        const configured = marketingEnabled && Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT);
        result.body = { ...result.body, marketingEnabled, configured, publicKey: configured ? process.env.VAPID_PUBLIC_KEY : null };
    }
    if (result.tokenKnown) {
        res.set("X-Data-Backend", "cloudflare-d1-staging");
        if (result.status === 204) res.status(204).end();
        else if (routePath.endsWith("/manifest") && result.status >= 200 && result.status < 300) res.status(result.status).type("application/manifest+json").send(JSON.stringify(result.body || {}));
        else res.status(result.status).json(result.body || {});
        return true;
    }
    const businessId = await d1StagingPublicBusinessId(token);
    if (!d1StagingBusinessIdAllowed(businessId)) return false;
    res.set("X-Data-Backend", result.status >= 500 ? "d1-staging-unavailable" : "d1-staging-not-ported");
    if (result.status >= 500) res.status(502).json({ error: "The QR menu is assigned to D1 staging, but its public service is unavailable." });
    else res.status(501).json({ error: "This QR menu feature is not connected to the D1 staging pilot yet." });
    return true;
}

function d1StagingPosRoute(req) {
    const method = String(req.method || "GET").toUpperCase();
    const path = String(req.path || "/").replace(/\/+$/, "") || "/";
    if (path === "/dashboard/stats" && method === "GET") return { endpoint: "pos/dashboard/stats", scope: "reports.view" };
    if (path === "/notifications/catchup" && method === "GET") {
        const permissions = req.user?.permissions && typeof req.user.permissions === "object" ? req.user.permissions : {};
        const notificationTypes = [];
        if (permissions["orders.view"] === true || permissions["kitchen.view"] === true) notificationTypes.push("orders");
        if (permissions["kitchen.view"] === true) notificationTypes.push("kitchen");
        if (["qr_service_requests.view", "orders.view", "tables.view", "kitchen.view", "new_order.view", "dashboard.view"].some(key => permissions[key] === true)) notificationTypes.push("service");
        if (permissions["reservations.view"] === true) notificationTypes.push("reservations");
        return notificationTypes.length
            ? { endpoint: "pos/notifications/catchup", scope: "notifications.catchup", capabilities: { notificationTypes } }
            : { error: "No live notification permissions are enabled for this account.", status: 403 };
    }
    if (path === "/devices" && method === "GET") return { endpoint: "pos/devices", scope: "devices.view" };
    if (path === "/license/status" && method === "GET") return { endpoint: "pos/license/status", scope: "settings.view" };
    if (path === "/devices/registration-keys" && method === "POST") return { kind: "device-key-create", scope: "devices.edit" };
    const deviceRevokePath = path.match(/^\/devices\/(\d+)\/revoke$/);
    if (deviceRevokePath && method === "POST") return { endpoint: "pos/devices/" + deviceRevokePath[1] + "/revoke", scope: "devices.edit" };
    if (path === "/printers" && method === "GET") {
        const scope = req.query?.source === "order" ? "orders.print_open" : "printer.view";
        return { endpoint: "pos/printers", scope };
    }
    if (path === "/printers" && method === "POST") return { endpoint: "pos/printers", scope: "printer.create" };
    const printerIoPath = path.match(/^\/printers\/(\d+)\/(test|print)$/);
    if (printerIoPath && method === "POST") {
        const scope = req.query?.source === "kot" ? "kitchen.print"
            : req.query?.source === "order" ? "orders.print_open" : "printer.print";
        return { kind: "printer-io", scope };
    }
    const printerPath = path.match(/^\/printers\/(\d+)$/);
    if (printerPath && method === "PUT") return { endpoint: "pos/printers/" + printerPath[1], scope: "printer.edit" };
    if (printerPath && method === "DELETE") return { endpoint: "pos/printers/" + printerPath[1], scope: "printer.delete" };
    if (path === "/payments" && method === "GET") return { endpoint: "pos/payments", scope: "payments.view", allPages: true };
    if (path === "/payments" && method === "POST") return { kind: "disabled-direct-payment" };
    if (path === "/tables" && method === "GET") return { endpoint: "pos/tables", scope: "tables.view" };
    if (path === "/tables" && method === "POST") return { endpoint: "pos/tables", scope: "tables.create" };
    if (path === "/reservations" && method === "GET") return { endpoint: "pos/reservations", scope: "reservations.view" };
    if (path === "/reservations" && method === "POST") return { endpoint: "pos/reservations", scope: "reservations.create" };
    const reservationStatusPath = path.match(/^\/reservations\/(\d+)\/status$/);
    if (reservationStatusPath && method === "PUT") return { endpoint: "pos/reservations/" + reservationStatusPath[1] + "/status", scope: "reservations.edit" };
    const tableStatusPath = path.match(/^\/tables\/(\d+)\/status$/);
    if (tableStatusPath && method === "PUT") return { endpoint: "pos/tables/" + tableStatusPath[1] + "/status", scope: "tables.edit" };
    const tablePath = path.match(/^\/tables\/(\d+)$/);
    if (tablePath && method === "PUT") return { endpoint: "pos/tables/" + tablePath[1], scope: "tables.edit" };
    if (tablePath && method === "DELETE") return { endpoint: "pos/tables/" + tablePath[1], scope: "tables.delete" };
    if (method === "GET" && path === "/business") return { endpoint: "business", scope: "settings.view" };
    if (method === "PUT" && path === "/business/profile/logo") return { endpoint: "pos/business/logo", scope: "settings.edit" };
    if (method === "GET" && path === "/billing-adjustments") return { endpoint: "pos/billing-adjustments", scope: "settings.view" };
    if (method === "POST" && path === "/billing-adjustments") return { endpoint: "pos/billing-adjustments", scope: "settings.edit" };
    const adjustmentPath = path.match(/^\/billing-adjustments\/(\d+)(?:\/(toggle))?$/);
    if (adjustmentPath) {
        const suffix = adjustmentPath[2] ? "/toggle" : "";
        const endpoint = "pos/billing-adjustments/" + adjustmentPath[1] + suffix;
        if (["PUT", "DELETE"].includes(method)) return { endpoint, scope: "settings.edit" };
    }
    if (path === "/marketing/deals" && method === "GET") return { endpoint: "pos/marketing/deals", scope: "marketing.view" };
    if (path === "/marketing/deals" && method === "PUT") return { endpoint: "pos/marketing/deals", scope: "marketing.edit" };
    if (path === "/marketing/push-settings" && method === "GET") return { kind: "marketing-push-settings", endpoint: "pos/marketing/push-settings", scope: "marketing.view" };
    if (path === "/marketing/push-campaigns" && method === "GET") return { endpoint: "pos/marketing/push-campaigns", scope: "marketing.view" };
    if (path === "/marketing/push-campaigns" && method === "POST") return { kind: "marketing-push-send", endpoint: "pos/marketing/push-campaigns", scope: "marketing.create" };
    const pushCampaignPath = path.match(/^\/marketing\/push-campaigns\/(\d+)$/);
    if (pushCampaignPath && method === "DELETE") return { endpoint: "pos/marketing/push-campaigns/" + pushCampaignPath[1], scope: "marketing.delete" };
    if (path === "/menu-option-sets" && method === "GET") return { endpoint: "pos/menu-option-sets", scope: "menu.view" };
    if (path === "/menu-option-sets" && method === "PUT") return { endpoint: "pos/menu-option-sets", scope: "menu.edit" };
    if (path === "/access" && method === "GET") return { kind: "staff-access", endpoint: "pos/access", scope: "access.view" };
    if (path === "/access/users" && method === "GET") return { kind: "staff-access", endpoint: "pos/access/users", scope: "access.view" };
    if (path === "/access/users" && method === "POST") return { kind: "staff-access", endpoint: "pos/access/users", scope: "access.create" };
    if (path === "/access/profiles" && method === "GET") return { kind: "staff-access", endpoint: "pos/access/profiles", scope: "access.view" };
    if (path === "/access/profiles" && method === "POST") return { kind: "staff-access", endpoint: "pos/access/profiles", scope: "access.create" };
    const accessBlockPath = path.match(/^\/access\/users\/(\d+)\/block$/);
    if (accessBlockPath && method === "PATCH") return { kind: "staff-access", endpoint: "pos/access/users/" + accessBlockPath[1] + "/block", scope: "access.edit" };
    const accessUserPath = path.match(/^\/access\/users\/(\d+)$/);
    if (accessUserPath && method === "PUT") return { kind: "staff-access", endpoint: "pos/access/users/" + accessUserPath[1], scope: "access.edit" };
    if (accessUserPath && method === "DELETE") return { kind: "staff-access", endpoint: "pos/access/users/" + accessUserPath[1], scope: "access.delete" };
    const accessProfilePath = path.match(/^\/access\/profiles\/(\d+)$/);
    if (accessProfilePath && method === "PUT") return { kind: "staff-access", endpoint: "pos/access/profiles/" + accessProfilePath[1], scope: "access.edit" };
    if (accessProfilePath && method === "DELETE") return { kind: "staff-access", endpoint: "pos/access/profiles/" + accessProfilePath[1], scope: "access.delete" };
    if (path === "/menu/import" && method === "POST") return { endpoint: "pos/menu/import", scope: "menu.create" };
    if (path === "/menu/public-settings" && method === "GET") return { endpoint: "pos/menu/public-settings", scope: "menu.view" };
    if (path === "/menu/public-settings" && method === "PUT") return { endpoint: "pos/menu/public-settings", scope: "menu.edit" };
    if (path === "/menu/public-settings/category-order" && method === "PUT") return { endpoint: "pos/menu/public-settings/category-order", scope: "menu.edit" };
    if (path === "/menu/public-settings/qr" && method === "POST") return { kind: "qr-generation", endpoint: "pos/menu/public-settings/qr", scope: "menu.view" };
    if (path === "/menu" && method === "POST") return { endpoint: "pos/menu", scope: "menu.create" };
    if (path === "/menu" && method === "GET") return { endpoint: "menu", scope: "menu.view", allPages: true };
    const menuVariantPath = path.match(/^\/menu\/(\d+)\/variants$/);
    if (menuVariantPath && method === "GET") return { endpoint: "pos/menu/" + menuVariantPath[1] + "/variants", scope: "menu.view" };
    const menuQrStockPath = path.match(/^\/menu\/(\d+)\/qr-stock$/);
    if (menuQrStockPath && method === "PATCH") return { endpoint: "pos/menu/" + menuQrStockPath[1] + "/qr-stock", scope: "menu.edit" };
    const menuPricePath = path.match(/^\/menu\/(\d+)\/prices$/);
    if (menuPricePath && method === "PATCH") return { endpoint: "pos/menu/" + menuPricePath[1] + "/prices", scope: "menu.edit" };
    const menuEnablePath = path.match(/^\/menu\/(\d+)\/enable$/);
    if (menuEnablePath && method === "PUT") return { endpoint: "pos/menu/" + menuEnablePath[1] + "/enable", scope: "menu.edit" };
    const menuItemPath = path.match(/^\/menu\/(\d+)$/);
    if (menuItemPath && method === "PUT") return { endpoint: "pos/menu/" + menuItemPath[1], scope: "menu.edit" };
    if (menuItemPath && method === "DELETE") return { endpoint: "pos/menu/" + menuItemPath[1], scope: "menu.delete" };
    if (path === "/kot-groups/printers" && method === "GET") return { endpoint: "pos/kot-groups/printers", scope: "kot_groups.view" };
    if (path === "/kot-groups" && method === "GET") return { endpoint: "pos/kot-groups", scope: "kot_groups.view" };
    if (path === "/kot-groups" && method === "POST") return { endpoint: "pos/kot-groups", scope: "kot_groups.create" };
    const kotGroupPath = path.match(/^\/kot-groups\/(\d+)$/);
    if (kotGroupPath && method === "PUT") return { endpoint: "pos/kot-groups/" + kotGroupPath[1], scope: "kot_groups.edit" };
    if (kotGroupPath && method === "DELETE") return { endpoint: "pos/kot-groups/" + kotGroupPath[1], scope: "kot_groups.delete" };
    if (path === "/kot-device-print-settings" && method === "GET") return { endpoint: "pos/kot-device-print-settings", scope: "kot_groups.view" };
    if (path === "/kot-device-print-settings" && method === "PUT") return { endpoint: "pos/kot-device-print-settings", scope: "kot_groups.edit" };
    if (path === "/kot-printing-mode" && method === "GET") {
        const scope = req.user?.permissions?.["new_order.create"] === true ? "new_order.create"
            : req.user?.permissions?.["kitchen.print"] === true ? "kitchen.print" : "orders.view";
        return { endpoint: "pos/kot-printing-mode", scope };
    }
    if (path === "/kot-print-jobs/claim" && method === "POST") return { endpoint: "pos/kot-print-jobs/claim", scope: "kitchen.print" };
    if (path === "/kot-print-jobs/claim") return { error: "Method not allowed", status: 405 };
    const kotJobPath = path.match(/^\/kot-print-jobs\/(\d+)\/complete$/);
    if (kotJobPath && method === "POST") return { endpoint: "pos/kot-print-jobs/" + kotJobPath[1] + "/complete", scope: "kitchen.print" };
    if (path === "/kot/notifications" && method === "GET") return { endpoint: "pos/kot/notifications", scope: "kitchen.view" };
    if (path === "/kot" && method === "GET") return { endpoint: "pos/kot", scope: "kitchen.view" };
    const kotItemPath = path.match(/^\/kot\/(\d+)$/);
    if (kotItemPath && method === "PUT") return { endpoint: "pos/kot/" + kotItemPath[1], scope: "kitchen.edit" };
    if (path === "/orders/qr-notifications" && method === "GET") return { endpoint: "pos/orders/qr-notifications", scope: req.user?.permissions?.["orders.view"] === true ? "orders.view" : "kitchen.view" };
    if (path === "/qr-service-requests" && method === "GET") return { endpoint: "pos/qr-service-requests", scope: "qr_service_requests.view" };
    const reportPath = path.match(/^\/reports\/(summary|payments|best-items|category|order-type|daily|gst|sale-items-by-transaction|qr-menu-analytics|qr-feedback|order-activity|kitchen-prep-times|sales-audit|order-categories|sales-summary|advanced)$/);
    if (reportPath && method === "GET") return { endpoint: "pos/reports/" + reportPath[1], scope: "reports.view" };
    if (path === "/invoices" && method === "GET") return { endpoint: "pos/invoices", scope: "payments.view", allPages: true };
    if (path === "/invoices" && method === "POST") return { endpoint: "pos/invoices", scope: "payments.create" };
    const invoiceOrderPath = path.match(/^\/invoices\/order\/(\d+)$/);
    if (invoiceOrderPath && method === "GET") return { endpoint: "pos/invoices/order/" + invoiceOrderPath[1], scope: "payments.view" };
    const invoicePath = path.match(/^\/invoices\/(\d+)$/);
    if (invoicePath && method === "GET") return { endpoint: "pos/invoices/" + invoicePath[1], scope: "payments.view" };
    const idPath = path.match(/^\/orders\/(\d+)(?:\/([a-z-]+))?$/);
    if (path === "/settings" && method === "GET") return { endpoint: "pos/settings", scope: "settings.view" };
    if (path === "/settings" && method === "PUT") return { endpoint: "pos/settings", scope: "settings.edit" };
    if (path === "/settings/sales-channels" && method === "PUT") return { endpoint: "pos/settings/sales-channels", scope: "settings.edit" };
    if (path === "/expenses/categories" && method === "GET") return { endpoint: "pos/expenses/categories", scope: "expenses.view" };
    if (path === "/expenses/categories" && method === "POST") return { endpoint: "pos/expenses/categories", scope: "expenses.create" };
    if (path === "/expenses/summary" && method === "GET") return { endpoint: "pos/expenses/summary", scope: "expenses.view" };
    if (path === "/expenses" && method === "GET") return { endpoint: "pos/expenses", scope: "expenses.view" };
    if (path === "/expenses" && method === "POST") return { endpoint: "pos/expenses", scope: "expenses.create" };
    const expensePath = path.match(/^\/expenses\/(\d+)$/);
    if (expensePath && method === "DELETE") return { endpoint: "pos/expenses/" + expensePath[1], scope: "expenses.delete" };
    if (path === "/loyalty/settings" && method === "GET") return { endpoint: "pos/loyalty/settings", scope: "loyalty.view" };
    if (path === "/loyalty/settings" && method === "PUT") return { endpoint: "pos/loyalty/settings", scope: "loyalty.edit" };
    if (path === "/loyalty/adjust" && method === "POST") return { endpoint: "pos/loyalty/adjust", scope: "loyalty.create" };
    const loyaltyCustomerPath = path.match(/^\/loyalty\/customers\/(\d+)$/);
    if (loyaltyCustomerPath && method === "GET") return { endpoint: "pos/loyalty/customers/" + loyaltyCustomerPath[1], scope: "loyalty.view" };
    if (method === "GET" && path === "/menu/categories") return { endpoint: "menu/categories", scope: "menu.view", allPages: true };
    if (method === "POST" && path === "/menu/categories") return { endpoint: "menu/categories", scope: "menu.create" };
    const menuCategoryPath = path.match(/^\/menu\/categories\/(\d+)$/);
    if (menuCategoryPath && method === "PUT") return { endpoint: "menu/categories/" + menuCategoryPath[1], scope: "menu.edit" };
    if (menuCategoryPath && method === "DELETE") return { endpoint: "menu/categories/" + menuCategoryPath[1], scope: "menu.delete" };
    if (method === "GET" && path === "/customers") return { endpoint: "pos/customers", scope: "customers.view", allPages: true };
    if (method === "POST" && path === "/customers") return { endpoint: "pos/customers", scope: "customers.create" };
    if (method === "POST" && path === "/customers/save-for-billing") return { endpoint: "pos/customers/billing", scope: "customers.create" };
    const customerActivityPath = path.match(/^\/customers\/(\d+)\/order-activity$/);
    if (customerActivityPath && method === "GET") return { endpoint: "pos/customers/" + customerActivityPath[1] + "/order-activity", scope: "customers.view" };
    const customerPath = path.match(/^\/customers\/(\d+)$/);
    if (customerPath && method === "PUT") return { endpoint: "pos/customers/" + customerPath[1], scope: "customers.edit" };
    if (customerPath && method === "DELETE") return { endpoint: "pos/customers/" + customerPath[1], scope: "customers.delete" };
    if (method === "GET" && path === "/orders") return { endpoint: "pos/orders", scope: "orders.view", allPages: true };
    if (method === "POST" && path === "/orders") return { kind: "create-order", endpoint: "pos/orders", scope: "new_order.create" };
    const qrStatusPath = path.match(/^\/orders\/(\d+)\/qr-status$/);
    if (qrStatusPath && method === "PUT") return { endpoint: "pos/orders/" + qrStatusPath[1] + "/qr-status", scope: "orders.edit_open" };
    if (!idPath) return null;
    const orderId = Number(idPath[1]);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) return { error: "A valid order ID is required.", status: 400 };
    const resource = String(idPath[2] || "");
    if (method === "GET" && !resource) return { endpoint: "pos/orders/" + orderId, scope: "orders.view" };
    if (method === "GET" && ["items", "payments", "kot"].includes(resource)) return { endpoint: "pos/orders/" + orderId + "/" + resource, scope: "orders.view", allPages: true };
    if (method === "GET" && resource === "activity") return { endpoint: "pos/orders/" + orderId + "/activity", scope: "orders.view" };
    if (method === "GET" && resource === "payment-summary") return { endpoint: "pos/orders/" + orderId + "/payment-summary", scope: "payments.view" };
    if (method === "POST" && resource === "settle") return { endpoint: "pos/orders/" + orderId + "/settle", scope: "payments.create" };
    if (method === "PUT" && resource === "complete") return { endpoint: "pos/orders/" + orderId + "/complete", scope: "orders.edit_open" };
    if (method === "PUT" && resource === "cancel") return { endpoint: "pos/orders/" + orderId + "/cancel", scope: "orders.cancel" };
    if (method === "POST" && resource === "kot") return { endpoint: "pos/orders/" + orderId + "/kot", scope: "kitchen.print" };
    if (method === "POST" && resource === "printed") return { endpoint: "pos/orders/" + orderId + "/printed", scope: "orders.print_open" };
    if (method === "PUT" && !resource) return { kind: "update-order", orderId, scope: "orders.edit_open" };
    return null;
}

async function fetchD1StagingPos(req, endpoint, scope, { method = "GET", body = null, query = {}, capabilities = null } = {}) {
    const workerBaseUrl = getD1StagingWorkerBaseUrl();
    const bridgeSecret = String(process.env.D1_STAGING_BRIDGE_SECRET || "");
    const businessId = Number(req.user?.business_id);
    const userId = Number(req.user?.id);
    if (!workerBaseUrl || bridgeSecret.length < 32) return { status: 503, body: { error: "D1 staging bridge is not configured on this server." } };
    if (!Number.isSafeInteger(businessId) || businessId <= 0 || !Number.isSafeInteger(userId) || userId <= 0) {
        return { status: 403, body: { error: "A valid signed-in business user is required." } };
    }
    const params = new URLSearchParams({ business_id: String(businessId) });
    const sourceQuery = method === "GET" ? { ...(req.query || {}), ...query } : query;
    for (const [key, value] of Object.entries(sourceQuery)) {
        if (key === "business_id" || value === undefined || value === null || typeof value === "object") continue;
        params.set(key, String(value));
    }
    const headers = { Accept: "application/json", "X-D1-Bridge-Token": createD1StagingBridgeToken(userId, businessId, scope, req.device?.device_id, capabilities) };
    const requestOptions = { method, headers, signal: AbortSignal.timeout(15000) };
    if (method !== "GET" && method !== "HEAD") {
        const payload = body && typeof body === "object" ? body : {};
        const text = JSON.stringify(payload);
        const maxBytes = ["pos/menu/import", "pos/menu/public-settings"].includes(endpoint) ? 2_500_000 : 65536;
        if (Buffer.byteLength(text, "utf8") > maxBytes) return { status: 413, body: { error: "D1 staging request is too large." } };
        headers["Content-Type"] = "application/json";
        requestOptions.body = text;
    }
    try {
        const response = await fetch(workerBaseUrl + "/v1/" + endpoint + "?" + params.toString(), requestOptions);
        const text = await response.text();
        let responseBody;
        try { responseBody = JSON.parse(text); }
        catch (_) { return { status: 502, body: { error: "D1 staging service returned an invalid response." } }; }
        return { status: response.status, body: responseBody };
    } catch (error) {
        console.warn("D1 staging POS request unavailable:", error?.name || "Error");
        return { status: 502, body: { error: "D1 staging service is unavailable." } };
    }
}

async function fetchAllD1StagingPosPages(req, route) {
    const rows = [];
    const limit = D1_STAGING_MAX_PAGE_SIZE;
    let offset = 0;
    while (offset <= 1000000 && rows.length < 10000) {
        const result = await fetchD1StagingPos(req, route.endpoint, route.scope, {
            query: { ...(req.query || {}), limit, offset }
        });
        if (result.status < 200 || result.status >= 300) return result;
        const body = result.body;
        const pageItems = Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : [];
        rows.push(...pageItems);
        const hasMore = typeof body?.hasMore === "boolean" ? body.hasMore : pageItems.length >= limit;
        if (!hasMore || !pageItems.length) break;
        offset = Number(body?.nextOffset) > offset ? Number(body.nextOffset) : offset + pageItems.length;
    }
    return { status: 200, body: rows };
}

function d1ItemSignature(items) {
    const normalized = (Array.isArray(items) ? items : []).map(item => ({
        menuId: Number(item?.menuId ?? item?.menu_id ?? item?.id) || null,
        variantId: Number(item?.variantId ?? item?.variant_id) || null,
        quantity: Number(item?.quantity) || 0,
        options: item?.options || []
    }));
    return JSON.stringify(normalized);
}

function d1OrderChargeCapabilities(user) {
    const permissions = user?.permissions && typeof user.permissions === "object" ? user.permissions : {};
    const ownerDefaults = user?.is_owner === true && user?.permissions_override === null;
    return {
        overrideCharge: ownerDefaults || permissions["pos_feature.override_charge"] === true
    };
}

app.use("/api", async (req, res, next) => {
    // Support endpoints authenticate with their own support session, not a POS
    // req.user. Let those routes reach supportAuth in local Production D1 mode.
    if (localProductionD1Mode && String(req.path || "").startsWith("/support/")) return next();
    if (!d1StagingPosEnabledForRequest(req)) {
        // Device registration is intentionally unauthenticated; let its D1-aware
        // handler validate the one-time key against the configured Production Worker.
        if (localProductionD1Mode && req.path === "/public/device/register") return next();
        if (localProductionD1Mode) {
            const status = req.user ? 403 : 401;
            return res.status(status).json({ error: "Local access is limited to the configured Production D1 businesses." });
        }
        return next();
    }
    const path = String(req.path || "/");
    const protectedDomain = [
        "/orders", "/menu", "/tables", "/reservations", "/customers", "/settings", "/business", "/devices", "/license",
        "/billing-adjustments", "/invoices", "/payments", "/marketing", "/loyalty", "/dashboard",
        "/reports", "/expenses", "/access", "/kot", "/kot-groups", "/printers",
        "/kot-device-print-settings", "/kot-printing-mode", "/kot-print-jobs",
        "/menu-option-sets", "/qr-service-requests", "/notifications"
    ].some(prefix => path === prefix || path.startsWith(prefix + "/"));
    const route = d1StagingPosRoute(req);
    if (route?.error) return res.status(route.status || 400).json({ error: route.error });
    if (!route) {
        if (localProductionD1Mode || protectedDomain) {
            res.set("X-Data-Backend", "d1-staging-not-ported");
            return res.status(501).json({ error: "This screen is not connected to the D1 staging pilot yet.", path });
        }
        return next();
    }
    res.set("X-Data-Backend", "cloudflare-d1-staging");
    if (path === "/orders" || path.startsWith("/orders/")) res.set("X-Orders-Server-Time", new Date().toISOString());

    if (route.kind === "printer-io") return next();
    if (route.kind === "disabled-direct-payment") {
        return res.status(410).json({ error: "Direct payment creation is disabled. Record payments through order settlement." });
    }
    if (route.kind === "device-key-create") {
        try {
            const key = await createD1StagingDeviceRegistrationKey(Number(req.user.business_id), {
                request: req,
                deviceName: String(req.body.deviceName || "POS Device").trim() || "POS Device",
                createdByType: "admin",
                createdByUserId: req.user.id,
                expiresAt: req.body.expiresAt ? new Date(req.body.expiresAt) : new Date(Date.now() + 24 * 60 * 60 * 1000)
            });
            return res.status(201).json({ success: true, registrationKey: key });
        } catch (error) {
            return res.status(error.status || 502).json({ error: error.message || "Failed to generate registration key" });
        }
    }

    try {
        if (route.kind === "qr-generation") {
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const result = await fetchD1StagingPos(req, route.endpoint, route.scope, { method: "POST", body });
            if (result.status < 200 || result.status >= 300) return res.status(result.status).json(result.body);
            const targetUrl = String(body.url || "").trim();
            const dataUrl = await QRCode.toDataURL(targetUrl, {
                errorCorrectionLevel: "M", margin: 3, width: 640,
                color: { dark: "#111827", light: "#FFFFFF" }
            });
            return res.json({ dataUrl });
        }

        if (route.kind === "marketing-push-settings") {
            const result = await fetchD1StagingPos(req, route.endpoint, route.scope);
            if (result.status < 200 || result.status >= 300) return res.status(result.status).json(result.body);
            return res.json({ ...result.body, configured: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT) });
        }

        if (route.kind === "marketing-push-send") {
            if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_SUBJECT) {
                return res.status(503).json({ error: "Push notifications need VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT in the server environment" });
            }
            let webPush;
            try { webPush = require("web-push"); }
            catch (_) { return res.status(503).json({ error: "The web-push package is not installed on this server" }); }
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const title = String(body.title || "").trim().slice(0, 120);
            const message = String(body.message || "").trim().slice(0, 500);
            if (!title || !message) return res.status(400).json({ error: "Add a title and message" });
            const created = await fetchD1StagingPos(req, route.endpoint, route.scope, { method: "POST", body: { title, message } });
            if (created.status < 200 || created.status >= 300) return res.status(created.status).json(created.body);
            const campaign = created.body?.campaign;
            const campaignId = Number(campaign?.id);
            const subscriberCount = Math.max(0, Number(campaign?.subscriber_count) || 0);
            if (!Number.isSafeInteger(campaignId) || campaignId <= 0) return res.status(502).json({ error: "D1 created the campaign without returning its ID." });
            webPush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);

            const subscriberResult = await fetchD1StagingPos(req, "pos/marketing/push-subscriptions", "marketing.create");
            if (subscriberResult.status < 200 || subscriberResult.status >= 300) {
                await fetchD1StagingPos(req, `pos/marketing/push-campaigns/${campaignId}/finalize`, "marketing.create", {
                    method: "PUT", body: { status: "failed", sentCount: 0, failedCount: subscriberCount }
                });
                return res.status(subscriberResult.status).json(subscriberResult.body);
            }
            const subscriptions = Array.isArray(subscriberResult.body?.subscriptions) ? subscriberResult.body.subscriptions : [];
            let sentCount = 0, failedCount = 0;
            const expiredIds = [];
            const targetUrl = String(created.body?.targetUrl || campaign?.target_url || "");
            const payload = JSON.stringify({ title, body: message, url: targetUrl, tag: `campaign-${campaignId}` });
            for (let offset = 0; offset < subscriptions.length; offset += 50) {
                const batch = subscriptions.slice(offset, offset + 50);
                const results = await Promise.allSettled(batch.map(row => webPush.sendNotification(row.subscription, payload, { TTL: 60 * 60 * 24 })));
                results.forEach((result, index) => {
                    if (result.status === "fulfilled") sentCount++;
                    else {
                        failedCount++;
                        const statusCode = Number(result.reason?.statusCode || 0);
                        if (statusCode === 404 || statusCode === 410) expiredIds.push(Number(batch[index].id));
                    }
                });
            }
            if (expiredIds.length) {
                await fetchD1StagingPos(req, "pos/marketing/push-subscriptions/expired", "marketing.create", { method: "DELETE", body: { ids: expiredIds } });
            }
            const status = failedCount === 0 ? "sent" : sentCount === 0 ? "failed" : "partial";
            const finalized = await fetchD1StagingPos(req, `pos/marketing/push-campaigns/${campaignId}/finalize`, "marketing.create", {
                method: "PUT", body: { status, sentCount, failedCount }
            });
            if (finalized.status < 200 || finalized.status >= 300) {
                return res.status(502).json({ error: "Notifications were sent, but D1 could not save the delivery result.", sentCount, failedCount, campaignId });
            }
            return res.status(201).json({ success: true, campaign: finalized.body?.campaign || null, message: `Sent to ${sentCount} of ${subscriptions.length} subscribed device(s).` });
        }

        if (route.kind === "staff-access") {
            const body = req.body && typeof req.body === "object" ? { ...req.body } : {};
            const accessUserCreate = path === "/access/users" && req.method === "POST";
            const accessUserEdit = /^\/access\/users\/\d+$/.test(path) && req.method === "PUT";
            if (accessUserCreate || accessUserEdit) {
                const password = String(body.password || "");
                delete body.password;
                delete body.passwordHash;
                if (accessUserCreate && (!password || password.length < 6)) return res.status(400).json({ error: "Password must be at least 6 characters" });
                if (password && password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
                if (password.length > 1024) return res.status(400).json({ error: "Password must be 1024 characters or fewer" });
                if (password) body.passwordHash = await hashPassword(password);
            }
            const result = await fetchD1StagingPos(req, route.endpoint, route.scope, { method: req.method, body });
            return res.status(result.status).json(result.body);
        }

        if (route.kind === "create-order") {
            const sourceBody = req.body && typeof req.body === "object" ? req.body : {};
            const checkout = sourceBody.checkout && typeof sourceBody.checkout === "object" ? sourceBody.checkout : null;
            const overrideCapabilities = d1OrderChargeCapabilities(req.user);
            const discountOverride = sourceBody.discountOverride === true || sourceBody.discount_override === true || checkout?.discountOverride === true || checkout?.discount_override === true;
            const chargeOverride = sourceBody.chargeOverride === true || sourceBody.charge_override === true || checkout?.chargeOverride === true || checkout?.charge_override === true;
            if (chargeOverride && !overrideCapabilities.overrideCharge) return res.status(403).json({ error: "You do not have permission to override charges." });
            const createBody = { ...sourceBody, initialStatus: "Open", status: "Open" };
            if (discountOverride) createBody.discountOverride = true;
            if (chargeOverride) createBody.chargeOverride = true;
            delete createBody.checkout;
            const created = await fetchD1StagingPos(req, route.endpoint, route.scope, { method: "POST", body: createBody, capabilities: overrideCapabilities });
            if (created.status < 200 || created.status >= 300) return res.status(created.status).json(created.body);
            if (!checkout) return res.status(created.status).json(created.body);
            const orderId = Number(created.body?.order?.id);
            if (!Number.isSafeInteger(orderId) || orderId <= 0) return res.status(502).json({ error: "D1 created the order without returning its ID." });
            const settled = await fetchD1StagingPos(req, "pos/orders/" + orderId + "/settle", "payments.create", { method: "POST", body: checkout });
            if (settled.status < 200 || settled.status >= 300) {
                return res.status(settled.status).json({
                    ...settled.body,
                    order: created.body?.order || null,
                    settlementPending: true,
                    error: String(settled.body?.error || "The order was saved in D1, but checkout did not finish. Open the order and settle its balance.")
                });
            }
            return res.status(settled.status).json(settled.body);
        }

        if (route.kind === "update-order") {
            const body = req.body && typeof req.body === "object" ? req.body : {};
            if (body.restoreCancelled === true || body.restore_cancelled === true || body.restoreVoided === true || body.restore_voided === true) {
                const restored = await fetchD1StagingPos(req, "pos/orders/" + route.orderId, "orders.restore", { method: "PUT", body });
                return res.status(restored.status).json(restored.body);
            }
            const checkout = body.checkout && typeof body.checkout === "object" ? body.checkout : null;
            const overrideCapabilities = d1OrderChargeCapabilities(req.user);
            const discountOverride = body.discountOverride === true || body.discount_override === true || checkout?.discountOverride === true || checkout?.discount_override === true;
            const chargeOverride = body.chargeOverride === true || body.charge_override === true || checkout?.chargeOverride === true || checkout?.charge_override === true;
            if (chargeOverride && !overrideCapabilities.overrideCharge) return res.status(403).json({ error: "You do not have permission to override charges." });
            const updateBody = { ...body };
            if (discountOverride) updateBody.discountOverride = true;
            if (chargeOverride) updateBody.chargeOverride = true;
            delete updateBody.checkout;
            const existing = await fetchD1StagingPos(req, "pos/orders/" + route.orderId, "orders.view");
            if (existing.status < 200 || existing.status >= 300) return res.status(existing.status).json(existing.body);
            const existingOrder = existing.body?.order;
            if (!existingOrder) return res.status(404).json({ error: "Order not found" });
            const permissions = req.user?.permissions && typeof req.user.permissions === "object" ? req.user.permissions : {};
            const ownerDefaults = req.user?.is_owner === true && req.user?.permissions_override === null;
            const canEditClosed = ownerDefaults || permissions["orders.edit_closed"] === true;
            const canEditAfterPrint = ownerDefaults || permissions["orders.edit_after_print"] === true;
            const canEditOpen = ownerDefaults || permissions["orders.edit_open"] === true || permissions["orders.edit"] === true;
            const orderStatus = String(existingOrder.status || "").toLowerCase();
            const isQrOrder = Boolean(existingOrder.is_qr_order || existingOrder.public_tracking_token) || /^QR-/i.test(String(existingOrder.order_number || ""));
            if (orderStatus === "cancelled") return res.status(409).json({ error: "Cancelled orders cannot be edited." });
            const isTransferRequest = body.transferTable === true || body.transferItems === true || body.transfer_items === true;
            if (isTransferRequest) {
                if (checkout) return res.status(400).json({ error: "Save or transfer the order before starting checkout." });
                if (!canEditOpen) return res.status(403).json({ error: "You do not have permission to transfer this open order." });
                if (!["open", "pending", "preparing", "ready"].includes(orderStatus)) {
                    return res.status(409).json({ error: "Only open orders can be transferred." });
                }
                const transferred = await fetchD1StagingPos(req, "pos/orders/" + route.orderId, "orders.edit_open", { method: "PUT", body });
                return res.status(transferred.status).json(transferred.body);
            }
            if (orderStatus === "completed") {
                const canEditThisBill = existingOrder.bill_printed_at ? (canEditAfterPrint || canEditClosed) : canEditClosed;
                if (!canEditThisBill) {
                    return res.status(403).json({ error: existingOrder.bill_printed_at
                        ? "You do not have permission to edit a printed bill."
                        : "Only the business owner or a user with closed-bill editing can edit this closed bill." });
                }
            } else if (["open", "pending", "preparing", "ready"].includes(orderStatus) && isQrOrder) {
                if (!canEditOpen) return res.status(403).json({ error: "You do not have permission to edit open orders." });
            } else if (orderStatus === "open") {
                if (!canEditOpen) return res.status(403).json({ error: "You do not have permission to edit open orders." });
            } else {
                return res.status(409).json({ error: "This order cannot be edited in its current status." });
            }
            const updated = await fetchD1StagingPos(req, "pos/orders/" + route.orderId, "orders.edit_open", { method: "PUT", body: updateBody, capabilities: overrideCapabilities });
            if (updated.status < 200 || updated.status >= 300) return res.status(updated.status).json(updated.body);
            if (!checkout) return res.status(updated.status).json(updated.body);
            const settled = await fetchD1StagingPos(req, "pos/orders/" + route.orderId + "/settle", "payments.create", { method: "POST", body: checkout });
            if (settled.status < 200 || settled.status >= 300) {
                return res.status(settled.status).json({
                    ...settled.body,
                    order: updated.body?.order || null,
                    settlementPending: true,
                    error: String(settled.body?.error || "The order was saved in D1, but checkout did not finish. Open the order and settle its balance.")
                });
            }
            return res.status(settled.status).json(settled.body);
        }

        const result = route.allPages
            ? await fetchAllD1StagingPosPages(req, route)
            : await fetchD1StagingPos(req, route.endpoint, route.scope, { method: req.method, body: req.body, capabilities: route.capabilities || null });
        if (path === "/menu/public-settings" && result.status >= 200 && result.status < 300 && result.body && typeof result.body === "object") {
            const host = String(req.hostname || "").toLowerCase();
            result.body.localNetworkUrl = ["localhost", "127.0.0.1", "::1"].includes(host) ? getLocalNetworkMenuUrl() : null;
        }
        return res.status(result.status).json(result.body);
    } catch (error) {
        console.error("D1 staging POS bridge error:", error?.name || "Error");
        return res.status(502).json({ error: "D1 staging POS request failed." });
    }
});

app.get("/api/d1-staging/business", (req, res) => proxyD1StagingRead(req, res, "business", "settings.view"));
app.get("/api/d1-staging/menu/categories", (req, res) => proxyD1StagingRead(req, res, "menu/categories", "menu.view", true));
app.get("/api/d1-staging/menu", (req, res) => proxyD1StagingRead(req, res, "menu", "menu.view", true));

function parseD1StagingOrderId(req, res) {
    const orderId = Number(req.params.id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
        res.status(400).json({ error: "A valid order ID is required" });
        return null;
    }
    return orderId;
}

app.get("/api/d1-staging/orders", (req, res) => proxyD1StagingRead(req, res, "orders", "orders.view", true));
app.get("/api/d1-staging/orders/:id", (req, res) => {
    const orderId = parseD1StagingOrderId(req, res);
    if (orderId) return proxyD1StagingRead(req, res, "orders/" + orderId, "orders.view");
});
app.get("/api/d1-staging/orders/:id/:resource", (req, res) => {
    const orderId = parseD1StagingOrderId(req, res);
    if (!orderId) return;
    const resource = String(req.params.resource || "").toLowerCase();
    if (!["items", "payments", "kot"].includes(resource)) return res.status(404).json({ error: "D1 staging order resource not found" });
    return proxyD1StagingRead(req, res, "orders/" + orderId + "/" + resource, "orders.view", true);
});
app.post("/api/d1-staging/orders", (req, res) => proxyD1StagingWrite(req, res, "orders", "new_order.create"));
app.post("/api/d1-staging/orders/:id/settle", (req, res) => {
    const orderId = parseD1StagingOrderId(req, res);
    if (orderId) return proxyD1StagingWrite(req, res, "orders/" + orderId + "/settle", "payments.create");
});

// Image writes use the application's café-scoped session. The Supabase service key
// stays on this server; callers cannot choose a business id, bucket, or object path.
app.post("/api/image-storage/:entity/:id", parseImageStorageBody, uploadTenantImage);
app.post("/api/image-storage/logo", parseImageStorageBody, uploadTenantImage);
app.delete("/api/image-storage/:entity/:id", removeTenantImage);
app.delete("/api/image-storage/logo", removeTenantImage);

// =====================================================
// MENU
// =====================================================
// =====================================================
// MENU CATEGORIES
// =====================================================

app.get("/api/menu/public-settings", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        await pool.query(
            "INSERT INTO public_menu_settings(business_id, token) VALUES($1,$2) ON CONFLICT (business_id) DO NOTHING",
            [businessId, crypto.randomBytes(24).toString("hex")]
        );
        const result = await pool.query(
            "SELECT enabled, price_channel, token, public_base_url, category_order, outlet_open, hours_enabled, open_time, close_time FROM public_menu_settings WHERE business_id=$1",
            [businessId]
        );
        const settings = result.rows[0];
        const appSettingsResult = await pool.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
        const appSettings = appSettingsResult.rows[0]?.settings || {};
        let heroImages = [];
        try {
            heroImages = cleanQrMenuHeroImages(Array.isArray(appSettings.publicMenuHeroImages) ? appSettings.publicMenuHeroImages : []);
        } catch (_) {
            heroImages = [];
        }
        const qrMenuChannels = salesChannelsForSettings(appSettings).filter(channel => channel.qrMenu);
        const selectedQrChannel = qrMenuChannels.find(channel => channel.key === settings.price_channel) || qrMenuChannels.find(channel => channel.key === "online") || qrMenuChannels[0];
        const requestHost = String(req.hostname || "").toLowerCase();
        const localNetworkUrl = ["localhost", "127.0.0.1", "::1"].includes(requestHost) ? getLocalNetworkMenuUrl() : null;
        res.json({
            enabled: settings.enabled,
            outletOpen: settings.outlet_open !== false,
            hoursEnabled: settings.hours_enabled === true,
            openTime: qrMenuClockTime(settings.open_time, "09:00"),
            closeTime: qrMenuClockTime(settings.close_time, "22:00"),
            priceChannel: selectedQrChannel?.key || "online",
            priceChannelLabel: selectedQrChannel?.label || "Slash",
            qrMenuChannels,
            token: settings.token,
            publicBaseUrl: settings.public_base_url || "",
            categoryOrder: Array.isArray(settings.category_order) ? settings.category_order : [],
            heroImages,
            localNetworkUrl
        });
    } catch (error) {
        console.error("Load public menu settings error:", error);
        res.status(500).json({ error: "Could not load restaurant menu settings" });
    }
});

app.put("/api/menu/public-settings/category-order", async (req, res) => {
    const businessId = Number(req.user?.business_id || 0);
    const requested = req.body?.categoryOrder;
    if (!Array.isArray(requested) || requested.length > 300) return res.status(400).json({ error: "Choose a valid QR menu category order." });
    try {
        const categories = await pool.query(
            "SELECT name FROM menu_categories WHERE business_id=$1 AND active=TRUE ORDER BY sort_order,name,id",
            [businessId]
        );
        const available = new Map(categories.rows.map(row => [String(row.name || "").trim().toLocaleLowerCase(), String(row.name || "").trim()]));
        const seen = new Set();
        const categoryOrder = [];
        for (const value of requested) {
            const key = String(value || "").trim().toLocaleLowerCase();
            const canonical = available.get(key);
            if (!canonical) return res.status(400).json({ error: `“${String(value || "").slice(0, 100)}” is not an active menu category.` });
            if (seen.has(key)) return res.status(400).json({ error: `“${canonical}” appears more than once in the category order.` });
            seen.add(key);
            categoryOrder.push(canonical);
        }
        for (const [key, name] of available) if (!seen.has(key)) categoryOrder.push(name);
        await pool.query(
            "INSERT INTO public_menu_settings(business_id,token,category_order) VALUES($1,$2,$3::jsonb) ON CONFLICT (business_id) DO UPDATE SET category_order=EXCLUDED.category_order,updated_at=CURRENT_TIMESTAMP",
            [businessId, crypto.randomBytes(24).toString("hex"), JSON.stringify(categoryOrder)]
        );
        res.json({ success: true, categoryOrder });
    } catch (error) {
        console.error("Save QR menu category order error:", error);
        res.status(500).json({ error: "Could not save the QR menu category order." });
    }
});

app.put("/api/menu/public-settings", async (req, res) => {
    const businessId = Number(req.user.business_id);
    const enabled = req.body.enabled === true;
    const requestedPriceChannel = String(req.body.priceChannel || "online").trim().toLowerCase();
    const hasPublicBaseUrl = Object.prototype.hasOwnProperty.call(req.body || {}, "publicBaseUrl");
    const hasHeroImages = Object.prototype.hasOwnProperty.call(req.body || {}, "heroImages");
    const outletOpen = req.body.outletOpen !== false;
    const hoursEnabled = req.body.hoursEnabled === true;
    const openTime = String(req.body.openTime || "09:00").trim();
    const closeTime = String(req.body.closeTime || "22:00").trim();
    if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(openTime) || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(closeTime)) return res.status(400).json({ error: "Choose valid QR menu operating hours." });
    let heroImages = [];
    if (hasHeroImages) {
        try {
            heroImages = cleanQrMenuHeroImages(req.body.heroImages);
        } catch (error) {
            return res.status(error.status || 400).json({ error: error.message || "Choose valid QR menu hero images." });
        }
    }
    let publicBaseUrl = null;
    if (hasPublicBaseUrl) {
        const rawBaseUrl = String(req.body.publicBaseUrl || "").trim();
        if (rawBaseUrl) {
            try {
                const parsed = new URL(rawBaseUrl);
                if (!["http:", "https:"].includes(parsed.protocol) ||
                    parsed.username || parsed.password || parsed.pathname !== "/" ||
                    parsed.search || parsed.hash) {
                    return res.status(400).json({ error: "Enter only the website address, such as https://your-cafe-domain.com" });
                }
                publicBaseUrl = parsed.origin;
            } catch (_) {
                return res.status(400).json({ error: "Enter a valid website address, such as https://your-cafe-domain.com" });
            }
        }
    }
    try {
        const appSettingsResult = await pool.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
        const qrMenuChannels = salesChannelsForSettings(appSettingsResult.rows[0]?.settings || {}).filter(channel => channel.qrMenu);
        if (!qrMenuChannels.some(channel => channel.key === requestedPriceChannel)) return res.status(400).json({ error: "Choose an active QR Menu sale channel." });
        const priceChannel = requestedPriceChannel;
        const result = await pool.query(
            `INSERT INTO public_menu_settings(business_id,token,enabled,price_channel,public_base_url,outlet_open,hours_enabled,open_time,close_time)
             VALUES($1,$2,$3,$4,CASE WHEN $5 THEN $6 ELSE NULL END,$7,$8,$9,$10)
             ON CONFLICT (business_id) DO UPDATE
             SET enabled=EXCLUDED.enabled,
                 price_channel=EXCLUDED.price_channel,
                 public_base_url=CASE WHEN $5 THEN EXCLUDED.public_base_url ELSE public_menu_settings.public_base_url END,
                 outlet_open=EXCLUDED.outlet_open,
                 hours_enabled=EXCLUDED.hours_enabled,
                 open_time=EXCLUDED.open_time,
                 close_time=EXCLUDED.close_time,
                 updated_at=CURRENT_TIMESTAMP
             RETURNING enabled, price_channel, token, public_base_url, outlet_open, hours_enabled, open_time, close_time`,
            [businessId, crypto.randomBytes(24).toString("hex"), enabled, priceChannel, hasPublicBaseUrl, publicBaseUrl, outletOpen, hoursEnabled, openTime, closeTime]
        );
        if (hasHeroImages) {
            await pool.query(`
                INSERT INTO app_settings(id,business_id,settings,updated_at)
                VALUES($1,$1,$2::jsonb,CURRENT_TIMESTAMP)
                ON CONFLICT (business_id) DO UPDATE
                SET settings=COALESCE(app_settings.settings,'{}'::jsonb) || EXCLUDED.settings,
                    updated_at=CURRENT_TIMESTAMP
            `, [businessId, JSON.stringify({ publicMenuHeroImages: heroImages })]);
        }
        const settings = result.rows[0];
        const requestHost = String(req.hostname || "").toLowerCase();
        const localNetworkUrl = ["localhost", "127.0.0.1", "::1"].includes(requestHost) ? getLocalNetworkMenuUrl() : null;
        res.json({
            success: true,
            enabled: settings.enabled,
            outletOpen: settings.outlet_open !== false,
            hoursEnabled: settings.hours_enabled === true,
            openTime: qrMenuClockTime(settings.open_time, "09:00"),
            closeTime: qrMenuClockTime(settings.close_time, "22:00"),
            priceChannel: settings.price_channel,
            priceChannelLabel: qrMenuChannels.find(channel => channel.key === settings.price_channel)?.label || "Slash",
            qrMenuChannels,
            token: settings.token,
            publicBaseUrl: settings.public_base_url || "",
            localNetworkUrl
        });
    } catch (error) {
        console.error("Save public menu settings error:", error);
        res.status(500).json({ error: "Could not save restaurant menu settings" });
    }
});

app.post("/api/menu/public-settings/qr", async (req, res) => {
    const businessId = Number(req.user?.business_id);
    const targetUrlText = String(req.body?.url || "").trim();
    try {
        const settings = await pool.query(
            "SELECT token FROM public_menu_settings WHERE business_id=$1",
            [businessId]
        );
        if (!settings.rows.length) return res.status(404).json({ error: "Guest menu link not found" });

        let targetUrl;
        try {
            targetUrl = new URL(targetUrlText);
        } catch (_) {
            return res.status(400).json({ error: "The guest menu link is not valid" });
        }
        const expectedPath = `/restaurant/${settings.rows[0].token}`;
        const queryEntries = [...targetUrl.searchParams.entries()];
        if (!(["http:", "https:"].includes(targetUrl.protocol) &&
            !targetUrl.username && !targetUrl.password && !targetUrl.hash &&
            targetUrl.pathname === expectedPath) ||
            queryEntries.length > 1 ||
            queryEntries.some(([key, value]) => key !== "table" || !value.trim() || value.length > 60 || /[\u0000-\u001f\u007f]/.test(value))) {
            return res.status(400).json({ error: "Choose the guest menu link for this POS account" });
        }
        if (queryEntries.length) {
            const tableNumber = queryEntries[0][1].trim();
            const tableResult = await pool.query(
                "SELECT id FROM restaurant_tables WHERE business_id=$1 AND table_number::text=$2 LIMIT 1",
                [businessId, tableNumber]
            );
            if (!tableResult.rows.length) return res.status(400).json({ error: "Choose a table configured in this POS account" });
        }

        const dataUrl = await QRCode.toDataURL(targetUrl.toString(), {
            errorCorrectionLevel: "M",
            margin: 3,
            width: 640,
            color: { dark: "#111827", light: "#FFFFFF" }
        });
        res.json({ dataUrl });
    } catch (error) {
        console.error("Generate restaurant menu QR error:", error);
        res.status(500).json({ error: "Could not generate the guest menu QR code" });
    }
});

app.get("/api/menu/categories", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const result = await pool.query(`
            SELECT
                id,
                name,
                image_url,
                sort_order,
                active,
                created_at,
                updated_at
            FROM menu_categories
            WHERE business_id = $1
            ORDER BY sort_order ASC, name ASC, id ASC
        `, [businessId]);

        res.json(result.rows);
    } catch (e) {
        console.error("Load menu categories error:", e);
        res.status(500).json({ error: "Failed to load menu categories" });
    }
});


app.post("/api/menu/categories", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const name = String(req.body.name || "").trim();
        const sortOrder = Number(req.body.sortOrder || 0);
        const active = req.body.active !== false;
        const imageUrl = cleanMenuImage(req.body?.imageUrl, null, "Category images");

        if (!name) {
            return res.status(400).json({ error: "Category name is required" });
        }

        const result = await pool.query(`
            INSERT INTO menu_categories
            (name, sort_order, active, business_id, image_url)
            VALUES ($1, $2, $3, $4, $5)
            RETURNING *
        `, [
            name,
            Number.isFinite(sortOrder) ? sortOrder : 0,
            active,
            businessId,
            imageUrl
        ]);

        res.status(201).json(result.rows[0]);
    } catch (e) {
        console.error("Create menu category error:", e);
        if (e.code === "23505") return res.status(409).json({ error: "Menu category already exists" });
        res.status(e.status || 500).json({ error: e.status ? e.message : "Failed to create menu category" });
    }
});


app.put("/api/menu/categories/:id", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid category ID" });

        const name = String(req.body.name || "").trim();
        const sortOrder = Number(req.body.sortOrder || 0);
        const active = req.body.active !== false;
        const imageUrlProvided = Object.prototype.hasOwnProperty.call(req.body || {}, "imageUrl");
        const imageUrl = imageUrlProvided ? cleanMenuImage(req.body.imageUrl, null, "Category images") : null;
        if (!name) return res.status(400).json({ error: "Category name is required" });

        const result = await pool.query(`
            UPDATE menu_categories
            SET name = $1,
                sort_order = $2,
                active = $3,
                image_url = CASE WHEN $6::boolean THEN $7::text ELSE image_url END,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $4
              AND business_id = $5
            RETURNING *
        `, [
            name,
            Number.isFinite(sortOrder) ? sortOrder : 0,
            active,
            id,
            businessId,
            imageUrlProvided,
            imageUrl
        ]);

        if (!result.rows.length) return res.status(404).json({ error: "Menu category not found" });
        res.json(result.rows[0]);
    } catch (e) {
        console.error("Update menu category error:", e);
        if (e.code === "23505") return res.status(409).json({ error: "Menu category already exists" });
        res.status(e.status || 500).json({ error: e.status ? e.message : "Failed to update menu category" });
    }
});


app.delete("/api/menu/categories/:id", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid category ID" });

        const result = await pool.query(`
            DELETE FROM menu_categories
            WHERE id = $1
              AND business_id = $2
            RETURNING id,image_url
        `, [id, businessId]);

        if (!result.rows.length) return res.status(404).json({ error: "Menu category not found" });
        if (result.rows[0].image_url) await deleteManagedImageIfUnreferenced(result.rows[0].image_url, businessId);
        res.json({ success: true });
    } catch (e) {
        console.error("Delete menu category error:", e);
        res.status(500).json({ error: "Failed to delete menu category" });
    }
});

app.get(
    "/api/menu",
    async (req, res) => {
        try {
            const businessId = Number(req.user.business_id);
            const result = await pool.query(
                `SELECT m.*, kg.name AS kot_group_name, kg.station AS kot_group_station
                 FROM menu m
                 LEFT JOIN kot_groups kg ON kg.id=m.kot_group_id AND kg.business_id=$1
                 WHERE m.business_id=$1
                 ORDER BY m.category, m.name, m.id`,
                [businessId]
            );
            const items = result.rows;
            const variants = await pool.query(`
                SELECT mv.id, mv.menu_id, mv.name, mv.sku, mv.price, mv.unit, mv.channel_prices, mv.option_set_ids, mv.available
                FROM menu_variants mv
                INNER JOIN menu m ON m.id=mv.menu_id AND m.business_id=$1
                WHERE mv.business_id=$1
                ORDER BY mv.menu_id, mv.id
            `, [businessId]);
            const byMenu = new Map();
            for (const v of variants.rows) {
                const key = Number(v.menu_id);
                if (!byMenu.has(key)) byMenu.set(key, []);
                byMenu.get(key).push(v);
            }
            res.json(items.map(item => ({ ...item, variants: byMenu.get(Number(item.id)) || [] })));
        } catch (e) {
            console.error(e);
            res.status(500).json({ error: "Failed to load menu" });
        }
    }
);

function normaliseTaxPayload(body = {}) {
    const taxRate = Number(body.taxRate ?? body.tax_rate ?? 5);
    let cgst = Number(body.cgstRate ?? body.cgst_rate ?? 0);
    let sgst = Number(body.sgstRate ?? body.sgst_rate ?? 0);
    let igst = Number(body.igstRate ?? body.igst_rate ?? taxRate);
    const profile = String(body.taxProfile || body.taxLabel || '').trim();
    if (!cgst && !sgst && taxRate > 0) { cgst = taxRate / 2; sgst = taxRate / 2; }
    if (!igst && taxRate > 0) igst = taxRate;
    return {
        taxRate: Number.isFinite(taxRate) ? Math.max(0, taxRate) : 0,
        cgstRate: Number.isFinite(cgst) ? Math.max(0, cgst) : 0,
        sgstRate: Number.isFinite(sgst) ? Math.max(0, sgst) : 0,
        igstRate: Number.isFinite(igst) ? Math.max(0, igst) : 0,
        taxLabel: profile || `GST ${taxRate}%`
    };
}

function cleanChannelPrices(value) {
    const src = (value && typeof value === 'object') ? value : {};
    const result = {};
    for (const key of Object.keys(src)) {
        if (!/^[a-z][a-z0-9_]{1,19}$/.test(key)) continue;
        const n = Number(src[key]);
        if (Number.isFinite(n) && n >= 0) result[key] = n;
    }
    return result;
}

function normalizeStoredMenuSalesChannels(value, settings) {
    const fallback = salesChannelsForSettings(settings).map(channel => channel.key);
    if (value === undefined || value === null) return fallback;
    let source = value;
    if (typeof source === "string") {
        const raw = source.trim();
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            source = Array.isArray(parsed) ? parsed : [parsed];
        } catch (_) {
            source = [raw];
        }
    }
    if (!Array.isArray(source)) return [];
    return [...new Set(source.map(key => String(key || "").trim().toLowerCase().replace(/[\s-]+/g, "_")).filter(Boolean))];
}

function cleanMenuSalesChannels(value, settings) {
    const allowed = new Set(salesChannelsForSettings(settings).map(channel => channel.key));
    if (value === undefined || value === null) return [...allowed];
    const selected = normalizeStoredMenuSalesChannels(value, settings);
    if (!selected.length || selected.some(key => !allowed.has(key))) {
        throw Object.assign(new Error("Choose one or more currently active sale channels for this item."), { status: 400 });
    }
    return selected;
}

function cleanVariants(value) {
    if (!Array.isArray(value)) return [];
    return value.map((v) => ({
        id: Number(v.id) || null,
        name: String(v.name || '').trim(),
        sku: String(v.sku || '').trim() || null,
        price: Number(v.price),
        unit: String(v.unit || 'ea').trim() || 'ea',
        channelPrices: cleanChannelPrices(v.channelPrices || v.channel_prices),
        optionSetIds: cleanMenuOptionSetIds(v.optionSetIds || v.option_set_ids),
        available: v.available !== false
    })).filter(v => v.name && Number.isFinite(v.price) && v.price >= 0);
}

function cleanMenuSku(value) {
    const raw = String(value ?? "").trim();
    if (!raw) return null;
    if (raw.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(raw)) {
        throw Object.assign(new Error("SKU must be up to 80 characters and use letters, numbers, dots, underscores, slashes or hyphens."), { status: 400 });
    }
    return raw.toUpperCase();
}

function generateMenuSku() {
    return `SKU-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
}

async function generateUniqueMenuSku(queryable, businessId) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const sku = generateMenuSku();
        const existing = await queryable.query("SELECT 1 FROM menu WHERE business_id=$1 AND UPPER(sku)=UPPER($2) LIMIT 1", [businessId, sku]);
        if (!existing.rows.length) return sku;
    }
    throw Object.assign(new Error("Could not generate a unique SKU. Try saving the item again."), { status: 503 });
}

function menuSkuErrorResponse(error, fallback) {
    if (error?.code === "23505" && error?.constraint === "idx_menu_business_sku_unique") {
        return { status: 409, message: "That SKU is already used by another menu item in this cafe. Choose a different SKU or leave it blank to generate one." };
    }
    return { status: error?.status || 500, message: error?.status ? error.message : fallback };
}

function cleanMenuImage(value, existingValue = null, imageLabel = "Menu item images") {
    if (value === undefined) return existingValue || null;
    if (value === null || value === "") return null;
    const image = String(value);
    if (image === existingValue) return image;
    throw Object.assign(new Error(`${imageLabel} must be uploaded through secure image storage.`), { status: 400 });
}

const imageStorageBuckets = Object.freeze({
    item: "cafe-menu-items",
    category: "cafe-category-images",
    logo: "cafe-logos"
});
const imageStorageMimeExtensions = Object.freeze({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" });
const IMAGE_STORAGE_MAX_BYTES = 2 * 1024 * 1024;

function imageBufferMatchesMime(image, mimeType) {
    if (!Buffer.isBuffer(image)) return false;
    if (mimeType === "image/jpeg") return image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
    if (mimeType === "image/png") return image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
    if (mimeType === "image/webp") return image.length >= 12 && image.toString("ascii", 0, 4) === "RIFF" && image.toString("ascii", 8, 12) === "WEBP";
    return false;
}

function parseImageStorageBody(req, res, next) {
    express.raw({ type: Object.keys(imageStorageMimeExtensions), limit: IMAGE_STORAGE_MAX_BYTES })(req, res, error => {
        if (error) return res.status(error.status === 413 ? 413 : 400).json({ error: error.status === 413 ? "Image must be 2 MB or smaller." : "Choose a JPEG, PNG, or WebP image." });
        next();
    });
}

function getImageStorageConfig() {
    const rawUrl = String(process.env.SUPABASE_URL || "").trim();
    const apiKey = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
    if (!rawUrl || !apiKey) throw Object.assign(new Error("Image storage is not configured on the POS server. Set SUPABASE_URL and SUPABASE_SECRET_KEY."), { status: 503 });
    let parsed;
    try { parsed = new URL(rawUrl); } catch (_) { throw Object.assign(new Error("SUPABASE_URL must be a valid Supabase project URL."), { status: 503 }); }
    const localHttp = parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname);
    if ((!localHttp && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") throw Object.assign(new Error("SUPABASE_URL must be an HTTPS project origin."), { status: 503 });
    return { origin: parsed.origin, apiKey, legacyServiceRole: apiKey.startsWith("eyJ") };
}
function imageStorageAuthHeaders(config) {
    const headers = { apikey: config.apiKey };
    // Legacy service_role keys are JWTs and need the bearer header to select service_role.
    // Current sb_secret keys are API keys, not JWTs; send those only as apikey.
    if (config.legacyServiceRole) headers.Authorization = `Bearer ${config.apiKey}`;
    return headers;
}

function imageStorageObjectEndpoint(config, bucket, objectPath) {
    const encodedPath = String(objectPath).split("/").map(segment => encodeURIComponent(segment)).join("/");
    return `${config.origin}/storage/v1/object/${encodeURIComponent(bucket)}/${encodedPath}`;
}
function imageStoragePublicUrl(config, bucket, objectPath) {
    const encodedPath = String(objectPath).split("/").map(segment => encodeURIComponent(segment)).join("/");
    return `${config.origin}/storage/v1/object/public/${encodeURIComponent(bucket)}/${encodedPath}`;
}
function managedImageObjectFromUrl(imageUrl, businessId) {
    if (!imageUrl || typeof imageUrl !== "string") return null;
    let config, parsed;
    try { config = getImageStorageConfig(); parsed = new URL(imageUrl); } catch (_) { return null; }
    if (parsed.origin !== config.origin) return null;
    const match = parsed.pathname.match(/^\/storage\/v1\/object\/public\/(cafe-menu-items|cafe-category-images|cafe-logos)\/(.+)$/);
    if (!match) return null;
    let objectPath;
    try { objectPath = match[2].split("/").map(segment => decodeURIComponent(segment)).join("/"); } catch (_) { return null; }
    if (!objectPath.startsWith(`${Number(businessId)}/`) || objectPath.split("/").some(segment => !segment || segment === "." || segment === "..")) return null;
    return { config, bucket: match[1], objectPath };
}

async function deleteManagedImageIfUnreferenced(imageUrl, businessId) {
    const object = managedImageObjectFromUrl(imageUrl, businessId);
    if (!object) return false;
    try {
        const references = await runSystemContext(() => pool.query(`
            SELECT EXISTS(SELECT 1 FROM menu WHERE image_url=$1) OR
                   EXISTS(SELECT 1 FROM menu_categories WHERE image_url=$1) OR
                   EXISTS(SELECT 1 FROM businesses WHERE logo_url=$1) OR
                   EXISTS(SELECT 1 FROM app_settings WHERE settings->>'logoUrl'=$1) OR
                   EXISTS(SELECT 1 FROM orders WHERE billing_settings_snapshot->>'businessLogoUrl'=$1) AS referenced
        `, [imageUrl]));
        if (references.rows[0]?.referenced) return false;
        const response = await fetch(imageStorageObjectEndpoint(object.config, object.bucket, object.objectPath), {
            method: "DELETE", headers: imageStorageAuthHeaders(object.config)
        });
        if (!response.ok && response.status !== 404) {
            console.warn("Managed image cleanup failed:", response.status, (await response.text()).slice(0, 250));
            return false;
        }
        return true;
    } catch (error) { console.warn("Managed image cleanup failed:", error.message); return false; }
}

async function imageRecordForBusiness(entity, id, businessId) {
    if (entity === "item") {
        const result = await pool.query("SELECT image_url FROM menu WHERE id=$1 AND business_id=$2 LIMIT 1", [id, businessId]);
        return result.rows[0] || null;
    }
    if (entity === "category") {
        const result = await pool.query("SELECT image_url FROM menu_categories WHERE id=$1 AND business_id=$2 LIMIT 1", [id, businessId]);
        return result.rows[0] || null;
    }
    if (entity === "logo") {
        const result = await runSystemContext(() => pool.query("SELECT logo_url AS image_url FROM businesses WHERE id=$1 LIMIT 1", [businessId]));
        return result.rows[0] || null;
    }
    return null;
}
async function setBusinessImageReference(entity, id, businessId, imageUrl, previousUrl) {
    if (entity === "item") return pool.query("UPDATE menu SET image_url=$1 WHERE id=$2 AND business_id=$3 AND image_url IS NOT DISTINCT FROM $4 RETURNING id,image_url", [imageUrl, id, businessId, previousUrl]);
    if (entity === "category") return pool.query("UPDATE menu_categories SET image_url=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2 AND business_id=$3 AND image_url IS NOT DISTINCT FROM $4 RETURNING id,image_url", [imageUrl, id, businessId, previousUrl]);
    return runSystemContext(() => pool.query("UPDATE businesses SET logo_url=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2 AND logo_url IS NOT DISTINCT FROM $3 RETURNING id,logo_url AS image_url", [imageUrl, businessId, previousUrl]));
}

async function readD1StagingImageReference(req, entity, id) {
    const result = await fetchD1StagingPos(req, `pos/image-references/${entity}/${id}`, entity === "logo" ? "settings.view" : "menu.view");
    if (result.status < 200 || result.status >= 300) throw Object.assign(new Error(result.body?.error || "Could not load the image target."), { status: result.status });
    return { image_url: result.body?.imageUrl || null };
}

async function writeD1StagingImageReference(req, entity, id, imageUrl, expectedImageUrl) {
    const result = await fetchD1StagingPos(req, `pos/image-references/${entity}/${id}`, entity === "logo" ? "settings.edit" : "menu.edit", {
        method: "PUT", body: { imageUrl: imageUrl || null, expectedImageUrl: expectedImageUrl || null }
    });
    if (result.status < 200 || result.status >= 300) throw Object.assign(new Error(result.body?.error || "Could not save the image reference."), { status: result.status });
    return result.body;
}

function d1StagingImageObject(imageUrl, businessId) {
    if (!imageUrl || typeof imageUrl !== "string") return null;
    let parsed;
    try { parsed = new URL(imageUrl); } catch { return null; }
    const base = getD1StagingWorkerBaseUrl();
    if (!base || parsed.origin !== base || parsed.search || parsed.hash || parsed.username || parsed.password) return null;
    const match = parsed.pathname.match(/^\/images\/(item|category|logo)\/(\d+)\/(\d+)\/([a-f0-9-]{36}\.(?:jpg|png|webp))$/i);
    if (!match || Number(match[2]) !== Number(businessId)) return null;
    if (match[1] === "logo" && Number(match[3]) !== Number(businessId)) return null;
    return { entity: match[1], targetId: Number(match[3]), filename: match[4] };
}

async function writeD1StagingImageObject(req, entity, id, filename, image, mimeType, method = "PUT") {
    const workerBaseUrl = getD1StagingWorkerBaseUrl();
    const secret = String(process.env.D1_STAGING_BRIDGE_SECRET || "");
    const businessId = Number(req.user?.business_id || 0);
    const userId = Number(req.user?.id || 0);
    if (!workerBaseUrl || secret.length < 32 || !d1StagingBusinessIdAllowed(businessId) || !userId) {
        return { status: 503, body: { error: "D1 image storage is not configured for this café." } };
    }
    const scope = entity === "logo" ? "settings.edit" : "menu.edit";
    const token = createD1StagingBridgeToken(userId, businessId, scope, req.device?.device_id);
    const safeFilename = String(filename || "");
    if (!/^[a-f0-9-]{36}\.(?:jpg|png|webp)$/i.test(safeFilename)) return { status: 400, body: { error: "Invalid image filename." } };
    const route = `/v1/images/${entity}/${id}/${encodeURIComponent(safeFilename)}?business_id=${businessId}`;
    const headers = { "X-D1-Bridge-Token": token, Accept: "application/json" };
    const options = { method, headers, signal: AbortSignal.timeout(20000) };
    if (method === "PUT") {
        headers["Content-Type"] = mimeType;
        options.body = image;
    }
    try {
        const response = await fetch(workerBaseUrl + route, options);
        const text = await response.text();
        let body;
        try { body = JSON.parse(text || "{}"); } catch { body = { error: "D1 image storage returned an invalid response." }; }
        return { status: response.status, body };
    } catch (error) {
        console.warn("D1 image storage request unavailable:", error?.name || "Error");
        return { status: 502, body: { error: "D1 image storage is unavailable." } };
    }
}

async function deleteD1StagingImageIfUnreferenced(req, imageUrl, businessId) {
    const object = d1StagingImageObject(imageUrl, businessId);
    if (!object) return false;
    const result = await writeD1StagingImageObject(req, object.entity, object.targetId, object.filename, null, null, "DELETE");
    return result.status >= 200 && result.status < 300;
}

async function uploadTenantImage(req, res) {
    const entity = String(req.params.entity || (req.path?.endsWith("/logo") ? "logo" : "")).toLowerCase();
    const businessId = Number(req.user?.business_id || 0);
    const id = entity === "logo" ? businessId : Number(req.params.id);
    const mimeType = String(req.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const image = Buffer.isBuffer(req.body) ? req.body : null;
    if (!imageStorageBuckets[entity] || !Number.isInteger(businessId) || businessId <= 0 || !Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Choose a valid image target." });
    const maxBytes = entity === "item" ? IMAGE_STORAGE_MAX_BYTES : 200 * 1024;
    if (!image || !image.length || image.length > maxBytes || !imageStorageMimeExtensions[mimeType]) return res.status(413).json({ error: entity === "item" ? "Choose a non-empty JPEG, PNG or WebP image up to 2 MB." : "Café logos and category images must be 200 KB or smaller." });
    if (!imageBufferMatchesMime(image, mimeType)) return res.status(415).json({ error: "The image contents do not match its JPEG, PNG or WebP file type." });
    try {
        const d1Reference = d1StagingPosEnabledForRequest(req) && ["item", "category", "logo"].includes(entity);
        const existing = d1Reference ? await readD1StagingImageReference(req, entity, id) : await imageRecordForBusiness(entity, id, businessId);
        if (!existing) return res.status(404).json({ error: "The image target was not found for this café." });
        if (d1Reference) {
            const filename = `${crypto.randomUUID()}.${imageStorageMimeExtensions[mimeType]}`;
            const stored = await writeD1StagingImageObject(req, entity, id, filename, image, mimeType, "PUT");
            if (stored.status < 200 || stored.status >= 300 || !stored.body?.imageUrl) {
                return res.status(stored.status >= 400 && stored.status < 500 ? stored.status : 502).json({ error: stored.body?.error || "Could not upload the image to Cloudflare storage." });
            }
            const imageUrl = String(stored.body.imageUrl);
            try {
                const updated = await writeD1StagingImageReference(req, entity, id, imageUrl, existing.image_url || null);
                if (updated?.success !== true) throw Object.assign(new Error("The image target changed while uploading. Please retry."), { status: 409 });
            } catch (error) {
                await deleteD1StagingImageIfUnreferenced(req, imageUrl, businessId);
                throw error;
            }
            if (existing.image_url && existing.image_url !== imageUrl) await deleteD1StagingImageIfUnreferenced(req, existing.image_url, businessId);
            return res.json({ success: true, imageUrl, objectPath: stored.body.objectPath, size: image.length, contentType: mimeType });
        }
        const config = getImageStorageConfig();
        const objectPath = entity === "logo"
            ? `${businessId}/logo/${crypto.randomUUID()}.${imageStorageMimeExtensions[mimeType]}`
            : `${businessId}/${id}/${crypto.randomUUID()}.${imageStorageMimeExtensions[mimeType]}`;
        const bucket = imageStorageBuckets[entity];
        const endpoint = imageStorageObjectEndpoint(config, bucket, objectPath);
        const upload = await fetch(endpoint, {
            method: "POST",
            headers: { ...imageStorageAuthHeaders(config), "Content-Type": mimeType, "Cache-Control": "max-age=31536000, immutable", "x-upsert": "false" },
            body: image
        });
        if (!upload.ok) {
            const detail = (await upload.text()).slice(0, 300);
            console.error("Supabase Storage upload failed:", upload.status, detail);
            return res.status(502).json({ error: upload.status === 413 ? "Storage rejected the image because it exceeds the bucket limit." : "Could not upload this image to Supabase Storage. Check the bucket setup and try again." });
        }
        const imageUrl = imageStoragePublicUrl(config, bucket, objectPath);
        let updated;
        try {
            updated = d1Reference
                ? await writeD1StagingImageReference(req, entity, id, imageUrl, existing.image_url || null)
                : await setBusinessImageReference(entity, id, businessId, imageUrl, existing.image_url || null);
        }
        catch (error) {
            await fetch(endpoint, { method: "DELETE", headers: imageStorageAuthHeaders(config) }).catch(() => {});
            throw error;
        }
        if (d1Reference ? updated?.success !== true : !updated.rows.length) {
            await fetch(endpoint, { method: "DELETE", headers: imageStorageAuthHeaders(config) }).catch(() => {});
            return res.status(409).json({ error: "The image target changed while uploading. Please retry." });
        }
        if (!d1Reference && existing.image_url && existing.image_url !== imageUrl) await deleteManagedImageIfUnreferenced(existing.image_url, businessId);
        res.json({ success: true, imageUrl, objectPath, size: image.length, contentType: mimeType });
    } catch (error) {
        console.error("Secure image upload error:", error.message);
        res.status(error.status || 500).json({ error: error.status ? error.message : "Could not save the image reference." });
    }
}

async function removeTenantImage(req, res) {
    const entity = String(req.params.entity || (req.path?.endsWith("/logo") ? "logo" : "")).toLowerCase();
    const businessId = Number(req.user?.business_id || 0);
    const id = entity === "logo" ? businessId : Number(req.params.id);
    if (!imageStorageBuckets[entity] || !Number.isInteger(businessId) || businessId <= 0 || !Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Choose a valid image target." });
    try {
        const d1Reference = d1StagingPosEnabledForRequest(req) && ["item", "category", "logo"].includes(entity);
        const existing = d1Reference ? await readD1StagingImageReference(req, entity, id) : await imageRecordForBusiness(entity, id, businessId);
        if (!existing) return res.status(404).json({ error: "The image target was not found for this café." });
        if (!existing.image_url) return res.json({ success: true, imageUrl: "" });
        const updated = d1Reference
            ? await writeD1StagingImageReference(req, entity, id, null, existing.image_url)
            : await setBusinessImageReference(entity, id, businessId, null, existing.image_url);
        if (d1Reference ? updated?.success !== true : !updated.rows.length) return res.status(409).json({ error: "The image changed while removing it. Please retry." });
        if (d1Reference) await deleteD1StagingImageIfUnreferenced(req, existing.image_url, businessId);
        else await deleteManagedImageIfUnreferenced(existing.image_url, businessId);
        res.json({ success: true, imageUrl: "" });
    } catch (error) {
        console.error("Secure image removal error:", error.message);
        res.status(500).json({ error: "Could not remove this image." });
    }
}

function cleanQrMenuHeroImages(value) {
    if (!Array.isArray(value)) {
        throw Object.assign(new Error("Choose a valid set of QR menu hero images."), { status: 400 });
    }
    if (value.length > 6) {
        throw Object.assign(new Error("Add up to 6 QR menu hero images."), { status: 400 });
    }
    return value.map((entry) => {
        const image = String(entry || "");
        if (!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) {
            throw Object.assign(new Error("Choose JPG, PNG or WebP images for the QR menu hero."), { status: 400 });
        }
        if (Buffer.from(image.slice(image.indexOf(",") + 1), "base64").length > 200 * 1024) {
            throw Object.assign(new Error("Each QR menu hero image must be 200 KB or smaller after compression."), { status: 413 });
        }
        return image;
    });
}

function cleanMenuOptionSetIds(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.map(id => String(id || "").trim()).filter(id => /^[a-zA-Z0-9_-]{1,80}$/.test(id)))].slice(0, 30);
}

function cleanMenuTags(value) {
    const source = Array.isArray(value) ? value : String(value || "").split(/[;,]/);
    const seen = new Set();
    const tags = [];
    for (const entry of source) {
        const tag = String(entry || "").trim().replace(/\s+/g, " ").slice(0, 40);
        const key = tag.toLocaleLowerCase();
        if (!tag || seen.has(key)) continue;
        seen.add(key);
        tags.push(tag);
        if (tags.length >= 12) break;
    }
    return tags;
}

function cleanOrderOptions(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 30).map(set => ({
        setId: String(set?.setId || "").slice(0, 80),
        setName: String(set?.setName || "").trim().slice(0, 100),
        options: (Array.isArray(set?.options) ? set.options : []).slice(0, 50).map(option => ({
            id: String(option?.id || "").slice(0, 80),
            name: String(option?.name || "").trim().slice(0, String(set?.setId || "") === "__slash_custom_instruction__" ? 250 : 100),
            price: Math.max(0, Number(option?.price || 0))
        })).filter(option => option.name && Number.isFinite(option.price))
    })).filter(set => set.setName && set.options.length);
}

async function normalizeOrderItemOptions(db, businessId, menuItem, value, suppliedBasePrice, suppliedPrice) {
    const submitted = cleanOrderOptions(value);
    const menuSubmitted = [];
    const customizerMetadata = [];
    const customizerMetadataSeen = new Set();
    for (const set of submitted) {
        if (set.setId === "__slash_custom_instruction__") {
            if (customizerMetadataSeen.has(set.setId) || set.options.length !== 1) throw new Error("Add one valid cooking instruction or remove it.");
            customizerMetadataSeen.add(set.setId);
            const instruction = String(set.options[0].name || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 250);
            if (!instruction || !/^instruction_[a-z0-9_]{1,70}$/i.test(set.options[0].id)) throw new Error("Add one valid cooking instruction or remove it.");
            customizerMetadata.push({ setId: "__slash_custom_instruction__", setName: "Cooking Instruction", options: [{ id: set.options[0].id, name: instruction, price: 0 }] });
        } else if (set.setId === "__slash_back_order__") {
            if (customizerMetadataSeen.has(set.setId) || set.options.length !== 1 || set.options[0].id !== "back_order") throw new Error("Invalid Back Order selection.");
            customizerMetadataSeen.add(set.setId);
            customizerMetadata.push({ setId: "__slash_back_order__", setName: "Order Handling", options: [{ id: "back_order", name: "Back Order", price: 0 }] });
        } else {
            if (set.setId.startsWith("__slash_")) throw new Error("One of the selected options is not available for this item.");
            menuSubmitted.push(set);
        }
    }
    const assignedIds = Array.isArray(menuItem?.option_set_ids) ? menuItem.option_set_ids.map(String) : [];
    if (!assignedIds.length) {
        if (menuSubmitted.length) throw new Error("This item does not have those options available.");
        return { options: customizerMetadata, addOnPrice: 0 };
    }
    const settingsResult = await db.query("SELECT settings->'menuOptionSets' AS sets FROM app_settings WHERE business_id=$1", [businessId]);
    const allSets = Array.isArray(settingsResult.rows[0]?.sets) ? settingsResult.rows[0].sets : [];
    const configuredById = new Map(allSets.map(set => [String(set.id), set]));
    const configured = assignedIds.map(id => configuredById.get(id)).filter(Boolean);
    const selectedBySet = new Map(menuSubmitted.map(set => [String(set.setId), set]));
    const options = [];
    let addOnPrice = 0;
    for (const set of configured) {
        const selected = selectedBySet.get(String(set.id));
        const choices = Array.isArray(selected?.options) ? selected.options : [];
        const min = Math.max(0, Number(set.minSelections) || 0);
        const max = Math.max(1, Number(set.maxSelections) || 1);
        if (choices.length < min || choices.length > max) throw new Error(`Choose ${min === max ? min : `${min} to ${max}`} option${max === 1 ? "" : "s"} for ${set.name}.`);
        const authoritative = [];
        for (const choice of choices) {
            const saved = (set.options || []).find(option => String(option.id) === String(choice.id));
            if (!saved) throw new Error(`An option for ${set.name} is no longer available.`);
            const price = Math.max(0, Number(saved.price) || 0);
            addOnPrice += price;
            authoritative.push({ id: String(saved.id), name: String(saved.name), price });
        }
        if (authoritative.length) options.push({ setId: String(set.id), setName: String(set.name), options: authoritative });
        selectedBySet.delete(String(set.id));
    }
    if (selectedBySet.size) throw new Error("One of the selected options is not available for this item.");
    const basePrice = Number(suppliedBasePrice);
    const finalPrice = Number(suppliedPrice);
    if (Number.isFinite(basePrice) && Number.isFinite(finalPrice) && Math.abs((basePrice + addOnPrice) - finalPrice) > 0.02) {
        throw new Error("Item total does not match the selected option prices. Reopen the item and choose its options again.");
    }
    return { options: [...options, ...customizerMetadata], addOnPrice };
}

async function replaceMenuVariants(client, menuId, variants) {
    const businessId = Number(tenantContext.getStore()?.businessId || 0);
    if (!businessId) throw new Error("Business context is missing");

    const owner = await client.query(
        `SELECT id FROM menu WHERE id=$1 AND business_id=$2 LIMIT 1`,
        [menuId, businessId]
    );
    if (!owner.rows.length) throw new Error("Menu item not found for current business");

    await client.query(`DELETE FROM menu_variants WHERE menu_id=$1 AND business_id=$2`, [menuId, businessId]);
    for (const v of variants) {
        await client.query(`
            INSERT INTO menu_variants(menu_id,name,sku,price,unit,channel_prices,option_set_ids,available,business_id)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
        `, [menuId, v.name, v.sku, v.price, v.unit, JSON.stringify(v.channelPrices), JSON.stringify(v.optionSetIds), v.available, businessId]);
    }
}

app.post(
    "/api/menu",
    async (req, res) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const name = String(req.body.name || '').trim();
            const price = Number(req.body.price);
            const isOpenItem = req.body.isOpenItem === true || req.body.is_open_item === true;
            const category = String(req.body.category || '').trim();
            const nature = ['Goods','Service'].includes(req.body.nature) ? req.body.nature : 'Goods';
            const unit = String(req.body.unit || 'ea').trim() || 'ea';
            const available = req.body.available !== false;
            const kotGroupId = req.body.kotGroupId ? Number(req.body.kotGroupId) : null;
            const tax = normaliseTaxPayload(req.body);
            const taxMode = ['inclusive','exclusive'].includes(req.body.taxMode) ? req.body.taxMode : 'exclusive';
            const channelPrices = cleanChannelPrices(req.body.channelPrices);
            const variants = isOpenItem ? [] : cleanVariants(req.body.variants);
            const imageUrl = cleanMenuImage(req.body.imageUrl);
            const optionSetIds = isOpenItem ? [] : cleanMenuOptionSetIds(req.body.optionSetIds);
            const tags = cleanMenuTags(req.body.tags);
            const requestedSku = cleanMenuSku(req.body.sku);
            const sku = requestedSku || await generateUniqueMenuSku(client, Number(req.user.business_id));
            const description = String(req.body.description || "").trim().slice(0, 2000);
            if (!name || !Number.isFinite(price) || price < 0 || !category) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: "Name, price and category are required" });
            }
            const businessId = Number(req.user.business_id);
            const settingsResult = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
            const salesChannels = cleanMenuSalesChannels(req.body.salesChannels, settingsResult.rows[0]?.settings || {});
            const result = await client.query(`
                INSERT INTO menu(name,price,category,available,kot_group_id,nature,unit,tax_rate,cgst_rate,sgst_rate,igst_rate,tax_mode,tax_label,channel_prices,image_url,option_set_ids,business_id,sku,description,sales_channels,tags,is_open_item)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22)
                RETURNING *
            `, [name, price, category, available, kotGroupId, nature, unit, tax.taxRate, tax.cgstRate, tax.sgstRate, tax.igstRate, taxMode, tax.taxLabel, JSON.stringify(channelPrices), imageUrl, JSON.stringify(optionSetIds), businessId, sku, description, JSON.stringify(salesChannels), JSON.stringify(tags), isOpenItem]);
            await replaceMenuVariants(client, result.rows[0].id, variants);
            await client.query('COMMIT');
            res.status(201).json({ success: true, menu: result.rows[0] });
        } catch (e) {
            await client.query('ROLLBACK');
            console.error(e);
            const failure = menuSkuErrorResponse(e, "Failed to add menu item");
            res.status(failure.status).json({ error: failure.message });
        } finally { client.release(); }
    }
);

app.post("/api/menu/import", async (req, res) => {
    const rows = req.body?.items;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: "Choose at least one valid menu item to import." });
    if (rows.length > 500) return res.status(400).json({ error: "Import up to 500 menu items at a time." });
    const mode = ["insert", "update", "upsert"].includes(req.body?.mode) ? req.body.mode : "insert";

    const businessId = Number(req.user?.business_id);
    if (!Number.isInteger(businessId) || businessId <= 0) return res.status(403).json({ error: "A valid business account is required to import menu items." });
    const client = await pool.connect();
    const skipped = [];
    const warnings = [];
    const seenNames = new Set();
    const seenSkus = new Set();
    let imported = 0;
    let updated = 0;
    let categoriesCreated = 0;
    try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.business_id',$1,TRUE),set_config('app.system_mode','off',TRUE)`, [String(businessId)]);
        const channelSettingsResult = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
        const channelSettings = channelSettingsResult.rows[0]?.settings || {};
        const configuredOptionSets = Array.isArray(channelSettings.menuOptionSets) ? channelSettings.menuOptionSets : [];
        const validOptionSetIds = new Set(configuredOptionSets.map(set => String(set.id)));
        for (let index = 0; index < rows.length; index += 1) {
            const source = rows[index] && typeof rows[index] === "object" ? rows[index] : {};
            const name = String(source.name || "").trim();
            const category = String(source.category || "").trim();
            const price = Number(source.price);
            let requestedSku;
            try { requestedSku = cleanMenuSku(source.sku); }
            catch (error) {
                skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: error.message });
                continue;
            }
            if (!name || !category || !Number.isFinite(price) || price < 0) {
                skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "Item name, category and a non-negative price are required." });
                continue;
            }

            const nameKey = name.toLocaleLowerCase();
            if (seenNames.has(nameKey)) {
                skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "This item name appears more than once in the spreadsheet." });
                continue;
            }
            seenNames.add(nameKey);

            const existing = await client.query(
                `SELECT id,sku,description,tags,available,kot_group_id,nature,unit,tax_rate,cgst_rate,sgst_rate,igst_rate,tax_mode,tax_label,channel_prices,sales_channels,option_set_ids
                 FROM menu WHERE business_id=$1 AND LOWER(name)=LOWER($2) LIMIT 1`,
                [businessId, name]
            );
            const current = existing.rows[0] || null;
            if (current && mode === "insert") {
                skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "An item with this name already exists for this business." });
                continue;
            }
            if (!current && mode === "update") {
                skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "No existing item with this name was found to update." });
                continue;
            }

            const skuKey = requestedSku ? requestedSku.toLocaleUpperCase() : "";
            if (skuKey && seenSkus.has(skuKey)) {
                skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "This SKU appears more than once in the spreadsheet." });
                continue;
            }
            if (skuKey) {
                const duplicateSku = await client.query(
                    "SELECT id FROM menu WHERE business_id=$1 AND UPPER(sku)=UPPER($2) AND ($3::int IS NULL OR id<>$3) LIMIT 1",
                    [businessId, requestedSku, current?.id || null]
                );
                if (duplicateSku.rows.length) {
                    skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "This SKU is already assigned to another item in this cafe." });
                    continue;
                }
                seenSkus.add(skuKey);
            }

            let optionSetIds = Array.isArray(current?.option_set_ids) ? current.option_set_ids.map(String) : [];
            if (source.optionSetIds !== undefined) {
                if (!Array.isArray(source.optionSetIds)) {
                    skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "Item Options must be a list of saved option set IDs." });
                    continue;
                }
                optionSetIds = cleanMenuOptionSetIds(source.optionSetIds);
                if (optionSetIds.length !== source.optionSetIds.length || optionSetIds.some(id => !validOptionSetIds.has(id))) {
                    skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "One or more item option sets are invalid or no longer available." });
                    continue;
                }
            }

            let variants = null;
            if (source.variants !== undefined) {
                if (!Array.isArray(source.variants) || source.variants.length > 50 || source.variants.some(variant => !String(variant?.name || "").trim() || !Number.isFinite(Number(variant?.price)) || Number(variant.price) < 0)) {
                    skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "Variants need a name and a non-negative price; use up to 50 variants per item." });
                    continue;
                }
                const variantNames = source.variants.map(variant => String(variant.name).trim().toLocaleLowerCase());
                if (new Set(variantNames).size !== variantNames.length) {
                    skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: "Variant names must be unique for each item." });
                    continue;
                }
                try {
                    variants = cleanVariants(source.variants.map(variant => ({
                        ...variant,
                        sku: variant.sku ? cleanMenuSku(variant.sku) : null
                    })));
                } catch (error) {
                    skipped.push({ row: Number(source.rowNumber) || index + 2, name, reason: error.message });
                    continue;
                }
            }

            const categoryResult = await client.query(
                `SELECT id FROM menu_categories WHERE business_id=$1 AND LOWER(name)=LOWER($2) LIMIT 1`,
                [businessId, category]
            );
            if (!categoryResult.rows.length) {
                await client.query(
                    `INSERT INTO menu_categories(name,sort_order,active,business_id) VALUES($1,0,TRUE,$2)`,
                    [category, businessId]
                );
                categoriesCreated += 1;
            }

            const kotGroupId = current?.kot_group_id || null;

            const nature = ["Goods", "Service"].includes(source.nature) ? source.nature : current?.nature || "Goods";
            const unit = String(source.unit || current?.unit || "ea").trim().slice(0, 20) || "ea";
            const available = source.available === null || source.available === undefined ? current?.available !== false : source.available !== false;
            const taxSource = {
                ...source,
                taxRate: source.taxRate ?? current?.tax_rate ?? 5,
                cgstRate: source.taxRate === null || source.taxRate === undefined ? current?.cgst_rate : undefined,
                sgstRate: source.taxRate === null || source.taxRate === undefined ? current?.sgst_rate : undefined,
                igstRate: source.taxRate === null || source.taxRate === undefined ? current?.igst_rate : undefined,
                taxLabel: source.taxRate === null || source.taxRate === undefined ? current?.tax_label : undefined
            };
            const tax = normaliseTaxPayload(taxSource);
            const taxMode = ["inclusive", "exclusive"].includes(source.taxMode) ? source.taxMode : current?.tax_mode || "exclusive";
            const channelPrices = cleanChannelPrices({ ...(current?.channel_prices || {}), ...(source.channelPrices || {}) });
            const salesChannels = cleanMenuSalesChannels(source.salesChannels == null ? current?.sales_channels : source.salesChannels, channelSettings);
            const sku = requestedSku || current?.sku || await generateUniqueMenuSku(client, businessId);
            const description = String(source.description || current?.description || "").trim().slice(0, 2000);
            const tags = cleanMenuTags(source.tags === undefined ? current?.tags : source.tags);
            if (current) {
                await client.query(`
                    UPDATE menu SET name=$1,price=$2,category=$3,available=$4,kot_group_id=$5,nature=$6,unit=$7,
                        tax_rate=$8,cgst_rate=$9,sgst_rate=$10,igst_rate=$11,tax_mode=$12,tax_label=$13,channel_prices=$14,sku=$15,description=$16,sales_channels=$17,option_set_ids=$18,tags=$19::jsonb
                    WHERE id=$20 AND business_id=$21
                `, [name, price, category, available, kotGroupId, nature, unit, tax.taxRate, tax.cgstRate, tax.sgstRate, tax.igstRate, taxMode, tax.taxLabel, JSON.stringify(channelPrices), sku, description, JSON.stringify(salesChannels), JSON.stringify(optionSetIds), JSON.stringify(tags), current.id, businessId]);
                if (variants !== null) await replaceMenuVariants(client, current.id, variants);
                updated += 1;
            } else {
                const inserted = await client.query(`
                    INSERT INTO menu(name,price,category,available,kot_group_id,nature,unit,tax_rate,cgst_rate,sgst_rate,igst_rate,tax_mode,tax_label,channel_prices,business_id,sku,description,sales_channels,option_set_ids,tags)
                    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb)
                    RETURNING id
                `, [name, price, category, available, kotGroupId, nature, unit, tax.taxRate, tax.cgstRate, tax.sgstRate, tax.igstRate, taxMode, tax.taxLabel, JSON.stringify(channelPrices), businessId, sku, description, JSON.stringify(salesChannels), JSON.stringify(optionSetIds), JSON.stringify(tags)]);
                if (variants !== null) await replaceMenuVariants(client, inserted.rows[0].id, variants);
                imported += 1;
            }
        }
        await client.query("COMMIT");
        res.status(201).json({ success: true, imported, updated, categoriesCreated, skipped, warnings });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("Menu import error:", error);
        const failure = menuSkuErrorResponse(error, "Menu import failed");
        res.status(failure.status).json({ error: failure.message });
    } finally {
        client.release();
    }
});

app.put(
    "/api/menu/:id",
    async (req, res) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const name = String(req.body.name || '').trim();
            const price = Number(req.body.price);
            const category = String(req.body.category || '').trim();
            const nature = ['Goods','Service'].includes(req.body.nature) ? req.body.nature : 'Goods';
            const unit = String(req.body.unit || 'ea').trim() || 'ea';
            const tax = normaliseTaxPayload(req.body);
            const taxMode = ['inclusive','exclusive'].includes(req.body.taxMode) ? req.body.taxMode : 'exclusive';
            const channelPrices = cleanChannelPrices(req.body.channelPrices);
            const requestedIsOpenItem = req.body.isOpenItem ?? req.body.is_open_item;
            const variants = cleanVariants(req.body.variants);
            const currentImage = await client.query("SELECT image_url,sku,description,tags,sales_channels,kot_group_id,is_open_item FROM menu WHERE id=$1 AND business_id=$2 FOR UPDATE", [req.params.id, Number(req.user.business_id)]);
            if (!currentImage.rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Menu item not found" }); }
            const isOpenItem = requestedIsOpenItem === undefined ? currentImage.rows[0].is_open_item === true : requestedIsOpenItem === true;
            const savedVariants = isOpenItem ? [] : variants;
            const kotGroupId = req.body.kotGroupId === undefined ? currentImage.rows[0].kot_group_id : (req.body.kotGroupId ? Number(req.body.kotGroupId) : null);
            const settingsResult = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [Number(req.user.business_id)]);
            const salesChannels = cleanMenuSalesChannels(req.body.salesChannels === undefined ? currentImage.rows[0].sales_channels : req.body.salesChannels, settingsResult.rows[0]?.settings || {});
            const imageUrl = cleanMenuImage(req.body.imageUrl, currentImage.rows[0].image_url);
            const optionSetIds = isOpenItem ? [] : cleanMenuOptionSetIds(req.body.optionSetIds);
            const sku = req.body.sku === undefined ? currentImage.rows[0].sku : cleanMenuSku(req.body.sku) || await generateUniqueMenuSku(client, Number(req.user.business_id));
            const description = req.body.description === undefined ? currentImage.rows[0].description : String(req.body.description || "").trim().slice(0, 2000);
            const tags = req.body.tags === undefined ? cleanMenuTags(currentImage.rows[0].tags) : cleanMenuTags(req.body.tags);
            if (!name || !Number.isFinite(price) || price < 0 || !category) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: "Name, price and category are required" });
            }
            const result = await client.query(`
                UPDATE menu SET name=$1, price=$2, category=$3, kot_group_id=$4,
                    nature=$5, unit=$6, tax_rate=$7, cgst_rate=$8, sgst_rate=$9, igst_rate=$10,
                    tax_mode=$11, tax_label=$12, channel_prices=$13, image_url=$14, option_set_ids=$15, sku=$16, description=$17, sales_channels=$18,tags=$19::jsonb,is_open_item=$20
                WHERE id=$21 AND business_id=$22 RETURNING *
            `, [name, price, category, kotGroupId, nature, unit, tax.taxRate, tax.cgstRate, tax.sgstRate, tax.igstRate, taxMode, tax.taxLabel, JSON.stringify(channelPrices), imageUrl, JSON.stringify(optionSetIds), sku, description, JSON.stringify(salesChannels), JSON.stringify(tags), isOpenItem, req.params.id, Number(req.user.business_id)]);
            if (!result.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: "Menu item not found" });
            }
            await replaceMenuVariants(client, req.params.id, savedVariants);
            await client.query('COMMIT');
            res.json({ success: true, menu: result.rows[0] });
        } catch (e) {
            await client.query('ROLLBACK');
            console.error(e);
            const failure = menuSkuErrorResponse(e, "Failed to update menu item");
            res.status(failure.status).json({ error: failure.message });
        } finally { client.release(); }
    }
);


app.patch("/api/menu/:id/prices", async (req, res) => {
    const id = Number(req.params.id);
    const businessId = Number(req.user.business_id);
    const price = Number(req.body.price);
    const channelPrices = cleanChannelPrices(req.body.channelPrices);
    const variantPrices = Array.isArray(req.body.variants) ? req.body.variants : [];
    if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(price) || price < 0) {
        return res.status(400).json({ error: "Enter a valid item price" });
    }
    if (variantPrices.some(row => !Number.isInteger(Number(row.id)) || !Number.isFinite(Number(row.price)) || Number(row.price) < 0 ||
        (row.channelPrices && Object.values(row.channelPrices).some(value => !Number.isFinite(Number(value)) || Number(value) < 0)))) {
        return res.status(400).json({ error: "Enter valid prices for every variant" });
    }
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const result = await client.query(
            "UPDATE menu SET price=$1, channel_prices=$2 WHERE id=$3 AND business_id=$4 RETURNING id, price, channel_prices",
            [price, JSON.stringify(channelPrices), id, businessId]
        );
        if (!result.rows.length) {
            await client.query("ROLLBACK");
            return res.status(404).json({ error: "Menu item not found" });
        }
        for (const variant of variantPrices) {
            const hasChannelPrices = Object.prototype.hasOwnProperty.call(variant, "channelPrices");
            const updated = hasChannelPrices
                ? await client.query(
                    "UPDATE menu_variants SET price=$1, channel_prices=$2::jsonb, updated_at=CURRENT_TIMESTAMP WHERE id=$3 AND menu_id=$4 AND business_id=$5 RETURNING id",
                    [Number(variant.price), JSON.stringify(cleanChannelPrices(variant.channelPrices)), Number(variant.id), id, businessId]
                )
                : await client.query(
                    "UPDATE menu_variants SET price=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2 AND menu_id=$3 AND business_id=$4 RETURNING id",
                    [Number(variant.price), Number(variant.id), id, businessId]
                );
            if (!updated.rows.length) throw Object.assign(new Error("A menu variant could not be found"), { status: 400 });
        }
        await client.query("COMMIT");
        res.json({ success: true, menu: result.rows[0] });
    } catch (error) {
        await client.query("ROLLBACK");
        res.status(error.status || 500).json({ error: error.status ? error.message : "Could not update menu prices" });
    } finally {
        client.release();
    }
});

app.patch("/api/menu/:id/qr-stock", async (req, res) => {
    const id = Number(req.params.id);
    const businessId = Number(req.user.business_id);
    if (!Number.isInteger(id) || id <= 0 || typeof req.body.inStock !== "boolean") {
        return res.status(400).json({ error: "Choose whether this item is in stock for the QR menu" });
    }
    try {
        const result = await pool.query(
            "UPDATE menu SET qr_available=$1 WHERE id=$2 AND business_id=$3 RETURNING id, qr_available",
            [req.body.inStock, id, businessId]
        );
        if (!result.rows.length) return res.status(404).json({ error: "Menu item not found" });
        res.json({ success: true, item: result.rows[0] });
    } catch (error) {
        console.error("Update QR menu stock error:", error);
        res.status(500).json({ error: "Could not update QR menu stock" });
    }
});

app.get("/api/menu/:id/variants", async (req,res)=>{
    try {
        const businessId = Number(req.user.business_id);
        const r = await pool.query(`
            SELECT mv.*
            FROM menu_variants mv
            INNER JOIN menu m ON m.id=mv.menu_id AND m.business_id=$2
            WHERE mv.menu_id=$1 AND mv.business_id=$2
            ORDER BY mv.id
        `, [req.params.id, businessId]);
        res.json(r.rows);
    } catch(e){ res.status(500).json({error:"Failed to load variants"}); }
});

app.delete(
    "/api/menu/:id",
    async (req, res) => {

        try {

            const result =
                await pool.query(
                    `
                    UPDATE menu
                    SET available = false
                    WHERE id = $1
                      AND business_id = $2
                    RETURNING *
                    `,
                    [req.params.id, Number(req.user.business_id)]
                );

            if (!result.rows.length) {

                return res.status(404).json({
                    error: "Menu item not found"
                });

            }

            res.json({
                success: true,
                menu: result.rows[0]
            });

        } catch (e) {

            res.status(500).json({
                error:
                    "Failed to disable menu item"
            });

        }

    }
);


app.put(
    "/api/menu/:id/enable",
    async (req, res) => {

        try {

            const result =
                await pool.query(
                    `
                    UPDATE menu
                    SET available = true
                    WHERE id = $1
                      AND business_id = $2
                    RETURNING *
                    `,
                    [req.params.id, Number(req.user.business_id)]
                );

            if (!result.rows.length) {

                return res.status(404).json({
                    error: "Menu item not found"
                });

            }

            res.json({
                success: true,
                menu: result.rows[0]
            });

        } catch (e) {

            res.status(500).json({
                error:
                    "Failed to enable menu item"
            });

        }

    }
);


// =====================================================
// TABLES
// =====================================================

async function readRestaurantTableSettings(db, businessId, lock = false) {
    const result = await db.query(
        `SELECT settings FROM app_settings WHERE business_id=$1${lock ? " FOR UPDATE" : ""}`,
        [Number(businessId)]
    );
    return result.rows[0]?.settings || {};
}

async function saveRestaurantTableMetadata(db, businessId, tableNumber, metadata, previousTableNumber = "") {
    const settings = await readRestaurantTableSettings(db, businessId, true);
    const tableMetadata = settings.restaurantTableMetadata && typeof settings.restaurantTableMetadata === "object" && !Array.isArray(settings.restaurantTableMetadata)
        ? { ...settings.restaurantTableMetadata }
        : {};
    if (previousTableNumber) delete tableMetadata[String(previousTableNumber)];
    if (metadata) tableMetadata[String(tableNumber)] = metadata;
    else delete tableMetadata[String(tableNumber)];
    await db.query(`
        INSERT INTO app_settings(id,business_id,settings,updated_at)
        VALUES($1,$1,$2::jsonb,CURRENT_TIMESTAMP)
        ON CONFLICT(business_id) DO UPDATE
        SET settings=COALESCE(app_settings.settings,'{}'::jsonb) || EXCLUDED.settings,
            updated_at=CURRENT_TIMESTAMP
    `, [Number(businessId), JSON.stringify({ restaurantTableMetadata: tableMetadata })]);
}

async function validateRestaurantTableArea(db, businessId, areaId) {
    const normalizedAreaId = String(areaId || "").trim().slice(0, 80);
    if (!normalizedAreaId) return "";
    const settings = await readRestaurantTableSettings(db, businessId);
    const areas = Array.isArray(settings.tableAreas) ? settings.tableAreas : [];
    if (!areas.some(area => String(area?.id || "") === normalizedAreaId)) {
        throw Object.assign(new Error("Choose a valid table area from Settings."), { status: 400 });
    }
    return normalizedAreaId;
}

app.get(
    "/api/tables",
    async (req, res) => {
        try {
            const businessId = Number(req.user.business_id);
            const result = await pool.query(`
                WITH due_reservations AS (
                    UPDATE reservations
                    SET status='Arrived'
                    WHERE business_id=$1
                      AND status='Confirmed'
                      AND table_number IS NOT NULL
                      AND (reservation_date + reservation_time) <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')
                    RETURNING business_id,table_number
                ), due_tables AS (
                    SELECT DISTINCT t.id,t.business_id,t.table_number
                    FROM restaurant_tables t
                    JOIN due_reservations due
                      ON due.business_id=t.business_id AND due.table_number=t.table_number
                    WHERE t.business_id=$1
                ), marked_occupied AS (
                    UPDATE restaurant_tables t
                    SET status='Occupied'
                    FROM due_tables due
                    WHERE t.id=due.id AND t.business_id=$1 AND t.status<>'Occupied'
                    RETURNING t.id
                ), availability_repair AS (
                    UPDATE restaurant_tables t
                    SET status='Available'
                    WHERE t.business_id=$1 AND LOWER(COALESCE(t.status,''))='occupied'
                      AND NOT EXISTS (SELECT 1 FROM due_tables due WHERE due.id=t.id)
                      AND NOT EXISTS (
                          SELECT 1 FROM orders o
                          WHERE o.business_id=t.business_id
                            AND (o.table_number::text=t.table_number::text OR (t.table_number::text !~ '^[0-9]+$' AND o.table_number::text=t.id::text))
                            AND LOWER(COALESCE(o.status,'')) NOT IN ('completed','cancelled')
                      )
                      AND (
                          SELECT LOWER(COALESCE(latest.status,''))
                          FROM orders latest
                          WHERE latest.business_id=t.business_id
                            AND (latest.table_number::text=t.table_number::text OR (t.table_number::text !~ '^[0-9]+$' AND latest.table_number::text=t.id::text))
                          ORDER BY latest.updated_at DESC NULLS LAST, latest.id DESC
                          LIMIT 1
                      ) IN ('completed','cancelled')
                    RETURNING t.id
                ), table_settings AS (
                    SELECT settings->'restaurantTableMetadata' AS metadata,
                           settings->'tableAreas' AS areas
                    FROM app_settings
                    WHERE business_id=$1
                    LIMIT 1
                )
                SELECT COALESCE(json_agg(json_build_object(
                           'id',t.id,
                           'table_number',t.table_number,
                           'capacity',t.capacity,
                           'status',CASE
                               WHEN due.id IS NOT NULL THEN 'Occupied'
                               WHEN repaired.id IS NOT NULL THEN 'Available'
                               ELSE t.status
                           END
                       ) ORDER BY t.id),'[]'::json) AS tables,
                       COALESCE((SELECT metadata FROM table_settings),'{}'::jsonb) AS table_metadata,
                       COALESCE((SELECT areas FROM table_settings),'[]'::jsonb) AS table_areas
                FROM restaurant_tables t
                LEFT JOIN due_tables due ON due.id=t.id
                LEFT JOIN availability_repair repaired ON repaired.id=t.id
                WHERE t.business_id=$1
            `, [businessId]);
            const row = result.rows[0] || {};
            const tables = Array.isArray(row.tables) ? row.tables : [];
            const metadata = row.table_metadata && typeof row.table_metadata === "object" && !Array.isArray(row.table_metadata)
                ? row.table_metadata
                : {};
            const areas = Array.isArray(row.table_areas) ? row.table_areas : [];
            res.json(tables.map(table => {
                const saved = metadata[String(table.table_number)] || {};
                const areaId = String(saved.areaId || "");
                const area = areas.find(entry => String(entry?.id || "") === areaId);
                return {
                    ...table,
                    area_id: areaId,
                    area_name: String(area?.name || ""),
                    is_temporary: saved.isTemporary === true,
                    server_name: String(saved.serverName || ""),
                    temporary_created_at: saved.isTemporary === true ? String(saved.createdAt || "") : ""
                };
            }));
        } catch (e) {
            console.error("Table list failed:", e);
            res.status(500).json({ error: "Failed to load tables" });
        }
    }
);


app.post(
    "/api/tables",
    async (req, res) => {
        let client;
        try {
            const businessId = Number(req.user.business_id);
            const enteredName = String(req.body.tableNumber || req.body.table_number || "").trim();
            const c = Number(req.body.capacity) || 4;
            const isTemporary = req.body.isTemporary === true;
            const adhocSuffix = enteredName.replace(/^adhoc(?:\s+|$)/i, "").trim();
            const n = (isTemporary ? `Adhoc ${adhocSuffix}` : enteredName).slice(0, 80);
            if (!enteredName || (isTemporary && !adhocSuffix)) return res.status(400).json({ error: isTemporary ? "Enter a custom name after Adhoc." : "Table number is required" });
            if (!Number.isInteger(c) || c < 1 || c > 100) return res.status(400).json({ error: "Guest count must be between 1 and 100." });

            client = await pool.connect();
            await client.query("BEGIN");
            const areaId = await validateRestaurantTableArea(client, businessId, req.body.areaId);
            const result = await client.query(`
                INSERT INTO restaurant_tables (table_number, capacity, status, business_id)
                VALUES ($1,$2,'Available',$3)
                RETURNING *
            `, [n, c, businessId]);
            if (areaId || isTemporary) {
                await saveRestaurantTableMetadata(client, businessId, n, {
                    ...(areaId ? { areaId } : {}),
                    ...(isTemporary ? { isTemporary: true, serverName: String(req.body.serverName || "SYSTEM").trim().slice(0, 160) || "SYSTEM", createdAt: new Date().toISOString() } : {})
                });
            }
            await client.query("COMMIT");
            res.status(201).json({ success: true, table: { ...result.rows[0], area_id: areaId, is_temporary: isTemporary, server_name: isTemporary ? String(req.body.serverName || "SYSTEM") : "" } });
        } catch (e) {
            if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
            if (e.status) return res.status(e.status).json({ error: e.message });
            if (e.code === "23505") return res.status(409).json({ error: "Table number already exists" });
            res.status(500).json({ error: "Failed to add table" });
        } finally {
            client?.release();
        }
    }
);


app.put(
    "/api/tables/:id",
    async (req, res) => {
        let client;
        try {
            const businessId = Number(req.user.business_id);
            const n = String(req.body.tableNumber || req.body.table_number || "").trim().slice(0, 80);
            const c = Number(req.body.capacity) || 4;
            if (!n) return res.status(400).json({ error: "Table number is required" });
            if (!Number.isInteger(c) || c < 1 || c > 100) return res.status(400).json({ error: "Seating capacity must be between 1 and 100." });

            client = await pool.connect();
            await client.query("BEGIN");
            const currentResult = await client.query(`SELECT * FROM restaurant_tables WHERE id=$1 AND business_id=$2 FOR UPDATE`, [req.params.id, businessId]);
            const current = currentResult.rows[0];
            if (!current) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Table not found" }); }
            const settings = await readRestaurantTableSettings(client, businessId, true);
            const oldMeta = settings.restaurantTableMetadata?.[String(current.table_number)] || {};
            const areaId = await validateRestaurantTableArea(client, businessId, req.body.areaId);
            const serverName = Object.prototype.hasOwnProperty.call(req.body || {}, "serverName")
                ? String(req.body.serverName || "").trim().slice(0, 160)
                : String(oldMeta.serverName || "").trim().slice(0, 160);
            const result = await client.query(`
                UPDATE restaurant_tables
                SET table_number = $1, capacity = $2
                WHERE id = $3 AND business_id = $4
                RETURNING *
            `, [n, c, req.params.id, businessId]);
            const nextMeta = {
                ...(areaId ? { areaId } : {}),
                ...(serverName ? { serverName } : {}),
                ...(oldMeta.isTemporary === true ? { isTemporary: true, serverName: serverName || "SYSTEM", createdAt: String(oldMeta.createdAt || new Date().toISOString()) } : {})
            };
            await saveRestaurantTableMetadata(client, businessId, n, Object.keys(nextMeta).length ? nextMeta : null, String(current.table_number));
            await client.query("COMMIT");
            res.json({ success: true, table: result.rows[0] });
        } catch (e) {
            if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
            if (e.status) return res.status(e.status).json({ error: e.message });
            if (e.code === "23505") return res.status(409).json({ error: "Table number already exists" });
            res.status(500).json({ error: "Failed to update table" });
        } finally {
            client?.release();
        }
    }
);


app.put(
    "/api/tables/:id/status",
    async (req, res) => {
        try {
            const allowed = ["Available", "Occupied", "Reserved"];
            if (!allowed.includes(req.body.status)) return res.status(400).json({ error: "Invalid table status" });

            const result = await pool.query(`
                UPDATE restaurant_tables
                SET status = $1
                WHERE id = $2 AND business_id = $3
                RETURNING *
            `, [req.body.status, req.params.id, Number(req.user.business_id)]);

            if (!result.rows.length) return res.status(404).json({ error: "Table not found" });
            res.json({ success: true, table: result.rows[0] });
        } catch (e) {
            res.status(500).json({ error: "Failed to update table status" });
        }
    }
);


app.delete(
    "/api/tables/:id",
    async (req, res) => {
        try {
            const businessId = Number(req.user.business_id);
            const tableResult = await pool.query(`
                SELECT * FROM restaurant_tables
                WHERE id = $1 AND business_id = $2
            `, [req.params.id, businessId]);

            if (!tableResult.rows.length) return res.status(404).json({ error: "Table not found" });
            const table = tableResult.rows[0];
            if (table.status === "Occupied") {
                return res.status(400).json({ error: `${table.table_number} is currently occupied. Please make it Available before deleting.` });
            }

            const tableSettings = await readRestaurantTableSettings(pool, businessId);
            const tableMeta = tableSettings.restaurantTableMetadata?.[String(table.table_number)] || {};
            if (tableMeta.isTemporary === true) {
                const active = await pool.query(`
                    SELECT 1 FROM orders WHERE business_id=$1 AND table_number::text=$2
                      AND LOWER(COALESCE(status,'')) NOT IN ('completed','cancelled') LIMIT 1
                `, [businessId, String(table.table_number)]);
                if (active.rows.length) return res.status(400).json({ error: "This adhoc table still has an active order." });
                const client = await pool.connect();
                try {
                    await client.query("BEGIN");
                    await client.query(`DELETE FROM restaurant_tables WHERE id=$1 AND business_id=$2`, [req.params.id, businessId]);
                    await saveRestaurantTableMetadata(client, businessId, String(table.table_number), null);
                    await client.query("COMMIT");
                } catch (error) {
                    try { await client.query("ROLLBACK"); } catch (_) {}
                    throw error;
                } finally { client.release(); }
                return res.json({ success: true, table });
            }

            const orders = await pool.query(`
                SELECT COUNT(*) AS count
                FROM orders
                WHERE table_number = $1 AND business_id = $2
            `, [table.table_number, businessId]);
            if (Number(orders.rows[0].count) > 0) {
                return res.status(400).json({ error: `${table.table_number} has existing orders. It cannot be deleted because historical order data must be preserved.` });
            }

            const reservations = await pool.query(`
                SELECT COUNT(*) AS count
                FROM reservations
                WHERE table_number = $1 AND business_id = $2
            `, [table.table_number, businessId]);
            if (Number(reservations.rows[0].count) > 0) {
                return res.status(400).json({ error: `${table.table_number} has reservation records. It cannot be deleted.` });
            }

            await pool.query(`DELETE FROM restaurant_tables WHERE id = $1 AND business_id = $2`, [req.params.id, businessId]);
            res.json({ success: true, table });
        } catch (e) {
            console.error(e);
            res.status(500).json({ error: "Failed to delete table" });
        }
    }
);


// =====================================================
// ORDERS
// =====================================================

function orderActivityActorLabel(req) {
    return String(req?.user?.display_name || req?.user?.username || "Staff").trim().slice(0, 160) || "Staff";
}

async function recordOrderActivity(db, orderId, eventType, description, req) {
    const businessId = Number(req?.user?.business_id || 0);
    if (!businessId || !Number(orderId)) return;
    const actor = orderActivityActorLabel(req);
    await db.query(`
        INSERT INTO order_activity(order_id,event_type,description,actor,business_id,actor_user_id)
        SELECT o.id,$2,$3,$4,$5,$6
        FROM orders o
        WHERE o.id=$1 AND o.business_id=$5
    `, [Number(orderId), String(eventType).slice(0, 100), String(description || ""), actor, businessId, Number(req?.user?.id) || null]);
}

async function createKOTForOrder(db, businessId, orderId, { queueDevicePrint = true } = {}) {
    const items = await db.query(`
        SELECT oi.id AS order_item_id,oi.menu_id,oi.item_name,oi.quantity,oi.options,m.category,m.kot_group_id
        FROM order_items oi
        LEFT JOIN menu m ON m.id=oi.menu_id AND m.business_id=$2
        WHERE oi.order_id=$1
          AND NOT EXISTS (SELECT 1 FROM kot k WHERE k.business_id=$2 AND k.order_item_id=oi.id)
        ORDER BY oi.id
    `, [Number(orderId), Number(businessId)]);
    if (!items.rows.length) return 0;
    const groups = await db.query(`SELECT id,category_names,item_ids,sort_order FROM kot_groups WHERE business_id=$1 AND active=TRUE ORDER BY sort_order,id`, [Number(businessId)]);
    const activeGroupIds = new Set(groups.rows.map(group => Number(group.id)));
    const ticketSequenceResult = await db.query(`SELECT COALESCE(MAX(ticket_number),0)+1 AS ticket_number FROM kot WHERE business_id=$1`, [Number(businessId)]);
    const ticketNumber = await nextBusinessSequenceNumber(db, businessId, "kot", Number(ticketSequenceResult.rows[0]?.ticket_number || 1));
    const values=[];
    const rows=items.rows.map((item,index)=>{
        const itemRoute=groups.rows.find(group=>Number(item.menu_id)>0&&Array.isArray(group.item_ids)&&group.item_ids.map(Number).includes(Number(item.menu_id)));
        const categoryRoute=groups.rows.find(group=>item.category&&Array.isArray(group.category_names)&&group.category_names.some(category=>String(category).toLowerCase()===String(item.category).toLowerCase()));
        const legacyGroup=activeGroupIds.has(Number(item.kot_group_id))?Number(item.kot_group_id):null;
        const groupId=Number(itemRoute?.id||categoryRoute?.id||legacyGroup)||null;
        const offset=index*8;
        values.push(Number(orderId),String(item.item_name||"Item"),Number(item.quantity||0),"Pending",groupId,JSON.stringify(item.options||[]),Number(item.order_item_id),ticketNumber);
        return `($${offset+1},$${offset+2},$${offset+3},$${offset+4},$${offset+5},$${offset+6}::jsonb,$${offset+7},$${offset+8})`;
    });
    await db.query(`INSERT INTO kot(order_id,item_name,quantity,status,kot_group_id,options,order_item_id,ticket_number) VALUES ${rows.join(",")}`,values);
    if (queueDevicePrint) {
        const devicePrinting = await db.query(
            "SELECT enabled FROM kot_device_print_hosts WHERE business_id=$1 LIMIT 1",
            [Number(businessId)]
        );
        if (devicePrinting.rows[0]?.enabled === true) {
            await db.query(`
                INSERT INTO kot_device_print_jobs(business_id,order_id,ticket_number)
                VALUES($1,$2,$3)
                ON CONFLICT(business_id,order_id,ticket_number) DO NOTHING
            `, [Number(businessId), Number(orderId), ticketNumber]);
        }
    }
    return { count: items.rows.length, ticketNumber };
}

function canonicalKotLineValue(value) {
    if (Array.isArray(value)) return value.map(canonicalKotLineValue);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalKotLineValue(value[key])]));
    }
    return value ?? null;
}

function kotLineIdentity(item) {
    const menuId = Number(item.menu_id ?? item.menuId) || null;
    const variantId = Number(item.variant_id ?? item.variantId) || null;
    const openItemName = item.is_open_item === true || item.isOpenItem === true
        ? String(item.item_name ?? item.name ?? "").trim().toLocaleLowerCase()
        : null;
    return JSON.stringify([menuId, variantId, openItemName, canonicalKotLineValue(item.options || [])]);
}

async function replaceOrderItemsPreservingKOT(db, businessId, orderId, items, { createMissingTickets = false, queueDevicePrint = true, itemCancellationReasons = [], allowedCancellationReasons = [] } = {}) {
    const oldItems = await db.query(
        "SELECT oi.id,oi.menu_id,oi.variant_id,oi.item_name,oi.quantity,oi.options,m.is_open_item FROM order_items oi LEFT JOIN menu m ON m.id=oi.menu_id AND m.business_id=$2 WHERE oi.order_id=$1 AND oi.business_id=$2 ORDER BY oi.id FOR UPDATE OF oi",
        [Number(orderId), Number(businessId)]
    );
    const oldItemsById = new Map(oldItems.rows.map(item => [Number(item.id), item]));
    const oldQuantitiesByIdentity = new Map();
    const newQuantitiesByIdentity = new Map();
    for (const oldItem of oldItems.rows) {
        const identity = kotLineIdentity(oldItem);
        oldQuantitiesByIdentity.set(identity, (oldQuantitiesByIdentity.get(identity) || 0) + Math.max(0, Number(oldItem.quantity) || 0));
    }
    for (const item of items) {
        const identity = kotLineIdentity(item);
        newQuantitiesByIdentity.set(identity, (newQuantitiesByIdentity.get(identity) || 0) + Math.max(0, Number(item.quantity) || 0));
    }
    const removedQuantitiesByIdentity = new Map();
    for (const [identity, oldQuantity] of oldQuantitiesByIdentity) {
        const removedQuantity = Math.max(0, oldQuantity - (newQuantitiesByIdentity.get(identity) || 0));
        if (removedQuantity > 0) removedQuantitiesByIdentity.set(identity, removedQuantity);
    }
    const cancellationReasonRows = [];
    for (const entry of (Array.isArray(itemCancellationReasons) ? itemCancellationReasons : [])) {
        let oldItem = oldItemsById.get(Number(entry?.orderItemId ?? entry?.order_item_id));
        if (!oldItem && (entry?.menuId ?? entry?.menu_id) !== undefined && (entry?.itemName ?? entry?.item_name)) {
            const reasonIdentity = kotLineIdentity({
                menu_id: entry.menuId ?? entry.menu_id,
                variant_id: entry.variantId ?? entry.variant_id,
                item_name: entry.itemName ?? entry.item_name,
                options: entry.options || []
            });
            oldItem = oldItems.rows.find(item => kotLineIdentity(item) === reasonIdentity) || null;
        }
        if (!oldItem) continue; // A retry may carry IDs from item rows replaced by an earlier successful write.
        const identity = kotLineIdentity(oldItem);
        if (!(removedQuantitiesByIdentity.get(identity) > 0)) continue; // Ignore stale reasons when this save removes nothing from that line.
        const reason = String(entry?.reason || "").trim().slice(0, 120);
        const quantity = Number(entry?.quantity ?? 1);
        if (!reason || !allowedCancellationReasons.includes(reason) || !Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
            throw Object.assign(new Error("Choose a valid cancellation reason for each removed item."), { status: 400 });
        }
        cancellationReasonRows.push({ identity, itemName: String(oldItem.item_name || "Item"), reason, quantity });
    }
    const cancellationEvents = [];
    for (const [identity, removedQuantity] of removedQuantitiesByIdentity) {
        const providedReasons = cancellationReasonRows.filter(row => row.identity === identity);
        const reasonQuantity = providedReasons.reduce((sum, row) => sum + row.quantity, 0);
        if (reasonQuantity < removedQuantity) {
            throw Object.assign(new Error("Choose a cancellation reason before removing or reducing a saved order item."), { status: 400 });
        }
        let reasonsNeeded = removedQuantity;
        const reasons = [];
        for (const row of providedReasons) {
            if (reasonsNeeded <= 0) break;
            const quantity = Math.min(row.quantity, reasonsNeeded);
            reasons.push({ ...row, quantity });
            reasonsNeeded -= quantity;
        }
        cancellationEvents.push({ itemName: reasons[0]?.itemName || oldItems.rows.find(row => kotLineIdentity(row) === identity)?.item_name || "Item", quantity: removedQuantity, reasons });
    }
    const oldTickets = await db.query(
        "SELECT id,order_item_id,quantity,cancelled_quantity FROM kot WHERE order_id=$1 AND business_id=$2 AND order_item_id IS NOT NULL ORDER BY id FOR UPDATE",
        [Number(orderId), Number(businessId)]
    );
    const ticketsByIdentity = new Map();
    for (const ticket of oldTickets.rows) {
        const oldItem = oldItemsById.get(Number(ticket.order_item_id));
        if (!oldItem) continue;
        const key = kotLineIdentity(oldItem);
        if (!ticketsByIdentity.has(key)) ticketsByIdentity.set(key, []);
        ticketsByIdentity.get(key).push(ticket);
    }
    if (oldTickets.rows.length) {
        await db.query("UPDATE kot SET order_item_id=NULL WHERE order_id=$1 AND business_id=$2 AND order_item_id IS NOT NULL", [Number(orderId), Number(businessId)]);
    }
    await db.query("DELETE FROM order_items WHERE order_id=$1 AND business_id=$2", [Number(orderId), Number(businessId)]);

    const values = [];
    const valueRows = items.map((item, index) => {
        const offset = index * 14;
        values.push(orderId,item.menuId,item.variantId,item.name,item.price,item.quantity,item.price*item.quantity,item.unit,item.taxRate,item.taxMode,JSON.stringify(item.options || []),item.itemDiscountRuleId||null,item.itemDiscountAmount||0,item.itemDiscountRuleName||null);
        return `($${offset+1},$${offset+2},$${offset+3},$${offset+4},$${offset+5},$${offset+6},$${offset+7},$${offset+8},$${offset+9},$${offset+10},$${offset+11}::jsonb,$${offset+12},$${offset+13},$${offset+14})`;
    });
    const inserted = await db.query(`
        INSERT INTO order_items(order_id,menu_id,variant_id,item_name,price,quantity,line_total,unit,tax_rate,tax_mode,options,item_discount_rule_id,item_discount_amount,item_discount_name)
        VALUES ${valueRows.join(",")}
        RETURNING id,menu_id,variant_id,item_name,quantity,options,item_discount_rule_id,item_discount_amount,item_discount_name
    `, values);

    const matchedTicketIds = new Set();
    for (const newItem of inserted.rows) {
        const candidates = ticketsByIdentity.get(kotLineIdentity(newItem));
        const ticket = candidates?.shift();
        if (!ticket) continue;
        const previousQuantity = Math.max(0, Number(ticket.quantity) || 0);
        if (previousQuantity === 0 && Number(ticket.cancelled_quantity || 0) > 0) {
            candidates.unshift(ticket);
            continue;
        }
        const nextQuantity = Math.max(0, Number(newItem.quantity) || 0);
        const cancelledQuantity = Math.max(0, Number(ticket.cancelled_quantity) || 0) + Math.max(0, previousQuantity - nextQuantity);
        await db.query(`
            UPDATE kot
            SET order_item_id=CASE WHEN $1::integer>0 THEN $2::integer ELSE NULL::integer END,
                quantity=$1::integer,cancelled_quantity=$3::integer,item_name=$4,options=$5::jsonb,
                status=CASE WHEN $1::integer=0 THEN 'Completed' ELSE status END
            WHERE id=$6 AND business_id=$7
        `, [nextQuantity,Number(newItem.id),cancelledQuantity,String(newItem.item_name || "Item"),JSON.stringify(newItem.options || []),Number(ticket.id),Number(businessId)]);
        matchedTicketIds.add(Number(ticket.id));
    }

    for (const tickets of ticketsByIdentity.values()) {
        for (const ticket of tickets) {
            if (matchedTicketIds.has(Number(ticket.id))) continue;
            const previousQuantity = Math.max(0, Number(ticket.quantity) || 0);
            await db.query(`
                UPDATE kot
                SET order_item_id=NULL,quantity=0,cancelled_quantity=cancelled_quantity+$1,status='Completed'
                WHERE id=$2 AND business_id=$3
            `, [previousQuantity,Number(ticket.id),Number(businessId)]);
        }
    }

    if (createMissingTickets) await createKOTForOrder(db, businessId, orderId, { queueDevicePrint });
    return { items: inserted.rows, cancellationEvents };
}

async function calculatePosOrderTotals(db, businessId, sourceItems, orderType, settings, discountValue, serviceChargeValue, channelKey = null) {
    if (!Array.isArray(sourceItems) || !sourceItems.length) throw new Error("At least one order item is required.");
    const items = sourceItems.map(source => {
        const menuId = Number(source?.menuId ?? source?.menu_id ?? source?.id);
        const quantity = Number(source?.quantity);
        const variantId = Number(source?.variantId ?? source?.variant_id) || null;
        if (!Number.isInteger(menuId) || menuId <= 0 || !Number.isInteger(quantity) || quantity <= 0 || quantity > 999 ||
            (variantId !== null && (!Number.isInteger(variantId) || variantId <= 0))) {
            throw new Error("Invalid order item information.");
        }
        return { source, menuId, variantId, quantity, options: cleanOrderOptions(source?.options), itemDiscountRuleId: Number(source?.itemDiscountRuleId ?? source?.item_discount_rule_id) || null };
    });
    const requestedItemDiscountIds = [...new Set(items.map(item => item.itemDiscountRuleId).filter(Boolean))];
    const itemDiscountRulesResult = requestedItemDiscountIds.length ? await db.query(
        "SELECT * FROM billing_adjustments WHERE business_id=$1 AND id=ANY($2::int[]) AND active=TRUE",
        [Number(businessId), requestedItemDiscountIds]
    ) : { rows: [] };
    const itemDiscountRules = new Map(itemDiscountRulesResult.rows.map(rule => [Number(rule.id), rule]));
    const saleChannel = resolveSaleChannel(settings, channelKey || defaultSaleChannelForOrderType(settings, orderType), orderType);
    const channel = saleChannel.key;
    const menuIds = [...new Set(items.map(item => item.menuId))];
    const menuRows = await db.query(`
        SELECT id,name,price,channel_prices,sales_channels,unit,tax_rate,tax_mode,category,kot_group_id,option_set_ids,is_open_item
        FROM menu WHERE business_id=$1 AND id=ANY($2::int[]) AND available=TRUE
    `, [Number(businessId), menuIds]);
    const menuById = new Map(menuRows.rows.map(row => [Number(row.id), row]));
    if (menuById.size !== menuIds.length) throw new Error("One of the menu items is no longer available for this business.");
    const variantIds = [...new Set(items.map(item => item.variantId).filter(Boolean))];
    const variantRows = variantIds.length ? await db.query(`
        SELECT id,menu_id,name,price,channel_prices,unit,option_set_ids
        FROM menu_variants WHERE business_id=$1 AND id=ANY($2::int[]) AND available=TRUE
    `, [Number(businessId), variantIds]) : { rows: [] };
    const variantsById = new Map(variantRows.rows.map(row => [Number(row.id), row]));
    for (const item of items) {
        const menu = menuById.get(item.menuId);
        assertMenuItemAvailableOnChannel(menu, settings, channel);
        const variant = item.variantId ? variantsById.get(item.variantId) : null;
        if (item.variantId && (!variant || Number(variant.menu_id) !== item.menuId)) throw new Error("One of the selected item sizes is no longer available.");
        const menuPrices = menu.channel_prices && typeof menu.channel_prices === "object" ? menu.channel_prices : {};
        const variantPrices = variant?.channel_prices && typeof variant.channel_prices === "object" ? variant.channel_prices : {};
        const basePrice = Number(variant ? (variantPrices[channel] ?? variant.price) : (menuPrices[channel] ?? menu.price));
        if (!Number.isFinite(basePrice) || basePrice < 0) throw new Error("One of the menu prices is invalid.");
        if (menu.is_open_item === true && (item.variantId || item.options.length)) {
            throw Object.assign(new Error("Open items cannot use variants or add-on options."), { status: 400 });
        }
        const openItemName = String(item.source?.name || "").trim().slice(0, 160);
        const openItemPrice = Number(item.source?.price ?? item.source?.basePrice);
        if (menu.is_open_item === true && (!openItemName || !Number.isFinite(openItemPrice) || openItemPrice < 0)) {
            throw Object.assign(new Error("Enter a valid name and price for every open item."), { status: 400 });
        }
        const assignedOptionIds = [...new Set([...(Array.isArray(menu.option_set_ids) ? menu.option_set_ids : []), ...(Array.isArray(variant?.option_set_ids) ? variant.option_set_ids : [])].map(String))];
        const optionData = menu.is_open_item === true
            ? { options: [], addOnPrice: 0 }
            : await normalizeOrderItemOptions(db, businessId, { ...menu, option_set_ids: assignedOptionIds }, item.options);
        item.name = menu.is_open_item === true ? openItemName : String(menu.name || "Item") + (variant?.name ? ` - ${variant.name}` : "");
        item.price = menu.is_open_item === true ? openItemPrice : basePrice + optionData.addOnPrice;
        item.isOpenItem = menu.is_open_item === true;
        item.unit = variant?.unit || menu.unit || "ea";
        item.taxRate = settings.gstCalculationEnabled === false ? 0 : Math.max(0, Number(menu.tax_rate || 0));
        item.taxMode = menu.tax_mode === "inclusive" ? "inclusive" : "exclusive";
        item.options = optionData.options;
        if (item.itemDiscountRuleId) {
            const rule = itemDiscountRules.get(item.itemDiscountRuleId);
            const ruleLevel = String(rule?.application_level || "order").toLowerCase();
            const ruleKind = String(rule?.kind || rule?.type || "").toLowerCase();
            const ruleChannel = String(rule?.applies_to || "all").toLowerCase().replace(/[\s-]+/g, "_");
            if (!rule || ruleKind !== "discount" || ruleLevel !== "item" || (ruleChannel !== "all" && ruleChannel !== channel)) {
                throw Object.assign(new Error("One of the selected item discounts is no longer available for this sale channel."), { status: 400 });
            }
            item.itemDiscountRuleName = String(rule.name || "Item discount");
            item.itemDiscountRuleValue = Math.max(0, Number(rule.value || 0));
            item.itemDiscountRuleCalculation = String(rule.calculation || rule.value_type || "amount").toLowerCase() === "percent" ? "percent" : "fixed";
        } else {
            item.itemDiscountRuleId = null;
            item.itemDiscountRuleName = null;
            item.itemDiscountRuleValue = 0;
            item.itemDiscountRuleCalculation = "fixed";
        }
        item.kotGroupId = Number(menu.kot_group_id) || null;
        item.category = String(menu.category || "");
    }
    const lineNets = items.map(item => {
        const gross = item.price * item.quantity;
        return item.taxMode === "inclusive" && item.taxRate > 0 ? gross / (1 + item.taxRate / 100) : gross;
    });
    const subtotal = Math.round(lineNets.reduce((sum, value) => sum + value, 0) * 100) / 100;
    let itemDiscountTotal = 0;
    items.forEach((item, index) => {
        const lineNet = lineNets[index];
        const rawDiscount = item.itemDiscountRuleCalculation === "percent"
            ? lineNet * item.itemDiscountRuleValue / 100
            : item.itemDiscountRuleValue * item.quantity;
        item.itemDiscountAmount = Math.round(Math.min(lineNet, Math.max(0, rawDiscount)) * 100) / 100;
        itemDiscountTotal += item.itemDiscountAmount;
    });
    itemDiscountTotal = Math.round(itemDiscountTotal * 100) / 100;
    const discount = discountValue === undefined || discountValue === null ? 0 : Number(discountValue);
    const serviceCharge = serviceChargeValue === undefined || serviceChargeValue === null ? 0 : Number(serviceChargeValue);
    const orderDiscountBase = Math.max(0, subtotal - itemDiscountTotal);
    if (!Number.isFinite(discount) || discount < 0 || discount > orderDiscountBase + 0.01) throw new Error("Discount must be between 0 and the remaining order subtotal.");
    if (!Number.isFinite(serviceCharge) || serviceCharge < 0) throw new Error("Service charge is invalid.");
    let discountRemaining = Math.min(discount, orderDiscountBase);
    let orderDiscountAssigned = 0;
    let gst = 0;
    items.forEach((item, index) => {
        const remainingLineNet = Math.max(0, lineNets[index] - Number(item.itemDiscountAmount || 0));
        const lineDiscount = index === items.length - 1
            ? Math.min(remainingLineNet, discountRemaining)
            : Math.min(remainingLineNet, orderDiscountBase > 0 ? discount * remainingLineNet / orderDiscountBase : 0);
        discountRemaining = Math.max(0, discountRemaining - lineDiscount);
        orderDiscountAssigned += lineDiscount;
        gst += Math.max(0, remainingLineNet - lineDiscount) * item.taxRate / 100;
    });
    gst = Math.round(gst * 100) / 100;
    const totalDiscount = Math.round((itemDiscountTotal + orderDiscountAssigned) * 100) / 100;
    const total = Math.round((Math.max(0, subtotal - totalDiscount) + serviceCharge + gst) * 100) / 100;
    return { items, subtotal, gst, total, discount: totalDiscount, orderDiscount: orderDiscountAssigned, itemDiscount: itemDiscountTotal, serviceCharge };
}

app.post(
    "/api/orders",
    async (req, res) => {

        const b = req.body;

        let orderNumber = "";

        const orderType =
            b.orderType ||
            b.order_type;

        const tableNumber =
            b.tableNumber ||
            b.table_number;
        const pax = orderType === "Dine-in" ? Number(b.pax) || 1 : null;

        let subtotal = 0;
        let gst = 0;
        let total = 0;

        const paymentMethod =
            b.paymentMethod ||
            b.payment_method ||
            null;

        const items =
            b.items;

        // Order workflow controls supplied by the POS client.
        // Open = saved draft/open order, Pending = KOT workflow,
        // Completed = direct-sale workflow when KOT is disabled.
        const requestedStatus = String(b.initialStatus || b.status || "Pending").trim();
        const orderStatus = requestedStatus === "Open" ? "Open" : "Pending";
        const createKotRequested = b.createKot !== false;


        if (
            !orderType ||
            !Array.isArray(items) ||
            !items.length
        ) {

            return res.status(400).json({
                error:
                    "Missing or invalid order information"
            });

        }


            if (
                orderType === "Dine-in" &&
                !tableNumber
        ) {

            return res.status(400).json({
                error:
                    "Please select a table for Dine-in order"
            });

        }


        const client =
            await pool.connect();


        try {

            await client.query("BEGIN");
            const businessId = Number(req.user.business_id);
            const settingsRow = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
            const businessSettings = settingsRow.rows[0]?.settings || {};
            const saleChannel = resolveSaleChannel(businessSettings, b.saleChannelKey || defaultSaleChannelForOrderType(businessSettings, orderType), orderType);
            const businessLogoResult = await client.query("SELECT b.logo_url,COALESCE(brand.show_powered_by_cafe_pilot,TRUE) AS show_powered_by_cafe_pilot FROM businesses b LEFT JOIN support_business_branding brand ON brand.business_id=b.id WHERE b.id=$1", [businessId]);
            const billingSettingsSnapshot = createBillingSettingsSnapshot(businessSettings, saleChannel, businessLogoResult.rows[0]?.logo_url || "", businessLogoResult.rows[0]?.show_powered_by_cafe_pilot);
            if (b.marketingDealId) assertMarketingDealAvailableForBilling(businessSettings, b.marketingDealId, saleChannel.key);
            await assertBillingAdjustmentAvailableForChannel(client, businessId, b.discountAdjustmentId, saleChannel.key);
            await assertBillingAdjustmentAvailableForChannel(client, businessId, b.chargeAdjustmentId, saleChannel.key);
            const createKot = createKotRequested && businessSettings.kotEnabled !== false;
            const checkoutWasSubmitted = Boolean(b.checkout && typeof b.checkout === "object");
            const queueKotForDevice = saleChannel.qrMenu
                ? saleChannel.kotPrintMode === "accepted"
                : checkoutWasSubmitted
                    ? saleChannel.kotPrintMode === "checkout" && b.checkout?.keepOpen !== true
                    : saleChannel.kotPrintMode === "save";
            orderNumber = await nextOrderDisplayNumber(
                client, businessId, "pos_order", String(businessSettings.orderPrefix ?? "ORD-").slice(0, 24),
                Number(businessSettings.orderSequenceStart || 1), Number(businessSettings.orderNumberPadding || 4)
            );

            if (orderType === "Dine-in") {

                const tableResult =
                    await client.query(
                        `
                        SELECT *
                        FROM restaurant_tables
                        WHERE table_number = $1 AND business_id = $2
                        FOR UPDATE
                        `,
                        [tableNumber, Number(req.user.business_id)]
                    );

                const table =
                    tableResult.rows[0];


                if (!table) {

                    throw new Error(
                        "Selected table does not exist"
                    );

                }

                if (!Number.isInteger(pax) || pax < 1 || (Number(table.capacity) > 0 && pax > Number(table.capacity))) {
                    throw new Error(`Number of guests must be between 1 and ${Number(table.capacity) || "the table capacity"}`);
                }


                if (
                    table.status !==
                    "Available"
                ) {

                    throw new Error(
                        "Selected table is not available"
                    );

                }

            }


            const normalizedItems = items.map(item => {
                const rawMenuId = item.menuId ?? item.menu_id ?? item.id ?? null;
                const parsedMenuId = Number(rawMenuId);
                const menuId = Number.isInteger(parsedMenuId) && parsedMenuId > 0 ? parsedMenuId : null;
                const quantity = Number(item.quantity);
                const name = String(item.name || item.item_name || "").trim();
                if (!name || !Number.isFinite(quantity) || quantity <= 0 || quantity > 999 || !menuId) {
                    throw new Error("Invalid order item information");
                }
                return {
                    source: item, name, price: 0, quantity, menuId,
                    variantId: Number(item.variantId ?? item.variant_id) || null,
                    options: cleanOrderOptions(item.options),
                    basePrice: 0
                };
            });
            const menuIds = [...new Set(normalizedItems.map(item => item.menuId).filter(Boolean))];
            const menuMetadata = menuIds.length ? await client.query(
                `SELECT id,name,price,channel_prices,sales_channels,available,unit,tax_rate,tax_mode,kot_group_id,category,option_set_ids FROM menu WHERE id=ANY($1::int[]) AND business_id=$2 AND available=TRUE`,
                [menuIds, businessId]
            ) : { rows: [] };
            const menuMetadataById = new Map(menuMetadata.rows.map(item => [Number(item.id), item]));
            if (menuMetadataById.size !== menuIds.length) throw new Error("One of the menu items is no longer available for this business.");
            const variantIds = [...new Set(normalizedItems.map(item => item.variantId).filter(Boolean))];
            const variantRows = variantIds.length ? await client.query(
                `SELECT id,menu_id,price,channel_prices,unit,option_set_ids FROM menu_variants WHERE id=ANY($1::int[]) AND business_id=$2 AND available=TRUE`,
                [variantIds, businessId]
            ) : { rows: [] };
            const variantsById = new Map(variantRows.rows.map(item => [Number(item.id), item]));
            const priceChannel = saleChannel.key;
            for (const item of normalizedItems) {
                const metadata = menuMetadataById.get(item.menuId);
                assertMenuItemAvailableOnChannel(metadata, businessSettings, priceChannel);
                const variant = item.variantId ? variantsById.get(item.variantId) : null;
                if (item.variantId && (!variant || Number(variant.menu_id) !== Number(item.menuId))) throw new Error("One of the selected item sizes is no longer available.");
                const menuPrices = metadata.channel_prices && typeof metadata.channel_prices === "object" ? metadata.channel_prices : {};
                const variantPrices = variant?.channel_prices && typeof variant.channel_prices === "object" ? variant.channel_prices : {};
                const catalogPrice = Number(variant
                    ? (variantPrices[priceChannel] ?? variant.price)
                    : (menuPrices[priceChannel] ?? metadata.price));
                if (!Number.isFinite(catalogPrice) || catalogPrice < 0) throw new Error("One of the menu prices is invalid.");
                item.unit = variant?.unit || metadata.unit || null;
                item.taxRate = businessSettings.gstCalculationEnabled === false ? 0 : Math.max(0, Number(metadata.tax_rate || 0));
                item.taxMode = metadata.tax_mode === "inclusive" ? "inclusive" : "exclusive";
                item.category = String(metadata.category || "");
                item.basePrice = catalogPrice;
                const assignedOptionIds = [...new Set([...(Array.isArray(metadata.option_set_ids) ? metadata.option_set_ids : []), ...(Array.isArray(variant?.option_set_ids) ? variant.option_set_ids : [])].map(String))];
                const normalizedOptions = await normalizeOrderItemOptions(client, businessId, { ...metadata, option_set_ids: assignedOptionIds }, item.source.options);
                item.options = normalizedOptions.options;
                item.price = item.basePrice + normalizedOptions.addOnPrice;
            }
            const lineNetAmounts = normalizedItems.map(item => {
                const gross = item.price * item.quantity;
                return item.taxMode === "inclusive" && item.taxRate > 0 ? gross / (1 + item.taxRate / 100) : gross;
            });
            subtotal = Math.round(lineNetAmounts.reduce((sum, value) => sum + value, 0) * 100) / 100;
            const discount = Number(b.discount || 0);
            const serviceCharge = Number(b.serviceCharge || 0);
            const manualDiscountSubmitted = discount > 0 && !b.discountAdjustmentId && !b.marketingDealId;
            const manualChargeSubmitted = serviceCharge > 0 && !b.chargeAdjustmentId;
            if (manualDiscountSubmitted && b.discountOverride !== true && b.discount_override !== true) {
                throw Object.assign(new Error("Manual discounts require the Override Discount permission."), { status: 403 });
            }
            if (manualChargeSubmitted && b.chargeOverride !== true && b.charge_override !== true) {
                throw Object.assign(new Error("Manual charges require the Override Charge permission."), { status: 403 });
            }
            if (!Number.isFinite(discount) || discount < 0 || discount > subtotal + 0.01) throw new Error("Discount must be between 0 and the order subtotal.");
            if (!Number.isFinite(serviceCharge) || serviceCharge < 0) throw new Error("Service charge is invalid.");
            let discountRemaining = Math.min(discount, subtotal);
            let discountAssigned = 0;
            gst = 0;
            normalizedItems.forEach((item, index) => {
                const lineNet = lineNetAmounts[index];
                const lineDiscount = index === normalizedItems.length - 1
                    ? Math.min(lineNet, discountRemaining)
                    : Math.min(lineNet, subtotal > 0 ? discount * lineNet / subtotal : 0);
                discountRemaining = Math.max(0, discountRemaining - lineDiscount);
                discountAssigned += lineDiscount;
                gst += Math.max(0, lineNet - lineDiscount) * item.taxRate / 100;
            });
            gst = Math.round(gst * 100) / 100;
            total = Math.round((Math.max(0, subtotal - discountAssigned) + serviceCharge + gst) * 100) / 100;
            const routeGroups = await client.query(`SELECT id,category_names,item_ids,sort_order FROM kot_groups WHERE business_id=$1 AND active=TRUE ORDER BY sort_order,id`, [businessId]);
            for (const item of normalizedItems) {
                const itemRoute = routeGroups.rows.find(group => Array.isArray(group.item_ids) && group.item_ids.map(Number).includes(Number(item.menuId)));
                const categoryRoute = routeGroups.rows.find(group => Array.isArray(group.category_names) && group.category_names.some(category => String(category).toLowerCase() === item.category.toLowerCase()));
                const legacyGroup = Number(menuMetadataById.get(item.menuId)?.kot_group_id) || null;
                item.kotGroupId = Number(itemRoute?.id || categoryRoute?.id || legacyGroup) || null;
            }
            const kotGroupIds = [...new Set(normalizedItems.map(item => item.kotGroupId).filter(Boolean))];
            const validKotGroupIds = kotGroupIds.length ? await client.query(
                `SELECT id FROM kot_groups WHERE id=ANY($1::int[]) AND business_id=$2 AND active=TRUE`,
                [kotGroupIds, businessId]
            ) : { rows: [] };
            const validKotSet = new Set(validKotGroupIds.rows.map(item => Number(item.id)));
            normalizedItems.forEach(item => { if (!validKotSet.has(item.kotGroupId)) item.kotGroupId = null; });


            const orderResult =
                await client.query(
                    `
                    INSERT INTO orders
                    (
                        order_number,
                        order_type,
                        table_number,
                        subtotal,
                        gst,
                        total,
                        payment_method,
                        status,
                        customer_id,
                        discount,
                        service_charge,
                        notes,
                        marketing_deal_id,
                        marketing_deal_name,
                        discount_adjustment_id,
                        discount_adjustment_name,
                        charge_adjustment_id,
                        charge_adjustment_name,
                        pax,
                        sales_channel_key,
                        sales_channel_name,
                        billing_settings_snapshot
                    )
                    VALUES
                    (
                        $1,$2,$3,$4,$5,$6,$7,$12,$8,$9,$10,$11,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb
                    )
                    RETURNING *
                    `,
                    [
                        orderNumber,
                        orderType,
                        tableNumber || null,
                        subtotal,
                        gst,
                        total,
                        paymentMethod,
                        b.customerId ? Number(b.customerId) : null,
                        discount,
                        serviceCharge,
                        b.notes ? String(b.notes).slice(0, 1000) : null,
                        orderStatus,
                        b.marketingDealId ? String(b.marketingDealId).slice(0, 120) : null,
                        b.marketingDealName ? String(b.marketingDealName).slice(0, 120) : null,
                        b.discountAdjustmentId ? String(b.discountAdjustmentId).slice(0, 120) : null,
                        b.discountAdjustmentName ? String(b.discountAdjustmentName).slice(0, 120) : null,
                        b.chargeAdjustmentId ? String(b.chargeAdjustmentId).slice(0, 120) : null,
                        b.chargeAdjustmentName ? String(b.chargeAdjustmentName).slice(0, 120) : null,
                        pax,
                        saleChannel.key,
                        saleChannel.label,
                        JSON.stringify(billingSettingsSnapshot)
                    ]
                );


            const order =
                orderResult.rows[0];

            let checkoutResult = null;


            const itemValues = [];
            const itemRows = normalizedItems.map((item, index) => {
                const offset = index * 11;
                itemValues.push(order.id,item.menuId,item.variantId,item.name,item.price,item.quantity,item.price*item.quantity,item.unit,item.taxRate,item.taxMode,JSON.stringify(item.options));
                return `($${offset+1},$${offset+2},$${offset+3},$${offset+4},$${offset+5},$${offset+6},$${offset+7},$${offset+8},$${offset+9},$${offset+10},$${offset+11}::jsonb)`;
            });
            await client.query(`
                INSERT INTO order_items(order_id,menu_id,variant_id,item_name,price,quantity,line_total,unit,tax_rate,tax_mode,options)
                VALUES ${itemRows.join(",")}
            `, itemValues);
            if (createKot) await createKOTForOrder(client, businessId, order.id, { queueDevicePrint: queueKotForDevice });


            if (orderType === "Dine-in") {

                await client.query(
                    `
                    UPDATE restaurant_tables
                    SET status = 'Occupied'
                    WHERE table_number = $1 AND business_id = $2
                    `,
                    [tableNumber, Number(req.user.business_id)]
                );

            }

            await recordOrderActivity(client, order.id, "Order created", `Order created with status ${orderStatus}.`, req);
            if (Number(b.discount || 0) > 0) {
                const discountName = String(b.marketingDealName || b.discountAdjustmentName || "Manual discount").slice(0, 120);
                await recordOrderActivity(client, order.id, "Discount applied", `${discountName} · Discount ${Number(b.discount || 0).toFixed(2)}.`, req);
            }

            if (b.checkout && typeof b.checkout === "object") {
                checkoutResult = await settleOrderWithClient(client, req, order.id, businessId, {
                    ...b.checkout,
                    createKot: false
                });
            }

            await client.query("COMMIT");

            if (checkoutResult) awardSettlementLoyalty(checkoutResult.insertedPayments, order.id);

            const response = { success: true, order: checkoutResult?.order || order };
            if (checkoutResult) {
                response.invoice = checkoutResult.invoice;
                response.paymentSummary = checkoutResult.paymentSummary;
            }
            res.status(201).json(response);

        } catch (e) {

            await client.query(
                "ROLLBACK"
            );

            console.error(e);

            res.status(e.status || 400).json({
                error: e.message
            });

        } finally {

            client.release();

        }

    }
);

app.post("/api/orders/:id/printed", async (req,res)=>{
    try {
        const result=await pool.query(`UPDATE orders SET bill_printed_at=COALESCE(bill_printed_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND business_id=$2 AND status='Completed' RETURNING id,bill_printed_at`,[Number(req.params.id),Number(req.user.business_id)]);
        if(!result.rows.length)return res.status(404).json({error:"Completed order not found"});
        res.json({success:true,billPrintedAt:result.rows[0].bill_printed_at});
    } catch(e) {
        res.status(500).json({error:"Could not record the bill print"});
    }
});

app.post("/api/orders/:id/kot", async (req,res)=>{
    const businessId=Number(req.user?.business_id),orderId=Number(req.params.id);
    if(!Number.isInteger(orderId)||orderId<=0)return res.status(400).json({error:"Invalid order"});
    const forcePrint=req.body?.forcePrint===true;
    const client=await rawPoolConnect();
    try{
        await client.query("BEGIN");
        await applyTenantDbContext(client);
        const order=await client.query("SELECT id,order_number,public_tracking_token,status FROM orders WHERE id=$1 AND business_id=$2 FOR UPDATE",[orderId,businessId]);
        if(!order.rows.length){await client.query("ROLLBACK");return res.status(404).json({error:"Order not found"});}
        const foundOrder=order.rows[0];
        const isQrOrder=Boolean(foundOrder.public_tracking_token)||/^QR-/i.test(String(foundOrder.order_number||""));
        if(isQrOrder&&String(foundOrder.status||"").toLowerCase()==="pending"){
            await client.query("ROLLBACK");
            return res.status(409).json({error:"Accept this QR order before creating or printing its kitchen ticket."});
        }
        const settings=await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1",[businessId]);
        if(settings.rows[0]?.settings?.kotEnabled===false){await client.query("ROLLBACK");return res.status(409).json({error:"Kitchen ticket generation is disabled in Settings."});}
        const created=await createKOTForOrder(client,businessId,orderId,{queueDevicePrint:!forcePrint});
        let queued=false;
        if(forcePrint){
            const host=await client.query("SELECT enabled FROM kot_device_print_hosts WHERE business_id=$1 LIMIT 1",[businessId]);
            if(host.rows[0]?.enabled===true){
                const ticketRows=await client.query("SELECT DISTINCT ticket_number FROM kot WHERE business_id=$1 AND order_id=$2 ORDER BY ticket_number",[businessId,orderId]);
                for(const row of ticketRows.rows){
                    await client.query(`
                        INSERT INTO kot_device_print_jobs(business_id,order_id,ticket_number)
                        VALUES($1,$2,$3)
                        ON CONFLICT(business_id,order_id,ticket_number) DO UPDATE
                        SET status='pending',attempts=0,claimed_by_device_id=NULL,lease_until=NULL,
                            next_attempt_at=CURRENT_TIMESTAMP,last_error=NULL,printed_at=NULL
                        WHERE kot_device_print_jobs.status<>'claimed'
                    `,[businessId,orderId,Number(row.ticket_number)]);
                }
                if(ticketRows.rows.length){
                    const status=await client.query("SELECT COUNT(*) AS ready FROM kot_device_print_jobs WHERE business_id=$1 AND order_id=$2 AND status IN ('pending','claimed')",[businessId,orderId]);
                    queued=Number(status.rows[0]?.ready||0)>=ticketRows.rows.length;
                }
            }
        }
        await client.query("COMMIT");
        res.json({success:true,created:created?.count||0,queued});
    }catch(error){
        await client.query("ROLLBACK").catch(()=>{});
        console.error("Ensure order KOT error:",error);
        res.status(error.status||500).json({error:error.message||"Could not prepare the KOT for printing"});
    }finally{client.release();}
});


app.get("/api/orders/qr-notifications", async (req, res) => {
    const businessId = Number(req.user.business_id);
    const rawAfterId = req.query.afterId;
    const rawAfterActivityId = req.query.afterActivityId;
    let afterId = null;
    let afterActivityId = null;
    if (rawAfterId !== undefined) {
        afterId = Number(rawAfterId);
        if (!Number.isSafeInteger(afterId) || afterId < 0) return res.status(400).json({ error: "Invalid order cursor" });
    }
    if (rawAfterActivityId !== undefined) {
        afterActivityId = Number(rawAfterActivityId);
        if (!Number.isSafeInteger(afterActivityId) || afterActivityId < 0) return res.status(400).json({ error: "Invalid order update cursor" });
    }
    try {
        const result = await pool.query(`
            WITH latest AS (
                SELECT COALESCE(MAX(id),0)::bigint AS latest_order_id
                FROM orders WHERE business_id=$1
            ), new_qr_orders AS (
                SELECT id,order_number,table_number,total,created_at
                FROM orders
                WHERE business_id=$1 AND (public_tracking_token IS NOT NULL OR order_number LIKE 'QR-%')
                  AND (
                    ($2::bigint IS NOT NULL AND id>$2)
                    OR ($2::bigint IS NULL AND LOWER(COALESCE(status,'')) IN ('pending','preparing'))
                  )
                ORDER BY id
            ), latest_activity AS (
                SELECT COALESCE(MAX(id),0)::bigint AS latest_activity_id
                FROM order_activity WHERE business_id=$1
            ), appended_order_updates AS (
                SELECT DISTINCT ON (o.id) oa.id AS activity_id,o.id,o.order_number,o.table_number,o.total,o.status,o.updated_at
                FROM order_activity oa
                JOIN orders o ON o.id=oa.order_id AND o.business_id=oa.business_id
                WHERE oa.business_id=$1 AND oa.event_type='QR items added'
                  AND $3::bigint IS NOT NULL AND oa.id>$3
                ORDER BY o.id,oa.id DESC
            ), status_changes AS (
                SELECT DISTINCT ON (o.id) oa.id AS activity_id,oa.event_type,o.id,o.order_number,o.table_number,o.total,o.status,o.updated_at
                FROM order_activity oa
                JOIN orders o ON o.id=oa.order_id AND o.business_id=oa.business_id
                WHERE oa.business_id=$1
                  AND oa.event_type IN ('QR order marked ready','Payment recorded','Order completed','Order cancelled','Order updated','Item cancelled','Closed bill edited','Kitchen status changed')
                  AND $3::bigint IS NOT NULL AND oa.id>$3
                  AND (o.public_tracking_token IS NOT NULL OR o.order_number ILIKE 'QR-%')
                ORDER BY o.id,oa.id DESC
            ), accepted_qr_orders AS (
                SELECT oa.id AS activity_id,o.id,o.order_number,o.table_number,o.total,o.status,o.updated_at
                FROM order_activity oa
                JOIN orders o ON o.id=oa.order_id AND o.business_id=oa.business_id
                WHERE oa.business_id=$1 AND oa.event_type='QR order accepted'
                  AND $3::bigint IS NOT NULL AND oa.id>$3
                ORDER BY oa.id
            )
            SELECT latest.latest_order_id,latest_activity.latest_activity_id,
                   COALESCE((SELECT json_agg(json_build_object(
                       'id',new_qr_orders.id,
                       'order_number',new_qr_orders.order_number,
                       'table_number',new_qr_orders.table_number,
                       'total',new_qr_orders.total,
                       'created_at',new_qr_orders.created_at
                   ) ORDER BY new_qr_orders.id) FROM new_qr_orders),'[]'::json) AS orders,
                   COALESCE((SELECT json_agg(json_build_object(
                       'id',appended_order_updates.id,
                       'activity_id',appended_order_updates.activity_id,
                       'order_number',appended_order_updates.order_number,
                       'table_number',appended_order_updates.table_number,
                       'total',appended_order_updates.total,
                       'status',appended_order_updates.status,
                       'updated_at',appended_order_updates.updated_at
                   ) ORDER BY appended_order_updates.activity_id) FROM appended_order_updates),'[]'::json) AS updates,
                   COALESCE((SELECT json_agg(json_build_object(
                       'id',accepted_qr_orders.id,
                       'activity_id',accepted_qr_orders.activity_id,
                       'order_number',accepted_qr_orders.order_number,
                       'table_number',accepted_qr_orders.table_number,
                       'total',accepted_qr_orders.total,
                       'status',accepted_qr_orders.status,
                       'updated_at',accepted_qr_orders.updated_at
                   ) ORDER BY accepted_qr_orders.activity_id) FROM accepted_qr_orders),'[]'::json) AS accepted_orders,
                   COALESCE((SELECT json_agg(json_build_object(
                       'id',status_changes.id,
                       'activity_id',status_changes.activity_id,
                       'event_type',status_changes.event_type,
                       'order_number',status_changes.order_number,
                       'table_number',status_changes.table_number,
                       'total',status_changes.total,
                       'status',status_changes.status,
                       'updated_at',status_changes.updated_at
                   ) ORDER BY status_changes.activity_id) FROM status_changes),'[]'::json) AS status_changes
            FROM latest CROSS JOIN latest_activity
        `, [businessId, afterId, afterActivityId]);
        const row = result.rows[0] || {};
        res.json({ latestOrderId: Number(row.latest_order_id || 0), latestActivityId: Number(row.latest_activity_id || 0), orders: row.orders || [], updates: row.updates || [], acceptedOrders: row.accepted_orders || [], statusChanges: row.status_changes || [] });
    } catch (error) {
        console.error("QR order notification poll failed:", error);
        res.status(500).json({ error: "Failed to check for new QR orders" });
    }
});

app.get("/api/qr-service-requests", async (req, res) => {
    const businessId = Number(req.user.business_id);
    const cursorProvided = req.query.afterId !== undefined;
    const afterId = cursorProvided ? Number(req.query.afterId) : null;
    if (cursorProvided && (!Number.isSafeInteger(afterId) || afterId < 0)) return res.status(400).json({ error: "Invalid service request cursor" });
    try {
        const result = await pool.query(`
            WITH publication AS (
                SELECT outlet_open,hours_enabled,open_time,close_time
                FROM public_menu_settings WHERE business_id=$1 LIMIT 1
            ),
            latest AS (
                SELECT COALESCE(MAX(id),0)::bigint AS latest_id
                FROM qr_service_requests WHERE business_id=$1
            ),
            request_batch AS (
                SELECT id,table_number,request_type,created_at
                FROM qr_service_requests
                WHERE business_id=$1 AND $3::boolean=TRUE AND id>$2
                ORDER BY id LIMIT 101
            ),
            request_page AS (
                SELECT id,table_number,request_type,created_at
                FROM request_batch ORDER BY id LIMIT 100
            )
            SELECT latest.latest_id,
                   CASE WHEN (SELECT COUNT(*) FROM request_batch)>100
                        THEN COALESCE((SELECT MAX(id) FROM request_page),$2,0)
                        ELSE latest.latest_id END AS cursor_id,
                   (SELECT row_to_json(publication) FROM publication) AS publication,
                   COALESCE((SELECT json_agg(row_to_json(request_page) ORDER BY request_page.id) FROM request_page),'[]'::json) AS requests
            FROM latest
        `,[businessId,afterId,cursorProvided]);
        const row=result.rows[0]||{},latestId=Number(row.latest_id||0);
        const orderingOpen=qrMenuOrderingAvailability(row.publication||{}).orderingOpen;
        res.set("Cache-Control","private, no-store").json({
            latestId,cursorId:Number(row.cursor_id||latestId),requests:row.requests||[],orderingOpen
        });
    } catch (error) {
        console.error("QR service request poll failed:", error);
        res.status(500).json({ error: "Could not check table service requests" });
    }
});

app.put("/api/orders/:id/qr-status", async (req, res) => {
    const businessId = Number(req.user?.business_id || 0);
    const orderId = Number(req.params.id);
    const nextStatus = String(req.body?.status || "").trim();
    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: "Invalid order ID." });
    if (!["Preparing", "Ready"].includes(nextStatus)) return res.status(400).json({ error: "Choose Accept or Mark Ready." });
    const client = await rawPoolConnect();
    try {
        await client.query("BEGIN");
        await applyTenantDbContext(client);
        const found = await client.query("SELECT id,order_number,public_tracking_token,status,sales_channel_key,order_type FROM orders WHERE id=$1 AND business_id=$2 FOR UPDATE", [orderId, businessId]);
        const order = found.rows[0];
        if (!order) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Order not found." }); }
        if (!order.public_tracking_token && !/^QR-/i.test(String(order.order_number || ""))) { await client.query("ROLLBACK"); return res.status(409).json({ error: "This workflow is only available for QR orders." }); }
        const settingsResult = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
        const orderSettings = settingsResult.rows[0]?.settings || {};
        // A QR price channel such as "online" can serve both dine-in and takeaway orders.
        const saleChannel = resolveSaleChannel(orderSettings, order.sales_channel_key || "online", order.order_type || "Takeaway");
        const kotPrintMode = saleChannel.qrMenu ? saleChannel.kotPrintMode : "never";
        const currentStatus = String(order.status || "").trim().toLowerCase();
        const targetStatus = nextStatus.toLowerCase();
        if (currentStatus !== targetStatus) {
            const validNext = currentStatus === "pending" ? "preparing" : currentStatus === "preparing" ? "ready" : null;
            if (validNext !== targetStatus) {
                await client.query("ROLLBACK");
                return res.status(409).json({ error: currentStatus === "ready" ? "This QR order is already ready for checkout." : "QR orders must be accepted before they can be marked ready." });
            }
            if (currentStatus === "pending" && nextStatus === "Preparing") {
                if (orderSettings.kotEnabled !== false) await createKOTForOrder(client, businessId, orderId, { queueDevicePrint: kotPrintMode === "accepted" });
            }
            await client.query("UPDATE orders SET status=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2 AND business_id=$3", [nextStatus, orderId, businessId]);
            const kotStatus = nextStatus === "Preparing" ? "Preparing" : "Ready";
            await client.query(`
                UPDATE kot
                SET status=$1::varchar,
                    prep_started_at=CASE WHEN $1::varchar='Preparing'::varchar THEN COALESCE(prep_started_at,CURRENT_TIMESTAMP) ELSE prep_started_at END,
                    prep_completed_at=CASE WHEN $1::varchar IN ('Ready'::varchar,'Completed'::varchar) THEN COALESCE(prep_completed_at,CURRENT_TIMESTAMP) ELSE prep_completed_at END
                WHERE order_id=$2 AND business_id=$3 AND status IN ('Pending','Preparing')
            `, [kotStatus, orderId, businessId]);
            await recordOrderActivity(client, orderId, nextStatus === "Preparing" ? "QR order accepted" : "QR order marked ready", nextStatus === "Preparing" ? "QR order accepted and sent to preparation." : "QR order marked ready for checkout.", req);
        }
        await client.query("COMMIT");
        res.json({ success: true, status: nextStatus, kotPrintMode });
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("QR order workflow update failed:", error);
        res.status(500).json({ error: "Could not update the QR order." });
    } finally { client.release(); }
});

app.get(
    "/api/orders",
    async (req, res) => {

        const scope=String(req.query.scope||"all");
        if(!["all","my-orders","table"].includes(scope))return res.status(400).json({error:"Invalid order list scope"});
        const fromDate=String(req.query.from||"").trim();
        const toDate=String(req.query.to||"").trim();
        const updatedAfterRaw=String(req.query.updatedAfter||"").trim();
        const updatedAfter=updatedAfterRaw?new Date(updatedAfterRaw):null;
        const validDate=value=>{
            if(!value)return true;
            if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
            const [year,month,day]=value.split("-").map(Number);
            const date=new Date(Date.UTC(year,month-1,day));
            return date.getUTCFullYear()===year&&date.getUTCMonth()===month-1&&date.getUTCDate()===day;
        };
        if(!validDate(fromDate)||!validDate(toDate)||fromDate&&toDate&&fromDate>toDate)return res.status(400).json({error:"Choose a valid order date range"});
        if(updatedAfterRaw&&(!updatedAfter||!Number.isFinite(updatedAfter.getTime())))return res.status(400).json({error:"Choose a valid order update cursor"});
        res.set("X-Orders-Server-Time",new Date().toISOString());
        try {

            if(scope==="table"){
                const result=await pool.query(`
                    SELECT id,order_number,order_type,table_number,pax,status,total,created_at,updated_at,
                           payment_method,public_tracking_token
                    FROM orders
                    WHERE business_id=$1
                      AND LOWER(COALESCE(status,'')) NOT IN ('completed','cancelled')
                    ORDER BY created_at DESC
                `,[Number(req.user.business_id)]);
                return res.json(result.rows);
            }

            const result =
                await pool.query(
                    `
                    SELECT o.id,o.order_number,o.created_at,o.updated_at,o.status,o.order_type,o.table_number,o.pax,
                           o.total,o.subtotal,o.discount,o.service_charge,o.gst,o.payment_method,o.customer_id,
                           o.sales_channel_key,o.public_tracking_token,o.bill_printed_at,
                           COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END) AS sale_channel,
                           c.name AS customer_name,c.phone AS customer_phone,
                           COALESCE(paid.amount_collected,0) AS amount_collected,
                           CASE WHEN COALESCE(o.payment_method,'') ~* 'non.?chargeable' THEN 0
                                ELSE GREATEST(ROUND(o.total-COALESCE(paid.amount_collected,0),2),0) END AS amount_due,
                           COALESCE((
                               SELECT json_agg(DISTINCT p.payment_method)
                               FROM payments p
                               WHERE p.order_id=o.id AND p.business_id=o.business_id AND p.payment_status='Success'
                           ), '[]'::json) AS payment_modes
                    FROM orders o
                    LEFT JOIN customers c ON c.id=o.customer_id AND c.business_id=o.business_id
                    LEFT JOIN LATERAL (
                        SELECT COALESCE(SUM(p.amount),0) AS amount_collected
                        FROM payments p
                        WHERE p.order_id=o.id AND p.business_id=o.business_id AND p.payment_status='Success'
                    ) paid ON TRUE
                     WHERE o.business_id = $1
                       AND (
                            $4::text<>'my-orders'
                            OR (
                                o.created_at >= COALESCE(
                                    CASE WHEN $2::date IS NOT NULL THEN ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata') END,
                                    CASE WHEN $3::date IS NOT NULL THEN TIMESTAMP '1970-01-01' END,
                                    ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date::timestamp AT TIME ZONE 'Asia/Kolkata')
                                )
                                AND o.created_at < COALESCE(
                                    CASE WHEN $3::date IS NOT NULL THEN (($3::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata') END,
                                    CASE WHEN $2::date IS NOT NULL THEN (((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date+INTERVAL '1 day')::timestamp AT TIME ZONE 'Asia/Kolkata') END,
                                    (((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date+INTERVAL '1 day')::timestamp AT TIME ZONE 'Asia/Kolkata')
                                )
                            )
                       )
                       AND (
                            $4::text<>'table'
                            OR LOWER(COALESCE(o.status,'')) NOT IN ('completed','cancelled')
                       )
                       AND ($5::timestamptz IS NULL OR COALESCE(o.updated_at,o.created_at)>=$5::timestamptz)
                    ORDER BY o.created_at DESC
                    `
                    , [Number(req.user.business_id),fromDate||null,toDate||null,scope,updatedAfter?updatedAfter.toISOString():null]
                );

            res.json(result.rows);

        } catch (e) {

            res.status(500).json({
                error:
                    "Failed to load orders"
            });

        }

    }
);

app.get("/api/orders/:id/activity", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT id,event_type,description,actor,created_at
            FROM order_activity
            WHERE order_id=$1 AND business_id=$2
            ORDER BY created_at DESC,id DESC
        `, [Number(req.params.id), Number(req.user.business_id)]);
        const activities = result.rows.map(activity => {
            const actor = String(activity.actor || "Staff");
            const description = String(activity.description || "").replace(
                /Cancelled by user ID \d+/gi,
                () => `Cancelled by ${actor}`
            );
            return { ...activity, actor, description };
        });
        res.json({ activities });
    } catch (error) {
        console.error("Order activity load error:", error);
        res.status(500).json({ error: "Failed to load order activity" });
    }
});


app.get("/api/orders/:id/payment-summary", async (req,res)=>{
    try {
        const orderId=Number(req.params.id);
        const businessId=Number(req.user.business_id);
        const result=await pool.query(`
            SELECT o.total,o.payment_method,
                   COALESCE(summary.amount_collected,0) AS amount_collected,
                   COALESCE(summary.allocations,'[]'::json) AS allocations
            FROM orders o
            LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(method_amount),0) AS amount_collected,
                       COALESCE(json_agg(json_build_object('method',payment_method,'amount',method_amount) ORDER BY payment_method),'[]'::json) AS allocations
                FROM (
                    SELECT payment_method,SUM(amount) AS method_amount
                    FROM payments
                    WHERE order_id=o.id AND business_id=o.business_id AND payment_status='Success'
                    GROUP BY payment_method
                ) payment_totals
            ) summary ON TRUE
            WHERE o.id=$1 AND o.business_id=$2
        `,[orderId,businessId]);
        if(!result.rows.length) return res.status(404).json({error:'Order not found'});
        const total=Number(result.rows[0].total||0);
        const amountCollected=Number(result.rows[0].amount_collected||0);
        const nonChargeable = /non.?chargeable/i.test(String(result.rows[0].payment_method || ""));
        res.json({total,amountCollected,amountDue:nonChargeable?0:Math.max(0,total-amountCollected),allocations:result.rows[0].allocations||[]});
    } catch(e) {
        console.error('Order payment summary error:',e);
        res.status(500).json({error:'Failed to load payment summary'});
    }
});

async function nextBusinessSequenceNumber(client, businessId, seriesKey, startingNumber = 1) {
    const start = Math.max(1, Math.floor(Number(startingNumber) || 1));
    const result = await client.query(`
        INSERT INTO business_sequence_counters(business_id,series_key,next_number)
        VALUES($1,$2,$3+1)
        ON CONFLICT(business_id,series_key) DO UPDATE
        SET next_number=business_sequence_counters.next_number+1,updated_at=CURRENT_TIMESTAMP
        RETURNING next_number-1 AS number
    `, [Number(businessId), String(seriesKey), start]);
    return Number(result.rows[0]?.number || start);
}

async function nextOrderDisplayNumber(client, businessId, seriesKey, prefix, startingNumber = 1, padding = 4) {
    const width = Math.max(1, Math.min(12, Math.floor(Number(padding) || 4)));
    const safePrefix = String(prefix ?? "").slice(0, 24);
    // orders.order_number is globally unique, so serialize number allocation across businesses.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", ["slash-pos", "orders-order-number"]);
    for (let attempt = 0; attempt < 1000; attempt++) {
        const sequence = await nextBusinessSequenceNumber(client, businessId, seriesKey, startingNumber);
        const displayNumber = safePrefix + String(sequence).padStart(width, "0");
        const previousMode = await client.query("SELECT current_setting('app.system_mode', true) AS mode");
        await client.query("SELECT set_config('app.system_mode','on',true)");
        let existing;
        try {
            existing = await client.query("SELECT 1 FROM orders WHERE order_number=$1 LIMIT 1", [displayNumber]);
        } finally {
            await client.query("SELECT set_config('app.system_mode',$1,true)", [previousMode.rows[0]?.mode || "off"]);
        }
        if (!existing.rows.length) return displayNumber;
    }
    throw new Error("Could not allocate a unique order number. Choose a different prefix or starting number.");
}

async function nextInvoiceSequenceNumber(client, businessId, startingNumber = 1, prefix = "INV-", padding = 6) {
    const start = Math.max(1, Math.floor(Number(startingNumber) || 1));
    const width = Math.max(1, Math.min(12, Math.floor(Number(padding) || 6)));
    const safePrefix = String(prefix ?? "").slice(0, 24);
    for (let attempt = 0; attempt < 1000; attempt++) {
        const result = await client.query(`
            INSERT INTO invoice_number_counters(business_id,next_number)
            VALUES($1,$2+1)
            ON CONFLICT(business_id) DO UPDATE
            SET next_number=invoice_number_counters.next_number+1,updated_at=CURRENT_TIMESTAMP
            RETURNING next_number-1 AS number
        `, [Number(businessId), start]);
        const number = Number(result.rows[0]?.number || start);
        const invoiceNumber = safePrefix + String(number).padStart(width, "0");
        const existing = await client.query("SELECT 1 FROM invoices WHERE business_id=$1 AND invoice_number=$2 LIMIT 1", [Number(businessId), invoiceNumber]);
        if (!existing.rows.length) return number;
    }
    throw new Error("Could not allocate a unique invoice number. Choose a different prefix or starting number.");
}

async function settleOrderWithClient(client, req, orderId, businessId, body = {}) {
    const normalizedOrderId = Number(orderId);
    if (!Number.isInteger(normalizedOrderId) || normalizedOrderId <= 0) throw Object.assign(new Error("Invalid order ID"), { status: 400 });
    const orderResult = await client.query(
        `SELECT o.*,COALESCE(paid.collected,0) AS collected_before,COALESCE(paid.allocations,'[]'::json) AS allocations,COALESCE(config.settings,'{}'::jsonb) AS checkout_settings
         FROM orders o
         LEFT JOIN LATERAL (
             SELECT COALESCE(SUM(t.amount),0) AS collected,
                    COALESCE(json_agg(json_build_object('method',t.payment_method,'amount',t.amount) ORDER BY t.payment_method),'[]'::json) AS allocations
             FROM (
                 SELECT payment_method,SUM(amount) AS amount
                 FROM payments
                 WHERE order_id=o.id AND business_id=o.business_id AND payment_status='Success'
                 GROUP BY payment_method
             ) t
         ) paid ON TRUE
         LEFT JOIN LATERAL (SELECT settings FROM app_settings WHERE business_id=o.business_id LIMIT 1) config ON TRUE
         WHERE o.id=$1 AND o.business_id=$2 FOR UPDATE OF o`,
        [normalizedOrderId, businessId]
    );
    const order = orderResult.rows[0];
    if (!order) throw new Error("Order not found");
    const isQrOnlineOrder = Boolean(order.public_tracking_token) || /^QR-/i.test(String(order.order_number || ""));
    const collectedBefore = Number(order.collected_before || 0);
    const billTotal = Math.max(0, Number(order.total || 0));
    const remaining = Math.max(0, Math.round((billTotal - collectedBefore) * 100) / 100);
    const qrOrderStatus = String(order.status || "").trim().toLowerCase();
    if (isQrOnlineOrder && qrOrderStatus !== "ready" && !(qrOrderStatus === "completed" && remaining > 0.009)) {
        throw Object.assign(new Error("QR orders must be accepted and marked ready before checkout."), { status: 409 });
    }
    const nonChargeable = body.nonChargeable === true;
    const checkoutSettings = order.checkout_settings || {};
    const allowedReasons = Array.isArray(checkoutSettings.nonChargeableReasons)
        ? checkoutSettings.nonChargeableReasons.map(reason => String(reason || "").trim().slice(0, 100)).filter(Boolean).slice(0, 30)
        : ["Complimentary", "Staff meal", "Customer recovery", "Promotion"];
    const nonChargeableReason = String(body.nonChargeableReason || "").trim().slice(0, 100);
    if (nonChargeable && (!nonChargeableReason || !allowedReasons.includes(nonChargeableReason))) {
        throw Object.assign(new Error(allowedReasons.length ? "Choose a valid non-chargeable reason." : "Add non-chargeable reasons in Settings before completing this bill."), { status: 400 });
    }
    const paymentMode = String(body.paymentMode || "").trim().toLowerCase();
    const isPartialPayment = !nonChargeable && paymentMode === "partial";
    const keepOpen = body.keepOpen === true && !nonChargeable && !isPartialPayment;
    const methodLabel = String(body.paymentMethod || "").trim().slice(0, 50) || (nonChargeable ? "Non-chargeable" : "Payment");
    const payments = nonChargeable ? [{ method: "Non-chargeable", amount: 0 }] : (Array.isArray(body.payments) ? body.payments : []);
    const normalizedPayments = payments.map(payment => ({
        method: String(payment?.method || "").trim().slice(0, 50),
        amount: Math.round(Number(payment?.amount) * 100) / 100
    }));
    if (!nonChargeable && (!normalizedPayments.length || normalizedPayments.some(payment => !payment.method || !Number.isFinite(payment.amount) || payment.amount < 0))) {
        throw new Error("Add a valid payment method and amount.");
    }
    // A full-payment checkout is an intent to settle the current server-side balance.
    // Reuse the server's freshly recalculated due amount to avoid stale client totals
    // after an order edit; split and partial payments still require exact amounts.
    if (!nonChargeable && !keepOpen && paymentMode === "full" && normalizedPayments.length === 1) {
        normalizedPayments[0].amount = remaining;
    }
    const currentAmount = Math.round(normalizedPayments.reduce((sum, payment) => sum + payment.amount, 0) * 100) / 100;
    if (!nonChargeable && (keepOpen || isPartialPayment) && (currentAmount <= 0 || currentAmount >= remaining)) {
        throw new Error("A partial payment must be greater than zero and less than the remaining balance.");
    }
    if (!nonChargeable && !keepOpen && !isPartialPayment && Math.abs(currentAmount - remaining) > 0.01) {
        throw new Error(`Payments total ${currentAmount.toFixed(2)}, but the remaining balance is ${remaining.toFixed(2)}. Refresh the payment details or correct the split amounts.`);
    }

    let insertedPayments = [];
    if (normalizedPayments.length) {
        const values = [];
        const rows = normalizedPayments.map((payment, index) => {
            const offset = index * 5;
            values.push(normalizedOrderId, order.order_number, payment.amount, payment.method, businessId);
            return `($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4},'Success',NULL,$${offset + 5})`;
        });
        const inserted = await client.query(`
            INSERT INTO payments(order_id,order_number,amount,payment_method,payment_status,transaction_id,business_id)
            VALUES ${rows.join(",")}
            RETURNING id,amount,payment_method,payment_status,created_at
        `, values);
        insertedPayments = inserted.rows;
    }

    const nextStatus = keepOpen ? (isQrOnlineOrder ? order.status : "Open") : "Completed";
    const orderUpdate = await client.query(`
        UPDATE orders SET payment_method=$1,status=$2,non_chargeable_reason=$3,updated_at=CURRENT_TIMESTAMP
        WHERE id=$4 AND business_id=$5 RETURNING *
    `, [methodLabel, nextStatus, nonChargeable ? nonChargeableReason : null, normalizedOrderId, businessId]);
    const savedOrder = orderUpdate.rows[0];
    if (!keepOpen && body.createKot === true && order.checkout_settings?.kotEnabled !== false) {
        const channel = salesChannelsForSettings(order.checkout_settings).find(entry => entry.key === String(order.sales_channel_key || ""));
        const queueDevicePrint = channel?.qrMenu
            ? channel.kotPrintMode === "accepted"
            : channel?.kotPrintMode === "checkout";
        await createKOTForOrder(client, businessId, normalizedOrderId, { queueDevicePrint });
    }
    const paymentDescription = nonChargeable
        ? `Non-chargeable sale recorded · ${nonChargeableReason}.`
        : normalizedPayments.map(payment => `${payment.method}: ${payment.amount.toFixed(2)}`).join(" · ");
    await recordOrderActivity(client, normalizedOrderId, "Payment recorded", paymentDescription, req);
    if (!keepOpen) await recordOrderActivity(client, normalizedOrderId, "Order completed", "Sale completed.", req);

    if (!keepOpen && savedOrder.order_type === "Dine-in" && savedOrder.table_number) {
        const tableSettings = await readRestaurantTableSettings(client, businessId);
        const tableMeta = tableSettings.restaurantTableMetadata?.[String(savedOrder.table_number)] || {};
        if (tableMeta.isTemporary === true && !isPartialPayment) {
            await client.query(`DELETE FROM restaurant_tables WHERE table_number::text=$1 AND business_id=$2`, [String(savedOrder.table_number), businessId]);
            await saveRestaurantTableMetadata(client, businessId, String(savedOrder.table_number), null);
        } else {
            await client.query(`
                UPDATE restaurant_tables SET status='Available'
                WHERE business_id=$2
                  AND (table_number::text=$1::text OR (table_number::text !~ '^[0-9]+$' AND id::text=$1::text))
            `, [savedOrder.table_number, businessId]);
        }
    }

    const status = nonChargeable ? "Non-chargeable" : (keepOpen || isPartialPayment) ? "Partially Paid" : "Paid";
    const invoiceMethod = methodLabel;
    const invoiceResult = await client.query(`SELECT * FROM invoices WHERE order_id=$1 FOR UPDATE`, [normalizedOrderId]);
    let invoice = invoiceResult.rows[0] || null;
    let customerId = body.customerId ?? savedOrder.customer_id ?? null;
    if (customerId !== null) {
        customerId = Number(customerId);
        if (!Number.isInteger(customerId) || customerId <= 0) throw new Error("Invalid customer ID");
        const customer = await client.query(`SELECT id FROM customers WHERE id=$1 AND business_id=$2`, [customerId, businessId]);
        if (!customer.rows.length) throw new Error("Customer not found");
    }
    if (invoice) {
        const updatedInvoice = await client.query(`UPDATE invoices SET customer_id=COALESCE($1,customer_id),payment_method=$2,status=$3 WHERE id=$4 RETURNING *`, [customerId, invoiceMethod, status, invoice.id]);
        invoice = updatedInvoice.rows[0];
    } else {
        const invoicePrefix = String(checkoutSettings.invoicePrefix ?? "INV-").slice(0, 24);
        const invoicePadding = Number(checkoutSettings.invoiceNumberPadding || 6);
        const sequence = await nextInvoiceSequenceNumber(client, businessId, checkoutSettings.invoiceSequenceStart, invoicePrefix, invoicePadding);
        const invoiceNumber = invoicePrefix + String(sequence).padStart(Math.max(1, Math.min(12, invoicePadding || 6)), "0");
        const createdInvoice = await client.query(`
            INSERT INTO invoices(invoice_number,order_id,customer_id,invoice_date,subtotal,gst,total,payment_method,status)
            VALUES($1,$2,$3,CURRENT_TIMESTAMP,$4,$5,$6,$7,$8) RETURNING *
        `, [invoiceNumber, normalizedOrderId, customerId, Number(savedOrder.subtotal), Number(savedOrder.gst), Number(savedOrder.total), invoiceMethod, status]);
        invoice = createdInvoice.rows[0];
    }

    const allocationTotals = new Map();
    for (const allocation of (Array.isArray(order.allocations) ? order.allocations : [])) {
        const method = String(allocation.method || "Payment");
        allocationTotals.set(method, (allocationTotals.get(method) || 0) + Number(allocation.amount || 0));
    }
    for (const payment of normalizedPayments) {
        allocationTotals.set(payment.method, (allocationTotals.get(payment.method) || 0) + Number(payment.amount || 0));
    }
    const allocations = [...allocationTotals.entries()]
        .map(([method, amount]) => ({ method, amount: Math.round(amount * 100) / 100 }))
        .sort((left, right) => left.method.localeCompare(right.method));
    const amountCollected = Math.round(allocations.reduce((sum, row) => sum + row.amount, 0) * 100) / 100;
    const amountDue = nonChargeable ? 0 : Math.max(0, Math.round((billTotal - amountCollected) * 100) / 100);
    return {
        order: savedOrder,
        invoice,
        paymentSummary: { total: billTotal, amountCollected, amountDue, allocations },
        insertedPayments
    };
}

function awardSettlementLoyalty(insertedPayments, orderId) {
    for (const payment of insertedPayments || []) {
        if (Number(payment.amount) > 0) awardLoyaltyForPayment(payment.id, orderId, Number(payment.amount));
    }
}

app.post("/api/orders/:id/settle", async (req, res) => {
    const client = await pool.connect();
    const businessId = Number(req.user?.business_id);
    try {
        const orderId = Number(req.params.id);
        if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: "Invalid order ID" });
        await client.query("BEGIN");
        const result = await settleOrderWithClient(client, req, orderId, businessId, req.body || {});
        await client.query("COMMIT");
        awardSettlementLoyalty(result.insertedPayments, orderId);
        delete result.insertedPayments;
        res.json({ success: true, ...result });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("Order settlement error:", error);
        res.status(error.status || (error.message === "Order not found" ? 404 : 400)).json({ error: error.message || "Failed to settle order" });
    } finally {
        client.release();
    }
});
app.get("/api/orders/:id", async (req, res) => {
    try {
        const orderId = Number(req.params.id);
        const businessId = Number(req.user.business_id);
        const orderQuery = pool.query(
            "SELECT o.*,COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END) AS sale_channel,c.name AS customer_name,c.phone AS customer_phone,c.email AS customer_email,c.gstin AS customer_gstin,c.birth_date AS customer_birth_date,c.address AS customer_address,c.city AS customer_city,c.state AS customer_state,(SELECT i.invoice_number FROM invoices i WHERE i.order_id=o.id AND i.business_id=o.business_id ORDER BY i.id DESC LIMIT 1) AS invoice_number,(SELECT a.actor FROM order_activity a WHERE a.order_id=o.id AND a.business_id=o.business_id AND a.event_type='Order created' ORDER BY a.created_at ASC LIMIT 1) AS cashier_name,(SELECT a.event_type FROM order_activity a WHERE a.order_id=o.id AND a.business_id=o.business_id AND a.event_type IN ('Order cancelled','Order voided') ORDER BY a.created_at DESC,a.id DESC LIMIT 1) AS cancellation_event_type,EXISTS(SELECT 1 FROM order_cancellation_snapshots s WHERE s.order_id=o.id AND s.business_id=o.business_id AND s.restored_at IS NULL) AS restore_available,COALESCE(summary.amount_collected,0) AS amount_collected,COALESCE(summary.allocations,'[]'::json) AS payment_allocations FROM orders o LEFT JOIN customers c ON c.id=o.customer_id LEFT JOIN LATERAL (SELECT COALESCE(SUM(t.amount),0) AS amount_collected,COALESCE(json_agg(json_build_object('method',t.payment_method,'amount',t.amount) ORDER BY t.payment_method),'[]'::json) AS allocations FROM (SELECT payment_method,SUM(amount) AS amount FROM payments WHERE order_id=o.id AND business_id=o.business_id AND payment_status='Success' GROUP BY payment_method) t) summary ON TRUE WHERE o.id=$1 AND o.business_id=$2",
            [orderId, businessId]
        );
        const itemsQuery = pool.query(
            "SELECT oi.*,m.category,m.is_open_item FROM order_items oi LEFT JOIN menu m ON m.id=oi.menu_id AND m.business_id=$2 WHERE oi.order_id=$1 ORDER BY oi.id",
            [orderId, businessId]
        );
        const [orderResult, itemsResult] = await Promise.all([orderQuery, itemsQuery]);
        if (!orderResult.rows.length) return res.status(404).json({ error: "Order not found" });
        const row = orderResult.rows[0];
        const amountCollected = Number(row.amount_collected || 0);
        const allocations = Array.isArray(row.payment_allocations) ? row.payment_allocations : [];
        const nonChargeable = /non.?chargeable/i.test(String(row.payment_method || ""));
        const paymentSummary = {
            total: Number(row.total || 0),
            amountCollected,
            amountDue: nonChargeable ? 0 : Math.max(0, Math.round((Number(row.total || 0) - amountCollected) * 100) / 100),
            allocations
        };
        delete row.amount_collected;
        delete row.payment_allocations;
        res.json({ order: row, items: itemsResult.rows, paymentSummary });
    } catch (error) {
        console.error("Order detail load error:", error);
        res.status(500).json({ error: "Failed to load order" });
    }
});

app.put(
    "/api/orders/:id",
    async (req, res) => {
        const client = await pool.connect();

        try {
            await client.query("BEGIN");

            const orderId = Number(req.params.id);

            if (!Number.isInteger(orderId) || orderId <= 0) {
                throw new Error("Invalid order ID");
            }

            const restoreCancelled = req.body?.restoreCancelled === true || req.body?.restore_cancelled === true;
            const restoreVoided = req.body?.restoreVoided === true || req.body?.restore_voided === true;
            if (restoreCancelled || restoreVoided) {
                if (restoreCancelled && restoreVoided) throw Object.assign(new Error("Choose either restore cancelled order or unvoid bill."), { status: 400 });
                if (!isAdminPOSUser(req)) throw Object.assign(new Error("Only an admin can restore cancelled or voided orders."), { status: 403 });
                const businessId = Number(req.user.business_id);
                const locked = await client.query("SELECT * FROM orders WHERE id=$1 AND business_id=$2 FOR UPDATE", [orderId, businessId]);
                const cancelledOrder = locked.rows[0];
                if (!cancelledOrder) throw Object.assign(new Error("Order not found"), { status: 404 });
                if (String(cancelledOrder.status || "").toLowerCase() !== "cancelled") throw Object.assign(new Error("Only a cancelled or voided order can be restored."), { status: 409 });
                const snapshotResult = await client.query(`
                    SELECT id,previous_status,kot_snapshot
                    FROM order_cancellation_snapshots
                    WHERE business_id=$1 AND order_id=$2 AND restored_at IS NULL
                    ORDER BY id DESC LIMIT 1 FOR UPDATE
                `, [businessId, orderId]);
                const snapshot = snapshotResult.rows[0];
                if (!snapshot) throw Object.assign(new Error("This order has no saved restore snapshot. Create a new order to preserve kitchen tracking."), { status: 409 });
                const previousStatus = String(snapshot.previous_status || "");
                const wasVoided = previousStatus.toLowerCase() === "completed";
                if (restoreVoided !== wasVoided) throw Object.assign(new Error(wasVoided ? "Use Unvoid to restore this closed bill." : "Use Uncancel to restore this open order."), { status: 400 });
                if (!["Open", "Pending", "Preparing", "Ready", "Completed"].includes(previousStatus)) throw Object.assign(new Error("The saved order status cannot be restored safely."), { status: 409 });
                const kotSnapshot = Array.isArray(snapshot.kot_snapshot) ? snapshot.kot_snapshot : [];
                if (kotSnapshot.length) {
                    await client.query(`
                        UPDATE kot AS k
                        SET status=s.status,quantity=s.quantity,cancelled_quantity=s.cancelled_quantity
                        FROM jsonb_to_recordset($1::jsonb) AS s(id BIGINT,status VARCHAR(30),quantity INTEGER,cancelled_quantity INTEGER)
                        WHERE k.id=s.id AND k.order_id=$2 AND k.business_id=$3
                    `, [JSON.stringify(kotSnapshot), orderId, businessId]);
                }
                const restored = await client.query("UPDATE orders SET status=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2 AND business_id=$3 RETURNING *", [previousStatus, orderId, businessId]);
                await client.query("UPDATE order_cancellation_snapshots SET restored_at=CURRENT_TIMESTAMP WHERE id=$1 AND business_id=$2", [snapshot.id, businessId]);
                if (cancelledOrder.order_type === "Dine-in" && cancelledOrder.table_number) {
                    await client.query(`
                        UPDATE restaurant_tables t SET status=CASE WHEN EXISTS(
                            SELECT 1 FROM orders o WHERE o.business_id=$2 AND o.order_type='Dine-in'
                              AND (o.table_number::text=t.table_number::text OR (o.table_number::text !~ '^[0-9]+$' AND t.id::text=o.table_number::text))
                              AND o.status NOT IN ('Completed','Cancelled')
                        ) THEN 'Occupied' ELSE 'Available' END
                        WHERE t.business_id=$2 AND (
                            t.table_number::text=$1 OR ($1 !~ '^[0-9]+$' AND t.id::text=$1)
                        )
                    `, [cancelledOrder.table_number, businessId]);
                }
                await recordOrderActivity(client, orderId, wasVoided ? "Order unvoided" : "Order uncancelled", `Order restored to ${previousStatus} by ${orderActivityActorLabel(req)}.`, req);
                await client.query("COMMIT");
                return res.json({ success: true, restored: true, order: restored.rows[0] });
            }

            const {
                orderType,
                tableNumber,
                pax,
                paymentMethod,
                customerId,
                discount,
                serviceCharge,
                discountAdjustmentId,
                discountAdjustmentName,
                chargeAdjustmentId,
                chargeAdjustmentName,
                marketingDealId,
                marketingDealName,
                saleChannelKey,
                notes,
                createKot,
                items,
                itemCancellationReasons
            } = req.body;

            if (!orderType) {
                throw new Error("Order type is required");
            }

            const existingResult = await client.query(
                `
                SELECT *
                FROM orders
                WHERE id = $1 AND business_id = $2
                FOR UPDATE
                `,
                [orderId, Number(req.user.business_id)]
            );

            const existingOrder = existingResult.rows[0];

            if (!existingOrder) {
                throw new Error("Order not found");
            }
            const permissions = req.user.permissions && typeof req.user.permissions === "object" ? req.user.permissions : {};
            const adminDefaults = req.user.is_owner === true && req.user.permissions_override === null;
            const canEditClosed = adminDefaults || permissions["orders.edit_closed"] === true;
            const canEditAfterPrint = adminDefaults || permissions["orders.edit_after_print"] === true;
            const canEditOpen = adminDefaults || permissions["orders.edit_open"] === true || permissions["orders.edit"] === true;
            const orderSettingsRow = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [Number(req.user.business_id)]);
            const orderSettings = orderSettingsRow.rows[0]?.settings || {};
            const saleChannel = resolveSaleChannel(orderSettings, saleChannelKey || existingOrder.sales_channel_key || defaultSaleChannelForOrderType(orderSettings, orderType), orderType);
            if (marketingDealId) assertMarketingDealAvailableForBilling(orderSettings, marketingDealId, saleChannel.key);
            await assertBillingAdjustmentAvailableForChannel(client, Number(req.user.business_id), discountAdjustmentId, saleChannel.key);
            await assertBillingAdjustmentAvailableForChannel(client, Number(req.user.business_id), chargeAdjustmentId, saleChannel.key);
            const calculation = await calculatePosOrderTotals(client, Number(req.user.business_id), items, orderType, orderSettings, discount, serviceCharge, saleChannel.key);
            if (!discountAdjustmentId && !marketingDealId && req.body.discountOverride !== true && req.body.discount_override !== true) {
                const oldManualDiscount = Math.max(0, Number(existingOrder.discount || 0));
                if (Math.abs(Number(calculation.orderDiscount || 0) - oldManualDiscount) > 0.009) {
                    throw Object.assign(new Error("Changing a manual discount requires the Override Discount permission."), { status: 403 });
                }
            }
            if (!chargeAdjustmentId && req.body.chargeOverride !== true && req.body.charge_override !== true &&
                Math.abs(Number(calculation.serviceCharge || 0) - Number(existingOrder.service_charge || 0)) > 0.009) {
                throw Object.assign(new Error("Changing a manual charge requires the Override Charge permission."), { status: 403 });
            }
            const normalizedItems = calculation.items;
            const appliedSubtotal = calculation.subtotal;
            const appliedGst = calculation.gst;
            const appliedTotal = calculation.total;
            const appliedDiscount = calculation.discount;
            const appliedServiceCharge = calculation.serviceCharge;
            const shouldCreateKot = createKot === true && orderSettings.kotEnabled !== false;
            const queueDevicePrint = saleChannel.qrMenu
                ? saleChannel.kotPrintMode === "accepted"
                : saleChannel.kotPrintMode === "save";
            if (existingOrder.status === "Cancelled") throw new Error("Cancelled orders cannot be edited.");
            if (existingOrder.status === "Completed") {
                if (existingOrder.bill_printed_at ? !(canEditAfterPrint || canEditClosed) : !canEditClosed) {
                    throw Object.assign(new Error(existingOrder.bill_printed_at ? "You do not have permission to edit a printed bill." : "Only the business owner or a user with closed-bill editing can edit this closed bill."), { status: 403 });
                }
            } else if (!canEditOpen) {
                throw Object.assign(new Error("You do not have permission to edit open orders."), { status: 403 });
            }

            if (orderType === "Dine-in" && !tableNumber) {
                throw new Error("Please select a table for Dine-in order");
            }

            /*
             * If the table changed, release the old table.
             */
            if (
                existingOrder.order_type === "Dine-in" &&
                existingOrder.table_number &&
                existingOrder.table_number !== tableNumber
            ) {
                await client.query(
                    `
                    UPDATE restaurant_tables
                    SET status = 'Available'
                    WHERE table_number = $1 AND business_id = $2
                    `,
                    [existingOrder.table_number, Number(req.user.business_id)]
                );
            }

            /*
             * Lock the new table and make sure it exists.
             */
            if (orderType === "Dine-in") {
                const tableResult = await client.query(
                    `
                    SELECT *
                    FROM restaurant_tables
                    WHERE table_number = $1 AND business_id = $2
                    FOR UPDATE
                    `,
                    [tableNumber, Number(req.user.business_id)]
                );

                const table = tableResult.rows[0];

                if (!table) {
                    throw new Error("Selected table does not exist");
                }

                const partySize = Number(pax) || 1;
                if (!Number.isInteger(partySize) || partySize < 1 || (Number(table.capacity) > 0 && partySize > Number(table.capacity))) {
                    throw new Error(`Number of guests must be between 1 and ${Number(table.capacity) || "the table capacity"}`);
                }

                if (
                    table.status !== "Available" &&
                    table.table_number !== existingOrder.table_number
                ) {
                    throw new Error("Selected table is not available");
                }
            }

            const updatedOrderResult = await client.query(
                `
                UPDATE orders
                SET
                    order_type = $1,
                    table_number = $2,
                    subtotal = $3,
                    gst = $4,
                    total = $5,
                    payment_method = $6,
                    customer_id = $7,
                    discount = $8,
                    service_charge = $9,
                    notes = $10,
                    marketing_deal_id = $11,
                    marketing_deal_name = $12,
                    discount_adjustment_id = $13,
                    discount_adjustment_name = $14,
                    charge_adjustment_id = $15,
                    charge_adjustment_name = $16,
                    pax = $17,
                    sales_channel_key = $18,
                    sales_channel_name = $19,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $20 AND business_id = $21
                RETURNING *
                `,
                [
                    orderType,
                    tableNumber || null,
                    appliedSubtotal,
                    appliedGst,
                    appliedTotal,
                    paymentMethod || null,
                    customerId ? Number(customerId) : null,
                    appliedDiscount,
                    appliedServiceCharge,
                    notes ? String(notes).slice(0, 1000) : null,
                    marketingDealId ? String(marketingDealId).slice(0, 120) : null,
                    marketingDealName ? String(marketingDealName).slice(0, 120) : null,
                    discountAdjustmentId ? String(discountAdjustmentId).slice(0, 120) : null,
                    discountAdjustmentName ? String(discountAdjustmentName).slice(0, 120) : null,
                    chargeAdjustmentId ? String(chargeAdjustmentId).slice(0, 120) : null,
                    chargeAdjustmentName ? String(chargeAdjustmentName).slice(0, 120) : null,
                    orderType === "Dine-in" ? (Number(pax) || 1) : null,
                    saleChannel.key,
                    saleChannel.label,
                    orderId,
                    Number(req.user.business_id)
                ]
            );

            const updatedOrder = updatedOrderResult.rows[0];

            /*
             * Replace order items.
             */
            const allowedItemCancellationReasons = [...new Set((Array.isArray(orderSettings.cancellationReasons) ? orderSettings.cancellationReasons : ["Customer request", "Duplicate order", "Item unavailable", "Other"])
                .map(value => String(value || "").trim().slice(0, 120)).filter(Boolean))].slice(0, 30);
            const itemReplacement = await replaceOrderItemsPreservingKOT(client, Number(req.user.business_id), orderId, normalizedItems, {
                createMissingTickets: shouldCreateKot && existingOrder.status !== "Completed",
                queueDevicePrint,
                itemCancellationReasons,
                allowedCancellationReasons: allowedItemCancellationReasons
            });
            for (const event of itemReplacement.cancellationEvents) {
                const reasons = [...new Set(event.reasons.map(entry => entry.reason))].join(", ");
                await recordOrderActivity(client, updatedOrder.id, "Item cancelled", `${event.quantity} × ${event.itemName} removed. Reason: ${reasons}.`, req);
            }

            if (existingOrder.status === "Completed") {
                await client.query(`UPDATE invoices SET subtotal=$1,gst=$2,total=$3 WHERE order_id=$4`, [appliedSubtotal, appliedGst, appliedTotal, orderId]);
            }

            /*
             * Mark selected dine-in table occupied.
             */
            if (orderType === "Dine-in" && tableNumber) {
                await client.query(
                    `
                    UPDATE restaurant_tables
                    SET status = 'Occupied'
                    WHERE table_number = $1 AND business_id = $2
                    `,
                    [tableNumber, Number(req.user.business_id)]
                );
            }

            await recordOrderActivity(client, updatedOrder.id, existingOrder.status === "Completed" ? "Closed bill edited" : "Order updated", `Order details saved. New total: ${appliedTotal.toFixed(2)}.`, req);
            const previousDiscount = Number(existingOrder.discount || 0);
            const discountChanged = Math.abs(previousDiscount - Number(appliedDiscount || 0)) > 0.009 ||
                String(existingOrder.marketing_deal_name || existingOrder.discount_adjustment_name || "") !== String(marketingDealName || discountAdjustmentName || "");
            if (discountChanged) {
                const discountName = String(marketingDealName || discountAdjustmentName || "Manual discount").slice(0, 120);
                const eventType = Number(appliedDiscount || 0) > 0 ? "Discount changed" : "Discount removed";
                await recordOrderActivity(client, updatedOrder.id, eventType, `${previousDiscount.toFixed(2)} → ${Number(appliedDiscount || 0).toFixed(2)}${Number(appliedDiscount || 0) > 0 ? ` · ${discountName}` : ""}.`, req);
            }

            let checkoutResult = null;
            if (req.body.checkout && typeof req.body.checkout === "object") {
                checkoutResult = await settleOrderWithClient(client, req, orderId, Number(req.user.business_id), req.body.checkout);
            }

            await client.query("COMMIT");

            if (checkoutResult) awardSettlementLoyalty(checkoutResult.insertedPayments, orderId);

            const response = { success: true, order: checkoutResult?.order || updatedOrder };
            if (checkoutResult) {
                response.invoice = checkoutResult.invoice;
                response.paymentSummary = checkoutResult.paymentSummary;
            }
            res.json(response);

        } catch (e) {
            await client.query("ROLLBACK");

            console.error(
                "❌ Update order error:",
                e
            );

            res.status(e.status || 400).json({
                error: e.message
            });

        } finally {
            client.release();
        }
    }
);

app.put(
    "/api/orders/:id/cancel",
    async (req, res) => {

        const client =
            await pool.connect();

        try {

            await client.query("BEGIN");


            const orderResult =
                await client.query(
                    `
                    SELECT *
                    FROM orders
                    WHERE id = $1 AND business_id = $2
                    FOR UPDATE
                    `,
                    [req.params.id, Number(req.user.business_id)]
                );


            const order =
                orderResult.rows[0];


            if (!order) {

                await client.query(
                    "ROLLBACK"
                );

                return res.status(404).json({
                    error:
                        "Order not found"
                });

            }


            if (order.status === "Cancelled") throw Object.assign(new Error("This order has already been cancelled."), { status: 409 });
            const permissions = req.user.permissions && typeof req.user.permissions === "object" ? req.user.permissions : {};
            const adminDefaults = req.user.is_owner === true && req.user.permissions_override === null;
            const closed = order.status === "Completed";
            if (closed && !adminDefaults && permissions["orders.cancel_closed"] !== true) {
                throw Object.assign(new Error("You do not have permission to void a closed order."), { status: 403 });
            }
            if (!closed && !adminDefaults && permissions["orders.edit_open"] !== true && permissions["orders.edit"] !== true) {
                throw Object.assign(new Error("You do not have permission to cancel this open order."), { status: 403 });
            }
            const businessId = Number(req.user.business_id);
            const settingsResult = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
            const settings = settingsResult.rows[0]?.settings || {};
            const allowedReasons = [...new Set((Array.isArray(settings.cancellationReasons) ? settings.cancellationReasons : ["Customer request", "Duplicate order", "Item unavailable", "Other"])
                .map(value => String(value || "").trim().slice(0, 120)).filter(Boolean))].slice(0, 30);
            const reason = String(req.body?.reason || "").trim().slice(0, 300);
            if (!reason || !allowedReasons.includes(reason)) {
                throw Object.assign(new Error(allowedReasons.length ? "Choose a cancellation reason from Settings." : "Add a cancellation reason in Settings before cancelling orders."), { status: 400 });
            }

            const kotSnapshotResult = await client.query(`
                SELECT id,status,quantity,cancelled_quantity
                FROM kot
                WHERE order_id=$1 AND business_id=$2 AND quantity>0
                ORDER BY id
                FOR UPDATE
            `, [req.params.id, businessId]);
            await client.query(`
                INSERT INTO order_cancellation_snapshots(business_id,order_id,previous_status,kot_snapshot)
                VALUES($1,$2,$3,$4::jsonb)
            `, [businessId, order.id, String(order.status || "Open"), JSON.stringify(kotSnapshotResult.rows)]);


            const result =
                await client.query(
                    `
                    UPDATE orders
                    SET status = 'Cancelled', cancellation_reason=$3, cancelled_by_user_id=$4,
                        cancelled_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
                    WHERE id = $1 AND business_id = $2
                    RETURNING *
                    `,
                    [req.params.id, businessId, reason, Number(req.user.id)]
                );


            await client.query(
                `
                UPDATE kot
                SET status = 'Cancelled'
                    ,cancelled_quantity=cancelled_quantity+quantity,quantity=0
                WHERE order_id = $1
                AND business_id = $2
                AND quantity > 0
                `,
                [req.params.id, Number(req.user.business_id)]
            );


            if (
                order.order_type ===
                "Dine-in" &&
                order.table_number
            ) {

                await client.query(
                    `
                    UPDATE restaurant_tables
                    SET status = 'Available'
                    WHERE business_id = $2
                      AND (table_number::text = $1::text OR (table_number::text !~ '^[0-9]+$' AND id::text = $1::text))
                    `,
                    [order.table_number, Number(req.user.business_id)]
                );

            }

            await recordOrderActivity(client, order.id, closed ? "Order voided" : "Order cancelled", `Reason: ${reason}. ${closed ? "Voided" : "Cancelled"} by ${orderActivityActorLabel(req)}${closed ? ". Closed bill voided." : "."}`, req);

            await client.query("COMMIT");


            res.json({
                success: true,
                order: result.rows[0]
            });

        } catch (e) {

            await client.query(
                "ROLLBACK"
            );

            res.status(e.status || 400).json({
                error: e.message
            });

        } finally {

            client.release();

        }

    }
);


app.put(
    "/api/orders/:id/complete",
    async (req, res) => {

        try {

            const orderResult =
                await pool.query(
                    `
                    SELECT *
                    FROM orders
                    WHERE id = $1 AND business_id = $2
                    `,
                    [req.params.id, Number(req.user.business_id)]
                );

            const order =
                orderResult.rows[0];


            if (!order) {
                return res.status(404).json({ error: "Order not found" });
            }
            if (order.payment_method !== "Non-chargeable" || !String(order.non_chargeable_reason || "").trim()) {
                const paidResult = await pool.query("SELECT COALESCE(SUM(amount),0) AS paid FROM payments WHERE order_id=$1 AND business_id=$2 AND payment_status='Success'", [Number(req.params.id), Number(req.user.business_id)]);
                if (Number(paidResult.rows[0]?.paid || 0) + 0.01 < Number(order.total || 0)) return res.status(409).json({ error: "Record the full payment in Orders before closing this order." });
            }
            const result = await pool.query(`UPDATE orders SET status='Completed',updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND business_id=$2 RETURNING *`, [req.params.id, Number(req.user.business_id)]);

            await recordOrderActivity(pool, result.rows[0].id, "Order completed", "Order marked completed.", req);


            if (
                order.order_type ===
                "Dine-in" &&
                order.table_number
            ) {

                await pool.query(
                    `
                    UPDATE restaurant_tables
                    SET status = 'Available'
                    WHERE table_number = $1 AND business_id = $2
                    `,
                    [order.table_number, Number(req.user.business_id)]
                );

            }


            res.json({
                success: true,
                order: result.rows[0]
            });

        } catch (e) {

            res.status(500).json({
                error:
                    "Failed to complete order"
            });

        }

    }
);

// =====================================================
// INVOICES
// =====================================================


// -----------------------------------------------------
// GET ALL INVOICES
// -----------------------------------------------------

app.get(
    "/api/invoices",
    async (_, res) => {

        try {

            const result =
                await pool.query(
                    `
                    SELECT
                        i.*,
                        o.order_number,
                        COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END) AS order_type,
                        o.table_number
                    FROM invoices i

                    INNER JOIN orders o
                        ON o.id = i.order_id

                    ORDER BY
                        i.created_at DESC
                    `
                );

            res.json(
                result.rows
            );

        } catch (e) {

            console.error(
                "❌ Load invoices error:",
                e
            );

            res.status(500).json({
                error:
                    "Failed to load invoices"
            });

        }

    }
);


// -----------------------------------------------------
// GET INVOICE BY ID
// -----------------------------------------------------

app.get(
    "/api/invoices/:id",
    async (req, res) => {

        try {

            const invoiceResult =
                await pool.query(
                    `
                    SELECT
                        i.*,

                        o.order_number,
                        COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END) AS order_type,
                        o.table_number,

                        o.created_at AS order_created_at,

                        c.name AS customer_name,
                        c.phone AS customer_phone,
                        c.email AS customer_email

                    FROM invoices i

                    INNER JOIN orders o
                        ON o.id = i.order_id

                    LEFT JOIN customers c
                        ON c.id = i.customer_id

                    WHERE i.id = $1
                    `,
                    [req.params.id]
                );

            const invoice =
                invoiceResult.rows[0];

            if (!invoice) {

                return res.status(404).json({
                    error:
                        "Invoice not found"
                });

            }


            const items =
                (
                    await pool.query(
                        `
                        SELECT *
                        FROM order_items
                        WHERE order_id = $1
                        ORDER BY id
                        `,
                        [invoice.order_id]
                    )
                ).rows;


            res.json({
                invoice,
                items
            });

        } catch (e) {

            console.error(
                "❌ Load invoice error:",
                e
            );

            res.status(500).json({
                error:
                    "Failed to load invoice"
            });

        }

    }
);


// -----------------------------------------------------
// GET INVOICE BY ORDER ID
// -----------------------------------------------------

app.get(
    "/api/invoices/order/:orderId",
    async (req, res) => {

        try {

            const invoiceResult =
                await pool.query(
                    `
                    SELECT
                        i.*,

                        o.order_number,
                        COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END) AS order_type,
                        o.table_number,

                        o.created_at AS order_created_at

                    FROM invoices i

                    INNER JOIN orders o
                        ON o.id = i.order_id

                    WHERE i.order_id = $1
                    `,
                    [req.params.orderId]
                );

            const invoice =
                invoiceResult.rows[0];

            if (!invoice) {

                return res.status(404).json({
                    error:
                        "Invoice not found for this order"
                });

            }


            const items =
                (
                    await pool.query(
                        `
                        SELECT *
                        FROM order_items
                        WHERE order_id = $1
                        ORDER BY id
                        `,
                        [invoice.order_id]
                    )
                ).rows;


            res.json({
                invoice,
                items
            });

        } catch (e) {

            console.error(
                "❌ Load order invoice error:",
                e
            );

            res.status(500).json({
                error:
                    "Failed to load order invoice"
            });

        }

    }
);


// -----------------------------------------------------
// CREATE INVOICE
// -----------------------------------------------------

app.post(
    "/api/invoices",
    async (req, res) => {

        const orderId =
            Number(
                req.body.orderId ||
                req.body.order_id
            );

        const customerId =
            req.body.customerId ||
            req.body.customer_id ||
            null;


        if (
            !Number.isInteger(orderId) ||
            orderId <= 0
        ) {

            return res.status(400).json({
                error:
                    "Valid order ID is required"
            });

        }


        const client =
            await pool.connect();


        try {

            await client.query(
                "BEGIN"
            );


            // -----------------------------------------
            // LOCK ORDER
            // -----------------------------------------

            const orderResult =
                await client.query(
                    `
                    SELECT *
                    FROM orders
                    WHERE id = $1
                    FOR UPDATE
                    `,
                    [orderId]
                );

            const order =
                orderResult.rows[0];


            if (!order) {

                throw new Error(
                    "Order not found"
                );

            }


            // -----------------------------------------
            // PREVENT DUPLICATE INVOICE
            // -----------------------------------------

            const existingResult =
                await client.query(
                    `
                    SELECT *
                    FROM invoices
                    WHERE order_id = $1
                    FOR UPDATE
                    `,
                    [orderId]
                );

            if (
                existingResult.rows.length
            ) {

                await client.query(
                    "COMMIT"
                );

                return res.json({
                    success: true,

                    alreadyExists: true,

                    invoice:
                        existingResult.rows[0]
                });

            }


            // -----------------------------------------
            // OPTIONAL CUSTOMER VALIDATION
            // -----------------------------------------

            let validCustomerId = null;


            if (customerId !== null) {

                const parsedCustomerId =
                    Number(customerId);


                if (
                    !Number.isInteger(
                        parsedCustomerId
                    ) ||
                    parsedCustomerId <= 0
                ) {

                    throw new Error(
                        "Invalid customer ID"
                    );

                }


                const customerResult =
                    await client.query(
                        `
                        SELECT id
                        FROM customers
                        WHERE id = $1
                        `,
                        [parsedCustomerId]
                    );


                if (
                    !customerResult.rows.length
                ) {

                    throw new Error(
                        "Customer not found"
                    );

                }


                validCustomerId =
                    parsedCustomerId;

            }


            // -----------------------------------------
            // GENERATE INVOICE NUMBER
            // -----------------------------------------

            const invoiceSettings = (await client.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [Number(req.user.business_id)])).rows[0]?.settings || {};
            const invoicePrefix = String(invoiceSettings.invoicePrefix ?? "INV-").slice(0, 24);
            const invoicePadding = Number(invoiceSettings.invoiceNumberPadding || 6);
            const sequenceNumber = await nextInvoiceSequenceNumber(client, Number(req.user.business_id), invoiceSettings.invoiceSequenceStart, invoicePrefix, invoicePadding);
            const invoiceNumber = invoicePrefix + String(sequenceNumber).padStart(Math.max(1, Math.min(12, invoicePadding || 6)), "0");


            // -----------------------------------------
            // CREATE INVOICE
            // -----------------------------------------

            const invoiceResult =
                await client.query(
                    `
                    INSERT INTO invoices
                    (
                        invoice_number,
                        order_id,
                        customer_id,
                        invoice_date,
                        subtotal,
                        gst,
                        total,
                        payment_method,
                        status
                    )
                    VALUES
                    (
                        $1,
                        $2,
                        $3,
                        CURRENT_TIMESTAMP,
                        $4,
                        $5,
                        $6,
                        $7,
                        'Generated'
                    )
                    RETURNING *
                    `,
                    [
                        invoiceNumber,
                        order.id,
                        validCustomerId,
                        Number(order.subtotal),
                        Number(order.gst),
                        Number(order.total),
                        order.payment_method ||
                        null
                    ]
                );


            const invoice =
                invoiceResult.rows[0];


            await client.query(
                "COMMIT"
            );


            res.status(201).json({
                success: true,
                alreadyExists: false,
                invoice
            });

        } catch (e) {

            await client.query(
                "ROLLBACK"
            );


            console.error(
                "❌ Create invoice error:",
                e
            );


            res.status(400).json({
                error:
                    e.message
            });

        } finally {

            client.release();

        }

    }
);

// =====================================================
// RESERVATIONS
// =====================================================

app.get(
    "/api/reservations",
    async (req, res) => {

        try {
            await syncDueReservationsForBusiness(pool, Number(req.user.business_id));

            const result =
                await pool.query(
                    `
                    SELECT *
                    FROM reservations
                    WHERE business_id=$1
                    ORDER BY
                        reservation_date ASC,
                        reservation_time ASC
                    `,
                    [Number(req.user.business_id)]
                );

            res.json(result.rows);

        } catch (e) {

            res.status(500).json({
                error:
                    "Failed to load reservations"
            });

        }

    }
);

async function syncDueReservationsForBusiness(queryable, businessId) {
    if (!Number.isInteger(Number(businessId)) || Number(businessId) <= 0) return;
    await queryable.query(`
        WITH due_reservations AS (
            UPDATE reservations
            SET status='Arrived'
            WHERE business_id=$1
              AND status='Confirmed'
              AND table_number IS NOT NULL
              AND (reservation_date + reservation_time) <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')
            RETURNING business_id, table_number
        )
        UPDATE restaurant_tables AS tables
        SET status='Occupied'
        FROM due_reservations AS due
        WHERE tables.business_id=due.business_id
          AND tables.table_number=due.table_number
          AND tables.status <> 'Occupied'
    `, [Number(businessId)]);
}


app.post(
    "/api/reservations",
    async (req, res) => {

        const b = req.body;

        const name =
            b.customerName ||
            b.customer_name;

        const phone =
            b.phone;

        const date =
            b.reservationDate ||
            b.reservation_date;

        const time =
            b.reservationTime ||
            b.reservation_time;

        const guests =
            Number(b.guests);

        const table =
            b.tableNumber ||
            b.table_number ||
            null;


        const client =
            await pool.connect();


        try {

            if (
                !name ||
                !phone ||
                !date ||
                !time ||
                !guests
            ) {

                throw new Error(
                    "Required reservation information is missing"
                );

            }


            await client.query("BEGIN");


            if (table) {

                const tableResult =
                    await client.query(
                        `
                        SELECT *
                        FROM restaurant_tables
                        WHERE table_number = $1 AND business_id = $2
                        FOR UPDATE
                        `,
                        [table, Number(req.user.business_id)]
                    );


                const restaurantTable =
                    tableResult.rows[0];


                if (!restaurantTable) {

                    throw new Error(
                        "Selected table does not exist"
                    );

                }


                const conflict =
                    await client.query(
                        `
                        SELECT 1
                        FROM reservations
                        WHERE table_number = $1
                        AND reservation_date = $2
                        AND reservation_time = $3
                        AND status IN
                            ('Reserved','Confirmed')
                        AND business_id = $4
                        LIMIT 1
                        `,
                        [
                            table,
                            date,
                            time,
                            Number(req.user.business_id)
                        ]
                    );


                if (conflict.rows.length) {

                    throw new Error(
                        "This table is already reserved for that date and time"
                    );

                }

            }


            const result =
                await client.query(
                    `
                    INSERT INTO reservations
                    (
                        customer_name,
                        phone,
                        reservation_date,
                        reservation_time,
                        guests,
                        table_number,
                        status,
                        notes,
                        business_id
                    )
                    VALUES
                    ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                    RETURNING *
                    `,
                    [
                        name,
                        phone,
                        date,
                        time,
                        guests,
                        table,
                        b.status ||
                        "Reserved",
                        b.notes ||
                        null,
                        Number(req.user.business_id)
                    ]
                );
            await client.query("COMMIT");


            res.status(201).json({
                success: true,
                reservation:
                    result.rows[0]
            });

        } catch (e) {

            await client.query(
                "ROLLBACK"
            );

            res.status(400).json({
                error: e.message
            });

        } finally {

            client.release();

        }

    }
);


app.put(
    "/api/reservations/:id/status",
    async (req, res) => {

        const client =
            await pool.connect();

        try {

            await client.query("BEGIN");


            const reservationResult =
                await client.query(
                    `
                    SELECT *
                    FROM reservations
                    WHERE id = $1 AND business_id = $2
                    FOR UPDATE
                    `,
                    [req.params.id, Number(req.user.business_id)]
                );


            const reservation =
                reservationResult.rows[0];


            if (!reservation) {

                throw new Error(
                    "Reservation not found"
                );

            }


            const allowed = [
                "Reserved",
                "Confirmed",
                "Arrived",
                "Cancelled",
                "Completed"
            ];


            if (
                !allowed.includes(
                    req.body.status
                )
            ) {

                throw new Error(
                    "Invalid reservation status"
                );

            }


            const status =
                req.body.status;


            const updated =
                (
                    await client.query(
                        `
                        UPDATE reservations
                        SET status = $1
                        WHERE id = $2 AND business_id = $3
                        RETURNING *
                        `,
                        [
                            status,
                            req.params.id,
                            Number(req.user.business_id)
                        ]
                    )
                ).rows[0];


            if (reservation.table_number) {

                if (status === "Arrived") {

                    await client.query(
                        `
                        UPDATE restaurant_tables
                        SET status = 'Occupied'
                        WHERE table_number = $1 AND business_id = $2
                        `,
                        [
                            reservation.table_number,
                            Number(req.user.business_id)
                        ]
                    );

                } else if (
                    [
                        "Cancelled",
                        "Completed"
                    ].includes(status)
                ) {

                    await client.query(
                        `
                        UPDATE restaurant_tables
                        SET status = 'Available'
                        WHERE table_number = $1 AND business_id = $2
                        `,
                        [
                            reservation.table_number,
                            Number(req.user.business_id)
                        ]
                    );

                }

            }

            if (status === "Confirmed") {
                await syncDueReservationsForBusiness(client, Number(req.user.business_id));
            }

            const finalReservation = status === "Confirmed"
                ? (await client.query(
                    "SELECT * FROM reservations WHERE id=$1 AND business_id=$2",
                    [req.params.id, Number(req.user.business_id)]
                )).rows[0]
                : updated;


            await client.query("COMMIT");


            res.json({
                success: true,
                reservation: finalReservation
            });

        } catch (e) {

            await client.query(
                "ROLLBACK"
            );

            res.status(400).json({
                error: e.message
            });

        } finally {

            client.release();

        }

    }
);


// =====================================================
// KOT GROUPS
// =====================================================

app.get("/api/kot-groups", async (req,res)=>{
    try {
        const r=await pool.query(`SELECT kg.*,p.name AS printer_name,p.connection_type AS printer_connection_type FROM kot_groups kg LEFT JOIN printers p ON p.id=kg.printer_id AND p.business_id=kg.business_id WHERE kg.business_id=$1 ORDER BY kg.sort_order ASC, kg.name ASC`,[Number(req.user.business_id)]);
        res.json(r.rows);
    } catch(e){res.status(500).json({error:"Failed to load KOT groups"});}
});
app.get("/api/kot-groups/printers", async (req,res)=>{
    try {
        const rows=await pool.query(`SELECT id,name,connection_type,paper_width FROM printers WHERE business_id=$1 AND active=TRUE ORDER BY is_default DESC,name`,[Number(req.user.business_id)]);
        res.json(rows.rows);
    } catch(e){res.status(500).json({error:"Failed to load printers for KOT groups"});}
});
async function validateKOTGroupPrinter(value,businessId){
    const id=Number(value)||null;
    if(!id)return null;
    const found=await pool.query(`SELECT id FROM printers WHERE id=$1 AND business_id=$2 AND active=TRUE`,[id,businessId]);
    if(!found.rows.length)throw Object.assign(new Error("Select an active printer for this business."),{status:400});
    return id;
}
function cleanKOTGroupTargets(body={}){
    const categoryNames=[...new Set((Array.isArray(body.categoryNames)?body.categoryNames:[]).map(value=>String(value||"").trim().slice(0,120)).filter(Boolean))].slice(0,100);
    const itemIds=[...new Set((Array.isArray(body.itemIds)?body.itemIds:[]).map(Number).filter(id=>Number.isInteger(id)&&id>0))].slice(0,1000);
    return {categoryNames,itemIds};
}
app.post("/api/kot-groups", async (req,res)=>{
    try {
        const businessId=Number(req.user.business_id);
        const name=String(req.body.name||"").trim();
        if(!name)return res.status(400).json({error:"KOT group name is required"});
        const printerId=await validateKOTGroupPrinter(req.body.printerId,businessId);
        const targets=cleanKOTGroupTargets(req.body);
        const r=await pool.query(`INSERT INTO kot_groups(name,description,station,sort_order,active,business_id,printer_id,category_names,item_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) RETURNING *`,[name,String(req.body.description||"").trim()||null,String(req.body.station||"Kitchen"),Number(req.body.sortOrder||0),req.body.active!==false,businessId,printerId,JSON.stringify(targets.categoryNames),JSON.stringify(targets.itemIds)]);
        res.status(201).json(r.rows[0]);
    }catch(e){if(e.code==="23505")return res.status(409).json({error:"KOT group already exists"});res.status(e.status||500).json({error:e.message||"Failed to create KOT group"});}
});
app.put("/api/kot-groups/:id", async (req,res)=>{
    try {
        const id=Number(req.params.id); const businessId=Number(req.user.business_id);
        if(!Number.isInteger(id)||id<=0)return res.status(400).json({error:"Invalid KOT group ID"});
        const printerId=await validateKOTGroupPrinter(req.body.printerId,businessId);
        const targets=cleanKOTGroupTargets(req.body);
        const r=await pool.query(`UPDATE kot_groups SET name=$1,description=$2,station=$3,sort_order=$4,active=$5,printer_id=$6,category_names=$7::jsonb,item_ids=$8::jsonb,updated_at=CURRENT_TIMESTAMP WHERE id=$9 AND business_id=$10 RETURNING *`,[String(req.body.name||"").trim(),String(req.body.description||"").trim()||null,String(req.body.station||"Kitchen"),Number(req.body.sortOrder||0),req.body.active!==false,printerId,JSON.stringify(targets.categoryNames),JSON.stringify(targets.itemIds),id,businessId]);
        if(!r.rows.length)return res.status(404).json({error:"KOT group not found"}); res.json(r.rows[0]);
    }catch(e){if(e.code==="23505")return res.status(409).json({error:"KOT group already exists"});res.status(e.status||500).json({error:e.message||"Failed to update KOT group"});}
});
app.delete("/api/kot-groups/:id", async (req,res)=>{
    try { const id=Number(req.params.id); const r=await pool.query(`DELETE FROM kot_groups WHERE id=$1 AND business_id=$2 RETURNING id`,[id,Number(req.user.business_id)]); if(!r.rows.length)return res.status(404).json({error:"KOT group not found"}); res.json({success:true}); } catch(e){res.status(500).json({error:"Failed to delete KOT group"});}
});

app.get("/api/kot-device-print-settings", async (req,res)=>{
    try {
        const businessId=Number(req.user.business_id);
        const result=await pool.query(`
            INSERT INTO kot_device_print_hosts(business_id,enabled)
            VALUES($1,FALSE)
            ON CONFLICT(business_id) DO UPDATE SET business_id=EXCLUDED.business_id
            RETURNING enabled,host_device_id,last_heartbeat
        `,[businessId]);
        const host=result.rows[0];
        res.json({enabled:host.enabled===true,hostActive:Boolean(host.host_device_id&&host.last_heartbeat&&new Date(host.last_heartbeat).getTime()>Date.now()-30000),isThisDeviceHost:String(host.host_device_id||"")===String(req.device?.device_id||"")});
    }catch(e){res.status(500).json({error:"Failed to load counter ticket printing setting"});}
});

app.get("/api/kot-printing-mode", async (req,res)=>{
    try {
        const result=await pool.query("SELECT enabled FROM kot_device_print_hosts WHERE business_id=$1 LIMIT 1",[Number(req.user.business_id)]);
        res.json({printAllTicketsFromDevice:result.rows[0]?.enabled===true});
    }catch(e){res.status(500).json({error:"Could not load kitchen ticket printing mode."});}
});

app.put("/api/kot-device-print-settings", async (req,res)=>{
    try {
        const businessId=Number(req.user.business_id);
        if(typeof req.body?.enabled!=="boolean")return res.status(400).json({error:"Choose whether counter ticket printing is on or off."});
        const result=await pool.query(`
            INSERT INTO kot_device_print_hosts(business_id,enabled)
            VALUES($1,$2)
            ON CONFLICT(business_id) DO UPDATE
              SET enabled=EXCLUDED.enabled,
                  host_device_id=CASE WHEN EXCLUDED.enabled THEN kot_device_print_hosts.host_device_id ELSE NULL END,
                  last_heartbeat=CASE WHEN EXCLUDED.enabled THEN kot_device_print_hosts.last_heartbeat ELSE NULL END,
                  updated_at=CURRENT_TIMESTAMP
            RETURNING enabled,host_device_id,last_heartbeat
        `,[businessId,req.body.enabled]);
        const host=result.rows[0];
        res.json({success:true,enabled:host.enabled===true,hostActive:Boolean(host.host_device_id&&host.last_heartbeat&&new Date(host.last_heartbeat).getTime()>Date.now()-30000),isThisDeviceHost:String(host.host_device_id||"")===String(req.device?.device_id||"")});
    }catch(e){console.error("Counter ticket printing setting update failed:",e);res.status(500).json({error:"Could not update counter ticket printing."});}
});

app.post("/api/kot-print-jobs/claim", async (req,res)=>{
    try {
        const businessId=Number(req.user.business_id);
        const deviceId=String(req.device?.device_id||"").trim();
        if(!deviceId)return res.status(403).json({error:"This POS device is not registered for ticket printing."});
        const claimed=await pool.query(`
            WITH renewed_host AS (
                UPDATE kot_device_print_hosts
                SET host_device_id=$2,last_heartbeat=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
                WHERE business_id=$1 AND enabled=TRUE
                  AND (host_device_id IS NULL OR host_device_id=$2 OR last_heartbeat IS NULL OR last_heartbeat<CURRENT_TIMESTAMP-INTERVAL '30 seconds')
                  AND (host_device_id IS DISTINCT FROM $2 OR last_heartbeat IS NULL OR last_heartbeat<CURRENT_TIMESTAMP-INTERVAL '15 seconds')
                RETURNING business_id
            ), active_host AS (
                SELECT business_id FROM renewed_host
                UNION
                SELECT business_id FROM kot_device_print_hosts
                WHERE business_id=$1 AND enabled=TRUE AND host_device_id=$2
                  AND last_heartbeat>=CURRENT_TIMESTAMP-INTERVAL '30 seconds'
            ), next_job AS (
                SELECT j.id FROM kot_device_print_jobs j
                JOIN active_host h ON h.business_id=j.business_id
                WHERE j.business_id=$1 AND j.attempts<3 AND j.next_attempt_at<=CURRENT_TIMESTAMP
                  AND (j.status='pending' OR (j.status='claimed' AND j.lease_until<CURRENT_TIMESTAMP))
                ORDER BY j.id
                FOR UPDATE OF j SKIP LOCKED
                LIMIT 1
            ), claimed_job AS (
                UPDATE kot_device_print_jobs j
                SET status='claimed',attempts=j.attempts+1,claimed_by_device_id=$2,
                    lease_until=CURRENT_TIMESTAMP+INTERVAL '2 minutes',last_error=NULL
                FROM next_job
                WHERE j.id=next_job.id AND j.business_id=$1
                RETURNING j.id,j.order_id,j.ticket_number,j.attempts
            )
            SELECT * FROM claimed_job
        `,[businessId,deviceId]);
        res.json({success:true,job:claimed.rows[0]||null});
    }catch(e){console.error("Counter KOT print job claim failed:",e);res.status(500).json({error:"Could not check for kitchen tickets to print."});}
});

app.post("/api/kot-print-jobs/:id/complete", async (req,res)=>{
    try {
        const jobId=Number(req.params.id),businessId=Number(req.user.business_id),deviceId=String(req.device?.device_id||"");
        if(!Number.isInteger(jobId)||jobId<=0)return res.status(400).json({error:"Invalid print job."});
        const printed=req.body?.success===true;
        const error=String(req.body?.error||"").trim().slice(0,500)||null;
        const result=await pool.query(`
            UPDATE kot_device_print_jobs
            SET status=CASE WHEN $1 THEN 'printed' WHEN attempts>=3 THEN 'failed' ELSE 'pending' END,
                printed_at=CASE WHEN $1 THEN CURRENT_TIMESTAMP ELSE printed_at END,
                next_attempt_at=CASE WHEN $1 OR attempts>=3 THEN next_attempt_at ELSE CURRENT_TIMESTAMP+INTERVAL '15 seconds' END,
                lease_until=NULL,last_error=CASE WHEN $1 THEN NULL ELSE $2 END
            WHERE id=$3 AND business_id=$4 AND status='claimed' AND claimed_by_device_id=$5
            RETURNING status,attempts
        `,[printed,error,jobId,businessId,deviceId]);
        if(!result.rows.length)return res.status(409).json({error:"This print job is no longer assigned to this device."});
        res.json({success:true,status:result.rows[0].status,attempts:Number(result.rows[0].attempts)});
    }catch(e){console.error("Counter KOT print job completion failed:",e);res.status(500).json({error:"Could not record the kitchen ticket print result."});}
});

// =====================================================
// KOT
// =====================================================

app.get("/api/kot/notifications", async (req,res)=>{
    const businessId=Number(req.user.business_id);
    const hasKotCursor=req.query.afterId!==undefined;
    const hasActivityCursor=req.query.afterActivityId!==undefined;
    const afterKotId=hasKotCursor?Number(req.query.afterId):null;
    const afterActivityId=hasActivityCursor?Number(req.query.afterActivityId):null;
    if(hasKotCursor&&(!Number.isSafeInteger(afterKotId)||afterKotId<0))return res.status(400).json({error:"Invalid KOT cursor"});
    if(hasActivityCursor&&(!Number.isSafeInteger(afterActivityId)||afterActivityId<0))return res.status(400).json({error:"Invalid kitchen status cursor"});
    try{
        const result=await pool.query(`
            WITH latest AS (
                SELECT
                    COALESCE((SELECT MAX(id) FROM kot WHERE business_id=$1),0)::bigint AS latest_kot_id,
                    COALESCE((SELECT MAX(id) FROM order_activity WHERE business_id=$1),0)::bigint AS latest_activity_id
            ),
            kot_batch AS (
                SELECT id FROM kot
                WHERE business_id=$1 AND $2::bigint IS NOT NULL AND id>$2
                ORDER BY id LIMIT 501
            ),
            kot_page AS (
                SELECT id FROM kot_batch ORDER BY id LIMIT 500
            ),
            activity_batch AS (
                SELECT id,order_id FROM order_activity
                WHERE business_id=$1 AND event_type='Kitchen status changed'
                  AND $3::bigint IS NOT NULL AND id>$3
                ORDER BY id LIMIT 501
            ),
            activity_page AS (
                SELECT id,order_id FROM activity_batch ORDER BY id LIMIT 500
            ),
            candidates AS (
                SELECT id,0::bigint AS activity_id FROM kot_page
                UNION ALL
                SELECT k.id,MAX(a.id)::bigint AS activity_id
                FROM activity_page a
                JOIN kot k ON k.order_id=a.order_id AND k.business_id=$1
                GROUP BY k.id
            ),
            ticket_ids AS (
                SELECT id,MAX(activity_id)::bigint AS activity_id FROM candidates GROUP BY id
            ),
            tickets AS (
                SELECT k.id,k.business_id,k.order_id,k.item_name,k.quantity,k.status,k.created_at,k.kot_group_id,
                       k.options,k.cancelled_quantity,k.ticket_number,
                       kg.name AS kot_group_name,kg.station AS kot_group_station,
                       o.order_number,o.order_type,o.table_number,o.pax,o.notes AS order_notes,
                       o.status AS order_status,o.public_tracking_token
                FROM ticket_ids ids
                JOIN kot k ON k.id=ids.id AND k.business_id=$1
                JOIN orders o ON o.id=k.order_id AND o.business_id=$1
                LEFT JOIN kot_groups kg ON kg.id=k.kot_group_id AND kg.business_id=$1
            )
            SELECT latest.latest_kot_id,latest.latest_activity_id,
                   CASE WHEN (SELECT COUNT(*) FROM kot_batch)>500
                        THEN COALESCE((SELECT MAX(id) FROM kot_page),$2,0)
                        ELSE latest.latest_kot_id END AS cursor_kot_id,
                   CASE WHEN (SELECT COUNT(*) FROM activity_batch)>500
                        THEN COALESCE((SELECT MAX(id) FROM activity_page),$3,0)
                        ELSE latest.latest_activity_id END AS cursor_activity_id,
                   COALESCE((SELECT json_agg(row_to_json(t) ORDER BY t.created_at DESC,t.id DESC) FROM tickets t),'[]'::json) AS items,
                   $4::boolean AS seeded
            FROM latest
        `,[businessId,afterKotId,afterActivityId,!hasKotCursor&&!hasActivityCursor]);
        const row=result.rows[0]||{};
        res.set("Cache-Control","private, no-store").json({
            latestKotId:Number(row.latest_kot_id||0),latestActivityId:Number(row.latest_activity_id||0),
            cursorKotId:Number(row.cursor_kot_id||0),cursorActivityId:Number(row.cursor_activity_id||0),
            seeded:row.seeded===true,items:row.items||[]
        });
    }catch(error){
        console.error("KOT notification poll failed:",error);
        res.status(500).json({error:"Failed to check for kitchen ticket updates"});
    }
});

app.get(
    "/api/kot",
    async (req,res)=>{
        try {
            const orderId=req.query.orderId===undefined?null:Number(req.query.orderId);
            if(orderId!==null&&(!Number.isInteger(orderId)||orderId<=0))return res.status(400).json({error:"Invalid order ID"});
            const range=orderId!==null?"all":(req.query.range||"today");
            const dateRange=range==="all"?{start:"TIMESTAMP '1970-01-01'",end:"CURRENT_TIMESTAMP + INTERVAL '1 day'"}:getReportDateRange(range,req.query.from,req.query.to);
            if(orderId!==null){
                const result=await pool.query(`
                SELECT k.*,kg.name AS kot_group_name,kg.station AS kot_group_station,kg.printer_id,
                       p.name AS printer_name,p.connection_type AS printer_connection_type,p.host AS printer_host,p.port AS printer_port,
                       p.bluetooth_name AS printer_bluetooth_name,p.service_uuid AS printer_service_uuid,
                       p.characteristic_uuid AS printer_characteristic_uuid,p.paper_width AS printer_paper_width,
                       o.order_number,o.order_type,o.table_number,o.pax,o.notes AS order_notes,o.status AS order_status
                FROM kot k JOIN orders o ON k.order_id=o.id
                LEFT JOIN kot_groups kg ON kg.id=k.kot_group_id AND kg.business_id=o.business_id
                LEFT JOIN printers p ON p.id=kg.printer_id AND p.business_id=o.business_id
                WHERE o.business_id=$1 AND ($2::int IS NULL OR o.id=$2::int)
                  AND k.created_at >= ${dateRange.start}
                  AND k.created_at < ${dateRange.end}
                ORDER BY k.created_at DESC
                `,[Number(req.user.business_id),orderId]);
                return res.json(result.rows);
            }

            // Keep the original array response for older desktop clients. The
            // current POS requests a bounded page by sending `limit`.
            const pagingRequested=req.query.limit!==undefined||req.query.beforeCreatedAt!==undefined||req.query.beforeId!==undefined;
            if(!pagingRequested){
                const result=await pool.query(`
                    SELECT k.id,k.business_id,k.order_id,k.item_name,k.quantity,k.status,k.created_at,k.kot_group_id,
                           k.options,k.cancelled_quantity,k.ticket_number,
                           kg.name AS kot_group_name,kg.station AS kot_group_station,
                           o.order_number,o.order_type,o.table_number,o.pax,o.notes AS order_notes,o.status AS order_status
                    FROM kot k JOIN orders o ON k.order_id=o.id
                    LEFT JOIN kot_groups kg ON kg.id=k.kot_group_id AND kg.business_id=o.business_id
                    WHERE o.business_id=$1
                      AND k.created_at >= ${dateRange.start}
                      AND k.created_at < ${dateRange.end}
                    ORDER BY k.created_at DESC
                `,[Number(req.user.business_id)]);
                return res.json(result.rows);
            }

            const limit=req.query.limit===undefined?50:Number(req.query.limit);
            if(!Number.isSafeInteger(limit)||limit<1||limit>100)return res.status(400).json({error:"KOT page size must be between 1 and 100."});
            const hasCursor=req.query.beforeCreatedAt!==undefined||req.query.beforeId!==undefined;
            const beforeCreatedAt=hasCursor?String(req.query.beforeCreatedAt||""):null;
            const beforeCreatedAtMs=hasCursor?Date.parse(beforeCreatedAt):NaN;
            const beforeId=hasCursor?Number(req.query.beforeId):null;
            if(hasCursor&&(!Number.isFinite(beforeCreatedAtMs)||!Number.isSafeInteger(beforeId)||beforeId<=0)){
                return res.status(400).json({error:"Invalid KOT history cursor."});
            }
            const cursorDate=hasCursor?new Date(beforeCreatedAtMs).toISOString():null;
            const result=await pool.query(`
                WITH ticket_keys AS (
                    SELECT k.order_id,k.ticket_number,
                           MAX(k.created_at) AS page_created_at,
                           MAX(k.id) AS page_id
                    FROM kot k
                    WHERE k.business_id=$1
                      AND k.created_at >= ${dateRange.start}
                      AND k.created_at < ${dateRange.end}
                    GROUP BY k.order_id,k.ticket_number
                ), ticket_batch AS (
                    SELECT order_id,ticket_number,page_created_at,page_id
                    FROM ticket_keys
                    WHERE $2::timestamptz IS NULL
                       OR (page_created_at,page_id)<($2::timestamptz,$3::bigint)
                    ORDER BY page_created_at DESC,page_id DESC
                    LIMIT $4::int
                ), ticket_page AS (
                    SELECT order_id,ticket_number,page_created_at,page_id
                    FROM ticket_batch
                    ORDER BY page_created_at DESC,page_id DESC
                    LIMIT $5::int
                ), page_items AS (
                    SELECT k.id,k.business_id,k.order_id,k.item_name,k.quantity,k.status,k.created_at,k.kot_group_id,
                           k.options,k.cancelled_quantity,k.ticket_number,
                           kg.name AS kot_group_name,kg.station AS kot_group_station,
                           o.order_number,o.order_type,o.table_number,o.pax,o.notes AS order_notes,o.status AS order_status
                    FROM ticket_page page
                    JOIN kot k ON k.business_id=$1 AND k.order_id=page.order_id AND k.ticket_number=page.ticket_number
                       AND k.created_at >= ${dateRange.start} AND k.created_at < ${dateRange.end}
                    JOIN orders o ON o.id=k.order_id AND o.business_id=$1
                    LEFT JOIN kot_groups kg ON kg.id=k.kot_group_id AND kg.business_id=$1
                )
                SELECT COALESCE((
                           SELECT json_agg(row_to_json(item) ORDER BY item.created_at DESC,item.id DESC)
                           FROM page_items item
                       ),'[]'::json) AS items,
                       (SELECT COUNT(*)>$5::int FROM ticket_batch) AS has_more,
                       (SELECT json_build_object('createdAt',page_created_at,'id',page_id)
                        FROM ticket_page
                        ORDER BY page_created_at ASC,page_id ASC
                        LIMIT 1) AS next_cursor
            `,[Number(req.user.business_id),cursorDate,beforeId,limit+1,limit]);
            const row=result.rows[0]||{};
            res.set("Cache-Control","private, no-store").json({
                items:Array.isArray(row.items)?row.items:[],
                hasMore:row.has_more===true,
                nextCursor:row.next_cursor&&typeof row.next_cursor==="object"?row.next_cursor:null,
                limit
            });
        } catch(e){console.error("KOT load error:",e);res.status(500).json({error:"Failed to load KOT"});}
    }
);

// Update one KOT item's kitchen status. This is protected by the existing
// permission middleware as kitchen.edit. The UI advances an order's KOT
// items together, while the database keeps each KOT row independently tracked.
app.put(
    "/api/kot/:id",
    async (req,res)=>{
        try {
            const id=Number(req.params.id);
            const status=String(req.body?.status||"").trim();
            const allowed=["Pending","Preparing","Ready","Completed"];
            if(!Number.isInteger(id)||id<=0) return res.status(400).json({error:"Invalid KOT ID"});
            if(!allowed.includes(status)) return res.status(400).json({error:"Invalid KOT status"});

            const result=await pool.query(
                `UPDATE kot
                 SET status=$1::varchar,
                     prep_started_at=CASE WHEN $1::varchar='Preparing'::varchar THEN COALESCE(prep_started_at,CURRENT_TIMESTAMP) ELSE prep_started_at END,
                     prep_completed_at=CASE WHEN $1::varchar IN ('Ready'::varchar,'Completed'::varchar) THEN COALESCE(prep_completed_at,CURRENT_TIMESTAMP) ELSE prep_completed_at END
                 WHERE id=$2 AND business_id=$3 RETURNING *`,
                [status,id,Number(req.user.business_id)]
            );
            if(!result.rows.length) return res.status(404).json({error:"KOT not found"});

            const savedKot = result.rows[0];
            const qrOrder = await pool.query("SELECT id,order_number,public_tracking_token,status FROM orders WHERE id=$1 AND business_id=$2 LIMIT 1", [Number(savedKot.order_id), Number(req.user.business_id)]);
            const order = qrOrder.rows[0];
            if (order && (order.public_tracking_token || /^QR-/i.test(String(order.order_number || ""))) && !["completed", "cancelled"].includes(String(order.status || "").toLowerCase())) {
                const ticketStates = await pool.query("SELECT status FROM kot WHERE order_id=$1 AND business_id=$2", [Number(order.id), Number(req.user.business_id)]);
                const states = ticketStates.rows.map(row => String(row.status || "Pending"));
                const orderStatus = states.length && states.every(value => ["Ready", "Completed"].includes(value))
                    ? "Ready"
                    : states.some(value => ["Preparing", "Ready", "Completed"].includes(value)) ? "Preparing" : "Pending";
                if (String(order.status || "") !== orderStatus) await pool.query("UPDATE orders SET status=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2 AND business_id=$3 AND status NOT IN ('Completed','Cancelled')", [orderStatus, Number(order.id), Number(req.user.business_id)]);
            }
            await recordOrderActivity(pool,savedKot.order_id,"Kitchen status changed",`Kitchen ticket marked ${status}.`,req);

            res.json({success:true,kot:savedKot});
        } catch(e){
            console.error("KOT update error:",e);
            res.status(500).json({error:"Failed to update KOT"});
        }
    }
);


// =====================================================
// PAYMENTS
// =====================================================

app.get(
    "/api/payments",
    async (req, res) => {

        try {

            const result =
                await pool.query(
                    `
                    SELECT *
                    FROM payments
                    WHERE business_id = $1
                    ORDER BY created_at DESC
                    `,
                    [Number(req.user.business_id)]
                );

            res.json(result.rows);

        } catch (e) {

            res.status(500).json({
                error:
                    "Failed to load payments"
            });

        }

    }
);


app.post("/api/payments", (req, res) => res.status(410).json({
    error: "Direct payment creation is disabled. Record payments through order settlement."
}));


// =====================================================
// CUSTOMERS
// =====================================================

app.get(
    "/api/customers",
    async (req, res) => {

        try {

            const result =
                await pool.query(
                    `
                    SELECT c.*
                    FROM customers c
                    WHERE c.business_id=$1
                    ORDER BY c.id DESC
                    `,
                    [Number(req.user.business_id)]
                );

            res.json(result.rows);

        } catch (e) {

            res.status(500).json({
                error:
                    "Failed to load customers"
            });

        }

    }
);


app.post(
    "/api/customers",
    async (req, res) => {

        try {

            const { name, phone, email, gstin, birthDate, address, city, state } = req.body;


            if (!name || !phone) {

                return res.status(400).json({
                    error:
                        "Name and phone are required"
                });

            }


            const result =
                await pool.query(
                    `
                    INSERT INTO customers
                    (
                        name,
                        phone,
                        email,
                        gstin,
                        birth_date,
                        address,
                        city,
                        state,
                        business_id
                    )
                    VALUES
                    ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                    RETURNING *
                    `,
                    [
                        name,
                        phone,
                        email || null,
                        String(gstin || "").trim() || null,
                        birthDate || null,
                        String(address || "").trim() || null,
                        String(city || "").trim() || null,
                        String(state || "").trim() || null,
                        Number(req.user.business_id)
                    ]
                );


            res.status(201).json({
                success: true,
                customer:
                    result.rows[0]
            });

        } catch (e) {

            if (e.code === "23505") {

                return res.status(409).json({
                    error:
                        "Customer with this phone number already exists"
                });

            }


            res.status(500).json({
                error:
                    "Failed to add customer"
            });

        }

    }
);



// -----------------------------------------------------
// SAVE / UPDATE CUSTOMER FROM BILLING
// -----------------------------------------------------

app.post(
    "/api/customers/save-for-billing",
    async (req, res) => {

        try {

            const name = String(req.body.name || "").trim();
            const phone = String(req.body.phone || "").trim();
            const email = String(req.body.email || "").trim() || null;
            const gstin = String(req.body.gstin || "").trim() || null;
            const birthDate = req.body.birthDate || null;
            const address = String(req.body.address || "").trim() || null;
            const city = String(req.body.city || "").trim() || null;
            const state = String(req.body.state || "").trim() || null;

            if (!name || !phone) {
                return res.status(400).json({
                    error: "Customer name and phone are required"
                });
            }

            const existing = await pool.query(
                `
                SELECT *
                FROM customers
                WHERE phone = $1 AND business_id = $2
                LIMIT 1
                `,
                [phone, Number(req.user.business_id)]
            );

            if (existing.rows.length) {

                const updated = await pool.query(
                    `
                    UPDATE customers
                    SET name = $1,
                        email = $2,
                        gstin = $3,
                        birth_date = $4,
                        address = $5,
                        city = $6,
                        state = $7
                    WHERE id = $8 AND business_id = $9
                    RETURNING *
                    `,
                    [name, email, gstin, birthDate, address, city, state, existing.rows[0].id, Number(req.user.business_id)]
                );

                return res.json({
                    success: true,
                    created: false,
                    customer: updated.rows[0]
                });
            }

            const created = await pool.query(
                `
                INSERT INTO customers
                (name, phone, email, gstin, birth_date, address, city, state, business_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                RETURNING *
                `,
                [name, phone, email, gstin, birthDate, address, city, state, Number(req.user.business_id)]
            );

            return res.status(201).json({
                success: true,
                created: true,
                customer: created.rows[0]
            });

        } catch (e) {

            console.error(
                "❌ Save billing customer error:",
                e
            );

            return res.status(500).json({
                error: "Failed to save customer"
            });
        }
    }
);


app.get("/api/customers/:id/order-activity", async (req, res) => {
    const customerId = Number(req.params.id);
    const businessId = Number(req.user.business_id);
    if (!Number.isInteger(customerId) || customerId <= 0) return res.status(400).json({ error: "Invalid customer" });
    try {
        const customer = await pool.query(
            "SELECT c.id, c.name FROM customers c WHERE c.id=$1 AND c.business_id=$2 LIMIT 1",
            [customerId, businessId]
        );
        if (!customer.rows.length) return res.status(404).json({ error: "Customer not found" });
        const count = await pool.query(
            "SELECT COUNT(*)::int AS total_orders FROM orders WHERE customer_id=$1 AND business_id=$2",
            [customerId, businessId]
        );
        const orders = await pool.query(
            "SELECT o.id, o.order_number, o.total AS order_total FROM orders o WHERE o.customer_id=$1 AND o.business_id=$2 ORDER BY o.created_at DESC, o.id DESC",
            [customerId, businessId]
        );
        res.json({ customer: customer.rows[0], totalOrders: Number(count.rows[0]?.total_orders || 0), orders: orders.rows });
    } catch (error) {
        console.error("Customer order lookup failed:", error);
        res.status(500).json({ error: "Could not load customer orders" });
    }
});

app.put(
    "/api/customers/:id",
    async (req, res) => {

        try {

            const { name, phone, email, gstin, birthDate, address, city, state } = req.body;


            if (!name || !phone) {

                return res.status(400).json({
                    error:
                        "Name and phone are required"
                });

            }


            const result =
                await pool.query(
                    `
                    UPDATE customers
                    SET
                        name = $1,
                        phone = $2,
                        email = $3,
                        gstin = COALESCE($4,gstin),
                        birth_date = COALESCE($5,birth_date),
                        address = COALESCE($6,address),
                        city = COALESCE($7,city),
                        state = COALESCE($8,state)
                    WHERE id = $9 AND business_id = $10
                    RETURNING *
                    `,
                    [
                        name,
                        phone,
                        email || null,
                        String(gstin || "").trim() || null,
                        birthDate || null,
                        String(address || "").trim() || null,
                        String(city || "").trim() || null,
                        String(state || "").trim() || null,
                        req.params.id,
                        Number(req.user.business_id)
                    ]
                );


            if (!result.rows.length) {

                return res.status(404).json({
                    error:
                        "Customer not found"
                });

            }


            res.json({
                success: true,
                customer:
                    result.rows[0]
            });

        } catch (e) {

            if (e.code === "23505") {

                return res.status(409).json({
                    error:
                        "Customer with this phone number already exists"
                });

            }


            res.status(500).json({
                error:
                    "Failed to update customer"
            });

        }

    }
);


app.delete(
    "/api/customers/:id",
    async (req, res) => {

        try {

            const result =
                await pool.query(
                    `
                    DELETE FROM customers
                    WHERE id = $1
                    RETURNING *
                    `,
                    [req.params.id]
                );


            if (!result.rows.length) {

                return res.status(404).json({
                    error:
                        "Customer not found"
                });

            }


            res.json({
                success: true,
                customer:
                    result.rows[0]
            });

        } catch (e) {

            res.status(500).json({
                error:
                    "Failed to delete customer"
            });

        }

    }
);


// =====================================================
// DASHBOARD
// =====================================================

app.get(
    "/api/dashboard/stats",
    async (req, res) => {

        try {
            const businessId = Number(req.user.business_id);
            const result=await pool.query(`
                WITH bounds AS (
                    SELECT
                        ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date::timestamp AT TIME ZONE 'Asia/Kolkata' AT TIME ZONE 'UTC') AS day_start,
                        (((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date+INTERVAL '1 day')::timestamp AT TIME ZONE 'Asia/Kolkata' AT TIME ZONE 'UTC') AS day_end
                )
                SELECT
                    COALESCE(SUM(o.total) FILTER (WHERE o.status='Completed' AND o.created_at>=bounds.day_start AND o.created_at<bounds.day_end),0) AS "todaySales",
                    COUNT(*) FILTER (WHERE o.created_at>=bounds.day_start AND o.created_at<bounds.day_end) AS "todayOrders",
                    COUNT(*) FILTER (WHERE LOWER(COALESCE(o.status,'')) NOT IN ('completed','cancelled','')) AS "pendingOrders",
                    (SELECT COUNT(*) FROM customers WHERE business_id=$1) AS customers,
                    COUNT(*) AS "totalOrders",
                    COALESCE(SUM(o.total) FILTER (WHERE o.status='Completed'),0) AS "totalRevenue"
                FROM orders o CROSS JOIN bounds
                WHERE o.business_id=$1
            `,[businessId]);
            const row=result.rows[0]||{};
            res.json({
                todaySales:Number(row.todaySales||0),
                todayOrders:Number(row.todayOrders||0),
                pendingOrders:Number(row.pendingOrders||0),
                customers:Number(row.customers||0),
                totalOrders:Number(row.totalOrders||0),
                totalRevenue:Number(row.totalRevenue||0)
            });

        } catch (e) {

            console.error(e);

            res.status(500).json({
                error:
                    "Failed to load dashboard statistics"
            });

        }

    }
);


// =====================================================
// REPORTS
// =====================================================


// -----------------------------------------------------
// REPORT DATE RANGE
// -----------------------------------------------------

function getReportDateRange(range, from, to) {

    // Order/payment timestamps are UTC wall-clock values. Convert IST calendar
    // boundaries explicitly so Vercel/Neon server timezone cannot shift a day.
    const istToday = "(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date";
    const utcBoundary = expression => `((${expression})::timestamp AT TIME ZONE 'Asia/Kolkata' AT TIME ZONE 'UTC')`;

    // ==========================================
    // CUSTOM DATE RANGE
    // ==========================================

    if (range === "custom") {

        // Basic date format validation
        const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

        if (
            !dateRegex.test(from) ||
            !dateRegex.test(to)
        ) {
            throw new Error(
                "Invalid custom date range"
            );
        }

        // Make sure From date is not after To date
        if (from > to) {
            throw new Error(
                "From date cannot be after To date"
            );
        }

        return {
            start: utcBoundary(`'${from}'::date`),
            end: utcBoundary(`'${to}'::date + INTERVAL '1 day'`)
        };
    }


    // ==========================================
    // PRESET DATE RANGES
    // ==========================================

    switch (range) {

        case "yesterday":

            return {
                start: utcBoundary(`${istToday} - INTERVAL '1 day'`),
                end: utcBoundary(istToday)
            };


        case "week":

            return {
                start: utcBoundary(`date_trunc('week', ${istToday})`),
                end: utcBoundary(`date_trunc('week', ${istToday}) + INTERVAL '1 week'`)
            };


        case "month":

            return {
                start: utcBoundary(`date_trunc('month', ${istToday})`),
                end: utcBoundary(`date_trunc('month', ${istToday}) + INTERVAL '1 month'`)
            };


        case "today":

        default:

            return {
                start: utcBoundary(istToday),
                end: utcBoundary(`${istToday} + INTERVAL '1 day'`)
            };

    }

}

// -----------------------------------------------------
// REPORT SUMMARY
// -----------------------------------------------------

app.get("/api/reports/sale-items-by-transaction", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const dateRange = getReportDateRange(req.query.range || "today", req.query.from, req.query.to);
        const result = await pool.query(`
            WITH sale_transactions AS (
                SELECT o.id AS order_id,o.order_number,o.order_type,o.table_number,o.total AS transaction_total,
                       o.customer_id,o.sales_channel_name,o.sales_channel_key,o.public_tracking_token,o.created_at,o.updated_at,
                       i.invoice_number,
                       c.name AS customer_name,
                       COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END) AS channel_label,
                       COALESCE(activity.closed_at,i.invoice_date,pay.last_payment_time,o.updated_at,o.created_at) AS transaction_date,
                       COALESCE(pay.payment_modes,'') AS payment_modes
                FROM orders o
                LEFT JOIN invoices i ON i.order_id=o.id AND i.business_id=o.business_id
                LEFT JOIN customers c ON c.id=o.customer_id AND c.business_id=o.business_id
                LEFT JOIN LATERAL (
                    SELECT STRING_AGG(DISTINCT p.payment_method,', ' ORDER BY p.payment_method) AS payment_modes,
                           MAX(p.created_at) AS last_payment_time
                    FROM payments p
                    WHERE p.order_id=o.id AND p.business_id=o.business_id AND p.payment_status='Success'
                ) pay ON TRUE
                LEFT JOIN LATERAL (
                    SELECT MAX(a.created_at) FILTER (WHERE a.event_type='Order completed') AS closed_at
                    FROM order_activity a WHERE a.order_id=o.id AND a.business_id=o.business_id
                ) activity ON TRUE
                WHERE o.business_id=$1 AND o.status='Completed'
            )
            SELECT s.transaction_date,s.invoice_number,s.order_id,s.order_number,s.order_type,s.table_number,
                   s.channel_label,s.customer_name,s.payment_modes,oi.item_name,COALESCE(m.category,'') AS category,
                   oi.quantity,oi.price AS unit_price,oi.line_total,s.transaction_total
            FROM sale_transactions s
            INNER JOIN order_items oi ON oi.order_id=s.order_id AND oi.business_id=$1
            LEFT JOIN menu m ON m.id=oi.menu_id AND m.business_id=$1
            WHERE s.transaction_date >= ${dateRange.start} AND s.transaction_date < ${dateRange.end}
            ORDER BY s.transaction_date DESC,s.order_id DESC,oi.id ASC
        `, [businessId]);
        res.json({ items: result.rows });
    } catch (error) {
        console.error("Sale items by transaction report error:", error);
        res.status(400).json({ error: error.message || "Failed to load sale items by transaction" });
    }
});

app.get("/api/reports/qr-menu-analytics", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const summaryResult = await pool.query(`
            WITH period_events AS (
                SELECT session_key,event_type,item_count,order_id,created_at
                FROM qr_menu_events
                WHERE business_id=$1 AND created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days'
            ), latest_cart AS (
                SELECT DISTINCT ON(session_key) session_key,item_count,created_at
                FROM period_events WHERE event_type='cart_updated'
                ORDER BY session_key,created_at DESC
            )
            SELECT
                COUNT(*) FILTER (WHERE event_type='menu_view') AS menu_views,
                COUNT(DISTINCT session_key) FILTER (WHERE event_type='menu_view') AS unique_visitors,
                COUNT(DISTINCT session_key) FILTER (WHERE event_type='cart_updated' AND item_count>0) AS carts_started,
                COUNT(DISTINCT session_key) FILTER (WHERE event_type='checkout_started') AS checkout_starts,
                COUNT(DISTINCT order_id) FILTER (WHERE event_type='order_placed' AND order_id IS NOT NULL) AS orders_from_sessions,
                (SELECT COUNT(*) FROM latest_cart lc
                 WHERE lc.item_count>0 AND lc.created_at <= CURRENT_TIMESTAMP - INTERVAL '30 minutes'
                   AND NOT EXISTS (
                       SELECT 1 FROM qr_menu_events placed
                       WHERE placed.business_id=$1 AND placed.session_key=lc.session_key
                         AND placed.event_type='order_placed' AND placed.created_at >= lc.created_at
                   )) AS abandoned_carts
            FROM period_events
        `, [businessId]);
        const popularResult = await pool.query(`
            SELECT oi.menu_id,oi.item_name,COALESCE(m.category,'') AS category,
                   SUM(oi.quantity) AS quantity_sold,ROUND(SUM(oi.line_total),2) AS sales
            FROM orders o
            JOIN order_items oi ON oi.order_id=o.id AND oi.business_id=o.business_id
            LEFT JOIN menu m ON m.id=oi.menu_id AND m.business_id=o.business_id
            WHERE o.business_id=$1 AND o.created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days'
              AND o.status<>'Cancelled' AND (o.public_tracking_token IS NOT NULL OR o.order_number ILIKE 'QR-%')
            GROUP BY oi.menu_id,oi.item_name,m.category
            ORDER BY SUM(oi.quantity) DESC,SUM(oi.line_total) DESC,oi.item_name
            LIMIT 10
        `, [businessId]);
        const summary = summaryResult.rows[0] || {};
        const uniqueVisitors = Number(summary.unique_visitors || 0);
        const qrOrders = Number(summary.orders_from_sessions || 0);
        res.json({
            periodDays: 30,
            summary: {
                menuViews: Number(summary.menu_views || 0),
                uniqueVisitors,
                cartsStarted: Number(summary.carts_started || 0),
                checkoutStarts: Number(summary.checkout_starts || 0),
                qrOrders,
                abandonedCarts: Number(summary.abandoned_carts || 0),
                conversionRate: uniqueVisitors ? Math.round(qrOrders / uniqueVisitors * 1000) / 10 : 0
            },
            popularItems: popularResult.rows.map(row => ({
                ...row,
                quantity_sold: Number(row.quantity_sold || 0),
                sales: Number(row.sales || 0)
            }))
        });
    } catch (error) {
        console.error("QR menu analytics report error:", error);
        res.status(500).json({ error: "Could not load QR menu analytics" });
    }
});

app.get("/api/reports/order-activity", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const dateRange = getReportDateRange(req.query.range || "today", req.query.from, req.query.to);
        const result = await pool.query(`
            SELECT a.id,a.created_at,a.event_type,a.description,a.actor,a.actor_user_id,
                   o.id AS order_id,o.order_number,o.order_type,o.table_number,o.status AS order_status,
                   c.name AS customer_name
            FROM order_activity a
            INNER JOIN orders o ON o.id=a.order_id AND o.business_id=a.business_id
            LEFT JOIN customers c ON c.id=o.customer_id AND c.business_id=o.business_id
            WHERE a.business_id=$1 AND a.created_at >= ${dateRange.start} AND a.created_at < ${dateRange.end}
            ORDER BY a.created_at DESC,a.id DESC
            LIMIT 2000
        `, [businessId]);
        res.json({ activities: result.rows });
    } catch (error) {
        console.error("Order activity audit report error:", error);
        res.status(400).json({ error: error.message || "Could not load order activity" });
    }
});

app.get("/api/reports/kitchen-prep-times", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const dateRange = getReportDateRange(req.query.range || "today", req.query.from, req.query.to);
        const result = await pool.query(`
            SELECT o.id AS order_id,o.order_number,o.order_type,o.table_number,
                   k.id AS ticket_id,k.ticket_number,k.item_name,k.quantity,
                   COALESCE(k.cancelled_quantity,0) AS cancelled_quantity,
                   CASE WHEN k.quantity<=0 AND COALESCE(k.cancelled_quantity,0)>0 THEN 'Cancelled' ELSE k.status END AS ticket_status,
                   COALESCE(NULLIF(kg.station,''),NULLIF(kg.name,''),'Kitchen') AS station,
                   COALESCE(NULLIF(kg.station,''),NULLIF(kg.name,''),'Kitchen') AS station_name,
                   k.created_at AS ticket_received_at,k.prep_started_at,k.prep_completed_at,
                   CASE WHEN k.prep_started_at IS NOT NULL THEN
                       ROUND((EXTRACT(EPOCH FROM (COALESCE(k.prep_completed_at,CURRENT_TIMESTAMP AT TIME ZONE 'UTC')-k.prep_started_at))/60.0)::numeric,2)
                   ELSE NULL END AS prep_minutes,
                   CASE
                       WHEN k.prep_completed_at IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (k.prep_completed_at-k.created_at))/60.0)::numeric,2)
                       WHEN k.prep_started_at IS NOT NULL AND k.status NOT IN ('Ready','Completed') THEN ROUND((EXTRACT(EPOCH FROM ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')-k.created_at))/60.0)::numeric,2)
                       WHEN k.status NOT IN ('Ready','Completed') AND NOT (k.quantity<=0 AND COALESCE(k.cancelled_quantity,0)>0) THEN ROUND((EXTRACT(EPOCH FROM ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')-k.created_at))/60.0)::numeric,2)
                       ELSE NULL
                   END AS elapsed_minutes
            FROM kot k
            INNER JOIN orders o ON o.id=k.order_id AND o.business_id=k.business_id
            LEFT JOIN kot_groups kg ON kg.id=k.kot_group_id AND kg.business_id=k.business_id
            WHERE k.business_id=$1
              AND k.created_at >= ${dateRange.start}
              AND k.created_at < ${dateRange.end}
            ORDER BY elapsed_minutes DESC NULLS LAST,k.created_at DESC,k.ticket_number DESC,k.id DESC
            LIMIT 5000
        `, [businessId]);
        res.json({ tickets: result.rows });
    } catch (error) {
        console.error("Kitchen prep-time report error:", error);
        res.status(400).json({ error: error.message || "Failed to load kitchen prep times" });
    }
});

app.get("/api/reports/sales-audit", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const dateRange = getReportDateRange(req.query.range || "today", req.query.from, req.query.to);
        const result = await pool.query(`
            SELECT b.business_name,b.business_code,
                   o.id AS order_id,o.order_number,o.order_type,o.table_number,o.pax,
                   o.created_at,o.updated_at,o.subtotal,o.discount,o.service_charge,o.gst,o.total AS bill_total,
                    CASE WHEN activity.voided_at IS NOT NULL OR (o.status='Cancelled' AND activity.closed_at IS NOT NULL) THEN 'Voided' ELSE o.status END AS order_status,o.notes,o.non_chargeable_reason,o.cancellation_reason,o.bill_printed_at,
                   o.public_tracking_token,o.marketing_deal_name,o.discount_adjustment_name,
                   o.customer_id,o.sales_channel_key,
                   COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END) AS channel_label,
                   i.invoice_number,i.invoice_date,
                   c.name AS customer_name,c.phone AS customer_phone,c.email AS customer_email,c.gstin AS customer_gstin,
                   c.address AS customer_address,c.city AS customer_city,c.state AS customer_state,
                   COALESCE(pay.amount_collected,0) AS amount_collected,
                   CASE WHEN o.payment_method='Non-chargeable' THEN 0 ELSE GREATEST(o.total-COALESCE(pay.amount_collected,0),0) END AS amount_due,
                   COALESCE(pay.payment_modes,'') AS payment_modes,
                   COALESCE(pay.transaction_ids,'') AS transaction_ids,
                   pay.first_payment_time,pay.last_payment_time,
                   activity.created_by,activity.closed_by,activity.closed_at,activity.accepted_at,activity.ready_at,
                   COALESCE(activity.modified_after_print,0) AS modified_after_print,
                   COALESCE(activity.modified_after_close,0) AS modified_after_close,
                   COALESCE(activity.changes_after_print,'') AS changes_after_print,
                   COALESCE(items.item_count,0) AS item_count,COALESCE(items.total_quantity,0) AS total_quantity,
                   COALESCE(kot_summary.resource_group_names,'') AS resource_group_names,
                   COALESCE(kot_summary.number_of_tickets,0) AS number_of_tickets,
                   prep.average_prep_minutes,prep.longest_prep_minutes,COALESCE(prep.kitchen_stations,'') AS kitchen_stations,
                   CASE WHEN o.subtotal>0 THEN ROUND((o.discount/o.subtotal)*100,2) ELSE 0 END AS discount_percent,
                   GREATEST(o.subtotal-o.discount,0) AS net_amount,
                   o.total-((o.subtotal-o.discount)+o.service_charge+o.gst) AS rounding_amount,
                   CASE WHEN activity.closed_at IS NOT NULL AND o.created_at IS NOT NULL
                        THEN ROUND(EXTRACT(EPOCH FROM (activity.closed_at-o.created_at))/60.0,2) ELSE NULL END AS duration_minutes,
                   CASE WHEN activity.accepted_at IS NOT NULL AND o.created_at IS NOT NULL
                        THEN ROUND(EXTRACT(EPOCH FROM (activity.accepted_at-o.created_at))/60.0,2) ELSE NULL END AS time_to_accept,
                   CASE WHEN activity.ready_at IS NOT NULL AND activity.accepted_at IS NOT NULL
                        THEN ROUND(EXTRACT(EPOCH FROM (activity.ready_at-activity.accepted_at))/60.0,2) ELSE NULL END AS time_to_prepare,
                   COALESCE(activity.voided_at,o.cancelled_at,activity.closed_at,i.invoice_date,pay.last_payment_time,o.updated_at,o.created_at) AS business_date
            FROM orders o
            INNER JOIN businesses b ON b.id=o.business_id
            LEFT JOIN invoices i ON i.order_id=o.id AND i.business_id=o.business_id
            LEFT JOIN customers c ON c.id=o.customer_id AND c.business_id=o.business_id
            LEFT JOIN LATERAL (
                SELECT SUM(p.amount) AS amount_collected,
                       STRING_AGG(DISTINCT p.payment_method,', ' ORDER BY p.payment_method) AS payment_modes,
                       STRING_AGG(DISTINCT p.transaction_id,', ' ORDER BY p.transaction_id) FILTER (WHERE NULLIF(BTRIM(p.transaction_id),'') IS NOT NULL) AS transaction_ids,
                       MIN(p.created_at) AS first_payment_time,MAX(p.created_at) AS last_payment_time
                FROM payments p
                WHERE p.order_id=o.id AND p.business_id=o.business_id AND p.payment_status='Success'
            ) pay ON TRUE
            LEFT JOIN LATERAL (
                SELECT (ARRAY_AGG(a.actor ORDER BY a.created_at ASC) FILTER (WHERE a.event_type='Order created'))[1] AS created_by,
                       (ARRAY_AGG(a.actor ORDER BY a.created_at DESC) FILTER (WHERE a.event_type='Order completed'))[1] AS closed_by,
                       MAX(a.created_at) FILTER (WHERE a.event_type='Order completed') AS closed_at,
                       MAX(a.created_at) FILTER (WHERE a.event_type='Order voided') AS voided_at,
                       MAX(a.created_at) FILTER (WHERE a.event_type='QR order accepted') AS accepted_at,
                       MAX(a.created_at) FILTER (WHERE a.event_type='QR order marked ready') AS ready_at,
                       COUNT(*) FILTER (WHERE o.bill_printed_at IS NOT NULL AND a.created_at>o.bill_printed_at AND a.event_type='Closed bill edited') AS modified_after_print,
                       COUNT(*) FILTER (WHERE a.event_type='Closed bill edited') AS modified_after_close,
                       STRING_AGG(a.event_type || ': ' || NULLIF(a.description,''),' | ' ORDER BY a.created_at)
                           FILTER (WHERE o.bill_printed_at IS NOT NULL AND a.created_at>o.bill_printed_at) AS changes_after_print
                FROM order_activity a
                WHERE a.order_id=o.id AND a.business_id=o.business_id
            ) activity ON TRUE
            LEFT JOIN LATERAL (
                SELECT COUNT(*) AS item_count,COALESCE(SUM(oi.quantity),0) AS total_quantity
                FROM order_items oi WHERE oi.order_id=o.id AND oi.business_id=o.business_id
            ) items ON TRUE
            LEFT JOIN LATERAL (
                SELECT STRING_AGG(DISTINCT kg.name,', ' ORDER BY kg.name) AS resource_group_names,
                       COUNT(DISTINCT k.kot_group_id) AS number_of_tickets
                FROM kot k
                LEFT JOIN kot_groups kg ON kg.id=k.kot_group_id AND kg.business_id=k.business_id
                WHERE k.order_id=o.id AND k.business_id=o.business_id
            ) kot_summary ON TRUE
            LEFT JOIN LATERAL (
                SELECT ROUND(AVG(EXTRACT(EPOCH FROM (k.prep_completed_at-k.prep_started_at))/60.0)::numeric,2) AS average_prep_minutes,
                       ROUND(MAX(EXTRACT(EPOCH FROM (k.prep_completed_at-k.prep_started_at))/60.0)::numeric,2) AS longest_prep_minutes,
                       STRING_AGG(DISTINCT COALESCE(NULLIF(kg.station,''),NULLIF(kg.name,''),'Kitchen'),', ' ORDER BY COALESCE(NULLIF(kg.station,''),NULLIF(kg.name,''),'Kitchen')) AS kitchen_stations
                FROM kot k
                LEFT JOIN kot_groups kg ON kg.id=k.kot_group_id AND kg.business_id=k.business_id
                WHERE k.order_id=o.id AND k.business_id=o.business_id
                  AND k.prep_started_at IS NOT NULL AND k.prep_completed_at IS NOT NULL
            ) prep ON TRUE
            WHERE o.business_id=$1 AND (o.status='Completed' OR (o.status='Cancelled' AND (activity.voided_at IS NOT NULL OR activity.closed_at IS NOT NULL)))
              AND COALESCE(activity.voided_at,o.cancelled_at,activity.closed_at,i.invoice_date,pay.last_payment_time,o.updated_at,o.created_at) >= ${dateRange.start}
              AND COALESCE(activity.voided_at,o.cancelled_at,activity.closed_at,i.invoice_date,pay.last_payment_time,o.updated_at,o.created_at) < ${dateRange.end}
            ORDER BY COALESCE(activity.voided_at,o.cancelled_at,activity.closed_at,i.invoice_date,pay.last_payment_time,o.updated_at,o.created_at) DESC,o.id DESC
        `, [businessId]);
        res.json({ transactions: result.rows });
    } catch (error) {
        console.error("Sales audit report error:", error);
        res.status(400).json({ error: error.message || "Failed to load sales audit report" });
    }
});

app.get("/api/reports/sales-summary", async (req, res) => {
    try {
        const range = req.query.range || "today";
        const dateRange = getReportDateRange(range, req.query.from, req.query.to);
        const businessId = Number(req.user.business_id);
        const orderSummary = await pool.query(`
            WITH period_orders AS (
                SELECT o.id,o.subtotal,o.discount,o.service_charge,o.gst,o.total,o.pax,
                       o.order_type,o.charge_adjustment_name
                FROM orders o
                WHERE o.business_id=$1
                  AND o.status='Completed'
                  AND EXISTS (
                      SELECT 1 FROM payments p
                      WHERE p.order_id=o.id AND p.business_id=o.business_id
                        AND p.payment_status='Success'
                        AND p.created_at >= ${dateRange.start}
                        AND p.created_at < ${dateRange.end}
                  )
            ), paid_to_date AS (
                SELECT p.order_id,SUM(p.amount) AS amount_paid
                FROM payments p
                INNER JOIN period_orders o ON o.id=p.order_id
                WHERE p.business_id=$1 AND p.payment_status='Success'
                GROUP BY p.order_id
            )
            SELECT
                COALESCE(SUM(o.subtotal),0) AS gross_sales,
                COALESCE(SUM(o.discount),0) AS discounts,
                COALESCE(SUM(GREATEST(o.subtotal-o.discount,0)),0) AS net_sales,
                COALESCE(SUM(o.service_charge),0) AS service_charges,
                COALESCE(SUM(o.gst),0) AS taxes,
                COALESCE(SUM(o.total-((o.subtotal-o.discount)+o.service_charge+o.gst)),0) AS rounding,
                COALESCE(SUM(CASE WHEN LOWER(COALESCE(o.order_type,'')) LIKE '%dine%' THEN COALESCE(o.pax,1) ELSE 0 END),0) AS pax,
                COALESCE(SUM(o.total),0) AS total_gross_revenue,
                COALESCE(SUM(GREATEST(o.total-COALESCE(p.amount_paid,0),0)),0) AS payment_balance
            FROM period_orders o
            LEFT JOIN paid_to_date p ON p.order_id=o.id
        `, [businessId]);
        const paymentRows = await pool.query(`
            SELECT p.payment_method,COALESCE(SUM(p.amount),0) AS amount
            FROM payments p
            INNER JOIN orders o ON o.id=p.order_id AND o.business_id=p.business_id AND o.status='Completed'
            WHERE p.business_id=$1 AND p.payment_status='Success'
              AND p.created_at >= ${dateRange.start} AND p.created_at < ${dateRange.end}
            GROUP BY p.payment_method ORDER BY SUM(p.amount) DESC,p.payment_method
        `, [businessId]);
        const chargeRows = await pool.query(`
            WITH period_orders AS (
                SELECT o.service_charge,o.charge_adjustment_name
                FROM orders o
                WHERE o.business_id=$1 AND o.status='Completed' AND o.service_charge>0
                  AND EXISTS (
                      SELECT 1 FROM payments p
                      WHERE p.order_id=o.id AND p.business_id=o.business_id
                        AND p.payment_status='Success'
                        AND p.created_at >= ${dateRange.start}
                        AND p.created_at < ${dateRange.end}
                  )
            )
            SELECT COALESCE(NULLIF(BTRIM(charge_adjustment_name),''),'Service charges') AS charge_name,
                   COALESCE(SUM(service_charge),0) AS amount
            FROM period_orders GROUP BY 1 ORDER BY SUM(service_charge) DESC,charge_name
        `, [businessId]);
        const row = orderSummary.rows[0] || {};
        res.json({
            range,
            summary: Object.fromEntries([
                "gross_sales", "discounts", "net_sales", "service_charges", "taxes", "rounding", "pax", "total_gross_revenue", "payment_balance"
            ].map(key => [key, Number(row[key] || 0)])),
            payments: paymentRows.rows.map(payment => ({ payment_method: payment.payment_method, amount: Number(payment.amount || 0) })),
            chargeBreakdown: chargeRows.rows.map(charge => ({ name: charge.charge_name, amount: Number(charge.amount || 0) })),
            untracked: ["sales_returns", "direct_charges", "tips", "cost_of_goods_sold", "materials", "materials_audit", "materials_voided", "margin_on_net_sales"]
        });
    } catch (error) {
        res.status(400).json({ error: error.message || "Failed to load sales summary" });
    }
});

app.get(
    "/api/reports/summary",
    async (req, res) => {

        try {

            const range =
                req.query.range ||
                "today";

            const from =
                req.query.from;

            const to =
                req.query.to;

            const dateRange =
                getReportDateRange(
                    range,
                    from,
                    to
                );

            console.log(
                "📊 Summary range:",
                range
            );


            // -----------------------------------------
            // SALES + ORDERS
            // -----------------------------------------

            const salesResult =
                await pool.query(
                    `
                    SELECT

                        COALESCE(
                            SUM(amount),
                            0
                        ) AS total_sales,

                        COUNT(
                            DISTINCT order_id
                        ) AS total_orders,

                        COALESCE(
                            SUM(amount),
                            0
                        )
                        /
                        NULLIF(
                            COUNT(
                                DISTINCT order_id
                            ),
                            0
                        )
                        AS average_order

                    FROM payments p
                    INNER JOIN orders o ON o.id=p.order_id AND o.business_id=p.business_id AND o.status='Completed'

                    WHERE
                        payment_status =
                        'Success'

                    AND p.business_id = ${Number(req.user.business_id)}

                    AND p.created_at >=
                        ${dateRange.start}

                    AND p.created_at <
                        ${dateRange.end}
                    `
                );


            // -----------------------------------------
            // ITEMS SOLD
            // -----------------------------------------

            const itemsResult =
                await pool.query(
                    `
                    SELECT

                        COALESCE(
                            SUM(
                                oi.quantity
                            ),
                            0
                        ) AS items_sold

                    FROM order_items oi

                    WHERE oi.business_id = ${Number(req.user.business_id)}
                    AND EXISTS (

                        SELECT 1

                        FROM payments p
                        INNER JOIN orders o ON o.id=p.order_id AND o.business_id=p.business_id AND o.status='Completed'

                        WHERE
                            p.order_id =
                            oi.order_id

                        AND p.business_id = ${Number(req.user.business_id)}

                        AND p.payment_status =
                            'Success'

                        AND p.created_at >=
                            ${dateRange.start}

                        AND p.created_at <
                            ${dateRange.end}

                    )
                    `
                );


            const sales =
                salesResult.rows[0];

            const items =
                itemsResult.rows[0];


            res.json({

                totalSales:
                    Number(
                        sales.total_sales || 0
                    ),

                totalOrders:
                    Number(
                        sales.total_orders || 0
                    ),

                averageOrder:
                    Number(
                        sales.average_order || 0
                    ),

                itemsSold:
                    Number(
                        items.items_sold || 0
                    )

            });

        } catch (error) {

            console.error(
                "❌ Reports summary error:",
                error
            );

            res.status(500).json({
                error:
                    "Failed to load report summary"
            });

        }

    }
);


// -----------------------------------------------------
// PAYMENT BREAKDOWN
// -----------------------------------------------------

app.get(
    "/api/reports/payments",
    async (req, res) => {

        try {

            const range =
                req.query.range ||
                "today";

            const from =
                req.query.from;

            const to =
                req.query.to;

            const dateRange =
                getReportDateRange(
                    range,
                    from,
                    to
                );

            console.log(
                "💳 Payment report range:",
                range
            );


            const result =
                await pool.query(
                    `
                    SELECT
                        p.payment_method,
                        COUNT(DISTINCT p.order_id) AS orders,
                        COALESCE(SUM(p.amount), 0) AS amount
                    FROM payments p
                    INNER JOIN orders completed_order
                        ON completed_order.id = p.order_id
                        AND completed_order.business_id = p.business_id
                        AND completed_order.status = 'Completed'
                    WHERE p.payment_status = 'Success'
                    AND p.business_id = $1
                    AND p.created_at >= ${dateRange.start}
                    AND p.created_at < ${dateRange.end}
                    GROUP BY p.payment_method

                    ORDER BY
                        amount DESC
                    `,
                    [Number(req.user.business_id)]
                );


            res.json(
                result.rows
            );

        } catch (error) {

            console.error(
                "❌ Payment report error:",
                error
            );

            res.status(500).json({
                error:
                    "Failed to load payment report"
            });

        }

    }
);


// -----------------------------------------------------
// BEST SELLING ITEMS
// -----------------------------------------------------

app.get(
    "/api/reports/best-items",
    async (req, res) => {

        try {

            const range =
                req.query.range ||
                "today";

            const from =
                req.query.from;

            const to =
                req.query.to;

            const dateRange =
                getReportDateRange(
                    range,
                    from,
                    to
                );


            console.log(
                "🔥 Best items range:",
                range
            );


            const result =
                await pool.query(
                    `
                    SELECT

                        oi.item_name,

                        SUM(
                            oi.quantity
                        ) AS quantity_sold,

                        COALESCE(
                            SUM(
                                oi.line_total
                            ),
                            0
                        ) AS revenue

                    FROM order_items oi

                    WHERE oi.business_id = ${Number(req.user.business_id)}
                    AND EXISTS (

                        SELECT 1

                        FROM payments p
                        INNER JOIN orders completed_order ON completed_order.id=p.order_id AND completed_order.business_id=p.business_id AND completed_order.status='Completed'

                        WHERE
                            p.order_id =
                            oi.order_id

                        AND p.business_id = ${Number(req.user.business_id)}

                        AND p.payment_status =
                            'Success'

                        AND p.created_at >=
                            ${dateRange.start}

                        AND p.created_at <
                            ${dateRange.end}

                    )

                    GROUP BY
                        oi.item_name

                    ORDER BY
                        quantity_sold DESC,
                        revenue DESC

                    LIMIT 10
                    `
                );


            res.json(
                result.rows
            );

        } catch (error) {

            console.error(
                "❌ Best items report error:",
                error
            );

            res.status(500).json({
                error:
                    "Failed to load best selling items"
            });

        }

    }
);

// -----------------------------------------------------
// SALES BY CATEGORY
// -----------------------------------------------------

app.get(
    "/api/reports/category",
    async (req, res) => {

        try {

            const range =
                req.query.range ||
                "today";

            const from =
                req.query.from;

            const to =
                req.query.to;

            const dateRange =
                getReportDateRange(
                    range,
                    from,
                    to
                );


            console.log(
                "📊 Category report range:",
                range
            );


            const result =
                await pool.query(
                    `
                    SELECT

                        COALESCE(
                            m.category,
                            'Uncategorized'
                        ) AS category,

                        COALESCE(
                            SUM(oi.quantity),
                            0
                        ) AS quantity_sold,

                        COALESCE(
                            SUM(oi.line_total),
                            0
                        ) AS revenue

                    FROM order_items oi

                    LEFT JOIN menu m
                        ON m.id = oi.menu_id
                       AND m.business_id = ${Number(req.user.business_id)}

                    WHERE oi.business_id = ${Number(req.user.business_id)}
                    AND EXISTS (

                        SELECT 1

                        FROM payments p
                        INNER JOIN orders completed_order
                            ON completed_order.id=p.order_id
                           AND completed_order.business_id=p.business_id
                           AND completed_order.status='Completed'

                        WHERE
                            p.order_id =
                            oi.order_id

                        AND p.business_id = ${Number(req.user.business_id)}

                        AND p.payment_status =
                            'Success'

                        AND p.created_at >=
                            ${dateRange.start}

                        AND p.created_at <
                            ${dateRange.end}

                    )

                    GROUP BY
                        m.category

                    ORDER BY
                        revenue DESC
                    `
                );


            res.json(
                result.rows
            );


        } catch (error) {

            console.error(
                "❌ Category report error:",
                error
            );

            res.status(500).json({

                error:
                    "Failed to load category report"

            });

        }

    }
);

// -----------------------------------------------------
// SALES BY ORDER TYPE
// -----------------------------------------------------

app.get(
    "/api/reports/order-type",
    async (req, res) => {

        try {

            const range =
                req.query.range ||
                "today";

            const from =
                req.query.from;

            const to =
                req.query.to;

            const dateRange =
                getReportDateRange(
                    range,
                    from,
                    to
                );


            console.log(
                "🍽️ Order type report range:",
                range
            );


            const result =
                await pool.query(
                    `
                    SELECT

                        COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END) AS order_type,

                        COUNT(
                            DISTINCT o.id
                        ) AS orders,

                        COALESCE(
                            SUM(p.amount),
                            0
                        ) AS sales

                    FROM orders o

                    INNER JOIN payments p
                        ON p.order_id = o.id
                       AND p.business_id = o.business_id
                       AND o.status = 'Completed'

                    WHERE
                        p.payment_status =
                        'Success'

                    AND o.business_id = ${Number(req.user.business_id)}
                    AND p.business_id = ${Number(req.user.business_id)}

                    AND p.created_at >=
                        ${dateRange.start}

                    AND p.created_at <
                        ${dateRange.end}

                    GROUP BY
                        COALESCE(NULLIF(o.sales_channel_name,''),CASE WHEN o.public_tracking_token IS NOT NULL THEN 'Slash ' || o.order_type ELSE o.order_type END)

                    ORDER BY
                        sales DESC
                    `
                );


            res.json(
                result.rows
            );


        } catch (error) {

            console.error(
                "❌ Order type report error:",
                error
            );


            res.status(500).json({

                error:
                    "Failed to load order type report"

            });

        }

    }
);

// -----------------------------------------------------
// DAILY SALES
// -----------------------------------------------------

app.get(
    "/api/reports/daily",
    async (req, res) => {

        try {

            const range =
                req.query.range ||
                "today";

            const from =
                req.query.from;

            const to =
                req.query.to;

            const dateRange =
                getReportDateRange(
                    range,
                    from,
                    to
                );


            console.log(
                "📅 Daily sales report range:",
                range
            );


            const result =
                await pool.query(
                    `
                    SELECT

                        DATE(p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') AS sale_date,

                        COUNT(
                            DISTINCT p.order_id
                        ) AS orders,

                        COALESCE(
                            SUM(p.amount),
                            0
                        ) AS sales

                    FROM payments p
                    INNER JOIN orders o ON o.id=p.order_id AND o.business_id=p.business_id AND o.status='Completed'

                    WHERE
                        p.payment_status =
                        'Success'

                    AND p.business_id = ${Number(req.user.business_id)}

                    AND p.created_at >=
                        ${dateRange.start}

                    AND p.created_at <
                        ${dateRange.end}

                    GROUP BY
                        DATE(p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')

                    ORDER BY
                        sale_date ASC
                    `
                );


            res.json(
                result.rows
            );


        } catch (error) {

            console.error(
                "❌ Daily sales report error:",
                error
            );


            res.status(500).json({

                error:
                    "Failed to load daily sales report"

            });

        }

    }
);

// -----------------------------------------------------
// GST / TAX REPORT
// -----------------------------------------------------

app.get(
    "/api/reports/gst",
    async (req, res) => {

        try {

            const range =
                req.query.range ||
                "today";

            const from =
                req.query.from;

            const to =
                req.query.to;

            const dateRange =
                getReportDateRange(
                    range,
                    from,
                    to
                );

            console.log(
                "🧾 GST report range:",
                range
            );

            const result =
                await pool.query(
                    `
                    SELECT

                        COUNT(
                            DISTINCT o.id
                        ) AS orders,

                        COALESCE(
                            SUM(o.subtotal),
                            0
                        ) AS taxable_sales,

                        COALESCE(
                            SUM(o.gst),
                            0
                        ) AS gst,

                        COALESCE(
                            SUM(o.total),
                            0
                        ) AS total_sales

                    FROM orders o

                    INNER JOIN payments p
                        ON p.order_id = o.id
                       AND p.business_id = o.business_id
                       AND o.status = 'Completed'

                    WHERE
                        p.payment_status =
                        'Success'

                    AND o.business_id = ${Number(req.user.business_id)}
                    AND p.business_id = ${Number(req.user.business_id)}

                    AND p.created_at >=
                        ${dateRange.start}

                    AND p.created_at <
                        ${dateRange.end}
                    `
                );

            res.json(
                result.rows[0]
            );

        } catch (error) {

            console.error(
                "❌ GST report error:",
                error
            );

            res.status(500).json({

                error:
                    "Failed to load GST report"

            });

        }

    }
);


// =====================================================
// EXPENSES
// =====================================================
app.get('/api/expenses/categories', async (req,res)=>{
    try {
        res.json((await pool.query(`SELECT * FROM expense_categories WHERE active=true AND business_id=$1 ORDER BY name`,[Number(req.user.business_id)])).rows);
    } catch(e){ res.status(500).json({error:'Failed to load expense categories'}); }
});
app.post('/api/expenses/categories', async (req,res)=>{
    try {
        const businessId=Number(req.user.business_id);
        const name=String(req.body.name||'').trim();
        if(!name) return res.status(400).json({error:'Category name is required'});
        const r=await pool.query(`INSERT INTO expense_categories(name,business_id) VALUES($1,$2) RETURNING *`,[name,businessId]);
        res.status(201).json(r.rows[0]);
    } catch(e){ res.status(e.code==='23505'?409:500).json({error:e.code==='23505'?'Category already exists':'Failed to create category'}); }
});
app.get('/api/expenses', async (req,res)=>{
    try {
        const from=req.query.from||null, to=req.query.to||null;
        const r=await pool.query(`
            SELECT e.*, c.name AS category_name, u.display_name AS created_by_name
            FROM expenses e LEFT JOIN expense_categories c ON c.id=e.category_id LEFT JOIN app_users u ON u.id=e.created_by
            WHERE e.business_id=$3
              AND ($1::date IS NULL OR e.expense_date >= $1::date)
              AND ($2::date IS NULL OR e.expense_date <= $2::date)
            ORDER BY e.expense_date DESC, e.id DESC
        `,[from,to,Number(req.user.business_id)]);
        res.json(r.rows);
    } catch(e){ res.status(500).json({error:'Failed to load expenses'}); }
});
app.post('/api/expenses', async (req,res)=>{
    try {
        const businessId=Number(req.user.business_id);
        const amount=Number(req.body.amount); if(!Number.isFinite(amount)||amount<0) return res.status(400).json({error:'Invalid expense amount'});
        const r=await pool.query(`INSERT INTO expenses(category_id,amount,payment_method,expense_date,note,created_by,business_id) VALUES($1,$2,$3,COALESCE($4::date,(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date),$5,$6,$7) RETURNING *`,[
            req.body.categoryId?Number(req.body.categoryId):null,amount,String(req.body.paymentMethod||'Cash'),req.body.expenseDate||null,req.body.note?String(req.body.note).slice(0,1000):null,req.user?.id||null,businessId]);
        res.status(201).json({success:true,expense:r.rows[0]});
    } catch(e){ console.error(e);res.status(500).json({error:'Failed to save expense'}); }
});
app.delete('/api/expenses/:id', async (req,res)=>{try{await pool.query(`DELETE FROM expenses WHERE id=$1 AND business_id=$2`,[Number(req.params.id),Number(req.user.business_id)]);res.json({success:true});}catch(e){res.status(500).json({error:'Failed to delete expense'});}});
app.get('/api/expenses/summary', async (req,res)=>{
    try {
        const from=req.query.from||null,to=req.query.to||null,businessId=Number(req.user.business_id);
        const total=(await pool.query(`SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS count FROM expenses WHERE business_id=$3 AND ($1::date IS NULL OR expense_date >= $1::date) AND ($2::date IS NULL OR expense_date <= $2::date)`,[from,to,businessId])).rows[0];
        const categories=(await pool.query(`SELECT COALESCE(c.name,'Uncategorised') category, COALESCE(SUM(e.amount),0) amount FROM expenses e LEFT JOIN expense_categories c ON c.id=e.category_id WHERE e.business_id=$3 AND ($1::date IS NULL OR e.expense_date >= $1::date) AND ($2::date IS NULL OR e.expense_date <= $2::date) GROUP BY c.name ORDER BY amount DESC`,[from,to,businessId])).rows;
        res.json({total,count:Number(total.count||0),categories});
    } catch(e){res.status(500).json({error:'Failed to load expense summary'});}
});

// =====================================================
// LOYALTY
// =====================================================
app.get('/api/loyalty/settings', async (req,res)=>{try{res.json(await getLoyaltySettings(Number(req.user.business_id)));}catch(e){res.status(500).json({error:'Failed to load loyalty settings'});}});
app.put('/api/loyalty/settings', async (req,res)=>{try{
    const businessId=Number(req.user.business_id);
    const enabled=req.body.enabled!==false, ppc=Math.max(0,Number(req.body.pointsPerCurrency||1)), cpp=Math.max(0,Number(req.body.currencyPerPoint||1)), min=Math.max(0,Math.floor(Number(req.body.minRedeemPoints||100))), welcome=Math.max(0,Math.floor(Number(req.body.welcomePoints||0)));
    const r=await pool.query(`INSERT INTO loyalty_settings(business_id,points_per_currency,currency_per_point,min_redeem_points,welcome_points,enabled,updated_at) VALUES($1,$2,$3,$4,$5,$6,CURRENT_TIMESTAMP) ON CONFLICT(business_id) DO UPDATE SET points_per_currency=EXCLUDED.points_per_currency,currency_per_point=EXCLUDED.currency_per_point,min_redeem_points=EXCLUDED.min_redeem_points,welcome_points=EXCLUDED.welcome_points,enabled=EXCLUDED.enabled,updated_at=CURRENT_TIMESTAMP RETURNING *`,[businessId,ppc,cpp,min,welcome,enabled]); res.json(r.rows[0]);
}catch(e){res.status(500).json({error:'Failed to save loyalty settings'});}});
app.get('/api/loyalty/customers/:customerId', async (req,res)=>{try{
    const customerId=Number(req.params.customerId); const customer=(await pool.query(`SELECT * FROM customers WHERE id=$1`,[customerId])).rows[0]; if(!customer) return res.status(404).json({error:'Customer not found'});
    const balance=(await pool.query(`SELECT COALESCE(SUM(points),0) points FROM loyalty_transactions WHERE customer_id=$1`,[customerId])).rows[0];
    const history=(await pool.query(`SELECT * FROM loyalty_transactions WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 100`,[customerId])).rows;
    res.json({customer,balance:Number(balance.points||0),history});
}catch(e){res.status(500).json({error:'Failed to load loyalty history'});}});
app.post('/api/loyalty/adjust', async (req,res)=>{try{
    const customerId=Number(req.body.customerId), points=Math.trunc(Number(req.body.points||0)); if(!customerId||!points) return res.status(400).json({error:'Customer and non-zero points required'});
    const r=await pool.query(`INSERT INTO loyalty_transactions(customer_id,points,transaction_type,reference_type,note) VALUES($1,$2,'Adjustment','Manual',$3) RETURNING *`,[customerId,points,String(req.body.note||'Manual adjustment')]); res.status(201).json(r.rows[0]);
}catch(e){res.status(500).json({error:'Failed to adjust loyalty points'});}});

// =====================================================
// BILLING ADJUSTMENTS
// =====================================================

async function getBillingAdjustmentStorageSchema() {
    const result = await pool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name='billing_adjustments'
    `);
    const columns = new Set(result.rows.map(row => row.column_name));
    const legacy = columns.has('kind') && columns.has('calculation');
    if (legacy) return { kindColumn: 'kind', calculationColumn: 'calculation', legacy: true };
    if (columns.has('type') && columns.has('value_type')) {
        return { kindColumn: 'type', calculationColumn: 'value_type', legacy: false };
    }
    throw new Error('Billing adjustments table has an unsupported schema');
}

app.get("/api/billing-adjustments", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT * FROM billing_adjustments
            WHERE business_id = $1
            ORDER BY active DESC, name ASC, id ASC
        `, [Number(req.user.business_id)]);
        res.json(result.rows);
    } catch (e) {
        console.error("Load billing adjustments error:", e);
        res.status(500).json({ error: "Failed to load billing adjustments" });
    }
});

app.post("/api/billing-adjustments", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const schema = await getBillingAdjustmentStorageSchema();
        const name = String(req.body.name || "").trim();
        const typeInput = String(req.body.type || req.body.kind || "discount").toLowerCase();
        const type = ["discount", "charge"].includes(typeInput) ? typeInput : "discount";
        const applicationLevel = type === "discount" && String(req.body.applicationLevel || "order").toLowerCase() === "item" ? "item" : "order";
        const reasonRequiredInput = req.body.reasonRequired ?? req.body.reason_required;
        const reasonRequired = type === "discount" && reasonRequiredInput !== false && reasonRequiredInput !== 0 && String(reasonRequiredInput).toLowerCase() !== "false";
        const calculationInput = String(req.body.valueType || req.body.calculation || "amount").toLowerCase();
        const isPercent = calculationInput === "percent";
        const storedCalculation = isPercent ? "percent" : (schema.legacy ? "fixed" : "amount");
        const value = Number(req.body.value);
        const appliesInput = String(req.body.appliesTo || "all").toLowerCase();
        const settingsResult = await pool.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
        const appliesTo = appliesInput.replace(/[\s-]+/g, "_");
        if (appliesTo !== "all" && !salesChannelsForSettings(settingsResult.rows[0]?.settings || {}).some(channel => channel.key === appliesTo)) {
            return res.status(400).json({ error: "Choose an active sale channel for this discount or charge." });
        }
        const description = String(req.body.description || "").trim() || null;

        if (!name) return res.status(400).json({ error: "Adjustment name is required" });
        if (!Number.isFinite(value) || value < 0) return res.status(400).json({ error: "Adjustment value must be a valid non-negative number" });
        if (isPercent && value > 100) return res.status(400).json({ error: "Percentage cannot exceed 100" });

        const result = await pool.query(`
            INSERT INTO billing_adjustments
            (name,${schema.kindColumn},${schema.calculationColumn},value,applies_to,description,active,business_id,application_level,reason_required)
            VALUES($1,$2,$3,$4,$5,$6,TRUE,$7,$8,$9)
            RETURNING *
        `, [name,type,storedCalculation,value,appliesTo,description,businessId,applicationLevel,reasonRequired]);

        res.status(201).json(result.rows[0]);
    } catch (e) {
        console.error("Create billing adjustment error:", e);
        if (e.code === "23505") return res.status(409).json({ error: "Billing adjustment already exists" });
        res.status(500).json({ error: "Failed to create billing adjustment" });
    }
});

app.put("/api/billing-adjustments/:id", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const schema = await getBillingAdjustmentStorageSchema();
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid adjustment ID" });

        const name = String(req.body.name || "").trim();
        const typeInput = String(req.body.type || req.body.kind || "discount").toLowerCase();
        const type = ["discount", "charge"].includes(typeInput) ? typeInput : "discount";
        const applicationLevel = type === "discount" && String(req.body.applicationLevel || "order").toLowerCase() === "item" ? "item" : "order";
        const reasonRequiredInput = req.body.reasonRequired ?? req.body.reason_required;
        const reasonRequired = type === "discount" && reasonRequiredInput !== false && reasonRequiredInput !== 0 && String(reasonRequiredInput).toLowerCase() !== "false";
        const calculationInput = String(req.body.valueType || req.body.calculation || "amount").toLowerCase();
        const isPercent = calculationInput === "percent";
        const storedCalculation = isPercent ? "percent" : (schema.legacy ? "fixed" : "amount");
        const value = Number(req.body.value);
        const appliesInput = String(req.body.appliesTo || "all").toLowerCase();
        const settingsResult = await pool.query("SELECT settings FROM app_settings WHERE business_id=$1 LIMIT 1", [businessId]);
        const appliesTo = appliesInput.replace(/[\s-]+/g, "_");
        if (appliesTo !== "all" && !salesChannelsForSettings(settingsResult.rows[0]?.settings || {}).some(channel => channel.key === appliesTo)) {
            return res.status(400).json({ error: "Choose an active sale channel for this discount or charge." });
        }
        const description = String(req.body.description || "").trim() || null;

        if (!name) return res.status(400).json({ error: "Adjustment name is required" });
        if (!Number.isFinite(value) || value < 0) return res.status(400).json({ error: "Adjustment value must be a valid non-negative number" });
        if (isPercent && value > 100) return res.status(400).json({ error: "Percentage cannot exceed 100" });

        const result = await pool.query(`
            UPDATE billing_adjustments
            SET name=$1,${schema.kindColumn}=$2,${schema.calculationColumn}=$3,value=$4,applies_to=$5,description=$6,application_level=$7,reason_required=$8,updated_at=CURRENT_TIMESTAMP
            WHERE id=$9 AND business_id=$10
            RETURNING *
        `, [name,type,storedCalculation,value,appliesTo,description,applicationLevel,reasonRequired,id,businessId]);
        if (!result.rows.length) return res.status(404).json({ error: "Billing adjustment not found" });
        res.json(result.rows[0]);
    } catch (e) {
        console.error("Update billing adjustment error:", e);
        if (e.code === "23505") return res.status(409).json({ error: "Billing adjustment already exists" });
        res.status(500).json({ error: "Failed to update billing adjustment" });
    }
});

app.put("/api/billing-adjustments/:id/toggle", async (req, res) => {
    try {
        const id = Number(req.params.id);
        const result = await pool.query(`
            UPDATE billing_adjustments
            SET active=NOT active,updated_at=CURRENT_TIMESTAMP
            WHERE id=$1 AND business_id=$2
            RETURNING *
        `, [id, Number(req.user.business_id)]);
        if (!result.rows.length) return res.status(404).json({ error: "Billing adjustment not found" });
        res.json(result.rows[0]);
    } catch (e) {
        console.error("Toggle billing adjustment error:", e);
        res.status(500).json({ error: "Failed to update billing adjustment" });
    }
});

app.delete("/api/billing-adjustments/:id", async (req, res) => {
    try {
        const id = Number(req.params.id);
        const result = await pool.query(`
            DELETE FROM billing_adjustments
            WHERE id=$1 AND business_id=$2
            RETURNING id
        `, [id, Number(req.user.business_id)]);
        if (!result.rows.length) return res.status(404).json({ error: "Billing adjustment not found" });
        res.json({ success: true });
    } catch (e) {
        console.error("Delete billing adjustment error:", e);
        res.status(500).json({ error: "Failed to delete billing adjustment" });
    }
});

// ADVANCED REPORTS
// =====================================================
app.get('/api/reports/order-categories', async (req, res) => {
    try {
        const range = req.query.range || "today";
        const dr = getReportDateRange(range, req.query.from, req.query.to);
        const businessId = Number(req.user.business_id);
        const [discountResult, nonChargeableResult] = await Promise.all([
            pool.query(`
                SELECT o.id AS order_id,o.order_number,o.created_at,o.order_type,o.table_number,
                       o.discount,COALESCE(NULLIF(o.marketing_deal_name,''),NULLIF(o.discount_adjustment_name,''),'Discount') AS discount_name,
                       o.payment_method,o.total
                FROM orders o
                WHERE o.business_id=$1 AND o.status='Completed' AND COALESCE(o.discount,0)>0
                  AND o.created_at >= ${dr.start} AND o.created_at < ${dr.end}
                ORDER BY o.created_at DESC,o.id DESC
                LIMIT 5000
            `, [businessId]),
            pool.query(`
                SELECT o.id AS order_id,o.order_number,o.created_at,o.order_type,o.table_number,
                       o.non_chargeable_reason AS reason,o.total,o.payment_method
                FROM orders o
                WHERE o.business_id=$1 AND o.status='Completed' AND LOWER(COALESCE(o.payment_method,''))='non-chargeable'
                  AND o.created_at >= ${dr.start} AND o.created_at < ${dr.end}
                ORDER BY o.created_at DESC,o.id DESC
                LIMIT 5000
            `, [businessId])
        ]);
        res.json({ discountOrders: discountResult.rows, nonChargeableOrders: nonChargeableResult.rows });
    } catch (e) {
        res.status(400).json({ error: e.message || "Could not load order reports" });
    }
});

app.get('/api/reports/advanced', async (req, res) => {
    try {
        const range = req.query.range || "month";
        const dr = getReportDateRange(
            range,
            req.query.from,
            req.query.to
        );

        const warnings = [];

        let hourly = [];
        let weekday = [];
        let dayparts = [];
        let customers = [];
        let cancelled = [];
        let discountOrders = [];
        let nonChargeableOrders = [];
        let expenseTotal = 0;

        // -----------------------------------------
        // HOURLY SALES
        // -----------------------------------------
        try {
            const result = await pool.query(`
                SELECT
                    EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::int AS hour,
                    COUNT(DISTINCT p.order_id)::int AS orders,
                    COALESCE(SUM(p.amount), 0) AS sales
                FROM payments p
                INNER JOIN orders o ON o.id=p.order_id AND o.business_id=p.business_id AND o.status='Completed'
                WHERE p.payment_status = 'Success'
                  AND p.business_id = ${Number(req.user.business_id)}
                  AND p.created_at >= ${dr.start}
                  AND p.created_at < ${dr.end}
                GROUP BY EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
                ORDER BY hour
            `);

            hourly = result.rows;
        } catch (e) {
            console.error("Advanced report hourly error:", e);
            warnings.push("Hourly sales unavailable");
        }

        // -----------------------------------------
        // WEEKDAY SALES
        // -----------------------------------------
        try {
            const result = await pool.query(`
                SELECT
                    TO_CHAR(p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata', 'Dy') AS day,
                    EXTRACT(ISODOW FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::int AS day_no,
                    COUNT(DISTINCT p.order_id)::int AS orders,
                    COALESCE(SUM(p.amount), 0) AS sales
                FROM payments p
                INNER JOIN orders o ON o.id=p.order_id AND o.business_id=p.business_id AND o.status='Completed'
                WHERE p.payment_status = 'Success'
                  AND p.business_id = ${Number(req.user.business_id)}
                  AND p.created_at >= ${dr.start}
                  AND p.created_at < ${dr.end}
                GROUP BY
                    TO_CHAR(p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata', 'Dy'),
                    EXTRACT(ISODOW FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
                ORDER BY day_no
            `);

            weekday = result.rows;
        } catch (e) {
            console.error("Advanced report weekday error:", e);
            warnings.push("Weekday sales unavailable");
        }

        // -----------------------------------------
        // SALES BY CAFE DAYPART
        // -----------------------------------------
        try {
            const result = await pool.query(`
                SELECT
                    CASE
                        WHEN EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') >= 5 AND EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') < 11 THEN 'Breakfast'
                        WHEN EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') >= 11 AND EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') < 15 THEN 'Lunch'
                        WHEN EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') >= 15 AND EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') < 18 THEN 'Afternoon'
                        WHEN EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') >= 18 AND EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') < 22 THEN 'Evening'
                        ELSE 'Late night'
                    END AS daypart,
                    MIN(CASE WHEN EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') < 5 THEN EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') + 24 ELSE EXTRACT(HOUR FROM p.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') END)::int AS sort_hour,
                    COUNT(DISTINCT p.order_id)::int AS orders,
                    COALESCE(SUM(p.amount), 0) AS sales
                FROM payments p
                INNER JOIN orders o ON o.id=p.order_id AND o.business_id=p.business_id AND o.status='Completed'
                WHERE p.payment_status = 'Success'
                  AND p.business_id = ${Number(req.user.business_id)}
                  AND p.created_at >= ${dr.start}
                  AND p.created_at < ${dr.end}
                GROUP BY 1
                ORDER BY sort_hour
            `);

            dayparts = result.rows;
        } catch (e) {
            console.error("Advanced report daypart error:", e);
            warnings.push("Daypart sales unavailable");
        }

        // -----------------------------------------
        // TOP CUSTOMERS
        // -----------------------------------------
        try {
            const result = await pool.query(`
                SELECT
                    COALESCE(c.name, 'Walk-in') AS customer,
                    COUNT(DISTINCT o.id)::int AS orders,
                    COALESCE(SUM(o.total), 0) AS sales
                FROM orders o
                LEFT JOIN customers c
                    ON c.id = o.customer_id
                   AND c.business_id = o.business_id
                INNER JOIN payments p
                    ON p.order_id = o.id
                   AND p.business_id = o.business_id
                   AND p.payment_status = 'Success'
                WHERE o.business_id = ${Number(req.user.business_id)}
                  AND o.status = 'Completed'
                  AND p.business_id = ${Number(req.user.business_id)}
                  AND p.created_at >= ${dr.start}
                  AND p.created_at < ${dr.end}
                GROUP BY c.name
                ORDER BY sales DESC
                LIMIT 20
            `);

            customers = result.rows;
        } catch (e) {
            console.error("Advanced report customers error:", e);
            warnings.push("Top customers unavailable");
        }

        // -----------------------------------------
        // CANCELLED ORDERS
        // -----------------------------------------
        try {
            const result = await pool.query(`
                SELECT
                    o.id AS order_id,
                    o.order_number,
                    o.order_type,
                    o.table_number,
                    CASE WHEN EXISTS (
                        SELECT 1 FROM order_activity a
                        WHERE a.order_id=o.id AND a.business_id=o.business_id AND a.event_type IN ('Order voided','Order completed')
                    ) THEN 'Voided' ELSE 'Cancelled' END AS action,
                    COALESCE(o.cancelled_at,o.updated_at,o.created_at) AS cancelled_at,
                    o.cancellation_reason AS reason,
                    o.cancelled_by_user_id,
                    COALESCE(NULLIF(BTRIM(u.display_name),''),NULLIF(BTRIM(u.username),''),'Unknown user') AS cancelled_by_user_name,
                    o.total AS value
                FROM orders o
                LEFT JOIN app_users u ON u.id=o.cancelled_by_user_id AND u.business_id=o.business_id
                WHERE o.status = 'Cancelled'
                  AND o.business_id = $1
                  AND COALESCE(o.cancelled_at,o.updated_at,o.created_at) >= ${dr.start}
                  AND COALESCE(o.cancelled_at,o.updated_at,o.created_at) < ${dr.end}
                ORDER BY COALESCE(o.cancelled_at,o.updated_at,o.created_at) DESC,o.id DESC
                LIMIT 5000
            `, [Number(req.user.business_id)]);

            cancelled = result.rows;
        } catch (e) {
            console.error("Advanced report cancelled error:", e);
            warnings.push("Cancelled orders unavailable");
        }

        // -----------------------------------------
        // DISCOUNTED ORDERS
        // -----------------------------------------
        try {
            const result = await pool.query(`
                SELECT o.id AS order_id,o.order_number,o.created_at,o.order_type,o.table_number,
                       o.discount,COALESCE(NULLIF(o.marketing_deal_name,''),NULLIF(o.discount_adjustment_name,''),'Discount') AS discount_name,
                       o.payment_method,o.total
                FROM orders o
                WHERE o.business_id=$1 AND o.status='Completed' AND COALESCE(o.discount,0)>0
                  AND o.created_at >= ${dr.start} AND o.created_at < ${dr.end}
                ORDER BY o.created_at DESC,o.id DESC
                LIMIT 5000
            `, [Number(req.user.business_id)]);
            discountOrders = result.rows;
        } catch (e) {
            console.error("Advanced report discount orders error:", e);
            warnings.push("Discounted orders unavailable");
        }

        // -----------------------------------------
        // NON-CHARGEABLE ORDERS
        // -----------------------------------------
        try {
            const result = await pool.query(`
                SELECT o.id AS order_id,o.order_number,o.created_at,o.order_type,o.table_number,
                       o.non_chargeable_reason AS reason,o.total,o.payment_method
                FROM orders o
                WHERE o.business_id=$1 AND o.status='Completed' AND LOWER(COALESCE(o.payment_method,''))='non-chargeable'
                  AND o.created_at >= ${dr.start} AND o.created_at < ${dr.end}
                ORDER BY o.created_at DESC,o.id DESC
                LIMIT 5000
            `, [Number(req.user.business_id)]);
            nonChargeableOrders = result.rows;
        } catch (e) {
            console.error("Advanced report non-chargeable orders error:", e);
            warnings.push("Non-chargeable orders unavailable");
        }

        // -----------------------------------------
        // EXPENSE TOTAL
        // -----------------------------------------
        try {
            const result = await pool.query(`
                SELECT
                    COALESCE(SUM(amount), 0) AS amount
                FROM expenses
                WHERE business_id = ${Number(req.user.business_id)}
                  AND expense_date >= ((${dr.start})::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
                  AND expense_date < ((${dr.end})::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
            `);

            expenseTotal = Number(
                result.rows[0]?.amount || 0
            );
        } catch (e) {
            console.error("Advanced report expense error:", e);
            warnings.push("Expense total unavailable");
        }

        res.json({
            hourly,
            weekday,
            dayparts,
            customers,
            cancelled,
            discountOrders,
            nonChargeableOrders,
            expenseTotal,
            warnings
        });

    } catch (e) {
        console.error("❌ Advanced report fatal error:", e);

        res.status(500).json({
            error: "Failed to load advanced reports",
            detail: e.message
        });
    }
});
// =====================================================
// DEPLOYMENT / HEALTH
// =====================================================
app.get('/api/system/health', async (_,res)=>{
    try { await pool.query('SELECT 1'); res.json({ok:true,serverTime:new Date().toISOString(),node:process.version,environment:process.env.NODE_ENV||'development'}); }
    catch(e){res.status(503).json({ok:false,error:'Database health check failed'});}
});
app.get('/api/system/deployment-check', async (_,res)=>{
    const checks=[];
    checks.push({key:'database',label:'PostgreSQL configuration',ok:Boolean(process.env.DATABASE_URL || (process.env.DB_USER&&process.env.DB_NAME&&process.env.DB_HOST))});
    try{await pool.query('SELECT 1');checks.push({key:'dbConnection',label:'Database connection',ok:true});}catch(e){checks.push({key:'dbConnection',label:'Database connection',ok:false,detail:'Database connection failed'});}
    const [nodeMajor,nodeMinor]=process.versions.node.split('.').map(Number);
    checks.push({key:'node',label:'Node.js runtime',ok:nodeMajor>22||(nodeMajor===22&&nodeMinor>=12),detail:`${process.version} · requires Node 22.12+`});

    res.json({checks,env:{NODE_ENV:process.env.NODE_ENV||'development',PORT:PORT}});
});
// ACCESS / USERS / ROLES / PERMISSIONS
// =====================================================

const ACCESS_MODULES_SERVER = [
    "dashboard", "orders", "new_order", "reservations", "tables",
    "kitchen", "kot_groups", "menu", "customers", "payments", "reports", "settings", "access", "devices", "expenses", "loyalty", "marketing", "advanced_reports", "printer"
];
const ACCESS_ACTIONS_SERVER = ["view", "create", "edit", "delete", "export", "print"];
const ACCESS_ORDER_PERMISSIONS_SERVER = ["orders.edit_open", "orders.print_open", "orders.edit_after_print", "orders.edit_closed", "orders.cancel_closed"];
const ACCESS_FEATURE_PERMISSIONS_SERVER = [
    "pos_feature.allow_edit_delete_customer_note", "pos_feature.apply_discount", "pos_feature.apply_non_chargeable_sales",
    "pos_feature.back_order_feature", "pos_feature.block_unblock_customer", "pos_feature.cancel_sale",
    "pos_feature.cash_management", "pos_feature.cash_register", "pos_feature.close_order_with_balance_amount",
    "pos_feature.close_open_orders_after_end_of_business_day", "pos_feature.create_new_order", "pos_feature.create_non_chargeable_sales",
    "pos_feature.create_orders_on_reserved_table", "pos_feature.disable_payment_save", "pos_feature.edit_charge",
    "pos_feature.edit_charge_after_bill_print", "pos_feature.edit_coupons_offers_after_bill_print", "pos_feature.edit_customer_after_bill_print",
    "pos_feature.edit_order_after_bill_print", "pos_feature.edit_service_ticket", "pos_feature.edit_online_orders_uneditable_sale_items",
    "pos_feature.edit_order_after_print", "pos_feature.manage_printers", "pos_feature.manage_rista_cards",
    "pos_feature.manage_sold_out_items", "pos_feature.manage_weighing_scale", "pos_feature.manual_close_of_day",
    "pos_feature.mark_out_of_stock", "pos_feature.modify_prepaid_balance", "pos_feature.open_order_printing",
    "pos_feature.order_reprint", "pos_feature.override_batch_selection_in_pos", "pos_feature.override_discount", "pos_feature.override_charge",
    "pos_feature.pos_preferences", "pos_feature.record_payment_and_settle_bill", "pos_feature.record_payment_and_settle_order", "pos_feature.reprint_kots",
    "pos_feature.reprint_invoice_after_settlement", "pos_feature.restrict_delivery_status_update", "pos_feature.restrict_manual_batch_verification",
    "pos_feature.return_sale", "pos_feature.save_or_hold_an_order", "pos_feature.send_digital_bill", "pos_feature.split_bill",
    "pos_feature.transfer_items_after_bill_print", "pos_feature.transfer_items_before_bill_print", "pos_feature.uncancel_sale",
    "pos_feature.unvoid_sale", "pos_feature.update_closed_orders", "pos_feature.view_closed_orders", "pos_feature.void_sale"
];

function defaultPermissionsServer() {
    const p = {};
    for (const moduleKey of ACCESS_MODULES_SERVER) {
        for (const action of ACCESS_ACTIONS_SERVER) {
            p[`${moduleKey}.${action}`] = false;
        }
    }
    for (const key of ACCESS_ORDER_PERMISSIONS_SERVER) p[key] = !["orders.edit_closed", "orders.cancel_closed"].includes(key);
    for (const key of ACCESS_FEATURE_PERMISSIONS_SERVER) p[key] = false;
    p["dashboard.view"] = true;
    return p;
}

function allPermissionsServer() {
    const p = defaultPermissionsServer();
    for (const key of Object.keys(p)) p[key] = true;
    return p;
}

function managerPermissionsServer() {
    const p = defaultPermissionsServer();
    const allow = [
        "dashboard.view", "orders.view", "orders.print", "new_order.view", "new_order.create",
        "new_order.edit", "reservations.view", "reservations.create", "reservations.edit",
        "tables.view", "tables.edit", "kitchen.view", "kitchen.edit", "kitchen.print", "kot_groups.view", "kot_groups.create", "kot_groups.edit",
        "menu.view", "menu.create", "menu.edit", "customers.view", "customers.create", "customers.edit",
        "payments.view", "payments.create", "payments.print", "marketing.view", "marketing.create", "marketing.edit", "marketing.delete", "reports.view", "reports.export", "printer.view", "printer.create", "printer.edit", "printer.delete", "printer.print",
        "access.view", "access.create", "access.edit", "access.delete"
    ];
    allow.push("orders.edit_open", "orders.print_open", "orders.edit_after_print");
    allow.forEach(k => p[k] = true);
    ACCESS_FEATURE_PERMISSIONS_SERVER.forEach(k => p[k] = true);
    return p;
}

async function ensureAccessTables() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS access_profiles (
            id SERIAL PRIMARY KEY,
            name VARCHAR(100) NOT NULL,
            business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE,
            description TEXT,
            permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS app_users (
            id SERIAL PRIMARY KEY,
            display_name VARCHAR(150) NOT NULL,
            username VARCHAR(100) NOT NULL,
            profile_id INTEGER REFERENCES access_profiles(id) ON DELETE SET NULL,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            password_hash TEXT,
            business_id INTEGER REFERENCES businesses(id) ON DELETE SET NULL,
            permissions_override JSONB,
            is_owner BOOLEAN NOT NULL DEFAULT FALSE
        )
    `);

    await pool.query(`ALTER TABLE access_profiles ADD COLUMN IF NOT EXISTS business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS password_hash TEXT`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS business_id INTEGER REFERENCES businesses(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS permissions_override JSONB`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN NOT NULL DEFAULT FALSE`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS blocked_by_user_id INTEGER`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS blocked_by_support_user_id INTEGER`);
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS block_reason VARCHAR(32)`);
    await pool.query(`
        UPDATE access_profiles
        SET permissions=COALESCE(permissions,'{}'::jsonb)
            || CASE WHEN NOT (COALESCE(permissions,'{}'::jsonb) ? 'orders.edit_open') THEN '{"orders.edit_open":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN NOT (COALESCE(permissions,'{}'::jsonb) ? 'orders.print_open') THEN '{"orders.print_open":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN NOT (COALESCE(permissions,'{}'::jsonb) ? 'orders.edit_after_print') THEN '{"orders.edit_after_print":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN name='Admin' AND NOT (COALESCE(permissions,'{}'::jsonb) ? 'orders.edit_closed') THEN '{"orders.edit_closed":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN NOT (COALESCE(permissions,'{}'::jsonb) ? 'orders.cancel_closed') THEN CASE WHEN name='Admin' THEN '{"orders.cancel_closed":true}'::jsonb ELSE '{"orders.cancel_closed":false}'::jsonb END ELSE '{}'::jsonb END
    `);
    await pool.query(`
        UPDATE access_profiles
        SET permissions=COALESCE(permissions,'{}'::jsonb)
            || CASE WHEN name='Manager' AND NOT (COALESCE(permissions,'{}'::jsonb) ? 'printer.view') THEN '{"printer.view":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN name='Manager' AND NOT (COALESCE(permissions,'{}'::jsonb) ? 'printer.create') THEN '{"printer.create":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN name='Manager' AND NOT (COALESCE(permissions,'{}'::jsonb) ? 'printer.edit') THEN '{"printer.edit":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN name='Manager' AND NOT (COALESCE(permissions,'{}'::jsonb) ? 'printer.delete') THEN '{"printer.delete":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN name='Manager' AND NOT (COALESCE(permissions,'{}'::jsonb) ? 'printer.print') THEN '{"printer.print":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN name='Cashier' AND NOT (COALESCE(permissions,'{}'::jsonb) ? 'printer.view') THEN '{"printer.view":true}'::jsonb ELSE '{}'::jsonb END
            || CASE WHEN name='Cashier' AND NOT (COALESCE(permissions,'{}'::jsonb) ? 'printer.print') THEN '{"printer.print":true}'::jsonb ELSE '{}'::jsonb END
        WHERE name IN ('Manager','Cashier')
    `);
    // Add new feature permissions to existing built-in profiles using their
    // role defaults. Custom profiles stay disabled until configured.
    for (const profile of builtInProfileDefinitions()) {
        const featureDefaults = Object.fromEntries(ACCESS_FEATURE_PERMISSIONS_SERVER.map(key => [key, profile.permissions[key] === true]));
        await pool.query(`
            UPDATE access_profiles AS existing
            SET permissions = COALESCE(existing.permissions, '{}'::jsonb) || COALESCE((
                SELECT jsonb_object_agg(feature.key, feature.value)
                FROM jsonb_each($1::jsonb) AS feature(key, value)
                WHERE NOT (COALESCE(existing.permissions, '{}'::jsonb) ? feature.key)
            ), '{}'::jsonb)
            WHERE LOWER(existing.name)=LOWER($2)
        `, [JSON.stringify(featureDefaults), profile.name]);
    }
    console.log("✅ Access table structure ready");
}

function builtInProfileDefinitions() {
    return [
        { name: "Slash ops", description: "Slash operations super admin for this cafe", permissions: allPermissionsServer() },
        { name: "Admin", description: "Full system access", permissions: allPermissionsServer() },
        { name: "Manager", description: "Operational access without full administration", permissions: managerPermissionsServer() },
        { name: "Cashier", description: "Counter and cashier access", permissions: (() => {
            const p = defaultPermissionsServer();
            ["dashboard.view","new_order.view","new_order.create","customers.view","customers.create","payments.view","payments.create","orders.view","kitchen.view","kitchen.print","printer.view","printer.print"].forEach(k => p[k] = true);
            ACCESS_FEATURE_PERMISSIONS_SERVER.forEach(k => p[k] = true);
            return p;
        })() }
    ];
}

async function seedBusinessAccessProfiles(businessId, db = pool)  {
    const id = Number(businessId);
    if (!id) throw new Error("Business id is required for access profile seed");
    for (const profile of builtInProfileDefinitions()) {
        await db.query(`
            INSERT INTO access_profiles (name,business_id,description,permissions)
            VALUES ($1,$2,$3,$4::jsonb)
            ON CONFLICT (business_id,name) DO NOTHING
        `, [profile.name, id, profile.description, JSON.stringify(profile.permissions)]);
    }
}

const ACCESS_ROLE_LEVELS = new Map([["slash ops", 0], ["admin", 1], ["manager", 2], ["cashier", 3]]);
function accessRoleLevel(profileName) {
    const normalized = String(profileName || "").trim().toLocaleLowerCase();
    return ACCESS_ROLE_LEVELS.has(normalized) ? ACCESS_ROLE_LEVELS.get(normalized) : Number.POSITIVE_INFINITY;
}
function canManageAccessRole(actorProfileName, targetProfileName) {
    const actorLevel=accessRoleLevel(actorProfileName),targetLevel=accessRoleLevel(targetProfileName);
    return actorLevel===0 ? targetLevel>actorLevel : Number.isFinite(actorLevel)&&Number.isFinite(targetLevel)&&targetLevel>actorLevel;
}
function isSlashOps(req) {
    return String(req?.user?.profile_name || "").trim().toLocaleLowerCase() === "slash ops";
}
function canManageAssignedRole(req, profileName) {
    return canManageAccessRole(req?.user?.profile_name, profileName);
}

async function ensureSlashOpsAccounts() {
    const businesses = await runSystemContext(() => pool.query("SELECT id FROM businesses ORDER BY id"));
    for (const business of businesses.rows) {
        const businessId = Number(business.id);
        await runSystemContext(() => seedBusinessAccessProfiles(businessId));
        const profileResult = await runSystemContext(() => pool.query(
            "SELECT id FROM access_profiles WHERE business_id=$1 AND LOWER(name)='slash ops' LIMIT 1",
            [businessId]
        ));
        const profileId = Number(profileResult.rows[0]?.id || 0);
        if (!profileId) throw new Error(`Slash ops access profile is missing for business ${businessId}`);

        const existing = await runSystemContext(() => pool.query(
            `SELECT id,profile_id FROM app_users WHERE business_id=$1 AND profile_id=$2 ORDER BY id LIMIT 1`,
            [businessId, profileId]
        ));
        if (existing.rows[0]) {
            await runSystemContext(() => pool.query(
                `UPDATE app_users SET display_name='Slash ops',permissions_override=NULL,is_owner=FALSE,updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND business_id=$2`,
                [Number(existing.rows[0].id), businessId]
            ));
            continue;
        }

        let username = "slashops";
        const collision = await runSystemContext(() => pool.query(
            "SELECT 1 FROM app_users WHERE business_id=$1 AND LOWER(username)=LOWER($2) LIMIT 1",
            [businessId, username]
        ));
        if (collision.rows.length) username = `slashops-${businessId}`;
        for (let suffix = 2; ; suffix += 1) {
            const exists = await runSystemContext(() => pool.query(
                "SELECT 1 FROM app_users WHERE business_id=$1 AND LOWER(username)=LOWER($2) LIMIT 1",
                [businessId, username]
            ));
            if (!exists.rows.length) break;
            username = suffix === 2 ? `slashops-${businessId}` : `slashops-${businessId}-${suffix}`;
        }

        const initialPasswordHash = await hashPassword("1222");
        await runSystemContext(() => pool.query(
            `INSERT INTO app_users(display_name,username,password_hash,profile_id,business_id,active,permissions_override,is_owner)
             VALUES('Slash ops',$1,$2,$3,$4,TRUE,NULL,FALSE)`,
            [username, initialPasswordHash, profileId, businessId]
        ));
        console.log(`✅ Slash ops user created for business ${businessId} (username: ${username})`);
    }
}

async function ensureBusinessOwnerFlags() {
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT FALSE`);
    await pool.query(`
        UPDATE app_users u SET is_owner=FALSE
        WHERE u.is_owner=TRUE AND NOT EXISTS (
            SELECT 1 FROM access_profiles p
            WHERE p.id=u.profile_id AND p.business_id=u.business_id AND LOWER(p.name)='admin'
        )
    `);
    await pool.query(`
        WITH ranked_users AS (
            SELECT u.id, u.business_id,
                   ROW_NUMBER() OVER (
                       PARTITION BY u.business_id
                       ORDER BY CASE WHEN u.is_owner THEN 0 ELSE 1 END,
                                CASE WHEN LOWER(COALESCE(p.name,''))='admin' THEN 0 ELSE 1 END,
                                u.created_at ASC NULLS LAST,
                                u.id ASC
                   ) AS owner_rank
            FROM app_users u
            LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
            WHERE u.business_id IS NOT NULL AND LOWER(COALESCE(p.name,''))='admin'
        )
        UPDATE app_users u
        SET is_owner = (ranked_users.owner_rank = 1)
        FROM ranked_users
        WHERE u.id = ranked_users.id
          AND u.is_owner IS DISTINCT FROM (ranked_users.owner_rank = 1)
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_one_owner_per_business ON app_users(business_id) WHERE is_owner=TRUE`);
}

app.get("/api/access", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const [users, profiles] = await Promise.all([
            pool.query(`
                SELECT u.id, u.display_name, u.username, u.profile_id, u.active, u.is_blocked,
                       u.blocked_at, u.block_reason, u.failed_login_attempts, u.created_at,
                       p.name AS profile_name
                FROM app_users u
                LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
                WHERE u.business_id=$1
                ORDER BY u.id
            `, [businessId]),
            pool.query(`SELECT id, name, description, permissions, created_at, updated_at FROM access_profiles WHERE business_id=$1 ORDER BY name`, [businessId])
        ]);
        const role = req.user.profile_name;
        const slashOps = isSlashOps(req);
        const manageableProfiles = profiles.rows.filter(profile => canManageAssignedRole(req, profile.name));
        res.json({
            users: users.rows.map(user => ({ ...user, can_manage: Number(user.id) !== Number(req.user.id) && canManageAssignedRole(req, user.profile_name) })),
            profiles: manageableProfiles.map(profile => {
                const isBuiltIn = ACCESS_ROLE_LEVELS.has(String(profile.name || "").trim().toLocaleLowerCase());
                return {
                    ...profile,
                    can_assign: true,
                    can_edit: true,
                    can_edit_identity: slashOps && !isBuiltIn,
                    can_delete: slashOps && !isBuiltIn,
                    is_built_in: isBuiltIn
                };
            }),
            currentProfileName: role,
            canManageProfiles: manageableProfiles.length > 0,
            canCreateProfiles: slashOps
        });
    } catch (e) {
        console.error("Access load error:", e);
        res.status(500).json({ error: "Failed to load access data" });
    }
});

app.get("/api/access/profiles", async (req, res) => {
    try {
        const result = await pool.query(`SELECT id, name, description, permissions, created_at, updated_at FROM access_profiles WHERE business_id=$1 ORDER BY name`, [Number(req.user.business_id)]);
        res.json(result.rows.filter(profile => canManageAssignedRole(req, profile.name)));
    } catch (e) {
        res.status(500).json({ error: "Failed to load access profiles" });
    }
});

app.post("/api/access/profiles", async (req, res) => {
    try {
        if (!isSlashOps(req)) return res.status(403).json({ error: "Only Slash ops can manage access profiles" });
        const businessId = Number(req.user.business_id);
        const name = String(req.body.name || "").trim();
        const description = String(req.body.description || "").trim();
        const permissions = req.body.permissions && typeof req.body.permissions === "object" ? req.body.permissions : defaultPermissionsServer();
        if (!name) return res.status(400).json({ error: "Profile name is required" });
        if (["slash ops","admin","manager","cashier"].includes(name.toLocaleLowerCase())) return res.status(400).json({ error: "That name is reserved for a built-in access profile" });
        const result = await pool.query(
            `INSERT INTO access_profiles (name, business_id, description, permissions) VALUES ($1,$2,$3,$4::jsonb) RETURNING *`,
            [name, businessId, description || null, JSON.stringify(permissions)]
        );
        res.status(201).json({ success: true, profile: result.rows[0] });
    } catch (e) {
        if (e.code === "23505") return res.status(409).json({ error: "An access profile with this name already exists" });
        res.status(500).json({ error: "Failed to create access profile" });
    }
});

app.put("/api/access/profiles/:id", async (req, res) => {
    try {
        const id = Number(req.params.id);
        const businessId = Number(req.user.business_id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid profile ID" });
        const current = await pool.query(`SELECT * FROM access_profiles WHERE id=$1 AND business_id=$2`, [id, businessId]);
        if (!current.rows.length) return res.status(404).json({ error: "Access profile not found" });
        const old = current.rows[0];
        if (!canManageAssignedRole(req, old.name)) return res.status(403).json({ error: "You can only change permissions for profiles below your access level" });
        const isBuiltIn = ACCESS_ROLE_LEVELS.has(String(old.name || "").trim().toLocaleLowerCase());
        const name = isBuiltIn ? old.name : String(req.body.name ?? old.name).trim();
        const description = isBuiltIn ? (old.description || "") : String(req.body.description ?? old.description ?? "").trim();
        const permissions = req.body.permissions && typeof req.body.permissions === "object" ? req.body.permissions : old.permissions;
        if (!name) return res.status(400).json({ error: "Profile name is required" });
        if (!isBuiltIn && !isSlashOps(req)) return res.status(403).json({ error: "Only Slash ops can edit custom access profiles" });
        if (!isBuiltIn && ["slash ops", "admin", "manager", "cashier"].includes(name.toLocaleLowerCase())) {
            return res.status(400).json({ error: `${name} is a reserved built-in profile name` });
        }
        const ownProfile = await pool.query(`SELECT 1 FROM app_users WHERE id=$1 AND business_id=$2 AND profile_id=$3 LIMIT 1`, [Number(req.user.id), businessId, id]);
        if (ownProfile.rows.length) return res.status(403).json({ error: "You cannot edit the access profile assigned to your own account" });
        const result = await pool.query(
            `UPDATE access_profiles SET name=$1, description=$2, permissions=$3::jsonb, updated_at=CURRENT_TIMESTAMP WHERE id=$4 AND business_id=$5 RETURNING *`,
            [name, description || null, JSON.stringify(permissions), id, businessId]
        );
        res.json({ success: true, profile: result.rows[0] });
    } catch (e) {
        if (e.code === "23505") return res.status(409).json({ error: "An access profile with this name already exists" });
        res.status(500).json({ error: "Failed to update access profile" });
    }
});

app.delete("/api/access/profiles/:id", async (req, res) => {
    try {
        if (!isSlashOps(req)) return res.status(403).json({ error: "Only Slash ops can manage access profiles" });
        const id = Number(req.params.id);
        const businessId = Number(req.user.business_id);
        const profile = await pool.query(`SELECT name FROM access_profiles WHERE id=$1 AND business_id=$2`, [id, businessId]);
        if (!profile.rows.length) return res.status(404).json({ error: "Access profile not found" });
        if (["admin", "slash ops", "manager", "cashier"].includes(profile.rows[0].name.toLocaleLowerCase())) return res.status(400).json({ error: "Built-in access profiles cannot be deleted" });
        await pool.query(`DELETE FROM access_profiles WHERE id=$1 AND business_id=$2`, [id, businessId]);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: "Failed to delete access profile" });
    }
});

app.get("/api/access/users", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const result = await pool.query(`
            SELECT u.id, u.display_name, u.username, u.profile_id, u.active, u.is_blocked,
                   u.blocked_at, u.block_reason, u.failed_login_attempts, u.created_at,
                   p.name AS profile_name
            FROM app_users u
            LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
            WHERE u.business_id=$1
            ORDER BY u.id
        `, [businessId]);
        res.json(result.rows);
    } catch (e) {
        res.status(500).json({ error: "Failed to load users" });
    }
});

app.patch("/api/access/users/:id/block", async (req, res) => {
    try {
        const id = Number(req.params.id);
        const businessId = Number(req.user.business_id);
        const blocked = req.body?.blocked;
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid user ID" });
        if (typeof blocked !== "boolean") return res.status(400).json({ error: "Choose whether to block or unblock this user" });
        if (id === Number(req.user.id)) return res.status(403).json({ error: "You cannot block or unblock your own account" });

        const current = (await pool.query(`
            SELECT u.id,u.username,u.is_owner,p.name AS profile_name
            FROM app_users u
            LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
            WHERE u.id=$1 AND u.business_id=$2
        `, [id, businessId])).rows[0];
        if (!current) return res.status(404).json({ error: "User not found" });
        if (!canManageAssignedRole(req, current.profile_name)) {
            return res.status(403).json({ error: "Only a user above this account's role can block or unblock it" });
        }
        if (current.is_owner && !isSlashOps(req)) {
            return res.status(403).json({ error: "The business owner account cannot be blocked from Access management" });
        }

        const updated = (await pool.query(`
            UPDATE app_users
            SET is_blocked=$1::boolean,
                failed_login_attempts=CASE WHEN $1::boolean THEN failed_login_attempts ELSE 0 END,
                blocked_at=CASE WHEN $1::boolean THEN COALESCE(blocked_at,CURRENT_TIMESTAMP) ELSE NULL END,
                blocked_by_user_id=CASE WHEN $1::boolean THEN $2::integer ELSE NULL::integer END,
                blocked_by_support_user_id=NULL::integer,
                block_reason=CASE WHEN $1::boolean THEN 'manual'::varchar(32) ELSE NULL::varchar(32) END,
                updated_at=CURRENT_TIMESTAMP
            WHERE id=$3::integer AND business_id=$4::integer
            RETURNING id,username,is_blocked,blocked_at,block_reason,failed_login_attempts
        `, [blocked, Number(req.user.id), id, businessId])).rows[0];
        if (blocked) await pool.query("DELETE FROM app_sessions WHERE user_id=$1 AND business_id=$2", [id, businessId]);
        else await clearLoginFailures(loginIdentityKey("business", businessId, updated.username));
        res.json({ success: true, user: updated });
    } catch (e) {
        console.error("Access user block update failed:", e);
        res.status(500).json({ error: "Failed to update the user's sign-in block" });
    }
});

app.post("/api/access/users", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const displayName = String(req.body.displayName || "").trim();
        const username = String(req.body.username || "").trim().toLowerCase();
        const profileId = req.body.profileId === null || req.body.profileId === undefined || req.body.profileId === "" ? null : Number(req.body.profileId);
        const active = req.body.active !== false;
        const password = String(req.body.password || "");
        if (!displayName || !username) return res.status(400).json({ error: "Display name and username are required" });
        if (!password || password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
        if (profileId === null) return res.status(400).json({ error: "Choose an access profile for the new user" });
        if (profileId !== null) {
            const profile = await pool.query(`SELECT id,name FROM access_profiles WHERE id=$1 AND business_id=$2`, [profileId, businessId]);
            if (!profile.rows.length) return res.status(400).json({ error: "Invalid access profile" });
            if (!canManageAssignedRole(req, profile.rows[0].name)) return res.status(403).json({ error: "You can only create users with a lower access level than yours" });
        }
        if (profileId !== null && accessRoleLevel(req.user.profile_name) !== 0 && (await pool.query(`SELECT LOWER(name) AS name FROM access_profiles WHERE id=$1 AND business_id=$2`, [profileId, businessId])).rows[0]?.name === "slash ops") return res.status(403).json({ error: "Only Slash ops can create a Slash ops account" });
        const result = await pool.query(
            `INSERT INTO app_users (display_name, username, password_hash, profile_id, business_id, active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id,display_name,username,profile_id,business_id,active,created_at,updated_at`,
            [displayName, username, await hashPassword(password), profileId, businessId, active]
        );
        res.status(201).json({ success: true, user: result.rows[0] });
    } catch (e) {
        if (e.code === "23505") return res.status(409).json({ error: "A user with this username already exists in this business" });
        res.status(500).json({ error: "Failed to create user" });
    }
});

app.put("/api/access/users/:id", async (req, res) => {
    try {
        const id = Number(req.params.id);
        const businessId = Number(req.user.business_id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid user ID" });
        if (id === Number(req.user.id)) return res.status(403).json({ error: "You cannot edit your own account from Access management" });
        const current = await pool.query(`SELECT * FROM app_users WHERE id=$1 AND business_id=$2`, [id, businessId]);
        if (!current.rows.length) return res.status(404).json({ error: "User not found" });
        const old = current.rows[0];
        const currentProfile = await pool.query(`SELECT name FROM access_profiles WHERE id=$1 AND business_id=$2`, [old.profile_id, businessId]);
        if (!canManageAssignedRole(req, currentProfile.rows[0]?.name)) return res.status(403).json({ error: "You can only edit users below your access level" });
        const displayName = req.body.displayName === undefined ? old.display_name : String(req.body.displayName).trim();
        const username = req.body.username === undefined ? old.username : String(req.body.username).trim().toLowerCase();
        const profileId = req.body.profileId === undefined ? Number(old.profile_id) : (req.body.profileId === null || req.body.profileId === "" ? null : Number(req.body.profileId));
        const active = req.body.active === undefined ? old.active : Boolean(req.body.active);
        const password = String(req.body.password || "");
        if (!displayName || !username) return res.status(400).json({ error: "Display name and username are required" });
        if (password && password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
        if (profileId === null) return res.status(400).json({ error: "Choose an access profile for this user" });
        if (!Number.isInteger(profileId) || profileId <= 0) return res.status(400).json({ error: "Choose a valid access profile for this user" });
        if (profileId !== null) {
            const profile = await pool.query(`SELECT id,name FROM access_profiles WHERE id=$1 AND business_id=$2`, [profileId, businessId]);
            if (!profile.rows.length) return res.status(400).json({ error: "Invalid access profile" });
            if (!canManageAssignedRole(req, profile.rows[0].name)) return res.status(403).json({ error: "You can only assign a lower access level than yours" });
        }
        const result = await pool.query(
            password
                ? `UPDATE app_users SET display_name=$1::varchar(150), username=$2::varchar(100), password_hash=$3::text, profile_id=$4::integer, active=$5::boolean, permissions_override=NULL, is_owner=CASE WHEN $4::integer IS DISTINCT FROM $8::integer THEN FALSE ELSE is_owner END, updated_at=CURRENT_TIMESTAMP WHERE id=$6::integer AND business_id=$7::integer RETURNING id,display_name,username,profile_id,business_id,active,created_at,updated_at`
                : `UPDATE app_users SET display_name=$1::varchar(150), username=$2::varchar(100), profile_id=$3::integer, active=$4::boolean, permissions_override=NULL, is_owner=CASE WHEN $3::integer IS DISTINCT FROM $7::integer THEN FALSE ELSE is_owner END, updated_at=CURRENT_TIMESTAMP WHERE id=$5::integer AND business_id=$6::integer RETURNING id,display_name,username,profile_id,business_id,active,created_at,updated_at`,
            password ? [displayName,username,await hashPassword(password),profileId,active,id,businessId,old.profile_id] : [displayName,username,profileId,active,id,businessId,old.profile_id]
        );
        if (password || !active || username !== old.username) await pool.query(`DELETE FROM app_sessions WHERE user_id=$1::integer AND business_id=$2::integer`, [id, businessId]);
        if (password || username !== old.username) {
            await clearLoginFailures(loginIdentityKey("business", businessId, old.username));
            if (username !== old.username) await clearLoginFailures(loginIdentityKey("business", businessId, username));
        }
        res.json({ success: true, user: result.rows[0] });
    } catch (e) {
        if (e.code === "23505") return res.status(409).json({ error: "A user with this username already exists in this business" });
        console.error("Access user update failed:", e);
        res.status(500).json({ error: "Failed to update user" });
    }
});

app.delete("/api/access/users/:id", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const id = Number(req.params.id);
        if (id === Number(req.user.id)) return res.status(403).json({ error: "You cannot delete your own account" });
        const user = await pool.query(`SELECT u.id,u.username,u.profile_id,u.is_owner,p.name AS profile_name FROM app_users u LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id WHERE u.id=$1 AND u.business_id=$2`, [id, businessId]);
        if (!user.rows.length) return res.status(404).json({ error: "User not found" });
        if (!canManageAssignedRole(req, user.rows[0].profile_name)) return res.status(403).json({ error: "You can only delete users below your access level" });
        await pool.query(`DELETE FROM app_sessions WHERE user_id=$1 AND business_id=$2`, [id, businessId]);
        await pool.query(`DELETE FROM app_users WHERE id=$1 AND business_id=$2`, [id, businessId]);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: "Failed to delete user" });
    }
});

// =====================================================
// APPLICATION SETTINGS
// =====================================================

async function ensureSettingsTable() {

    await pool.query(`
        CREATE TABLE IF NOT EXISTS app_settings (
            id INTEGER PRIMARY KEY,
            business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE,
            settings JSONB NOT NULL DEFAULT '{}'::jsonb,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE`);

    await pool.query(`
        INSERT INTO app_settings (id, business_id, settings)
        VALUES ($1, $1, '{}'::jsonb)
        ON CONFLICT (id) DO NOTHING
    `, [Number(systemBusinessId||1)]);

    await pool.query("CREATE TABLE IF NOT EXISTS support_business_branding (business_id INTEGER PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE, show_powered_by_cafe_pilot BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    await pool.query("ALTER TABLE support_business_branding ENABLE ROW LEVEL SECURITY");
    await pool.query("ALTER TABLE support_business_branding FORCE ROW LEVEL SECURITY");
    await pool.query("DROP POLICY IF EXISTS support_business_branding_system_only ON support_business_branding");
    await pool.query("CREATE POLICY support_business_branding_system_only ON support_business_branding USING (current_setting('app.system_mode', true)='on') WITH CHECK (current_setting('app.system_mode', true)='on')");

    console.log("✅ Application settings ready");
}

app.get("/api/menu-option-sets", async (req, res) => {
    try {
        const result = await pool.query("SELECT settings->'menuOptionSets' AS sets FROM app_settings WHERE business_id=$1", [Number(req.user.business_id)]);
        res.json({ optionSets: Array.isArray(result.rows[0]?.sets) ? result.rows[0].sets : [] });
    } catch (error) {
        res.status(500).json({ error: "Failed to load menu option sets" });
    }
});

app.put("/api/menu-option-sets", async (req, res) => {
    const input = req.body?.optionSets;
    if (!Array.isArray(input) || input.length > 200) return res.status(400).json({ error: "Option sets must be a list of up to 200 sets." });
    const ids = new Set();
    const names = new Set();
    const optionSets = [];
    for (const source of input) {
        const id = String(source?.id || "").trim().slice(0, 80);
        const name = String(source?.name || "").trim().slice(0, 100);
        const options = (Array.isArray(source?.options) ? source.options : []).slice(0, 50).map(option => ({
            id: String(option?.id || "").trim().slice(0, 80),
            menuItemId: Number.isSafeInteger(Number(option?.menuItemId)) && Number(option?.menuItemId) > 0 ? Number(option.menuItemId) : null,
            name: String(option?.name || "").trim().slice(0, 100),
            price: Number(option?.price)
        }));
        const minSelections = Number(source?.minSelections ?? 0);
        const maxSelections = Number(source?.maxSelections ?? 1);
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || !name || !options.length || options.some(option => !option.id || !option.name || !Number.isFinite(option.price) || option.price < 0)) {
            return res.status(400).json({ error: "Each option set needs a name and at least one option with a valid non-negative price." });
        }
        if (ids.has(id) || names.has(name.toLocaleLowerCase())) return res.status(400).json({ error: "Option set IDs and names must be unique." });
        if (!Number.isInteger(minSelections) || !Number.isInteger(maxSelections) || minSelections < 0 || maxSelections < 1 || minSelections > maxSelections || maxSelections > options.length) {
            return res.status(400).json({ error: `Selection limits for “${name}” are invalid.` });
        }
        ids.add(id);
        names.add(name.toLocaleLowerCase());
        optionSets.push({ id, name, minSelections, maxSelections, options });
    }
    try {
        const businessId = Number(req.user.business_id);
        const menuItemIds = [...new Set(optionSets.flatMap(set => set.options.map(option => option.menuItemId).filter(Boolean)))];
        const menuItemRows = menuItemIds.length
            ? await pool.query("SELECT id,name FROM menu WHERE business_id=$1 AND id=ANY($2::int[]) AND available=TRUE", [businessId, menuItemIds])
            : { rows: [] };
        const menuItemsById = new Map(menuItemRows.rows.map(item => [Number(item.id), item]));
        for (const set of optionSets) {
            const usedMenuItems = new Set();
            for (const option of set.options) {
                if (!option.menuItemId) continue; // Keep existing unlinked sets readable until edited in the menu-item picker.
                const menuItem = menuItemsById.get(option.menuItemId);
                if (!menuItem) return res.status(400).json({ error: "Option set choices must reference available menu items for this business." });
                if (usedMenuItems.has(option.menuItemId)) return res.status(400).json({ error: "A menu item can appear only once in an option set." });
                usedMenuItems.add(option.menuItemId);
                option.name = String(menuItem.name || "").slice(0, 100);
            }
        }
        const result = await pool.query(`
            INSERT INTO app_settings(id,business_id,settings,updated_at)
            VALUES($1,$1,$2::jsonb,CURRENT_TIMESTAMP)
            ON CONFLICT (business_id) DO UPDATE SET settings=app_settings.settings || EXCLUDED.settings,updated_at=CURRENT_TIMESTAMP
            RETURNING settings->'menuOptionSets' AS sets
        `, [businessId, JSON.stringify({ menuOptionSets: optionSets })]);
        res.json({ success: true, optionSets: result.rows[0]?.sets || [] });
    } catch (error) {
        res.status(500).json({ error: "Failed to save menu option sets" });
    }
});

app.get("/api/marketing/deals", async (req,res)=>{
    try {
        const result=await pool.query("SELECT settings->'marketingDeals' AS deals FROM app_settings WHERE business_id=$1",[Number(req.user.business_id)]);
        res.json({deals:Array.isArray(result.rows[0]?.deals)?result.rows[0].deals:[]});
    } catch(e) {
        console.error("Marketing deals load error:",e);
        res.status(500).json({error:"Failed to load marketing deals"});
    }
});
app.put("/api/marketing/deals", async (req,res)=>{
    try {
        if(!Array.isArray(req.body?.deals)) return res.status(400).json({error:"Deals must be a list"});
        const businessId=Number(req.user.business_id);
        const settings={marketingDeals:req.body.deals};
        const result=await pool.query(`
            INSERT INTO app_settings (id,business_id,settings,updated_at)
            VALUES ($1,$1,$2::jsonb,CURRENT_TIMESTAMP)
            ON CONFLICT (business_id) DO UPDATE
            SET settings=app_settings.settings || EXCLUDED.settings, updated_at=CURRENT_TIMESTAMP
            RETURNING settings->'marketingDeals' AS deals
        `,[businessId,JSON.stringify(settings)]);
        res.json({success:true,deals:result.rows[0].deals||[]});
    } catch(e) {
        console.error("Marketing deals save error:",e);
        res.status(500).json({error:"Failed to save marketing deals"});
    }
});
app.get("/api/marketing/push-settings", async (req, res) => {
    try {
        const businessId = Number(req.user.business_id);
        const [subscriptionResult, menuResult] = await Promise.all([
            pool.query("SELECT COUNT(*)::INTEGER AS count FROM public_menu_push_subscriptions WHERE business_id=$1", [businessId]),
            pool.query("SELECT token, enabled FROM public_menu_settings WHERE business_id=$1 LIMIT 1", [businessId])
        ]);
        const menu = menuResult.rows[0] || {};
        res.json({
            subscriberCount: Number(subscriptionResult.rows[0]?.count || 0),
            configured: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT),
            menuEnabled: Boolean(menu.enabled),
            menuUrl: menu.token ? `/restaurant/${menu.token}` : null
        });
    } catch (error) {
        console.error("Marketing push settings error:", error);
        res.status(500).json({ error: "Could not load push notification settings" });
    }
});

app.get("/api/marketing/push-campaigns", async (req, res) => {
    try {
        const result = await pool.query(`SELECT id, title, message, target_url, status, subscriber_count, sent_count, failed_count, created_at, sent_at
            FROM marketing_push_campaigns WHERE business_id=$1 ORDER BY created_at DESC LIMIT 50`, [Number(req.user.business_id)]);
        res.json({ campaigns: result.rows });
    } catch (error) {
        console.error("Marketing push campaigns load error:", error);
        res.status(500).json({ error: "Could not load notification campaigns" });
    }
});

app.delete("/api/marketing/push-campaigns/:id", async (req, res) => {
    try {
        const id = Number(req.params.id), businessId = Number(req.user.business_id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid message ID" });
        const result = await pool.query("DELETE FROM marketing_push_campaigns WHERE id=$1 AND business_id=$2 RETURNING id", [id, businessId]);
        if (!result.rows.length) return res.status(404).json({ error: "Notification message not found" });
        res.json({ success: true });
    } catch (error) { console.error("Marketing notification delete error:", error); res.status(500).json({ error: "Could not delete notification message" }); }
});

app.post("/api/marketing/push-campaigns", async (req, res) => {
    const title = String(req.body?.title || "").trim().slice(0, 120);
    const message = String(req.body?.message || "").trim().slice(0, 500);
    if (!title || !message) return res.status(400).json({ error: "Add a title and message" });
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_SUBJECT) {
        return res.status(503).json({ error: "Push notifications need VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT in the server environment" });
    }
    let webPush;
    try { webPush = require("web-push"); }
    catch (_) { return res.status(503).json({ error: "The web-push package is not installed on this server" }); }
    try {
        const businessId = Number(req.user.business_id);
        const menuResult = await pool.query("SELECT token, enabled FROM public_menu_settings WHERE business_id=$1 LIMIT 1", [businessId]);
        const menu = menuResult.rows[0];
        if (!menu?.enabled || !menu.token) return res.status(400).json({ error: "Publish the Table QR Menu before sending a promotion" });
        const targetUrl = `/restaurant/${menu.token}`;
        const subscriptionResult = await pool.query("SELECT id, endpoint, subscription FROM public_menu_push_subscriptions WHERE business_id=$1 ORDER BY id", [businessId]);
        const subscriptions = subscriptionResult.rows;
        const campaignResult = await pool.query(`INSERT INTO marketing_push_campaigns(business_id, title, message, target_url, subscriber_count, created_by)
            VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [businessId, title, message, targetUrl, subscriptions.length, Number(req.user.id) || null]);
        const campaignId = Number(campaignResult.rows[0].id);
        webPush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
        let sentCount = 0, failedCount = 0;
        const expiredIds = [];
        const payload = JSON.stringify({ title, body: message, url: targetUrl, tag: `campaign-${campaignId}` });
        for (let offset = 0; offset < subscriptions.length; offset += 50) {
            const batch = subscriptions.slice(offset, offset + 50);
            const results = await Promise.allSettled(batch.map(row => webPush.sendNotification(row.subscription, payload, { TTL: 60 * 60 * 24 })));
            results.forEach((result, index) => {
                if (result.status === "fulfilled") sentCount++;
                else {
                    failedCount++;
                    const statusCode = Number(result.reason?.statusCode || 0);
                    if (statusCode === 404 || statusCode === 410) expiredIds.push(Number(batch[index].id));
                }
            });
        }
        if (expiredIds.length) await pool.query("DELETE FROM public_menu_push_subscriptions WHERE business_id=$1 AND id=ANY($2::int[])", [businessId, expiredIds]);
        const status = failedCount === 0 ? "sent" : sentCount === 0 ? "failed" : "partial";
        const saved = await pool.query(`UPDATE marketing_push_campaigns SET status=$3, sent_count=$4, failed_count=$5, sent_at=CURRENT_TIMESTAMP
            WHERE business_id=$1 AND id=$2 RETURNING id, title, message, target_url, status, subscriber_count, sent_count, failed_count, created_at, sent_at`,
            [businessId, campaignId, status, sentCount, failedCount]);
        res.status(201).json({ success: true, campaign: saved.rows[0], message: `Sent to ${sentCount} of ${subscriptions.length} subscribed device(s).` });
    } catch (error) {
        console.error("Marketing push send error:", error);
        res.status(500).json({ error: "Could not send this promotion" });
    }
});
app.put("/api/business/profile/logo", async (req, res) => {
    const businessId = Number(req.user?.business_id || 0);
    const rawLogo = req.body?.logoUrl;
    if (!Number.isInteger(businessId) || businessId <= 0) return res.status(401).json({ error: "Business session is required." });
    if (rawLogo !== null && rawLogo !== undefined && typeof rawLogo !== "string") return res.status(400).json({ error: "Choose a PNG, JPEG or WebP logo image." });
    const logoUrl = String(rawLogo || "").trim();
    try {
        const current = await runSystemContext(() => pool.query("SELECT logo_url FROM businesses WHERE id=$1 LIMIT 1", [businessId]));
        if (!current.rows.length) return res.status(404).json({ error: "Business profile not found." });
        const previousUrl = current.rows[0].logo_url || null;
        // Older clients may submit their unchanged legacy logo while saving settings.
        // They may also clear it, but all new image bytes must use the Storage endpoint.
        if (logoUrl && logoUrl === previousUrl) return res.json({ success: true, logoUrl: previousUrl });
        if (logoUrl) return res.status(400).json({ error: "Upload the logo through secure image storage." });
        const result = await runSystemContext(() => pool.query(
            "UPDATE businesses SET logo_url=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND logo_url IS NOT DISTINCT FROM $2 RETURNING id,logo_url",
            [businessId, previousUrl]
        ));
        if (!result.rows.length) return res.status(409).json({ error: "The logo changed while removing it. Please retry." });
        if (previousUrl) await deleteManagedImageIfUnreferenced(previousUrl, businessId);
        res.json({ success: true, logoUrl: "" });
    } catch (error) {
        console.error("Business logo update error:", error);
        res.status(500).json({ error: "Could not update the business logo." });
    }
});app.get(
    "/api/settings",
    async (req, res) => {
        try {
            const businessId = Number(req.user.business_id);
            const [result, brandingResult] = await Promise.all([pool.query(
                "SELECT settings - 'publicMenuHeroImages' AS settings FROM app_settings WHERE business_id = $1",
                [businessId]
            ), runSystemContext(() => pool.query(
                "SELECT show_powered_by_cafe_pilot FROM support_business_branding WHERE business_id=$1",
                [businessId]
            ))]);
            const settings = { ...(result.rows[0]?.settings || {}) };
            // Hero photos are fetched by the Table QR module, not with routine POS settings.
            delete settings.publicMenuHeroImages;
            // Table metadata is maintained only by the table endpoints.
            delete settings.restaurantTableMetadata;
            settings.posSalesChannels = salesChannelsForSettings(settings);
            settings.showPoweredByCafePilot = brandingResult.rows[0]?.show_powered_by_cafe_pilot !== false;
            res.json(settings);
        } catch (e) {
            console.error("❌ Settings load error:", e);
            res.status(500).json({ error: "Failed to load settings" });
        }
    }
);

app.put(
    "/api/settings",
    async (req, res) => {
        try {
            const settings = req.body && typeof req.body === "object"
                ? { ...req.body }
                : {};
            delete settings.showPoweredByCafePilot;
            delete settings.marketingDeals;
            delete settings.menuOptionSets;
            delete settings.restaurantTableMetadata;
            // Hero photos are written through /api/menu/public-settings. Ignore
            // stale browser copies so regular settings saves stay small.
            delete settings.publicMenuHeroImages;
            const businessId = Number(req.user.business_id);
            const priorSettingsRow = await pool.query("SELECT settings FROM app_settings WHERE business_id=$1", [businessId]);
            const priorSettings = priorSettingsRow.rows[0]?.settings || {};
            const numberSeries = [
                { key: "pos_order", prefix: "orderPrefix", start: "orderSequenceStart", padding: "orderNumberPadding", defaults: ["ORD-", 1, 4] },
                { key: "slash_order", prefix: "qrOrderPrefix", start: "qrOrderSequenceStart", padding: "qrOrderNumberPadding", defaults: ["QR-", 1, 4] },
                { key: "invoice", prefix: "invoicePrefix", start: "invoiceSequenceStart", padding: "invoiceNumberPadding", defaults: ["INV-", 1, 6] }
            ];
            for (const series of numberSeries) {
                const supplied = [series.prefix, series.start, series.padding].some(key => Object.prototype.hasOwnProperty.call(settings, key));
                if (!supplied) continue;
                const [defaultPrefix, defaultStart, defaultPadding] = series.defaults;
                const oldPrefix = String(priorSettings[series.prefix] ?? defaultPrefix).trim();
                const oldStart = Math.max(1, Math.floor(Number(priorSettings[series.start]) || defaultStart));
                const oldPadding = Math.max(1, Math.min(12, Math.floor(Number(priorSettings[series.padding]) || defaultPadding)));
                const prefix = String(settings[series.prefix] ?? oldPrefix).trim();
                const start = Number(settings[series.start] ?? oldStart);
                const padding = Number(settings[series.padding] ?? oldPadding);
                if (prefix.length > 24 || /[\r\n]/.test(prefix)) return res.status(400).json({ error: "Number-series prefixes must be 24 characters or fewer and stay on one line." });
                if (!Number.isSafeInteger(start) || start < 1 || start > 9007199254740991) return res.status(400).json({ error: "Starting numbers must be positive whole numbers." });
                if (!Number.isInteger(padding) || padding < 1 || padding > 12) return res.status(400).json({ error: "Number width must be between 1 and 12 digits." });
                settings[series.prefix] = prefix;
                settings[series.start] = start;
                settings[series.padding] = padding;
                const resetSeries = prefix !== oldPrefix || start !== oldStart;
                if (!resetSeries) continue;
                const existingIds = series.key === "invoice"
                    ? await pool.query(`SELECT 1 FROM invoices WHERE business_id=$1 AND LEFT(invoice_number,CHAR_LENGTH($2))=$2 AND CASE WHEN SUBSTRING(invoice_number FROM CHAR_LENGTH($2)+1) ~ '^[0-9]+$' THEN SUBSTRING(invoice_number FROM CHAR_LENGTH($2)+1)::numeric END >= $3 LIMIT 1`, [businessId, prefix, start])
                    : await pool.query(`SELECT 1 FROM orders WHERE business_id=$1 AND LEFT(order_number,CHAR_LENGTH($2))=$2 AND CASE WHEN SUBSTRING(order_number FROM CHAR_LENGTH($2)+1) ~ '^[0-9]+$' THEN SUBSTRING(order_number FROM CHAR_LENGTH($2)+1)::numeric END >= $3 LIMIT 1`, [businessId, prefix, start]);
                if (existingIds.rows.length) return res.status(409).json({ error: "That prefix and starting number overlap existing IDs. Choose a new prefix or a higher unused starting number." });
                if (series.key === "invoice") {
                    await pool.query(`INSERT INTO invoice_number_counters(business_id,next_number) VALUES($1,$2) ON CONFLICT(business_id) DO UPDATE SET next_number=EXCLUDED.next_number,updated_at=CURRENT_TIMESTAMP`, [businessId, start]);
                } else {
                    await pool.query(`INSERT INTO business_sequence_counters(business_id,series_key,next_number) VALUES($1,$2,$3) ON CONFLICT(business_id,series_key) DO UPDATE SET next_number=EXCLUDED.next_number,updated_at=CURRENT_TIMESTAMP`, [businessId, series.key, start]);
                }
            }

            if (Object.prototype.hasOwnProperty.call(settings, "tableAreas")) {
                if (!Array.isArray(settings.tableAreas) || settings.tableAreas.length > 50) {
                    return res.status(400).json({ error: "Table areas must be a list of up to 50 areas." });
                }
                const seenIds = new Set();
                const seenNames = new Set();
                const tableAreas = settings.tableAreas.map(area => ({
                    id: String(area?.id || "").trim().slice(0, 80),
                    name: String(area?.name || "").trim().slice(0, 80)
                }));
                for (const area of tableAreas) {
                    const normalizedName = area.name.toLocaleLowerCase();
                    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(area.id) || !area.name || seenIds.has(area.id) || seenNames.has(normalizedName)) {
                        return res.status(400).json({ error: "Table area names and IDs must be non-empty and unique." });
                    }
                    seenIds.add(area.id);
                    seenNames.add(normalizedName);
                }
                const existingSettings = await pool.query("SELECT settings->'restaurantTableMetadata' AS metadata FROM app_settings WHERE business_id=$1", [businessId]);
                const metadata = existingSettings.rows[0]?.metadata && typeof existingSettings.rows[0].metadata === "object" ? existingSettings.rows[0].metadata : {};
                const nextIds = new Set(tableAreas.map(area => area.id));
                const stillAssigned = Object.values(metadata).some(entry => entry?.areaId && !nextIds.has(String(entry.areaId)));
                if (stillAssigned) return res.status(400).json({ error: "Move tables out of an area before removing it." });
                settings.tableAreas = tableAreas;
            }

            if (Object.prototype.hasOwnProperty.call(settings, "menuAccounts")) {
                if (!Array.isArray(settings.menuAccounts) || settings.menuAccounts.length > 100) {
                    return res.status(400).json({ error: "Menu accounts must be a list of up to 100 accounts." });
                }
                const seenIds = new Set();
                const seenNames = new Set();
                const menuAccounts = settings.menuAccounts.map(account => ({
                    id: String(account?.id || "").trim().slice(0, 80),
                    name: String(account?.name || "").trim().slice(0, 80),
                    categoryIds: [...new Set((Array.isArray(account?.categoryIds) ? account.categoryIds : []).map(id => String(id || "").trim()).filter(id => /^\d+$/.test(id)))].slice(0, 500)
                }));
                for (const account of menuAccounts) {
                    const normalizedName = account.name.toLocaleLowerCase();
                    if (!/^menu_account_[a-zA-Z0-9_-]{1,64}$/.test(account.id) || !account.name || seenIds.has(account.id) || seenNames.has(normalizedName)) {
                        return res.status(400).json({ error: "Menu account names and IDs must be non-empty and unique." });
                    }
                    seenIds.add(account.id);
                    seenNames.add(normalizedName);
                }
                const assignedCategoryIds = new Set();
                for (const account of menuAccounts) {
                    for (const categoryId of account.categoryIds) {
                        if (assignedCategoryIds.has(categoryId)) {
                            return res.status(409).json({ error: "Each menu category can only be assigned to one menu account." });
                        }
                        assignedCategoryIds.add(categoryId);
                    }
                }
                const categoryIds = [...new Set(menuAccounts.flatMap(account => account.categoryIds).map(Number))];
                if (categoryIds.length) {
                    const categories = await pool.query("SELECT id FROM menu_categories WHERE business_id=$1 AND id=ANY($2::int[])", [businessId, categoryIds]);
                    const validCategoryIds = new Set(categories.rows.map(category => Number(category.id)));
                    menuAccounts.forEach(account => { account.categoryIds = account.categoryIds.filter(id => validCategoryIds.has(Number(id))); });
                }
                settings.menuAccounts = menuAccounts;
            }

            const result = await pool.query(
                `
                INSERT INTO app_settings (id, business_id, settings, updated_at)
                VALUES ($1, $1, $2::jsonb, CURRENT_TIMESTAMP)
                ON CONFLICT (business_id) DO UPDATE
                SET settings = COALESCE(app_settings.settings, '{}'::jsonb) || (EXCLUDED.settings - 'marketingDeals' - 'menuOptionSets'),
                    updated_at = CURRENT_TIMESTAMP
                RETURNING settings - 'publicMenuHeroImages' AS settings, updated_at
                `,
                [businessId, JSON.stringify(settings)]
            );

            const brandingResult = await runSystemContext(() => pool.query(
                "SELECT show_powered_by_cafe_pilot FROM support_business_branding WHERE business_id=$1",
                [businessId]
            ));
            const savedSettings = { ...(result.rows[0].settings || {}) };
            delete savedSettings.publicMenuHeroImages;
            savedSettings.showPoweredByCafePilot = brandingResult.rows[0]?.show_powered_by_cafe_pilot !== false;
            res.json({
                success: true,
                settings: savedSettings,
                updated_at: result.rows[0].updated_at
            });
        } catch (e) {
            console.error("❌ Settings save error:", e);
            res.status(500).json({ error: "Failed to save settings" });
        }
    }
);

app.put("/api/settings/sales-channels", async (req, res) => {
    const businessId = Number(req.user?.business_id);
    const input = req.body?.channels;
    if (!Number.isInteger(businessId) || businessId <= 0 || !Array.isArray(input) || input.length < 4 || input.length > 44) {
        return res.status(400).json({ error: "Provide the four built-in channels and up to 40 additional sale channels." });
    }
    for (const builtIn of DEFAULT_SALES_CHANNELS) {
        const submitted = input.find(channel => String(channel?.key || "").trim().toLowerCase() === builtIn.key);
        const submittedLabel = String(submitted?.label || "").trim();
        const legacyDineLabel = builtIn.key === "dine_in" && submittedLabel === "Dine";
        if (!submitted || (!legacyDineLabel && submittedLabel !== builtIn.label) || submitted.orderType !== builtIn.orderType || (submitted.qrMenu === true) !== builtIn.qrMenu) {
            return res.status(400).json({ error: `${builtIn.label} is a built-in sale channel and cannot be edited or removed.` });
        }
    }
    const channels = normalizeSalesChannels(input);
    const labels = channels.map(channel => channel.label.toLocaleLowerCase());
    if (channels.length !== input.length || new Set(labels).size !== labels.length ||
        !channels.some(channel => channel.orderType === "Dine-in") ||
        !channels.some(channel => channel.orderType === "Takeaway") ||
        !channels.some(channel => channel.qrMenu)) {
        return res.status(400).json({ error: "Channel keys and names must be unique. Keep at least one Dine-in channel, one Takeaway channel, and one QR Menu channel." });
    }
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await applyTenantDbContext(client);
        const savedResult = await client.query("SELECT settings FROM app_settings WHERE business_id=$1 FOR UPDATE", [businessId]);
        const settings = savedResult.rows[0]?.settings || {};
        const previous = salesChannelsForSettings(settings);
        const nextKeys = new Set(channels.map(channel => channel.key));
        const removedKeys = previous.map(channel => channel.key).filter(key => !nextKeys.has(key));

        const deals = Array.isArray(settings.marketingDeals) ? settings.marketingDeals.map(deal => {
            if (!Array.isArray(deal?.channels) || !deal.channels.length) return deal;
            const retained = deal.channels.map(value => String(value).toLowerCase()).filter(key => nextKeys.has(key));
            return { ...deal, channels: retained, active: retained.length ? deal.active !== false : false };
        }) : settings.marketingDeals;
        const preferences = {};
        for (const [name, orderType] of [["newOrder", "Takeaway"], ["tableView", "Dine-in"]]) {
            const available = channels.filter(channel => name === "newOrder" || channel.orderType === orderType).map(channel => channel.key);
            const fallbackChannels = name === "newOrder" ? channels.filter(channel => channel.orderType === orderType).map(channel => channel.key) : available;
            const current = settings.posChannelPreferences?.[name] || {};
            const selected = Array.isArray(current.channels) ? current.channels.filter(key => available.includes(key)) : [];
            const selectedChannels = selected.length ? [...new Set(selected)] : fallbackChannels;
            preferences[name] = {
                channels: selectedChannels,
                defaultChannel: selectedChannels.includes(current.defaultChannel) ? current.defaultChannel : selectedChannels[0]
            };
        }
        const nextSettings = { ...settings, posSalesChannels: channels, posChannelPreferences: preferences };
        if (Array.isArray(deals)) nextSettings.marketingDeals = deals;
        await client.query(`
            INSERT INTO app_settings(id,business_id,settings,updated_at) VALUES($1,$1,$2::jsonb,CURRENT_TIMESTAMP)
            ON CONFLICT(business_id) DO UPDATE SET settings=EXCLUDED.settings,updated_at=CURRENT_TIMESTAMP
        `, [businessId, JSON.stringify(nextSettings)]);

        if (removedKeys.length) {
            const menuRows = await client.query("SELECT id,sales_channels,channel_prices FROM menu WHERE business_id=$1", [businessId]);
            for (const item of menuRows.rows) {
                const available = Array.isArray(item.sales_channels) ? item.sales_channels.map(String).filter(key => nextKeys.has(key)) : channels.map(channel => channel.key);
                const prices = item.channel_prices && typeof item.channel_prices === "object" ? { ...item.channel_prices } : {};
                removedKeys.forEach(key => delete prices[key]);
                await client.query("UPDATE menu SET sales_channels=$1::jsonb,channel_prices=$2::jsonb WHERE id=$3 AND business_id=$4", [JSON.stringify(available), JSON.stringify(prices), item.id, businessId]);
            }
            const variants = await client.query("SELECT id,channel_prices FROM menu_variants WHERE business_id=$1", [businessId]);
            for (const variant of variants.rows) {
                const prices = variant.channel_prices && typeof variant.channel_prices === "object" ? { ...variant.channel_prices } : {};
                removedKeys.forEach(key => delete prices[key]);
                await client.query("UPDATE menu_variants SET channel_prices=$1::jsonb WHERE id=$2 AND business_id=$3", [JSON.stringify(prices), variant.id, businessId]);
            }
            await client.query("UPDATE billing_adjustments SET active=FALSE,updated_at=CURRENT_TIMESTAMP WHERE business_id=$1 AND replace(replace(lower(applies_to),'-','_'),' ','_')=ANY($2::text[])", [businessId, removedKeys]);
        }
        const qrFallback = channels.find(channel => channel.qrMenu)?.key;
        await client.query("UPDATE public_menu_settings SET price_channel=$1,updated_at=CURRENT_TIMESTAMP WHERE business_id=$2 AND NOT (price_channel=ANY($3::text[]))", [qrFallback, businessId, channels.filter(channel => channel.qrMenu).map(channel => channel.key)]);
        await client.query("COMMIT");
        const responseSettings = { ...nextSettings };
        delete responseSettings.publicMenuHeroImages;
        res.json({ success: true, channels, settings: responseSettings, marketingDeals: Array.isArray(nextSettings.marketingDeals) ? nextSettings.marketingDeals : [] });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("Save sales channels error:", error);
        res.status(error.status || 500).json({ error: error.message || "Could not save sale channels." });
    } finally {
        client.release();
    }
});

function isPrivatePrinterIPv4(value) {
    const ip=String(value||'').trim();
    if(net.isIP(ip)!==4)return false;
    const [a,b]=ip.split('.').map(Number);
    return a===10||(a===192&&b===168)||(a===172&&b>=16&&b<=31)||a===127;
}

function normalizePrinterPayload(body={}, current={}) {
    const value=(key,fallback='')=>body[key]===undefined?current[key]??fallback:body[key];
    const name=String(value('name','')).trim().slice(0,120);
    const connectionType=String(value('connectionType',current.connection_type||'local'));
    const host=String(value('host',current.host||'')).trim();
    const port=Number(value('port',current.port||9100));
    const paperWidth=String(value('paperWidth',current.paper_width||'80'));
    const bluetoothName=String(value('bluetoothName',current.bluetooth_name||'')).trim().slice(0,120);
    const serviceUuid=String(value('serviceUuid',current.service_uuid||'000018f0-0000-1000-8000-00805f9b34fb')).trim().slice(0,120);
    const characteristicUuid=String(value('characteristicUuid',current.characteristic_uuid||'00002af1-0000-1000-8000-00805f9b34fb')).trim().slice(0,120);
    const isDefault=body.isDefault===undefined?Boolean(current.is_default):body.isDefault===true;
    if(!name)throw Object.assign(new Error('Printer name is required'),{status:400});
    if(!['local','bluetooth','network'].includes(connectionType))throw Object.assign(new Error('Select a supported printer connection type'),{status:400});
    if(!['58','80'].includes(paperWidth))throw Object.assign(new Error('Paper width must be 58mm or 80mm'),{status:400});
    if(connectionType==='network'){
        if(!isPrivatePrinterIPv4(host))throw Object.assign(new Error('Enter a private LAN IPv4 address for the network printer'),{status:400});
        if(!Number.isInteger(port)||port<1||port>65535)throw Object.assign(new Error('Printer port must be between 1 and 65535'),{status:400});
    }
    if(connectionType==='bluetooth'&&(!serviceUuid||!characteristicUuid))throw Object.assign(new Error('Bluetooth service and write characteristic UUIDs are required'),{status:400});
    return {name,connectionType,host:connectionType==='network'?host:null,port:connectionType==='network'?port:9100,bluetoothName:connectionType==='bluetooth'?(bluetoothName||name):null,serviceUuid,characteristicUuid,paperWidth,isDefault};
}

function receiptTextForPrinter(receipt={}, settings={}, paperWidth='80') {
    const fontSize=Math.min(24,Math.max(8,Math.round(Number(settings.billPrintFontSize)||10)));
    const scale=fontSize<=12?1:fontSize<=17?2:3;
    const width=paperWidth==='58'?32:48;
    const clean=value=>String(value??'').replace(/[\u0000-\u001f\u007f]/g,' ').trim();
    const currency=clean(settings.currency||'₹');
    const line='-'.repeat(width);
    const moneyValue=value=>currency+Number(value||0).toFixed(2);
    const wrap=(value,limit=width)=>{const words=clean(value).split(/\s+/);const result=[];let current='';for(let word of words){while(word.length>limit){if(current)result.push(current);result.push(word.slice(0,limit));word=word.slice(limit);current='';}if(!word)continue;const next=current?current+' '+word:word;if(next.length>limit){if(current)result.push(current);current=word;}else current=next;}if(current)result.push(current);return result;};
    const pair=(label,value)=>{const right=String(value??'');const left=String(label||'');if(left.length+right.length+1<=width)return[left.padEnd(width-right.length)+right];return[...wrap(left),...wrap(right).map((part,index)=>index===0?part.padStart(width):part)];};
    const center=value=>wrap(value).map(part=>part.padStart(Math.floor((width+part.length)/2)));
    const items=Array.isArray(receipt.items)?receipt.items:[];
    const header=[clean(settings.restaurantName||'SLASH POS')];
    if(settings.businessLegalName)header.push(clean(settings.businessLegalName));
    header.push(...wrap(settings.address||''));
    if(settings.phone)header.push('Phone: '+clean(settings.phone));
    if(settings.gstin)header.push('GST#: '+clean(settings.gstin));
    if(settings.fssai)header.push('FSSAI#: '+clean(settings.fssai));
    const customHeader=clean(settings.header||'');
    if(customHeader&&customHeader!=='Cafe Management System')header.push(...wrap(customHeader));
    header.push(receipt.isOpenOrder?'Order':'Invoice');
    const body=[];
    if(receipt.tokenNumber)body.push(...wrap('Token No: '+clean(receipt.tokenNumber)));
    body.push(...wrap(receipt.customerName||'Guest'));
    const customerCode=receipt.customerCode||(receipt.customerId?'#'+receipt.customerId:'');
    if(customerCode)body.push(...wrap(customerCode));
    body.push(line);
    const totalQty=items.reduce((sum,item)=>sum+Math.max(0,Number(item.quantity||0)),0);
    const invoiceLabel=receipt.isOpenOrder?(receipt.orderNumber||'-'):(receipt.invoiceNumber||receipt.orderNumber||'-');
    body.push(...pair((receipt.isOpenOrder?'Order ':'Invoice ')+clean(invoiceLabel),`${items.length} ${items.length===1?'item':'items'} (${totalQty} Qty)`));
    body.push(...pair(clean(receipt.date||new Date().toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})),clean(receipt.cashierName||'')));
    const orderContext=[receipt.orderType,receipt.tableNumber?'Table '+receipt.tableNumber:'',Number(receipt.pax)>0?Number(receipt.pax)+' PAX':''].filter(Boolean).join(' · ');
    if(orderContext)body.push(...wrap(orderContext));
    body.push(line);
    for(const [index,item] of items.entries()){
        const name=clean(settings.uppercaseItems?String(item.name||'-').toUpperCase():(item.name||'-'));
        body.push(...wrap((index+1)+'. '+name));
        const qty=Number(item.quantity||0),price=Number(item.price||0),unit=clean(item.unit||'ea');
        const lineTotal=Number(item.lineTotal)>0||price===0?Number(item.lineTotal||0):qty*price;
        body.push(...pair('  '+qty+' @ '+moneyValue(price)+'/'+unit,moneyValue(lineTotal)));
        const options=Array.isArray(item.options)?item.options.flatMap(set=>Array.isArray(set.options)?set.options.map(option=>clean(option.name)):[]).filter(Boolean).join(', '):'';
        if(options)body.push(...wrap('  '+options));
    }
    body.push(line,...pair('Sub Total',moneyValue(receipt.subtotal||0)));
    if(Number(receipt.discount||0)>0)body.push(...pair(receipt.discountName?'Discount · '+clean(receipt.discountName):'Discount','-'+moneyValue(receipt.discount)));
    if(Number(receipt.serviceCharge||0)>0)body.push(...pair(receipt.chargeName?'Charges · '+clean(receipt.chargeName):'Charges',moneyValue(receipt.serviceCharge)));
    const taxBreakdown=Array.isArray(receipt.taxBreakdown)?receipt.taxBreakdown:[];
    if(taxBreakdown.length)taxBreakdown.forEach(tax=>body.push(...pair(`${clean(tax.component||'Tax')} ${Number(tax.rate||0)}% on ${moneyValue(tax.taxableBase||0)}`,moneyValue(tax.taxAmount||0))));
    else if(Number(receipt.gst||0)>0)body.push(...pair('GST',moneyValue(receipt.gst)));
    const roundedTotal=Number(receipt.total||0),rounding=Number(receipt.roundingAdjustment||0);
    body.push(...pair('Bill Total',moneyValue(roundedTotal-rounding)),...pair('Bill Total (rounded)',moneyValue(roundedTotal)));
    const allocations=Array.isArray(receipt.paymentAllocations)?receipt.paymentAllocations:[];
    const allocationTotal=allocations.reduce((sum,payment)=>sum+Number(payment.amount||0),0);
    const collected=allocations.length?allocationTotal:Number(receipt.amountCollected??allocationTotal);
    const due=/non.?chargeable/i.test(String(receipt.paymentMethod||''))?0:Math.max(0,Math.round((Number(receipt.total||0)-collected)*100)/100);
    if(!receipt.isOpenOrder){body.push('Payment Summary');if(allocations.length)allocations.forEach(payment=>body.push(...pair(clean(payment.method||'Payment'),moneyValue(payment.amount))));else body.push(...pair(clean(receipt.paymentMethod||'Payment'),moneyValue(collected)));body.push(...pair('Balance',moneyValue(due)));}
    body.push(line);
    const footer=[...String(settings.footer||'Visit Again!\nThank you.').replace('Thank You!\nVisit Again 😊','Visit Again!\nThank you.').split(/\r?\n/).map(clean).filter(Boolean)];
    const encode=rows=>Buffer.from(rows.filter(Boolean).join('\n')+'\n','utf8');
    const fontScale=(scale-1)<<4;
    return Buffer.concat([
        Buffer.from([0x1b,0x40,0x1b,0x61,0x01,0x1d,0x21,fontScale,0x1b,0x45,0x01]),encode(header),
        Buffer.from([0x1b,0x61,0x00]),encode(body),
        Buffer.from([0x1b,0x45,0x00,0x1d,0x21,0x00,0x1b,0x61,0x01]),encode(footer),
        Buffer.from([0x0a,0x0a,0x0a,0x1d,0x56,0x00])
    ]);
}

function sendRawPrinterBytes(host,port,bytes) {
    return new Promise((resolve,reject)=>{
        const socket=net.createConnection({host,port});
        const timer=setTimeout(()=>{socket.destroy();reject(new Error('Printer connection timed out'))},5000);
        socket.once('connect',()=>socket.end(bytes));
        socket.once('error',error=>{clearTimeout(timer);reject(new Error(error.code==='ECONNREFUSED'?'Printer refused the connection':error.message))});
        socket.once('close',hadError=>{clearTimeout(timer);if(!hadError)resolve()});
    });
}

async function getTenantPrinter(req,res,printerId) {
    const id=Number(printerId),businessId=Number(req.user.business_id);
    if(!Number.isInteger(id)||id<=0){res.status(400).json({error:'Invalid printer ID'});return null;}
    if (d1StagingPosEnabledForRequest(req)) {
        const result = await fetchD1StagingPos(req, "pos/printers", "printer.view", { query: { source: null } });
        if (result.status < 200 || result.status >= 300) { res.status(result.status).json(result.body); return null; }
        const printer = (Array.isArray(result.body) ? result.body : []).find(row => Number(row.id) === id && row.active !== false);
        if (!printer) { res.status(404).json({error:'Printer not found'}); return null; }
        return printer;
    }
    const printer=(await pool.query('SELECT * FROM printers WHERE id=$1 AND business_id=$2 AND active=TRUE',[id,businessId])).rows[0];
    if(!printer){res.status(404).json({error:'Printer not found'});return null;}
    return printer;
}

app.get('/api/printers',async(req,res)=>{
    try{res.json((await pool.query('SELECT id,name,connection_type,host,port,bluetooth_name,service_uuid,characteristic_uuid,paper_width,is_default,active,created_at,updated_at FROM printers WHERE business_id=$1 ORDER BY is_default DESC,name',[Number(req.user.business_id)])).rows);}
    catch(e){console.error('Printer list error:',e);res.status(500).json({error:'Failed to load printers'});}
});

app.post('/api/printers',async(req,res)=>{
    try{
        const businessId=Number(req.user.business_id),printer=normalizePrinterPayload(req.body);
        const existing=await pool.query('SELECT COUNT(*)::int AS count FROM printers WHERE business_id=$1 AND active=TRUE',[businessId]);
        printer.isDefault=printer.isDefault||Number(existing.rows[0]?.count||0)===0;
        if(printer.isDefault)await pool.query('UPDATE printers SET is_default=FALSE WHERE business_id=$1',[businessId]);
        const created=await pool.query(`
            INSERT INTO printers(business_id,name,connection_type,host,port,bluetooth_name,service_uuid,characteristic_uuid,paper_width,is_default)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            RETURNING id,name,connection_type,host,port,bluetooth_name,service_uuid,characteristic_uuid,paper_width,is_default,active
        `,[businessId,printer.name,printer.connectionType,printer.host,printer.port,printer.bluetoothName,printer.serviceUuid,printer.characteristicUuid,printer.paperWidth,printer.isDefault]);
        res.status(201).json({success:true,printer:created.rows[0]});
    }catch(e){res.status(e.status||500).json({error:e.message||'Failed to save printer'});}
});

app.put('/api/printers/:id',async(req,res)=>{
    try{
        const businessId=Number(req.user.business_id),id=Number(req.params.id);
        const current=(await pool.query('SELECT * FROM printers WHERE id=$1 AND business_id=$2',[id,businessId])).rows[0];
        if(!current)return res.status(404).json({error:'Printer not found'});
        const printer=normalizePrinterPayload(req.body,current);
        if(printer.isDefault)await pool.query('UPDATE printers SET is_default=FALSE WHERE business_id=$1 AND id<>$2',[businessId,id]);
        const updated=(await pool.query(`
            UPDATE printers SET name=$1,connection_type=$2,host=$3,port=$4,bluetooth_name=$5,
                service_uuid=$6,characteristic_uuid=$7,paper_width=$8,is_default=$9,updated_at=CURRENT_TIMESTAMP
            WHERE id=$10 AND business_id=$11
            RETURNING id,name,connection_type,host,port,bluetooth_name,service_uuid,characteristic_uuid,paper_width,is_default,active
        `,[printer.name,printer.connectionType,printer.host,printer.port,printer.bluetoothName,printer.serviceUuid,printer.characteristicUuid,printer.paperWidth,printer.isDefault,id,businessId])).rows[0];
        res.json({success:true,printer:updated});
    }catch(e){res.status(e.status||500).json({error:e.message||'Failed to update printer'});}
});

app.delete('/api/printers/:id',async(req,res)=>{
    try{
        const businessId=Number(req.user.business_id),id=Number(req.params.id);
        const deleted=(await pool.query('DELETE FROM printers WHERE id=$1 AND business_id=$2 RETURNING id,is_default',[id,businessId])).rows[0];
        if(!deleted)return res.status(404).json({error:'Printer not found'});
        if(deleted.is_default){
            await pool.query('UPDATE printers SET is_default=TRUE WHERE id=(SELECT id FROM printers WHERE business_id=$1 ORDER BY id LIMIT 1)',[businessId]);
        }
        res.json({success:true});
    }catch(e){res.status(500).json({error:'Failed to delete printer'});}
});

app.post('/api/printers/:id/test',async(req,res)=>{
    try{
        const printer=await getTenantPrinter(req,res,req.params.id);
        if(!printer)return;
        if(printer.connection_type==='network'){
            const body=receiptTextForPrinter({invoiceNumber:'PRINTER TEST',orderNumber:'TEST',items:[],subtotal:0,gst:0,total:0,paymentMethod:'—'},{restaurantName:'Slash POS Printer Test',footer:'Printer connection successful'},printer.paper_width);
            await sendRawPrinterBytes(printer.host,printer.port,body);
            return res.json({success:true,mode:'network'});
        }
        res.json({success:true,mode:printer.connection_type});
    }catch(e){res.status(502).json({error:e.message||'Printer test failed'});}
});

app.post('/api/printers/:id/print',async(req,res)=>{
    try{
        const printer=await getTenantPrinter(req,res,req.params.id);
        if(!printer)return;
        if(printer.connection_type!=='network')return res.status(400).json({error:'Use the local print dialog or Bluetooth connection for this printer'});
        if(!req.body.receipt||!['object','string'].includes(typeof req.body.receipt))return res.status(400).json({error:'Receipt data is required'});
        let savedSettings;
        if (d1StagingPosEnabledForRequest(req)) {
            const result = await fetchD1StagingPos(req, "pos/settings", "settings.view");
            if (result.status < 200 || result.status >= 300) return res.status(result.status).json(result.body);
            savedSettings = result.body && typeof result.body === "object" ? result.body : {};
        } else {
            savedSettings = (await pool.query('SELECT settings FROM app_settings WHERE business_id=$1',[Number(req.user.business_id)])).rows[0]?.settings||{};
        }
        const settings={
            restaurantName:req.user.business_name||'SLASH POS',
            address:req.user.business_address||'',
            phone:req.user.business_phone||'',
            gstin:req.user.gstin||'',
            currency:req.user.currency||'₹',
            ...savedSettings,
            ...(req.body.settings && typeof req.body.settings === 'object' && !Array.isArray(req.body.settings) ? req.body.settings : {})
        };
        const bytes=typeof req.body.receipt==='string'
            ? (()=>{const kot=req.query?.source==='kot',fontSize=Math.min(24,Math.max(8,Math.round(Number(savedSettings.kotPrintFontSize)||12))),scale=fontSize<=12?1:fontSize<=17?2:3,fontScale=(scale-1)<<4;return Buffer.concat([Buffer.from([0x1b,0x40,0x1b,0x61,0x01,0x1d,0x21,kot?fontScale:0x00,0x1b,0x45,kot?0x01:0x00]),Buffer.from(req.body.receipt,'utf8'),Buffer.from([0x1b,0x45,0x00,0x1d,0x21,0x00,0x1b,0x64,0x04,0x1d,0x56,0x00])])})()
            : receiptTextForPrinter(req.body.receipt,settings,printer.paper_width);
        const copies = Math.min(20, Math.max(0, Math.floor(Number(req.body.copies ?? (req.query?.source === 'kot' ? 1 : 0)) || 0)));
        for (let copy = 0; copy < copies; copy++) await sendRawPrinterBytes(printer.host,printer.port,bytes);
        res.json({success:true,copies});
    }catch(e){res.status(502).json({error:e.message||'Could not print to the network printer'});}
});

// =====================================================
// MULTI-BUSINESS DATA ISOLATION (PHASE 2A)
// =====================================================
const TENANT_TABLES_PHASE_2A = [
    'menu_categories','menu','menu_variants','restaurant_tables','orders','order_items',
    'reservations','kot_groups','kot','payments','customers','invoices','order_activity',
    'loyalty_settings','loyalty_transactions','billing_adjustments','expense_categories','expenses','printers','app_settings','public_menu_settings','public_menu_push_subscriptions','marketing_push_campaigns','invoice_number_counters','business_sequence_counters','qr_menu_events','qr_service_requests','kot_device_print_hosts','kot_device_print_jobs'
];
// These tables are provisioned and secured by sql/002_counter_device_kot_printing.sql.
// They are owned by the Supabase migration role, so the restricted runtime role
// must verify their security and grants rather than attempting ALTER TABLE/RLS DDL.
const TENANT_TABLES_PHASE_2A_ADMIN_MANAGED = new Set(['kot_device_print_hosts','kot_device_print_jobs']);

// NOTE: Orders, order_items, reservations, KOT, payments, customers, and invoices
// are also tenant-isolated at the database layer by the Phase 2A RLS policy above.
// The authenticated tenant context is now established for every /api route, so
// those existing SQL routes inherit the current business automatically without
// requiring repetitive WHERE business_id clauses everywhere.


async function tableExists(tableName) {
    const r = await pool.query(`
        SELECT EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema='public' AND table_name=$1
        ) AS exists
    `, [tableName]);
    return r.rows[0]?.exists === true;
}

async function makeNameUniquePerBusiness(tableName, columnName) {
    if (!(await tableExists(tableName))) return;
    const safeTable=String(tableName).replace(/"/g,'""');
    const safeColumn=String(columnName).replace(/"/g,'""');
    const indexName=`uq_${tableName}_business_${columnName}`.replace(/[^a-zA-Z0-9_]/g,'_');

    // Remove a legacy global UNIQUE(name) constraint even when existing
    // same-business duplicates prevent creation of the replacement index.
    const constraints = await pool.query(`
        SELECT tc.constraint_name
        FROM information_schema.table_constraints tc
        WHERE tc.table_schema='public'
          AND tc.table_name=$1
          AND tc.constraint_type='UNIQUE'
          AND (SELECT COUNT(*) FROM information_schema.constraint_column_usage c2
               WHERE c2.constraint_schema=tc.constraint_schema
                 AND c2.constraint_name=tc.constraint_name)=1
          AND EXISTS (SELECT 1 FROM information_schema.constraint_column_usage c1
                      WHERE c1.constraint_schema=tc.constraint_schema
                        AND c1.constraint_name=tc.constraint_name
                        AND c1.column_name=$2)
    `, [tableName, columnName]);
    for (const row of constraints.rows) {
        const safeConstraint=String(row.constraint_name).replace(/"/g,'""');
        await pool.query(`ALTER TABLE "${safeTable}" DROP CONSTRAINT IF EXISTS "${safeConstraint}"`);
    }

    const duplicateGroups = await pool.query(`
        SELECT COUNT(*)::INTEGER AS count
        FROM (
            SELECT business_id, "${safeColumn}"
            FROM "${safeTable}"
            WHERE "${safeColumn}" IS NOT NULL
            GROUP BY business_id, "${safeColumn}"
            HAVING COUNT(*) > 1
        ) duplicates
    `);
    const duplicateCount=Number(duplicateGroups.rows[0]?.count||0);
    if (duplicateCount) {
        console.warn(`⚠️ Skipping unique index ${indexName}: ${duplicateCount} duplicate ${columnName} value group(s) already exist in ${tableName}; existing rows were left unchanged.`);
        return;
    }

    try {
        await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS "${indexName}" ON "${safeTable}"(business_id,"${safeColumn}")`);
    } catch (error) {
        if (error.code !== '23505') throw error;
        console.warn(`⚠️ Skipping unique index ${indexName}: duplicate ${columnName} values appeared while the index was being created.`);
    }
}

async function ensureTenantIsolationPhase2A() {
    console.log('🔧 Phase 2A: starting tenant isolation migration');
    if (!systemBusinessId) {
        const r=await runSystemContext(() => pool.query(`SELECT id FROM businesses ORDER BY id LIMIT 1`));
        systemBusinessId=Number(r.rows[0]?.id||0)||null;
    }
    if (!systemBusinessId) throw new Error('No default business exists for tenant migration');

    for (const tableName of TENANT_TABLES_PHASE_2A) {
        console.log(`🔧 Phase 2A: migrating table ${tableName}`);
        if (TENANT_TABLES_PHASE_2A_ADMIN_MANAGED.has(tableName)) {
            const security = await pool.query(`
                SELECT c.relrowsecurity AS rls_enabled,
                       c.relforcerowsecurity AS rls_forced,
                       EXISTS (
                           SELECT 1 FROM pg_policies p
                           WHERE p.schemaname='public' AND p.tablename=$1 AND p.policyname='tenant_isolation'
                       ) AS has_tenant_policy,
                       has_table_privilege(current_user, 'public.' || $1, 'SELECT') AS can_select,
                       has_table_privilege(current_user, 'public.' || $1, 'INSERT') AS can_insert,
                       has_table_privilege(current_user, 'public.' || $1, 'UPDATE') AS can_update,
                       CASE WHEN $1='kot_device_print_jobs'
                           THEN has_sequence_privilege(current_user, 'public.kot_device_print_jobs_id_seq', 'USAGE')
                           ELSE TRUE
                       END AS can_use_id_sequence
                FROM pg_class c
                JOIN pg_namespace n ON n.oid=c.relnamespace
                WHERE n.nspname='public' AND c.relname=$1 AND c.relkind='r'
            `, [tableName]);
            const state = security.rows[0];
            if (!state || !state.rls_enabled || !state.rls_forced || !state.has_tenant_policy || !state.can_select || !state.can_insert || !state.can_update || !state.can_use_id_sequence) {
                throw new Error(`Counter ticket printing table ${tableName} is missing its tenant policy or cafe_pos_runtime grants. Apply sql/002_counter_device_kot_printing.sql in Supabase using a table-owner role, then restart the server.`);
            }
            console.log(`✅ ${tableName} tenant policy and runtime grants are ready; skipping owner-only DDL`);
            continue;
        }
        if (!(await tableExists(tableName))) continue;
        const safeTable=String(tableName).replace(/"/g,'""');
        await pool.query(`ALTER TABLE "${safeTable}" ADD COLUMN IF NOT EXISTS business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE`);
        await pool.query(`UPDATE "${safeTable}" SET business_id=$1 WHERE business_id IS NULL`,[systemBusinessId]);
        await pool.query(`ALTER TABLE "${safeTable}" ALTER COLUMN business_id SET DEFAULT NULLIF(current_setting('app.business_id', true), '')::INTEGER`);
        await pool.query(`ALTER TABLE "${safeTable}" ALTER COLUMN business_id SET NOT NULL`);
        const indexName=`idx_${tableName}_business_id`.replace(/[^a-zA-Z0-9_]/g,'_');
        if (tableName === 'app_settings') {
            await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_app_settings_business_id_unique ON app_settings(business_id)`);
        } else {
            await pool.query(`CREATE INDEX IF NOT EXISTS "${indexName}" ON "${safeTable}"(business_id)`);
        }
        await pool.query(`ALTER TABLE "${safeTable}" ENABLE ROW LEVEL SECURITY`);
        await pool.query(`ALTER TABLE "${safeTable}" FORCE ROW LEVEL SECURITY`);
        await pool.query(`DROP POLICY IF EXISTS tenant_isolation ON "${safeTable}"`);
        await pool.query(`CREATE POLICY tenant_isolation ON "${safeTable}"
            USING (current_setting('app.system_mode', true)='on' OR business_id=NULLIF(current_setting('app.business_id', true),'')::INTEGER)
            WITH CHECK (current_setting('app.system_mode', true)='on' OR business_id=NULLIF(current_setting('app.business_id', true),'')::INTEGER)`);
    }

    await pool.query(`ALTER TABLE businesses ENABLE ROW LEVEL SECURITY`);
    await pool.query(`ALTER TABLE businesses FORCE ROW LEVEL SECURITY`);
    await pool.query(`DROP POLICY IF EXISTS tenant_isolation ON businesses`);
    await pool.query(`CREATE POLICY tenant_isolation ON businesses
        USING (current_setting('app.system_mode', true)='on' OR id=NULLIF(current_setting('app.business_id', true),'')::INTEGER)
        WITH CHECK (current_setting('app.system_mode', true)='on' OR id=NULLIF(current_setting('app.business_id', true),'')::INTEGER)`);

    await dropSingleColumnUniqueConstraints('invoices','invoice_number');
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_business_invoice_number ON invoices(business_id,invoice_number)`);
    await pool.query(`
        INSERT INTO invoice_number_counters(business_id,next_number)
        SELECT b.id,COALESCE(MAX(NULLIF((regexp_match(i.invoice_number,'([0-9]+)$'))[1],'')::BIGINT),0)+1
        FROM businesses b
        LEFT JOIN invoices i ON i.business_id=b.id
        GROUP BY b.id
        ON CONFLICT(business_id) DO NOTHING
    `);

    await pool.query(`
        INSERT INTO order_activity(order_id,business_id,event_type,description,actor,created_at)
        SELECT o.id,o.business_id,'Order activity started','Order created before activity tracking was enabled.','System',COALESCE(o.created_at,CURRENT_TIMESTAMP)
        FROM orders o
        WHERE NOT EXISTS (SELECT 1 FROM order_activity a WHERE a.order_id=o.id)
    `);

    // Reservations are time-slot records; they must not leave the physical
    // table marked unavailable between visits. Arrived tables stay occupied.
    await pool.query(`
        UPDATE restaurant_tables t
        SET status='Available'
        WHERE t.status='Reserved'
          AND NOT EXISTS (
              SELECT 1 FROM orders o
              WHERE o.business_id=t.business_id
                AND o.table_number::text=t.table_number::text
                AND o.status NOT IN ('Completed','Cancelled')
          )
    `);

    await makeNameUniquePerBusiness('kot_groups','name');
    await makeNameUniquePerBusiness('menu','name');
    await makeNameUniquePerBusiness('menu_categories','name');
    await makeNameUniquePerBusiness('restaurant_tables','table_number');
    await makeNameUniquePerBusiness('customers','phone');
    await makeNameUniquePerBusiness('expense_categories','name');
    await makeNameUniquePerBusiness('billing_adjustments','name');
    console.log('✅ Phase 2A tenant isolation ready');
}

async function ensurePrinterTable() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS printers (
            id SERIAL PRIMARY KEY,
            business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE,
            name VARCHAR(120) NOT NULL,
            connection_type VARCHAR(20) NOT NULL DEFAULT 'local',
            host VARCHAR(64),
            port INTEGER NOT NULL DEFAULT 9100,
            bluetooth_name VARCHAR(120),
            service_uuid VARCHAR(120) NOT NULL DEFAULT '000018f0-0000-1000-8000-00805f9b34fb',
            characteristic_uuid VARCHAR(120) NOT NULL DEFAULT '00002af1-0000-1000-8000-00805f9b34fb',
            paper_width VARCHAR(4) NOT NULL DEFAULT '80',
            is_default BOOLEAN NOT NULL DEFAULT FALSE,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_printers_business_default ON printers(business_id) WHERE is_default=TRUE`);
}

async function seedTenantDefaults(businessId) {
    const id=Number(businessId);
    if (!id) return;
    return tenantContext.run({businessId:id}, async()=>{
        if (await tableExists('kot_groups')) {
            await pool.query(`INSERT INTO kot_groups(name,description,station,sort_order,active)
                VALUES('Main Kitchen','Default KOT group','Kitchen',0,TRUE)
                ON CONFLICT (business_id,name) DO NOTHING`);
        }
        if (await tableExists('expense_categories')) {
            const defaults=['Purchase / Supplies','Staff / Salary','Rent','Utilities','Marketing','Maintenance','Delivery / Logistics','Other'];
            for (const name of defaults) {
                await pool.query(`INSERT INTO expense_categories(name,business_id) VALUES($1,$2) ON CONFLICT (business_id,name) DO NOTHING`,[name,id]);
            }
        }
    });
}


// =====================================================
// PHASE 2B — AUTH / DEVICE / LICENSE ISOLATION
// =====================================================
async function dropSingleColumnUniqueConstraints(tableName, columnName) {
    const constraints = await pool.query(`
        SELECT tc.constraint_name
        FROM information_schema.table_constraints tc
        WHERE tc.table_schema='public'
          AND tc.table_name=$1
          AND tc.constraint_type='UNIQUE'
          AND (SELECT COUNT(*) FROM information_schema.constraint_column_usage c2
               WHERE c2.constraint_schema=tc.constraint_schema
                 AND c2.constraint_name=tc.constraint_name)=1
          AND EXISTS (SELECT 1 FROM information_schema.constraint_column_usage c1
                      WHERE c1.constraint_schema=tc.constraint_schema
                        AND c1.constraint_name=tc.constraint_name
                        AND c1.column_name=$2)
    `, [tableName, columnName]);
    const safeTable = String(tableName).replace(/"/g, '""');
    for (const row of constraints.rows) {
        const safeConstraint = String(row.constraint_name).replace(/"/g, '""');
        await pool.query(`ALTER TABLE "${safeTable}" DROP CONSTRAINT IF EXISTS "${safeConstraint}"`);
    }
}

async function enableTenantRls(tableName) {
    const safeTable = String(tableName).replace(/"/g, '""');
    await pool.query(`ALTER TABLE "${safeTable}" ENABLE ROW LEVEL SECURITY`);
    await pool.query(`ALTER TABLE "${safeTable}" FORCE ROW LEVEL SECURITY`);
    await pool.query(`DROP POLICY IF EXISTS tenant_isolation ON "${safeTable}"`);
    await pool.query(`CREATE POLICY tenant_isolation ON "${safeTable}"
        USING (current_setting('app.system_mode', true)='on' OR business_id=NULLIF(current_setting('app.business_id', true),'')::INTEGER)
        WITH CHECK (current_setting('app.system_mode', true)='on' OR business_id=NULLIF(current_setting('app.business_id', true),'')::INTEGER)`);
}

async function ensureLicenseTables() {
    console.log('🔐 Phase 2B: ensuring license/device tables');

    await pool.query(`
        CREATE TABLE IF NOT EXISTS business_licenses (
            id SERIAL PRIMARY KEY,
            business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
            plan VARCHAR(60) NOT NULL DEFAULT 'Trial',
            status VARCHAR(20) NOT NULL DEFAULT 'active',
            starts_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            expires_at TIMESTAMPTZ NOT NULL,
            max_devices INTEGER NOT NULL DEFAULT 1,
            notes TEXT,
            created_by_support_user_id INTEGER,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            revoked_at TIMESTAMPTZ
        )
    `);

    await pool.query(`ALTER TABLE business_licenses ADD COLUMN IF NOT EXISTS license_type VARCHAR(20)`);
    await pool.query(`ALTER TABLE business_licenses ADD COLUMN IF NOT EXISTS duration_months INTEGER`);
    await pool.query(`ALTER TABLE business_licenses ADD COLUMN IF NOT EXISTS add_on VARCHAR(60)`);
    await pool.query(`
        DO $$ BEGIN
            IF EXISTS (
                SELECT 1 FROM pg_constraint
                WHERE conname='business_licenses_valid_term'
                  AND conrelid='business_licenses'::regclass
                  AND LOWER(pg_get_constraintdef(oid)) LIKE '%marketing%'
            ) THEN
                ALTER TABLE business_licenses DROP CONSTRAINT business_licenses_valid_term;
            END IF;
        END $$
    `);
    await pool.query(`
        UPDATE business_licenses
        SET add_on=COALESCE(NULLIF(BTRIM(add_on),''),'Marketing'),
            license_type='Sales',
            plan='Sales'
        WHERE LOWER(BTRIM(COALESCE(license_type,'')))='marketing'
           OR LOWER(BTRIM(COALESCE(plan,'')))='marketing'
    `);
    await pool.query(`
        UPDATE business_licenses
        SET license_type = CASE
                WHEN LOWER(BTRIM(COALESCE(plan, ''))) = 'trial' THEN 'Trial'
                ELSE 'Sales'
            END,
            duration_months = CASE
                WHEN LOWER(BTRIM(COALESCE(plan, ''))) = 'trial' THEN 1
                ELSE 12
            END
        WHERE license_type IS NULL OR duration_months IS NULL
    `);
    await pool.query(`ALTER TABLE business_licenses ALTER COLUMN license_type SET DEFAULT 'Trial'`);
    await pool.query(`ALTER TABLE business_licenses ALTER COLUMN duration_months SET DEFAULT 1`);
    await pool.query(`ALTER TABLE business_licenses ALTER COLUMN license_type SET NOT NULL`);
    await pool.query(`ALTER TABLE business_licenses ALTER COLUMN duration_months SET NOT NULL`);
    await pool.query(`
        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='business_licenses_valid_term' AND conrelid='business_licenses'::regclass) THEN
                ALTER TABLE business_licenses ADD CONSTRAINT business_licenses_valid_term
                CHECK ((license_type = 'Trial' AND duration_months = 1)
                    OR (license_type = 'Sales' AND duration_months IN (3,6,12)));
            END IF;
        END $$
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS registered_devices (
            id SERIAL PRIMARY KEY,
            business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
            license_id INTEGER REFERENCES business_licenses(id) ON DELETE SET NULL,
            device_id VARCHAR(128) NOT NULL UNIQUE,
            device_name VARCHAR(160) NOT NULL DEFAULT 'POS Device',
            device_type VARCHAR(60) NOT NULL DEFAULT 'Web',
            status VARCHAR(20) NOT NULL DEFAULT 'active',
            registration_key_id INTEGER,
            registered_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_ip VARCHAR(120),
            user_agent TEXT,
            revoked_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS device_registration_keys (
            id SERIAL PRIMARY KEY,
            business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
            license_id INTEGER REFERENCES business_licenses(id) ON DELETE SET NULL,
            key_hash VARCHAR(128) NOT NULL UNIQUE,
            key_hint VARCHAR(20) NOT NULL,
            device_name VARCHAR(160),
            status VARCHAR(20) NOT NULL DEFAULT 'unused',
            created_by_type VARCHAR(20) NOT NULL DEFAULT 'admin',
            created_by_user_id INTEGER,
            expires_at TIMESTAMPTZ,
            used_at TIMESTAMPTZ,
            used_device_id INTEGER,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`ALTER TABLE registered_devices ADD COLUMN IF NOT EXISTS registration_key_id INTEGER`);
    await pool.query(`ALTER TABLE registered_devices ADD COLUMN IF NOT EXISTS license_id INTEGER REFERENCES business_licenses(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE device_registration_keys ADD COLUMN IF NOT EXISTS license_id INTEGER REFERENCES business_licenses(id) ON DELETE SET NULL`);
    await pool.query(`ALTER TABLE device_registration_keys ADD COLUMN IF NOT EXISTS used_device_id INTEGER`);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_business_licenses_business_id
        ON business_licenses(business_id, id DESC)
    `);
    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_registered_devices_business_id
        ON registered_devices(business_id, status)
    `);
    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_device_registration_keys_business_id
        ON device_registration_keys(business_id, status)
    `);

    await enableTenantRls('business_licenses');
    await enableTenantRls('registered_devices');
    await enableTenantRls('device_registration_keys');

    // Support infrastructure is deliberately NOT tenant RLS-scoped.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS support_users (
            id SERIAL PRIMARY KEY,
            username VARCHAR(100) NOT NULL UNIQUE,
            display_name VARCHAR(150) NOT NULL DEFAULT 'Support',
            password_hash TEXT NOT NULL,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS support_sessions (
            token VARCHAR(128) PRIMARY KEY,
            token_hash VARCHAR(64),
            support_user_id INTEGER NOT NULL REFERENCES support_users(id) ON DELETE CASCADE,
            expires_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`ALTER TABLE support_sessions ADD COLUMN IF NOT EXISTS token_hash VARCHAR(64)`);
    const legacySupportSessions = await pool.query(`SELECT token FROM support_sessions WHERE token_hash IS NULL`);
    for (const row of legacySupportSessions.rows) {
        const tokenHash = hashSessionToken(row.token);
        await pool.query(`UPDATE support_sessions SET token=$1,token_hash=$1 WHERE token=$2`, [tokenHash, row.token]);
    }
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_support_sessions_token_hash ON support_sessions(token_hash)`);
    await pool.query(`ALTER TABLE support_sessions ALTER COLUMN token_hash SET NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_support_sessions_expires_at ON support_sessions(expires_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_support_sessions_user_id ON support_sessions(support_user_id)`);

    const supportUsername = String(process.env.SUPPORT_USERNAME || '').trim().toLowerCase();
    const supportPassword = String(process.env.SUPPORT_PASSWORD || '');
    if (supportUsername && supportPassword) {
        const existing = await pool.query(`SELECT id FROM support_users WHERE username=$1 LIMIT 1`, [supportUsername]);
        if (!existing.rows.length) {
            await pool.query(`INSERT INTO support_users(username,display_name,password_hash,active) VALUES($1,$2,$3,TRUE)`, [supportUsername, 'Slash POS Support', await hashPassword(supportPassword)]);
            console.log(`✅ Support account created for ${supportUsername}`);
        }
    } else {
        console.warn('⚠️ SUPPORT_USERNAME / SUPPORT_PASSWORD not configured; support login will be unavailable until they are set.');
    }

    await ensureTrialLicensesForBusinesses();
    console.log('✅ Phase 2B license/device tables ready');
}

async function ensureTrialLicensesForBusinesses() {
    const businesses = await runSystemContext(() => pool.query(`SELECT id FROM businesses WHERE active=TRUE ORDER BY id`));
    const maxDevices = Math.max(1, Number(process.env.AUTO_TRIAL_MAX_DEVICES || 1));
    for (const row of businesses.rows) {
        const existing = await runSystemContext(() => pool.query(`SELECT id FROM business_licenses WHERE business_id=$1 ORDER BY id DESC LIMIT 1`, [row.id]));
        if (!existing.rows.length) {
            await runSystemContext(() => pool.query(`
                INSERT INTO business_licenses(business_id,plan,license_type,duration_months,status,starts_at,expires_at,max_devices,notes)
                VALUES($1,'Trial','Trial',1,'active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP + INTERVAL '1 month',$2,'Automatically created trial license')
            `, [Number(row.id), maxDevices]));
        }
    }
}

async function seedAllBusinessAccessProfiles() {
    const businesses = await runSystemContext(() => pool.query(`SELECT id FROM businesses ORDER BY id`));
    for (const row of businesses.rows) await seedBusinessAccessProfiles(Number(row.id));
}

async function ensurePhase2BAuthIsolation() {
    console.log('🔐 Phase 2B: tenant-scoping users and access profiles');

    // -----------------------------------------------------
    // USERS: make username unique PER BUSINESS.
    // Existing installs can contain legacy duplicates such as
    // `Manager` + `manager`. Normalize first, then preserve the
    // most useful record and rename duplicate legacy records so no
    // user/account data is silently deleted.
    // -----------------------------------------------------
    await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS business_id INTEGER REFERENCES businesses(id) ON DELETE SET NULL`);
    await pool.query(`UPDATE app_users SET business_id=$1 WHERE business_id IS NULL`, [systemBusinessId]);
    await pool.query(`ALTER TABLE app_users ALTER COLUMN business_id SET NOT NULL`);
    await dropSingleColumnUniqueConstraints('app_users', 'username');
    await pool.query(`DROP INDEX IF EXISTS app_users_username_key`);

    await pool.query(`
        UPDATE app_users
        SET username = LOWER(BTRIM(username))
        WHERE username IS NOT NULL
          AND username <> LOWER(BTRIM(username))
    `);

    const duplicateUsers = await pool.query(`
        SELECT id, business_id, username
        FROM (
            SELECT
                id,
                business_id,
                username,
                ROW_NUMBER() OVER (
                    PARTITION BY business_id, LOWER(BTRIM(username))
                    ORDER BY
                        CASE WHEN password_hash IS NOT NULL AND BTRIM(password_hash) <> '' THEN 0 ELSE 1 END,
                        CASE WHEN active THEN 0 ELSE 1 END,
                        updated_at DESC NULLS LAST,
                        id ASC
                ) AS rn
            FROM app_users
            WHERE business_id IS NOT NULL
        ) ranked
        WHERE rn > 1
        ORDER BY business_id, LOWER(BTRIM(username)), id
    `);

    for (const row of duplicateUsers.rows) {
        const base = String(row.username || 'user').trim() || 'user';
        const legacyUsername = `${base}__legacy_${row.id}`;
        await pool.query(
            `UPDATE app_users SET username=$1, active=FALSE, updated_at=CURRENT_TIMESTAMP WHERE id=$2`,
            [legacyUsername, Number(row.id)]
        );
        console.log(`⚠️ Phase 2B: preserved duplicate user #${row.id} as ${legacyUsername}`);
    }

    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_business_username ON app_users(business_id, LOWER(username))`);

    // -----------------------------------------------------
    // ACCESS PROFILES: make profile names unique PER BUSINESS.
    // Legacy duplicate profiles are merged into the first profile
    // and every existing user/business reference is moved first.
    // -----------------------------------------------------
    await pool.query(`ALTER TABLE access_profiles ADD COLUMN IF NOT EXISTS business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE`);
    await dropSingleColumnUniqueConstraints('access_profiles', 'name');
    await pool.query(`DROP INDEX IF EXISTS access_profiles_name_key`);
    await pool.query(`UPDATE access_profiles SET business_id=$1 WHERE business_id IS NULL`, [systemBusinessId]);

    const duplicateProfiles = await pool.query(`
        SELECT id, business_id, name
        FROM (
            SELECT
                id,
                business_id,
                name,
                ROW_NUMBER() OVER (
                    PARTITION BY business_id, name
                    ORDER BY id ASC
                ) AS rn
            FROM access_profiles
            WHERE business_id IS NOT NULL
        ) ranked
        WHERE rn > 1
        ORDER BY business_id, name, id
    `);

    for (const row of duplicateProfiles.rows) {
        const canonical = await pool.query(`
            SELECT id
            FROM access_profiles
            WHERE business_id=$1 AND name=$2
            ORDER BY id ASC
            LIMIT 1
        `, [Number(row.business_id), row.name]);
        const canonicalId = Number(canonical.rows[0]?.id || 0);
        if (!canonicalId || canonicalId === Number(row.id)) continue;

        await pool.query(
            `UPDATE app_users SET profile_id=$1 WHERE profile_id=$2 AND business_id=$3`,
            [canonicalId, Number(row.id), Number(row.business_id)]
        );
        await pool.query(
            `UPDATE businesses SET profile_id=$1 WHERE profile_id=$2 AND id=$3`,
            [canonicalId, Number(row.id), Number(row.business_id)]
        );
        await pool.query(`DELETE FROM access_profiles WHERE id=$1`, [Number(row.id)]);
        console.log(`⚠️ Phase 2B: merged duplicate access profile #${row.id} into #${canonicalId}`);
    }

    await pool.query(`ALTER TABLE access_profiles ALTER COLUMN business_id SET NOT NULL`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_access_profiles_business_name ON access_profiles(business_id,name)`);

    // Clone the canonical built-in profiles to every business now that the
    // composite uniqueness exists. This also makes ON CONFLICT deterministic.
    const businesses = (await runSystemContext(() => pool.query(`SELECT id FROM businesses ORDER BY id`))).rows.map(r => Number(r.id));
    const sourceProfiles = (await runSystemContext(() => pool.query(`SELECT id,name,description,permissions FROM access_profiles WHERE business_id=$1 ORDER BY id`, [systemBusinessId]))).rows;

    for (const businessId of businesses) {
        if (businessId === Number(systemBusinessId)) continue;
        for (const profile of sourceProfiles) {
            await runSystemContext(() => pool.query(`
                INSERT INTO access_profiles(name,business_id,description,permissions)
                VALUES($1,$2,$3,$4::jsonb)
                ON CONFLICT (business_id,name) DO NOTHING
            `, [profile.name,businessId,profile.description,JSON.stringify(profile.permissions || {})]));
        }
        for (const profile of sourceProfiles) {
            const target = await runSystemContext(() => pool.query(`SELECT id FROM access_profiles WHERE business_id=$1 AND name=$2 LIMIT 1`, [businessId, profile.name]));
            if (target.rows[0]) {
                await runSystemContext(() => pool.query(`UPDATE app_users SET profile_id=$1 WHERE business_id=$2 AND profile_id=$3`, [target.rows[0].id,businessId,profile.id]));
            }
        }
    }

    await seedAllBusinessAccessProfiles();

    await enableTenantRls('app_users');
    await enableTenantRls('access_profiles');
    console.log('✅ Phase 2B user/profile tenant isolation ready');
}

function normaliseRegistrationKey(raw) {
    return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashRegistrationKey(raw) {
    return crypto.createHash('sha256').update(normaliseRegistrationKey(raw)).digest('hex');
}

function generateRegistrationKey() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(16);
    let raw = '';
    for (const byte of bytes) raw += alphabet[byte % alphabet.length];
    return `${raw.slice(0,4)}-${raw.slice(4,8)}-${raw.slice(8,12)}-${raw.slice(12,16)}`;
}

async function ensureTrialLicense(businessId) {
    const id = Number(businessId);
    const existing = await runSystemContext(() => pool.query(`SELECT * FROM business_licenses WHERE business_id=$1 ORDER BY id DESC LIMIT 1`, [id]));
    if (existing.rows[0]) return existing.rows[0];

    const maxDevices = Math.max(1, Number(process.env.AUTO_TRIAL_MAX_DEVICES || 1));
    const r = await runSystemContext(() => pool.query(`
        INSERT INTO business_licenses(business_id,plan,license_type,duration_months,status,starts_at,expires_at,max_devices,notes)
        VALUES($1,'Trial','Trial',1,'active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP + INTERVAL '1 month',$2,'Automatically created trial license')
        RETURNING *
    `, [id, maxDevices]));
    return r.rows[0];
}

async function createDeviceRegistrationKey(businessId, options = {}) {
    const id = Number(businessId);
    const license = options.license || await ensureTrialLicense(id);
    if (!license || license.status !== 'active' || new Date(license.expires_at).getTime() < Date.now()) {
        throw new Error('An active license is required to generate a device registration key');
    }

    const activeDeviceCount = await runSystemContext(() => pool.query(`SELECT COUNT(*)::int AS count FROM registered_devices WHERE business_id=$1 AND status='active'`, [id]));
    if (Number(activeDeviceCount.rows[0].count) >= Number(license.max_devices)) {
        throw new Error(`Device limit reached (${license.max_devices})`);
    }

    let rawKey, keyHash;
    for (let i = 0; i < 5; i++) {
        rawKey = generateRegistrationKey();
        keyHash = hashRegistrationKey(rawKey);
        const exists = await runSystemContext(() => pool.query(`SELECT 1 FROM device_registration_keys WHERE key_hash=$1 LIMIT 1`, [keyHash]));
        if (!exists.rows.length) break;
    }

    const expiresAt = options.expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000);
    const r = await runSystemContext(() => pool.query(`
        INSERT INTO device_registration_keys(
            business_id,license_id,key_hash,key_hint,device_name,status,created_by_type,created_by_user_id,expires_at
        ) VALUES($1,$2,$3,$4,$5,'unused',$6,$7,$8)
        RETURNING id,business_id,license_id,key_hint,device_name,status,expires_at,created_at
    `, [
        id, license.id, keyHash,
        `${rawKey.slice(0,4)}…${rawKey.slice(-4)}`,
        String(options.deviceName || 'POS Device').trim() || 'POS Device',
        String(options.createdByType || 'admin'),
        options.createdByUserId ? Number(options.createdByUserId) : null,
        expiresAt
    ]));
    return { ...r.rows[0], rawKey };
}

async function createD1StagingDeviceRegistrationKey(businessId, options = {}) {
    const id = Number(businessId);
    if (!d1StagingBusinessIdAllowed(id)) throw Object.assign(new Error("D1 staging key creation is not enabled for this business"), { status: 403 });
    const rawKey = generateRegistrationKey();
    const expiresAt = options.expiresAt ? new Date(options.expiresAt) : new Date(Date.now() + 24 * 60 * 60 * 1000);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
        throw Object.assign(new Error("Registration key expiry must be in the future"), { status: 400 });
    }
    const deviceName = String(options.deviceName || "POS Device").trim().slice(0, 160) || "POS Device";
    const body = {
        keyHash: hashRegistrationKey(rawKey),
        keyHint: rawKey.slice(0, 4) + "…" + rawKey.slice(-4),
        deviceName,
        expiresAt: expiresAt.toISOString()
    };
    const result = options.request
        ? await fetchD1StagingPos(options.request, "pos/devices/registration-keys", "devices.edit", { method: "POST", body })
        : await fetchD1StagingAuth(id, "support/registration-keys", "auth.support.key.write", {
            method: "POST",
            body: { ...body, createdByUserId: options.createdByUserId ? Number(options.createdByUserId) : null }
        });
    if (result.status < 200 || result.status >= 300 || !result.body?.registrationKey) {
        throw Object.assign(new Error(result.body?.error || "D1 could not create the registration key"), { status: result.status || 502 });
    }
    return { ...result.body.registrationKey, rawKey };
}

async function registerDeviceFromKey(req, res) {
    try {
        const rawKey = String(req.body.registrationKey || '').trim();
        const deviceName = String(req.body.deviceName || 'POS Device').trim() || 'POS Device';
        const deviceType = String(req.body.deviceType || 'Web').trim() || 'Web';
        if (!rawKey) return res.status(400).json({ error: 'Registration key is required' });

        let deviceId = getCookie(req, 'cafe_device_id');
        if (!deviceId) deviceId = crypto.randomBytes(32).toString('hex');
        const keyHash = hashRegistrationKey(rawKey);
        if (d1StagingPublicEnabled()) {
        const staging = await fetchD1StagingPublicAuth('register-device', 'auth.public.device.register', {
                method: 'POST', body: {
                    keyHash,
                    deviceId,
                    deviceName,
                    deviceType,
                    ip: String(req.ip || '').slice(0, 100),
                    userAgent: String(req.headers['user-agent'] || '').slice(0, 512)
                }
            });
            if (staging.status >= 200 && staging.status < 300) {
                const businessId = Number(staging.body?.business?.id || staging.body?.device?.business_id || 0);
                if (!businessId || Number(staging.body?.device?.business_id) !== businessId || String(staging.body?.device?.device_id || '') !== deviceId) {
                    return res.status(502).json({ error: 'D1 returned mismatched device registration details.' });
                }
                d1OnboardedBusinessIds.add(businessId);
                setCookie(res, 'cafe_device_id', deviceId, { maxAge: 60 * 60 * 24 * 365, httpOnly: true, sameSite: 'None', secure: true });
                return res.status(201).json(staging.body);
            }
            if (staging.status !== 404) return res.status(staging.status >= 500 ? 502 : staging.status).json(staging.body || { error: 'Could not register this device in D1.' });
            if (localProductionD1Mode) return res.status(404).json({ error: 'Invalid registration key for an active Production D1 business.' });
        }
        let stagingUnavailable = false;
        for (const businessId of d1StagingAuthBusinessIds()) {
            const staging = await fetchD1StagingAuth(businessId, 'register-device', 'auth.device.register', {
                method: 'POST',
                body: {
                    keyHash,
                    deviceId,
                    deviceName,
                    deviceType,
                    ip: String(req.ip || '').slice(0, 100),
                    userAgent: String(req.headers['user-agent'] || '').slice(0, 512)
                }
            });
            if (staging.status === 404) continue;
            if (staging.status >= 200 && staging.status < 300) {
                const business = staging.body?.business || {};
                const device = staging.body?.device || {};
                if (Number(business.id) !== businessId || Number(device.business_id) !== businessId || String(device.device_id || '') !== deviceId) {
                    return res.status(502).json({ error: 'D1 returned mismatched device registration details.' });
                }
                setCookie(res, 'cafe_device_id', deviceId, { maxAge: 60 * 60 * 24 * 365, httpOnly: true, sameSite: 'None', secure: true });
                return res.status(201).json(staging.body);
            }
            if (staging.status >= 500) {
                stagingUnavailable = true;
                break;
            }
            return res.status(staging.status).json(staging.body || { error: 'Could not register this device in D1 staging.' });
        }

        if (localProductionD1Mode) {
            return res.status(stagingUnavailable ? 502 : 404).json({ error: stagingUnavailable
                ? 'Production D1 device registration is unavailable.'
                : 'Invalid registration key for the configured Production D1 businesses.' });
        }

        return await runSystemContext(async () => {
            const result = await pool.query(`
                SELECT k.*, l.status AS license_status, l.starts_at, l.expires_at, l.max_devices, b.business_name, b.business_code, b.active AS business_active
                FROM device_registration_keys k
                JOIN business_licenses l ON l.id=k.license_id
                JOIN businesses b ON b.id=k.business_id
                WHERE k.key_hash=$1
                LIMIT 1
            `, [keyHash]);
            const key = result.rows[0];
            if (!key) return res.status(stagingUnavailable ? 502 : 404).json({ error: stagingUnavailable ? 'D1 staging device registration is unavailable.' : 'Invalid registration key' });
            if (d1StagingBusinessIdAllowed(key.business_id)) {
                return res.status(stagingUnavailable ? 502 : 503).json({
                    error: stagingUnavailable ? 'D1 staging device registration is unavailable.' : 'This device registration key is not present in D1 staging yet.'
                });
            }
            if (key.status !== 'unused') return res.status(409).json({ error: 'This registration key has already been used or revoked' });
            if (key.expires_at && new Date(key.expires_at).getTime() < Date.now()) {
                await pool.query(`UPDATE device_registration_keys SET status='expired' WHERE id=$1`, [key.id]);
                return res.status(410).json({ error: 'This registration key has expired' });
            }
            if (!key.business_active) return res.status(403).json({ error: 'Business account is inactive' });
            if (key.license_status !== 'active' || new Date(key.expires_at).getTime() < Date.now()) {
                return res.status(403).json({ error: 'Business license is not active' });
            }

            const existing = await pool.query(`SELECT * FROM registered_devices WHERE device_id=$1 LIMIT 1`, [deviceId]);
            const count = await pool.query(`SELECT COUNT(*)::int AS count FROM registered_devices WHERE business_id=$1 AND status='active'`, [key.business_id]);
            const activeCount = Number(count.rows[0].count);

            if (existing.rows[0] && existing.rows[0].status === 'active') {
                return res.status(409).json({ error: 'This device is already registered to a business.' });
            }
            if (activeCount >= Number(key.max_devices)) {
                return res.status(409).json({ error: `Device limit reached (${key.max_devices})` });
            }

            let inserted;
            if (existing.rows[0]) {
                inserted = await pool.query(`
                    UPDATE registered_devices
                    SET business_id=$1,license_id=$2,device_name=$3,device_type=$4,status='active',registration_key_id=$5,
                        registered_at=CURRENT_TIMESTAMP,last_seen_at=CURRENT_TIMESTAMP,last_ip=$6,user_agent=$7,revoked_at=NULL,updated_at=CURRENT_TIMESTAMP
                    WHERE id=$8
                    RETURNING id,business_id,license_id,device_id,device_name,device_type,status,registered_at,last_seen_at
                `, [
                    key.business_id, key.license_id, deviceName, deviceType, key.id,
                    String(req.ip || ''), String(req.headers['user-agent'] || ''), existing.rows[0].id
                ]);
            } else {
                inserted = await pool.query(`
                    INSERT INTO registered_devices(
                        business_id,license_id,device_id,device_name,device_type,status,registration_key_id,last_ip,user_agent
                    ) VALUES($1,$2,$3,$4,$5,'active',$6,$7,$8)
                    RETURNING id,business_id,license_id,device_id,device_name,device_type,status,registered_at,last_seen_at
                `, [
                    key.business_id, key.license_id, deviceId, deviceName, deviceType, key.id,
                    String(req.ip || ''), String(req.headers['user-agent'] || '')
                ]);
            }

            await pool.query(`UPDATE device_registration_keys SET status='used',used_at=CURRENT_TIMESTAMP,used_device_id=$1 WHERE id=$2`, [inserted.rows[0].id, key.id]);

            setCookie(res, 'cafe_device_id', deviceId, { maxAge: 60 * 60 * 24 * 365, httpOnly: true, sameSite: 'None', secure: true });
            return res.json({
                success: true,
                business: { id:key.business_id, business_code:key.business_code, business_name:key.business_name },
                device: inserted.rows[0]
            });
        });
    } catch (e) {
        console.error('Device registration error:', e);
        return res.status(500).json({ error: 'Device registration failed' });
    }
}

// Public device registration — no user login required.
app.post('/api/public/device/register', registerDeviceFromKey);

// Support authentication and dashboard APIs live before the normal /api auth gate.
const SUPPORT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

async function createSupportSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(Date.now() + SUPPORT_SESSION_TTL_MS);
    await pool.query(`INSERT INTO support_sessions(token,token_hash,support_user_id,expires_at) VALUES($1,$1,$2,$3)`, [tokenHash,userId,expiresAt]);
    return { token, expiresAt: expiresAt.getTime() };
}

async function createD1SupportSession(userId) {
    const businessId = d1StagingAuthBusinessIds()[0];
    if (!businessId) throw Object.assign(new Error("D1 staging support authentication is unavailable."), { status: 503 });
    const token = `d1sup_${crypto.randomBytes(32).toString("hex")}`;
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(Date.now() + SUPPORT_SESSION_TTL_MS);
    const saved = await fetchD1StagingAuth(businessId, "system-support/session", "auth.support.login", {
        method: "POST", body: { supportUserId: Number(userId), tokenHash, expiresAt: expiresAt.toISOString() }
    });
    if (saved.status < 200 || saved.status >= 300) {
        throw Object.assign(new Error(saved.body?.error || "Could not save the Support session in D1."), { status: saved.status >= 500 ? 503 : saved.status });
    }
    return { token, expiresAt: expiresAt.getTime() };
}

async function getSupportSession(req) {
    let token = String(req.headers.authorization || '').startsWith('Bearer ')
        ? String(req.headers.authorization || '').slice(7).trim()
        : '';
    if (!token) token = getCookie(req, 'cafe_support_session') || '';
    if (!token) return null;
    const tokenHash = hashSessionToken(token);
    if (token.startsWith("d1sup_")) {
        const businessId = d1StagingAuthBusinessIds()[0];
        if (!businessId) throw Object.assign(new Error("D1 staging support authentication is unavailable."), { status: 503 });
        const result = await fetchD1StagingAuth(businessId, "system-support/session", "auth.support.login", { query: { token_hash: tokenHash } });
        if (result.status === 401 || result.status === 404) return null;
        if (result.status < 200 || result.status >= 300) throw Object.assign(new Error(result.body?.error || "D1 support session validation failed."), { status: result.status });
        return result.body?.session ? { ...result.body.session, d1Staging: true } : null;
    }
    const r = await pool.query(`SELECT s.token_hash AS token,s.support_user_id,s.expires_at,u.username,u.display_name FROM support_sessions s JOIN support_users u ON u.id=s.support_user_id WHERE s.token_hash=$1 LIMIT 1`, [tokenHash]);
    const row = r.rows[0];
    if (!row) return null;
    const expiresAt = new Date(row.expires_at).getTime();
    if (expiresAt < Date.now()) {
        await pool.query(`DELETE FROM support_sessions WHERE token_hash=$1`, [tokenHash]);
        return null;
    }
    return row;
}

async function supportAuth(req, res, next) {
    try {
        const session = await getSupportSession(req);
        if (!session) return res.status(401).json({ error: 'Support authentication required' });
        req.supportUser = session;
        if (/^\/api\/support\/network-monitoring(?:\/|$)/i.test(String(req.originalUrl || ""))) networkMonitoring?.noteAuthRead();
        next();
    } catch (e) {
        res.status(500).json({ error: 'Support authentication error' });
    }
}

const networkMonitoringSupportOwners = new Set(String(process.env.NETWORK_MONITORING_SUPPORT_USERNAMES || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
function isNetworkMonitoringOwner(user) { return networkMonitoringSupportOwners.has(String(user?.username || '').trim().toLowerCase()); }
networkMonitoring.registerRoutes(app, supportAuth, isNetworkMonitoringOwner);

app.post('/api/support/login', async (req,res)=>{
    try {
        const username=String(req.body.username||'').trim().toLowerCase();
        const password=String(req.body.password||'');
        if(!username||!password) return res.status(400).json({error:'Support username and password are required'});
        if(password.length>1024) return res.status(400).json({error:'Password must be 1024 characters or fewer'});
        const businessId=d1StagingAuthBusinessIds()[0];
        if(!businessId)return res.status(503).json({error:'D1 staging support authentication is not configured'});
        const identityKey=loginIdentityKey('support',0,username);
        const lockout=await fetchD1StagingAuth(businessId,'system-support/login-lockout','auth.support.login',{query:{identity_key:identityKey}});
        if(lockout.status<200||lockout.status>=300){
            console.warn('D1 support login lockout check failed',{status:Number(lockout.status)||0,error:String(lockout.body?.error||'').slice(0,200)||null});
            return res.status(503).json({error:'Could not check Support sign-in status in D1'});
        }
        const existingLockout=Number(lockout.body?.lockedUntil)||0;
        if(existingLockout){res.setHeader('Retry-After',String(Math.max(1,Math.ceil((existingLockout-Date.now())/1000))));return res.status(429).json({error:'Too many failed sign-in attempts. Try again later.'});}
        const lookup=await fetchD1StagingAuth(businessId,'system-support/login-user','auth.support.login',{method:'POST',body:{username}});
        if(lookup.status<200||lookup.status>=300)return res.status(503).json({error:'Could not load Support account from D1'});
        const user=lookup.body?.user;
        const passwordValid=user?.active?await verifyPassword(password,user.password_hash):false;
        if(!passwordValid){
            const failed=await fetchD1StagingAuth(businessId,'system-support/login-failure','auth.support.login',{method:'POST',body:{identityKey}});
            if(failed.status<200||failed.status>=300)return res.status(503).json({error:'Could not record the Support sign-in attempt in D1'});
            const lockedUntil=Number(failed.body?.lockedUntil)||0;
            if(lockedUntil){res.setHeader('Retry-After',String(Math.max(1,Math.ceil((lockedUntil-Date.now())/1000))));return res.status(429).json({error:'Too many failed sign-in attempts. Try again later.'});}
            return res.status(401).json({error:'Invalid support credentials'});
        }
        const cleared=await fetchD1StagingAuth(businessId,'system-support/login-failures','auth.support.login',{method:'DELETE',query:{identity_key:identityKey}});
        if(cleared.status<200||cleared.status>=300)return res.status(503).json({error:'Could not reset the Support sign-in status in D1'});
        const session=await createD1SupportSession(user.id);
        setCookie(res,'cafe_support_session',session.token,{maxAge:Math.floor(SUPPORT_SESSION_TTL_MS/1000),httpOnly:true,sameSite:'Lax',secure:true});
        res.json({success:true,user:{id:user.id,username:user.username,displayName:user.display_name},expiresAt:session.expiresAt});
    }catch(e){console.error('Support login error:',e);res.status(500).json({error:'Support login failed'});}
});

app.post('/api/support/logout', supportAuth, async(req,res)=>{
    try {
        if(req.supportUser.d1Staging){
            const businessId=d1StagingAuthBusinessIds()[0];
            const result=businessId?await fetchD1StagingAuth(businessId,'system-support/session','auth.support.login',{method:'DELETE',query:{token_hash:req.supportUser.token}}):{status:503};
            if(result.status<200||result.status>=300)return res.status(503).json({error:'Could not revoke the Support session in D1'});
        }else await pool.query(`DELETE FROM support_sessions WHERE token_hash=$1`,[req.supportUser.token]);
        clearCookie(res,'cafe_support_session'); res.json({success:true});
    }
    catch(e){res.status(500).json({error:'Support logout failed'});}
});

app.get('/api/support/me', supportAuth, async(req,res)=>res.json({user:{id:req.supportUser.support_user_id,username:req.supportUser.username,displayName:req.supportUser.display_name,canViewNetworkMonitoring:isNetworkMonitoringOwner(req.supportUser)},expiresAt:new Date(req.supportUser.expires_at).getTime()}));

app.get('/api/support/businesses', supportAuth, async(req,res)=>{
    try {
        const r = localProductionD1Mode ? { rows: [] } : await runSystemContext(() => pool.query(`
            SELECT b.id,b.id::text AS account_number,b.business_code,b.business_name,b.business_name AS business_brand_name,
                   b.id::text AS branch_id,b.business_code AS branch_code,b.business_name AS branch_name,
                   CONCAT_WS(', ',NULLIF(b.address,''),NULLIF(b.city,''),NULLIF(b.state,'')) AS address_line,
                   CASE WHEN b.active THEN 'Active' ELSE 'Inactive' END AS business_status,
                   CASE WHEN b.active THEN 'Active' ELSE 'Inactive' END AS branch_status,
                   b.business_type,b.owner_name,b.phone,b.email,b.address,b.city,b.state,b.active,b.created_at,
                   l.id AS license_id,l.plan,l.license_type,l.add_on,l.duration_months,l.status AS license_status,l.starts_at,l.expires_at,l.max_devices,
                   (SELECT COUNT(*)::int FROM registered_devices d WHERE d.business_id=b.id AND d.status='active') AS active_devices,
                   (SELECT COUNT(*)::int FROM app_users u WHERE u.business_id=b.id AND u.active=TRUE AND u.is_blocked=FALSE) AS active_users,
                   COALESCE(brand.show_powered_by_cafe_pilot,TRUE) AS show_powered_by_cafe_pilot
            FROM businesses b
            LEFT JOIN LATERAL (
                SELECT * FROM business_licenses bl WHERE bl.business_id=b.id ORDER BY bl.id DESC LIMIT 1
            ) l ON TRUE
            LEFT JOIN support_business_branding brand ON brand.business_id=b.id
            WHERE NOT (b.id = ANY($1::int[]))
            ORDER BY b.id DESC
        `, [d1StagingAuthBusinessIds()]));
        const businesses = r.rows.slice();
        for (const businessId of d1StagingAuthBusinessIds()) {
            const result = await fetchD1StagingAuth(businessId, "support/business-summary", "auth.support.view");
            if (result.status < 200 || result.status >= 300) {
                if (result.status === 404) continue;
                throw Object.assign(new Error(result.body?.error || "Could not load D1 business summary"), { status: 502 });
            }
            const source = result.body?.business;
            if (!source) continue;
            const license = result.body?.license || null;
            const addressLine = [source.address, source.city, source.state].map(value => String(value || "").trim()).filter(Boolean).join(", ");
            businesses.push({
                id: Number(source.id),
                account_number: String(source.id),
                business_code: source.business_code,
                business_name: source.business_name,
                business_brand_name: source.business_name,
                branch_id: String(source.id),
                branch_code: source.business_code,
                branch_name: source.business_name,
                address_line: addressLine,
                business_status: source.active ? "Active" : "Inactive",
                branch_status: source.active ? "Active" : "Inactive",
                business_type: source.business_type,
                owner_name: source.owner_name,
                phone: source.phone,
                email: source.email,
                address: source.address,
                city: source.city,
                state: source.state,
                active: Boolean(source.active),
                created_at: source.created_at,
                license_id: license?.id ?? null,
                plan: license?.plan ?? null,
                license_type: license?.license_type ?? null,
                add_on: license?.add_on ?? null,
                duration_months: license?.duration_months ?? null,
                license_status: license?.status ?? null,
                starts_at: license?.starts_at ?? null,
                expires_at: license?.expires_at ?? null,
                max_devices: license?.max_devices ?? null,
                active_devices: Number(result.body?.activeDevices || 0),
                active_users: Number(result.body?.activeUsers || 0),
                show_powered_by_cafe_pilot: result.body?.showPoweredByCafePilot !== false
            });
        }
        businesses.sort((a, b) => Number(b.id) - Number(a.id));
        res.json(businesses);
    } catch(e){console.error(e);res.status(e.status||500).json({error:e.message||'Failed to load businesses'});}
});

app.patch('/api/support/businesses/:id', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.id);
        const businessName=String(req.body.businessName||'').trim();
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Invalid business ID'});
        if(!businessName)return res.status(400).json({error:'Business name is required'});
        if(businessName.length>200)return res.status(400).json({error:'Business name must be 200 characters or fewer'});
        if(d1StagingBusinessIdAllowed(businessId)){
            const d1=await fetchD1StagingAuth(businessId,"support/business","auth.support.business.write",{method:"PATCH",body:{businessName}});
            return res.status(d1.status).json(d1.body);
        }
        const result=await runSystemContext(()=>pool.query(
            `UPDATE businesses SET business_name=$1 WHERE id=$2 RETURNING id,business_name`,
            [businessName,businessId]
        ));
        if(!result.rows.length)return res.status(404).json({error:'Business not found'});
        res.json({success:true,business:result.rows[0]});
    } catch(e){console.error(e);res.status(500).json({error:'Failed to update business name'});}
});

app.patch('/api/support/businesses/:id/branding', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.id);
        const show=req.body?.showPoweredByCafePilot;
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Invalid business ID'});
        if(typeof show!=='boolean')return res.status(400).json({error:'Choose whether Slash branding should be shown.'});
        if(d1StagingBusinessIdAllowed(businessId)){
            const d1=await fetchD1StagingAuth(businessId,"support/branding","auth.support.business.write",{method:"PATCH",body:{showPoweredByCafePilot:show}});
            return res.status(d1.status).json(d1.body);
        }
        const result=await runSystemContext(()=>pool.query(
            "INSERT INTO support_business_branding(business_id,show_powered_by_cafe_pilot,updated_at) SELECT id,$2,CURRENT_TIMESTAMP FROM businesses WHERE id=$1 ON CONFLICT (business_id) DO UPDATE SET show_powered_by_cafe_pilot=EXCLUDED.show_powered_by_cafe_pilot,updated_at=CURRENT_TIMESTAMP RETURNING show_powered_by_cafe_pilot",
            [businessId,show]
        ));
        if(!result.rows.length)return res.status(404).json({error:'Business not found'});
        res.json({success:true,showPoweredByCafePilot:result.rows[0].show_powered_by_cafe_pilot});
    } catch(e){console.error(e);res.status(500).json({error:'Failed to update invoice footer branding'});}
});

app.get('/api/support/businesses/:id/users', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.id);
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Invalid business ID'});
        if(d1StagingBusinessIdAllowed(businessId)){
            const d1=await fetchD1StagingAuth(businessId,"support/users","auth.support.view");
            return res.status(d1.status).json(d1.body);
        }
        const result=await runSystemContext(async()=>{
            const users=await pool.query(`
                SELECT u.id,u.display_name,u.username,u.profile_id,u.active,u.is_blocked,
                       u.blocked_at,u.block_reason,u.failed_login_attempts,u.created_at,
                       p.name AS profile_name,
                       u.permissions_override,
                       COALESCE(u.permissions_override,p.permissions,'{}'::jsonb) AS permissions
                FROM app_users u
                LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
                WHERE u.business_id=$1
                ORDER BY u.id
            `,[businessId]);
            const profiles=await pool.query(`
                SELECT id,name,description,permissions
                FROM access_profiles
                WHERE business_id=$1
                ORDER BY name
            `,[businessId]);
            return {users:users.rows,profiles:profiles.rows};
        });
        res.json(result);
    }catch(e){console.error('Support user list error:',e);res.status(500).json({error:'Failed to load business users'});}
});

app.patch('/api/support/businesses/:businessId/users/:userId/block', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.businessId),userId=Number(req.params.userId),blocked=req.body?.blocked;
        if(!Number.isInteger(businessId)||businessId<=0||!Number.isInteger(userId)||userId<=0)return res.status(400).json({error:'Invalid business or user ID'});
        if(typeof blocked!=='boolean')return res.status(400).json({error:'Choose whether to block or unblock this user'});
        if(d1StagingBusinessIdAllowed(businessId)){
            const d1=await fetchD1StagingAuth(businessId,`support/users/${userId}/block`,"auth.support.user.write",{method:"PATCH",body:{blocked,supportUserId:Number(req.supportUser.support_user_id)}});
            return res.status(d1.status).json(d1.body);
        }
        const updated=await runSystemContext(async()=>{
            const user=(await pool.query('SELECT id FROM app_users WHERE id=$1 AND business_id=$2',[userId,businessId])).rows[0];
            if(!user)return null;
            const row=(await pool.query(`
                UPDATE app_users
                SET is_blocked=$1::boolean,
                    failed_login_attempts=CASE WHEN $1::boolean THEN failed_login_attempts ELSE 0 END,
                    blocked_at=CASE WHEN $1::boolean THEN COALESCE(blocked_at,CURRENT_TIMESTAMP) ELSE NULL END,
                    blocked_by_user_id=NULL::integer,
                    blocked_by_support_user_id=CASE WHEN $1::boolean THEN $2::integer ELSE NULL::integer END,
                    block_reason=CASE WHEN $1::boolean THEN 'support'::varchar(32) ELSE NULL::varchar(32) END,
                    updated_at=CURRENT_TIMESTAMP
                WHERE id=$3::integer AND business_id=$4::integer
                RETURNING id,username,is_blocked,blocked_at,block_reason,failed_login_attempts
            `,[blocked,Number(req.supportUser.support_user_id),userId,businessId])).rows[0];
            if(blocked)await pool.query('DELETE FROM app_sessions WHERE user_id=$1 AND business_id=$2',[userId,businessId]);
            return row;
        });
        if(!updated)return res.status(404).json({error:'User not found in this business'});
        if(!blocked)await clearLoginFailures(loginIdentityKey('business',businessId,updated.username));
        res.json({success:true,user:updated});
    }catch(e){console.error('Support user block update failed:',e);res.status(500).json({error:'Failed to update the user sign-in block'});}
});

app.post('/api/support/businesses/:id/slash-ops/reset-password', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.id);
        const password=String(req.body?.password||'');
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Invalid business ID'});
        if(password.length<4||password.length>1024)return res.status(400).json({error:'Password must be at least 4 characters'});
        if(d1StagingBusinessIdAllowed(businessId)){
            const d1=await fetchD1StagingAuth(businessId,"support/slash-ops/reset-password","auth.support.user.write",{method:"POST",body:{passwordHash:await hashPassword(password)}});
            return res.status(d1.status).json(d1.body);
        }
        const result=await runSystemContext(async()=>{
            const user=(await pool.query(`
                SELECT u.id FROM app_users u
                JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
                WHERE u.business_id=$1 AND LOWER(p.name)='slash ops'
                ORDER BY u.id LIMIT 1
            `,[businessId])).rows[0];
            if(!user)return null;
            await pool.query(`UPDATE app_users SET password_hash=$1,active=TRUE,updated_at=CURRENT_TIMESTAMP WHERE id=$2 AND business_id=$3`,[await hashPassword(password),user.id,businessId]);
            await pool.query(`DELETE FROM app_sessions WHERE user_id=$1 AND business_id=$2`,[user.id,businessId]);
            return user.id;
        });
        if(!result)return res.status(404).json({error:'Slash ops user was not found for this business'});
        res.json({success:true});
    }catch(e){console.error('Slash ops password reset failed:',e);res.status(500).json({error:'Could not reset Slash ops password'});}
});

app.post('/api/support/businesses/:id/users', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.id);
        const displayName=String(req.body.displayName||'').trim();
        const username=String(req.body.username||'').trim().toLowerCase();
        const password=String(req.body.password||'');
        const profileId=req.body.profileId===null||req.body.profileId===undefined||req.body.profileId===''?null:Number(req.body.profileId);
        const active=req.body.active!==false;
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Invalid business ID'});
        if(!displayName||!username)return res.status(400).json({error:'Display name and username are required'});
        if(!/^[a-z0-9._-]{3,100}$/.test(username))return res.status(400).json({error:'Username may contain only letters, numbers, dot, underscore and hyphen'});
        if(password.length<6)return res.status(400).json({error:'Password must be at least 6 characters'});
        if(d1StagingBusinessIdAllowed(businessId)){
            let permissionsOverride=null;
            if(req.body.permissionsOverride!==undefined&&req.body.permissionsOverride!==null){
                if(typeof req.body.permissionsOverride!=='object'||Array.isArray(req.body.permissionsOverride))return res.status(400).json({error:'Custom permissions must be an object'});
                const allowed=new Set(ACCESS_MODULES_SERVER.flatMap(moduleKey=>ACCESS_ACTIONS_SERVER.map(action=>moduleKey+'.'+action)).concat(ACCESS_ORDER_PERMISSIONS_SERVER,ACCESS_FEATURE_PERMISSIONS_SERVER));
                permissionsOverride={};
                for(const key of allowed)permissionsOverride[key]=req.body.permissionsOverride[key]===true;
            }
            const d1=await fetchD1StagingAuth(businessId,"support/users","auth.support.user.write",{method:"POST",body:{
                displayName,username,passwordHash:await hashPassword(password),profileId,active,permissionsOverride
            }});
            return res.status(d1.status).json(d1.body);
        }
        const user=await runSystemContext(async()=>{
            let assignedProfileName=null;
            if(profileId!==null){
                const profile=(await pool.query('SELECT id,name FROM access_profiles WHERE id=$1 AND business_id=$2',[profileId,businessId])).rows[0];
                if(!profile)return null;
                assignedProfileName=profile.name;
            }
            if(String(assignedProfileName||'').toLocaleLowerCase()==='slash ops')throw Object.assign(new Error('Slash ops accounts are created automatically for each business'),{status:400});
            let permissionsOverride=null;
            if(req.body.permissionsOverride!==undefined&&req.body.permissionsOverride!==null){
                if(typeof req.body.permissionsOverride!=='object'||Array.isArray(req.body.permissionsOverride))throw Object.assign(new Error('Custom permissions must be an object'),{status:400});
                const allowed=new Set(ACCESS_MODULES_SERVER.flatMap(moduleKey=>ACCESS_ACTIONS_SERVER.map(action=>moduleKey+'.'+action)).concat(ACCESS_ORDER_PERMISSIONS_SERVER,ACCESS_FEATURE_PERMISSIONS_SERVER));
                permissionsOverride={};
                for(const key of allowed)permissionsOverride[key]=req.body.permissionsOverride[key]===true;
            }
            if(assignedProfileName==='Admin'&&permissionsOverride&&(!permissionsOverride['dashboard.view']||!permissionsOverride['access.view']||!permissionsOverride['access.edit']))throw Object.assign(new Error('Admin custom permissions must keep Dashboard and Access management available'),{status:400});
            const result=await pool.query(`
                INSERT INTO app_users(display_name,username,password_hash,profile_id,business_id,active,permissions_override)
                VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
                RETURNING id,display_name,username,profile_id,business_id,active,created_at,updated_at
            `,[displayName,username,await hashPassword(password),profileId,businessId,active,permissionsOverride===null?null:JSON.stringify(permissionsOverride)]);
            return result.rows[0];
        });
        if(!user)return res.status(400).json({error:'Permission profile must belong to the selected business'});
        res.status(201).json({success:true,user});
    }catch(e){
        if(e.code==='23505')return res.status(409).json({error:'A user with this username already exists in this business'});
        res.status(e.status||500).json({error:e.message||'Failed to add business user'});
    }
});

app.patch('/api/support/businesses/:businessId/users/:userId', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.businessId),userId=Number(req.params.userId);
        if(!Number.isInteger(businessId)||businessId<=0||!Number.isInteger(userId)||userId<=0)return res.status(400).json({error:'Invalid business or user ID'});
        if(d1StagingBusinessIdAllowed(businessId)){
            const body={};
            for(const key of ["displayName","username","active"])if(req.body[key]!==undefined)body[key]=req.body[key];
            if(req.body.profileId!==undefined)body.profileId=req.body.profileId===''?null:req.body.profileId;
            if(req.body.permissionsOverride!==undefined){
                if(req.body.permissionsOverride!==null&&(!req.body.permissionsOverride||typeof req.body.permissionsOverride!=='object'||Array.isArray(req.body.permissionsOverride)))return res.status(400).json({error:'Custom permissions must be an object'});
                if(req.body.permissionsOverride===null)body.permissionsOverride=null;
                else{
                    const allowed=new Set(ACCESS_MODULES_SERVER.flatMap(moduleKey=>ACCESS_ACTIONS_SERVER.map(action=>moduleKey+'.'+action)).concat(ACCESS_ORDER_PERMISSIONS_SERVER,ACCESS_FEATURE_PERMISSIONS_SERVER));
                    body.permissionsOverride={};
                    for(const key of allowed)body.permissionsOverride[key]=req.body.permissionsOverride[key]===true;
                }
            }
            const password=String(req.body.password||'');
            if(password&&password.length<6)return res.status(400).json({error:'Password must be at least 6 characters'});
            if(password)body.passwordHash=await hashPassword(password);
            const d1=await fetchD1StagingAuth(businessId,`support/users/${userId}`,"auth.support.user.write",{method:"PATCH",body});
            return res.status(d1.status).json(d1.body);
        }
        const result=await runSystemContext(async()=>{
            const current=(await pool.query(`
                SELECT u.*,p.name AS profile_name
                FROM app_users u
                LEFT JOIN access_profiles p ON p.id=u.profile_id AND p.business_id=u.business_id
                WHERE u.id=$1 AND u.business_id=$2
            `,[userId,businessId])).rows[0];
            if(!current)return null;
            if(String(current.profile_name||'').toLocaleLowerCase()==='slash ops')throw Object.assign(new Error('Use the dedicated Slash ops password reset action to manage this account'),{status:403});

            const displayName=req.body.displayName===undefined?current.display_name:String(req.body.displayName).trim();
            const username=req.body.username===undefined?current.username:String(req.body.username).trim().toLowerCase();
            const profileId=req.body.profileId===undefined?current.profile_id:(req.body.profileId===null||req.body.profileId===''?null:Number(req.body.profileId));
            let assignedProfileName=current.profile_name;
            const active=req.body.active===undefined?current.active:Boolean(req.body.active);
            const password=String(req.body.password||'');
            if(!displayName||!username)throw Object.assign(new Error('Display name and username are required'),{status:400});
            if(!/^[a-z0-9._-]{3,100}$/.test(username))throw Object.assign(new Error('Username may contain only letters, numbers, dot, underscore and hyphen'),{status:400});
            if(password&&password.length<6)throw Object.assign(new Error('Password must be at least 6 characters'),{status:400});
            if(profileId!==null){
                if(!Number.isInteger(profileId))throw Object.assign(new Error('Invalid permission profile'),{status:400});
                const profile=(await pool.query('SELECT id,name FROM access_profiles WHERE id=$1 AND business_id=$2',[profileId,businessId])).rows[0];
                if(!profile)throw Object.assign(new Error('Permission profile must belong to the selected business'),{status:400});
                assignedProfileName=profile.name;
            }
            if(String(assignedProfileName||'').toLocaleLowerCase()==='slash ops')throw Object.assign(new Error('Slash ops accounts are created automatically for each business'),{status:400});

            let permissionsOverride=current.permissions_override;
            if(req.body.permissionsOverride!==undefined){
                if(req.body.permissionsOverride===null)permissionsOverride=null;
                else if(!req.body.permissionsOverride||typeof req.body.permissionsOverride!=='object'||Array.isArray(req.body.permissionsOverride)){
                    throw Object.assign(new Error('Custom permissions must be an object'),{status:400});
                }else{
                    const allowed=new Set(ACCESS_MODULES_SERVER.flatMap(moduleKey=>ACCESS_ACTIONS_SERVER.map(action=>moduleKey+'.'+action)).concat(ACCESS_ORDER_PERMISSIONS_SERVER,ACCESS_FEATURE_PERMISSIONS_SERVER));
                    permissionsOverride={};
                    for(const key of allowed)permissionsOverride[key]=req.body.permissionsOverride[key]===true;
                }
            }
            if(assignedProfileName==='Admin'&&permissionsOverride&&(!permissionsOverride['dashboard.view']||!permissionsOverride['access.view']||!permissionsOverride['access.edit']))throw Object.assign(new Error('Admin custom permissions must keep Dashboard and Access management available'),{status:400});

            if(current.is_owner&&(!active||profileId!==current.profile_id))throw Object.assign(new Error('The business owner account must remain active and assigned to its current access profile'),{status:400});

            const updated=(await pool.query(`
                UPDATE app_users
                SET display_name=$1,username=$2,profile_id=$3,active=$4,
                    password_hash=CASE WHEN $5::text IS NULL THEN password_hash ELSE $5 END,
                    permissions_override=$6::jsonb,updated_at=CURRENT_TIMESTAMP
                WHERE id=$7 AND business_id=$8
                RETURNING id,display_name,username,profile_id,business_id,active,created_at,updated_at
            `,[displayName,username,profileId,active,password?await hashPassword(password):null,permissionsOverride===null?null:JSON.stringify(permissionsOverride),userId,businessId])).rows[0];
            if(password||!active)await pool.query('DELETE FROM app_sessions WHERE user_id=$1 AND business_id=$2',[userId,businessId]);
            return updated;
        });
        if(!result)return res.status(404).json({error:'User not found in this business'});
        res.json({success:true,user:result});
    }catch(e){
        if(e.code==='23505')return res.status(409).json({error:'A user with this username already exists in this business'});
        res.status(e.status||500).json({error:e.message||'Failed to update business user'});
    }
});

app.post('/api/support/businesses/:id/licenses', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.id);
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Invalid business ID'});
        const rawType=req.body.licenseType===undefined?req.body.plan:req.body.licenseType;
        const {licenseType,addOn}=normalizeSupportLicenseSelection(rawType,req.body.addOn);
        const {durationMonths}=normalizeSupportLicenseTerm(licenseType,req.body.durationMonths,'Sales');
        const status=String(req.body.status||'active');
        if(!['active','suspended','revoked','expired'].includes(status))return res.status(400).json({error:'Invalid license status'});
        const startsAt=req.body.startsAt?new Date(req.body.startsAt):new Date();
        const legacyExpiry=req.body.licenseType===undefined&&req.body.durationMonths===undefined&&req.body.expiresAt!==undefined;
        const expiresAt=legacyExpiry?new Date(req.body.expiresAt):addUtcMonthsClamped(startsAt,durationMonths);
        const maxDevices=Number(req.body.maxDevices||1);
        if(!Number.isInteger(maxDevices)||maxDevices<1)return res.status(400).json({error:'Max devices must be a positive whole number'});
        if (!Number.isFinite(startsAt.getTime()) || !Number.isFinite(expiresAt.getTime()) || expiresAt<=startsAt) return res.status(400).json({error:'Invalid license dates'});
        if (d1StagingBusinessIdAllowed(businessId)) {
            const d1 = await fetchD1StagingAuth(businessId, "support/licenses", "auth.support.license.write", {
                method: "POST",
                body: {
                    licenseType, addOn, durationMonths, status,
                    startsAt: startsAt.toISOString(), expiresAt: expiresAt.toISOString(), maxDevices,
                    notes: String(req.body.notes||'').trim()||null,
                    createdBySupportUserId: Number(req.supportUser.support_user_id)
                }
            });
            if (d1.status < 200 || d1.status >= 300) return res.status(d1.status).json(d1.body);
            return res.status(201).json(d1.body);
        }
        const result=await runSystemContext(async()=>{
            await pool.query(`UPDATE business_licenses SET status='revoked',revoked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE business_id=$1 AND status='active'`,[businessId]);
            return pool.query(`INSERT INTO business_licenses(business_id,plan,license_type,add_on,duration_months,status,starts_at,expires_at,max_devices,notes,created_by_support_user_id) VALUES($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,[businessId,licenseType,addOn,durationMonths,status,startsAt,expiresAt,maxDevices,String(req.body.notes||'').trim()||null,Number(req.supportUser.support_user_id)]);
        });
        res.status(201).json({success:true,license:result.rows[0]});
    }catch(e){res.status(e.status||500).json({error:e.message||'Failed to issue license'});}
});

app.patch('/api/support/licenses/:id', supportAuth, async(req,res)=>{
    try {
        const id=Number(req.params.id);
        const businessId=Number(req.query.businessId);
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Business ID is required'});
        const useD1=d1StagingBusinessIdAllowed(businessId);
        let current;
        if(useD1) {
            const d1Current=await fetchD1StagingAuth(businessId, `support/licenses/${id}`, "auth.support.view");
            if(d1Current.status<200||d1Current.status>=300)return res.status(d1Current.status).json(d1Current.body);
            current=d1Current.body?.license;
        } else {
            current=(await runSystemContext(()=>pool.query(`SELECT * FROM business_licenses WHERE id=$1`,[id]))).rows[0];
        }
        if(!current)return res.status(404).json({error:'License not found'});
        const status=req.body.status===undefined?current.status:String(req.body.status);
        const rawType=req.body.licenseType===undefined
            ? (req.body.plan===undefined?(current.license_type||current.plan):req.body.plan)
            : req.body.licenseType;
        const {licenseType,addOn}=normalizeSupportLicenseSelection(rawType,req.body.addOn,current.license_type||current.plan||'Sales',current.add_on);
        const {durationMonths}=normalizeSupportLicenseTerm(licenseType,req.body.durationMonths,licenseType,current.duration_months);
        const maxDevices=req.body.maxDevices===undefined?current.max_devices:Number(req.body.maxDevices);
        const startsAt=req.body.startsAt===undefined?current.starts_at:new Date(req.body.startsAt);
        const legacyExpiry=req.body.licenseType===undefined&&req.body.durationMonths===undefined&&req.body.expiresAt!==undefined;
        const termChanged=req.body.licenseType!==undefined||req.body.durationMonths!==undefined||req.body.plan!==undefined||req.body.startsAt!==undefined;
        const expiresAt=legacyExpiry?new Date(req.body.expiresAt):(termChanged?addUtcMonthsClamped(new Date(startsAt),durationMonths):current.expires_at);
        if(!['active','suspended','revoked','expired'].includes(status))return res.status(400).json({error:'Invalid license status'});
        if(!Number.isInteger(maxDevices)||maxDevices<1)return res.status(400).json({error:'Max devices must be a positive whole number'});
        if(!Number.isFinite(new Date(startsAt).getTime())||!Number.isFinite(new Date(expiresAt).getTime())||new Date(expiresAt)<=new Date(startsAt))return res.status(400).json({error:'Expiry must be after start date'});
        if(useD1) {
            if(Number(current.business_id)!==businessId)return res.status(404).json({error:'License not found'});
            const d1=await fetchD1StagingAuth(businessId, `support/licenses/${id}`, "auth.support.license.write", {
                method:"PATCH",
                body:{
                    licenseType,addOn,durationMonths,status,
                    startsAt:new Date(startsAt).toISOString(),expiresAt:new Date(expiresAt).toISOString(),
                    maxDevices,notes:req.body.notes===undefined?current.notes:(String(req.body.notes||'').trim()||null)
                }
            });
            return res.status(d1.status).json(d1.body);
        }
        const r=await runSystemContext(()=>pool.query(`UPDATE business_licenses SET plan=$1,license_type=$1,add_on=$2,duration_months=$3,status=$4,starts_at=$5,expires_at=$6,max_devices=$7,notes=$8,updated_at=CURRENT_TIMESTAMP,revoked_at=CASE WHEN $4='revoked' THEN COALESCE(revoked_at,CURRENT_TIMESTAMP) ELSE NULL END WHERE id=$9 RETURNING *`,[licenseType,addOn,durationMonths,status,startsAt,expiresAt,maxDevices,req.body.notes===undefined?current.notes:(String(req.body.notes||'').trim()||null),id]));
        res.json({success:true,license:r.rows[0]});
    }catch(e){res.status(e.status||500).json({error:e.message||'Failed to update license'});}
});

app.get('/api/support/businesses/:id/devices', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.id);
        if(d1StagingBusinessIdAllowed(businessId)) {
            const d1=await fetchD1StagingAuth(businessId,"support/devices","auth.support.view");
            if(d1.status<200||d1.status>=300)return res.status(d1.status).json(d1.body);
            return res.json(Array.isArray(d1.body)?d1.body:[]);
        }
        const r=await runSystemContext(()=>pool.query(`SELECT d.id,d.business_id,d.device_id,d.device_name,d.device_type,d.status,d.registered_at,d.last_seen_at,d.last_ip,d.user_agent,l.plan,l.status AS license_status,l.expires_at FROM registered_devices d LEFT JOIN business_licenses l ON l.id=d.license_id WHERE d.business_id=$1 ORDER BY d.id DESC`,[businessId]));
        res.json(r.rows);
    }catch(e){res.status(500).json({error:'Failed to load devices'});}
});

app.post('/api/support/businesses/:id/registration-keys', supportAuth, async(req,res)=>{
    try {
        const businessId=Number(req.params.id);
        const options={deviceName:String(req.body.deviceName||'POS Device').trim()||'POS Device',createdByType:'support',createdByUserId:req.supportUser.support_user_id,expiresAt:req.body.expiresAt?new Date(req.body.expiresAt):new Date(Date.now()+24*60*60*1000)};
        const key=d1StagingBusinessIdAllowed(businessId)
            ? await createD1StagingDeviceRegistrationKey(businessId,options)
            : await createDeviceRegistrationKey(businessId,options);
        res.status(201).json({success:true,registrationKey:key});
    }catch(e){res.status(e.status||400).json({error:e.message||'Failed to generate registration key'});}
});

app.post('/api/support/devices/:id/revoke', supportAuth, async(req,res)=>{
    try {
        const id=Number(req.params.id);
        const businessId=Number(req.query.businessId);
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Business ID is required'});
        if(d1StagingBusinessIdAllowed(businessId)) {
            const d1=await fetchD1StagingAuth(businessId,`support/devices/${id}/revoke`,"auth.support.device.write",{method:"POST"});
            return res.status(d1.status).json(d1.body);
        }
        const r=await runSystemContext(()=>pool.query(`UPDATE registered_devices SET status='revoked',revoked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING id,business_id,device_name,status,revoked_at`,[id]));
        if(!r.rows.length)return res.status(404).json({error:'Device not found'});
        res.json({success:true,device:r.rows[0]});
    }catch(e){res.status(500).json({error:'Failed to revoke device'});}
});

app.delete('/api/support/devices/:id', supportAuth, async(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'Invalid device ID'});
    try {
        const businessId=Number(req.query.businessId);
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Business ID is required'});
        if(d1StagingBusinessIdAllowed(businessId)) {
            const d1=await fetchD1StagingAuth(businessId,`support/devices/${id}`,"auth.support.device.write",{method:"DELETE"});
            return res.status(d1.status).json(d1.body);
        }
        const result=await runSystemContext(()=>pool.query(`
            WITH removed AS (
                DELETE FROM registered_devices
                WHERE id=$1 AND status='revoked'
                RETURNING id,business_id,device_name
            ), detached_keys AS (
                UPDATE device_registration_keys
                SET used_device_id=NULL
                WHERE used_device_id=$1 AND EXISTS (SELECT 1 FROM removed)
                RETURNING id
            )
            SELECT id,business_id,device_name FROM removed
        `,[id]));
        if(!result.rows.length){
            const existing=await runSystemContext(()=>pool.query(`SELECT status FROM registered_devices WHERE id=$1 LIMIT 1`,[id]));
            if(!existing.rows.length)return res.status(404).json({error:'Device not found'});
            return res.status(409).json({error:'Only revoked devices can be deleted. Revoke the device first.'});
        }
        res.json({success:true,device:result.rows[0]});
    }catch(e){
        console.error('Support device deletion error:',e);
        res.status(500).json({error:'Failed to delete revoked device'});
    }
});

app.post('/api/support/registration-keys/:id/revoke', supportAuth, async(req,res)=>{
    try {
        const id=Number(req.params.id);
        const businessId=Number(req.query.businessId);
        if(!Number.isInteger(businessId)||businessId<=0)return res.status(400).json({error:'Business ID is required'});
        if(d1StagingBusinessIdAllowed(businessId)) {
            const d1=await fetchD1StagingAuth(businessId,`support/registration-keys/${id}/revoke`,"auth.support.key.write",{method:"POST"});
            return res.status(d1.status).json(d1.body);
        }
        const r=await runSystemContext(()=>pool.query(`UPDATE device_registration_keys SET status='revoked' WHERE id=$1 AND status='unused' RETURNING id,business_id,key_hint,status`,[id]));
        if(!r.rows.length)return res.status(404).json({error:'Unused registration key not found'});
        res.json({success:true,key:r.rows[0]});
    }catch(e){res.status(500).json({error:'Failed to revoke registration key'});}
});

// =====================================================
// BUSINESS ADMIN DEVICE APIs
// =====================================================
app.get('/api/devices', async(req,res)=>{
    try {
        const businessId=Number(req.user.business_id);
        const [devices,license]=await Promise.all([
            pool.query(`SELECT id,device_name,device_type,status,registered_at,last_seen_at,last_ip FROM registered_devices WHERE business_id=$1 ORDER BY id DESC`,[businessId]),
            getEffectiveLicense(businessId)
        ]);
        res.json({businessId,devices:devices.rows,license});
    }catch(e){res.status(500).json({error:'Failed to load device information'});}
});

app.post('/api/devices/registration-keys', async(req,res)=>{
    try {
        const key=await createDeviceRegistrationKey(Number(req.user.business_id),{deviceName:String(req.body.deviceName||'POS Device').trim()||'POS Device',createdByType:'admin',createdByUserId:req.user.id,expiresAt:req.body.expiresAt?new Date(req.body.expiresAt):new Date(Date.now()+24*60*60*1000)});
        res.status(201).json({success:true,registrationKey:key});
    }catch(e){res.status(400).json({error:e.message||'Failed to generate registration key'});}
});

app.post('/api/devices/:id/revoke', async(req,res)=>{
    try {
        const id=Number(req.params.id);
        const businessId=Number(req.user.business_id);
        const r=await pool.query(`UPDATE registered_devices SET status='revoked',revoked_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND business_id=$2 RETURNING id,device_name,status,revoked_at`,[id,businessId]);
        if(!r.rows.length)return res.status(404).json({error:'Device not found'});
        res.json({success:true,device:r.rows[0]});
    }catch(e){res.status(500).json({error:'Failed to revoke device'});}
});

app.get('/api/license/status', async(req,res)=>{
    try { const license=await getEffectiveLicense(Number(req.user.business_id)); const count=await pool.query(`SELECT COUNT(*)::int AS count FROM registered_devices WHERE business_id=$1 AND status='active'`,[Number(req.user.business_id)]); res.json({license,activeDevices:Number(count.rows[0].count)}); }
    catch(e){res.status(500).json({error:'Failed to read license status'});}
});

// =====================================================
// PERFORMANCE INDEXES
// =====================================================
async function ensurePerformanceIndexes() {
    const statements = [
        `CREATE INDEX IF NOT EXISTS idx_orders_business_created_at ON orders(business_id, created_at DESC)`,
        `CREATE INDEX IF NOT EXISTS idx_orders_cancelled_report ON orders(business_id,cancelled_at DESC) WHERE status='Cancelled'`,
        `CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id)`,
        "CREATE INDEX IF NOT EXISTS idx_payments_order_business_status ON payments(order_id,business_id,payment_status)",
        `CREATE INDEX IF NOT EXISTS idx_customers_business_created_at ON customers(business_id, created_at DESC)`,
        `CREATE INDEX IF NOT EXISTS idx_reservations_business_created_at ON reservations(business_id, created_at DESC)`,
        `CREATE INDEX IF NOT EXISTS idx_kot_business_created_at ON kot(business_id, created_at DESC)`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_kot_order_item_unique ON kot(business_id,order_item_id) WHERE order_item_id IS NOT NULL`,
        `CREATE INDEX IF NOT EXISTS idx_payments_business_created_at ON payments(business_id, created_at DESC)`,
        `CREATE INDEX IF NOT EXISTS idx_menu_business_available ON menu(business_id, available)`,
        `CREATE INDEX IF NOT EXISTS idx_menu_categories_business_active ON menu_categories(business_id, active)`,
        `CREATE INDEX IF NOT EXISTS idx_app_sessions_user_business ON app_sessions(user_id, business_id)`,
        `CREATE INDEX IF NOT EXISTS idx_registered_devices_business_status ON registered_devices(business_id, status)`,
        `CREATE INDEX IF NOT EXISTS idx_business_licenses_business_status ON business_licenses(business_id, status)`
    ];
    for (const sql of statements) {
        try { await runSystemContext(() => pool.query(sql)); }
        catch (error) { console.warn('⚠️ Performance index skipped:', error.message); }
    }
}

// =====================================================
// START SERVER / DATABASE MIGRATIONS
// =====================================================
async function assertSafeRlsDatabaseRole() {
    const result = await rawPoolQuery("SELECT current_user AS role_name, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname=current_user LIMIT 1");
    const role = result.rows[0];
    if (!role || role.rolsuper || role.rolbypassrls) {
        throw new Error('The application database role must not have SUPERUSER or BYPASSRLS privileges; use a restricted runtime role.');
    }
}

async function verifyTenantRlsPolicies() {
    const ownerColumn = await rawPoolQuery(`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='app_users' AND column_name='is_owner'
        LIMIT 1
    `);
    if (!ownerColumn.rows.length) throw new Error('The is_owner security migration is missing; run the database migration before serving requests.');
    const requiredTables = [...TENANT_TABLES_PHASE_2A, 'businesses', 'app_users', 'access_profiles', 'business_licenses', 'registered_devices', 'device_registration_keys'];
    const result = await rawPoolQuery(
        `WITH required(relname) AS (SELECT unnest($1::text[]))
         SELECT r.relname
         FROM required r
         LEFT JOIN pg_class c ON c.relname=r.relname AND c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
         LEFT JOIN pg_policies p ON p.schemaname='public' AND p.tablename=r.relname AND p.policyname='tenant_isolation'
         WHERE c.oid IS NULL OR NOT c.relrowsecurity OR NOT c.relforcerowsecurity
            OR p.policyname IS NULL OR p.qual IS NULL OR p.with_check IS NULL
            OR POSITION('app.business_id' IN p.qual)=0 OR POSITION('app.system_mode' IN p.qual)=0
            OR POSITION('app.business_id' IN p.with_check)=0 OR POSITION('app.system_mode' IN p.with_check)=0
         ORDER BY r.relname`,
        [requiredTables]
    );
    if (result.rows.length) {
        throw new Error('Tenant RLS is missing or not forced for: ' + result.rows.map(row => row.relname).join(', '));
    }
}
async function startServer() {

    try {

        // System context is allowed only while the one-off schema migration runs.
        tenantSystemMode = true;

        if (localProductionD1Mode) {
            console.log("Local Production D1 mode: skipping PostgreSQL startup and migrations");
            const activeBusinessCount = await refreshD1StagingAuthBusinessIds();
            console.log(`Loaded ${activeBusinessCount} active business(es) from Production D1`);
            systemBusinessId = 1;
            tenantSystemMode = false;
            const localHttpServer = app.listen(PORT, "127.0.0.1", () =>
                console.log("Slash POS local Production D1 server running on http://127.0.0.1:" + PORT)
            );
            const stopLocalServer = () => localHttpServer.close(() => { networkMonitoring?.flush().catch(() => {}); });
            process.once("SIGTERM", stopLocalServer);
            process.once("SIGINT", stopLocalServer);
            return;
        }

        if (process.env.CAFE_POS_LOCAL_MODE === "true") {
            console.log("Local D1 mode: skipping PostgreSQL production-schema migrations");
            await assertSafeRlsDatabaseRole();
            console.log("✅ Local PostgreSQL role is not SUPERUSER/BYPASSRLS");
            systemBusinessId = 1;
            tenantSystemMode = false;
            const localHttpServer = app.listen(PORT, "127.0.0.1", () =>
                console.log("Slash POS local D1 server running on http://127.0.0.1:" + PORT)
            );
            const stopLocalServer = () => localHttpServer.close(() => { networkMonitoring?.flush().catch(() => {}); });
            process.once("SIGTERM", stopLocalServer);
            process.once("SIGINT", stopLocalServer);
            return;
        }

        console.log('🚀 Phase 2A startup: initializing database');
        await assertSafeRlsDatabaseRole();
        console.log('✅ Application database role is not SUPERUSER/BYPASSRLS');
        await rawPoolQuery(`CREATE TABLE IF NOT EXISTS api_rate_limits (
            bucket_key VARCHAR(64) PRIMARY KEY,
            scope VARCHAR(80) NOT NULL,
            window_started_at TIMESTAMPTZ NOT NULL,
            hit_count INTEGER NOT NULL DEFAULT 0
        )`);
        await ensureLoginAttemptTable();
        console.log('1/7 ensureBusinessTable');
        await ensureBusinessTable();
        console.log('✅ ensureBusinessTable complete');
        const systemBusiness = await runSystemContext(() => pool.query(`SELECT id FROM businesses ORDER BY id LIMIT 1`));
        systemBusinessId = Number(systemBusiness.rows[0]?.id || 0) || null;
        if (!systemBusinessId) throw new Error("No business exists after business initialization");

        console.log('2/7 ensureInvoiceTables');
        await ensureInvoiceTables();
        console.log('✅ ensureInvoiceTables complete');
        console.log('3/7 ensureSettingsTable');
        await ensureSettingsTable();
        console.log('✅ ensureSettingsTable complete');
        console.log('4/7 ensureAccessTables');
        await ensureAccessTables();
        console.log('✅ ensureAccessTables complete');
        console.log('5/7 ensureBusinessTables');
        await ensureBusinessTables();
        console.log('✅ ensureBusinessTables complete');
        await ensurePrinterTable();
        console.log('6/10 ensureTenantIsolationPhase2A');
        await ensureTenantIsolationPhase2A();
        console.log('✅ ensureTenantIsolationPhase2A complete');
        await backfillOrderBillingSettingsSnapshots();
        console.log('✅ Existing orders have frozen bill settings');
        console.log('7/10 ensurePhase2BAuthIsolation');
        await ensurePhase2BAuthIsolation();
        console.log('✅ ensurePhase2BAuthIsolation complete');
        await ensureBusinessOwnerFlags();
        console.log('✅ Business owner flags initialized');
        await ensureSlashOpsAccounts();
        console.log('✅ Slash ops accounts initialized for every business');
        console.log('7b/10 ensurePerformanceIndexes');
        await ensurePerformanceIndexes();
        console.log('✅ ensurePerformanceIndexes complete');
        console.log('8/10 ensureLicenseTables');
        await ensureLicenseTables();
        console.log('✅ ensureLicenseTables complete');
        console.log('9/10 ensureSessionTable');
        await ensureSessionTable();
        console.log('✅ ensureSessionTable complete');
        await verifyTenantRlsPolicies();
        console.log('✅ Required tenant tables have forced RLS policies');

        tenantSystemMode = false;

       if (!process.env.VERCEL && process.env.MIGRATE_ONLY !== 'true') {
        const onLocalServerListening = () =>
            console.log("Slash POS server running on http://localhost:" + PORT);
        const localHttpServer = process.env.CAFE_POS_LOCAL_MODE === "true"
            ? app.listen(PORT, "127.0.0.1", onLocalServerListening)
            : app.listen(PORT, onLocalServerListening);
        const stopLocalServer = () => localHttpServer.close(() => { networkMonitoring?.flush().catch(() => {}); });
        process.once('SIGTERM', stopLocalServer);
        process.once('SIGINT', stopLocalServer);
       } else if (process.env.MIGRATE_ONLY === 'true') {
        console.log('✅ Database migration-only run complete');
       }

    } catch (error) {

        console.error(
            "❌ Failed to initialize database:",
            error
        );

        process.exit(1);

    }

}

// Vercel production fast path: migrations are NOT part of request startup.
// Keep RUN_DB_MIGRATIONS=false/unset in normal production deployments.
// For a deliberate one-off migration, use MIGRATE_ONLY=true locally against
// the intended database instead of making every Vercel request wait.
const shouldRunStartupMigrations =
    !process.env.VERCEL || String(process.env.RUN_DB_MIGRATIONS || '').toLowerCase() === 'true';

const startupPromise = shouldRunStartupMigrations ? startServer() : Promise.resolve();
const runtimeRlsVerification = process.env.VERCEL && !shouldRunStartupMigrations
    ? assertSafeRlsDatabaseRole()
        .then(() => verifyTenantRlsPolicies())
        .then(async () => {
            try { await ensureLoginAttemptTable(); }
            catch (error) { persistentPublicRateLimitAvailable = false; persistentLoginLockoutAvailable = false; console.warn('Persistent rate limits or login lockout table unavailable; using process-local fallbacks:', error.message); }
            tenantSystemMode = false;
        })
    : Promise.resolve();

if (process.env.VERCEL) {
    if (shouldRunStartupMigrations) {
        console.warn('⚠️ RUN_DB_MIGRATIONS=true: Vercel requests will wait for migrations. Disable it after a one-off migration.');
    } else {
        console.log('⚡ Vercel production fast boot: database migrations skipped in request startup.');
    }

    module.exports = async function handler(req, res) {
        try {
            await startupPromise;
            await runtimeRlsVerification;
        } catch (error) {
            console.error('Runtime tenant security verification failed:', error.message);
            return res.status(503).json({ error: 'Database security configuration is incomplete. Apply the tenant migrations and use a role without BYPASSRLS.' });
        }
        return app(req, res);
    };
}
