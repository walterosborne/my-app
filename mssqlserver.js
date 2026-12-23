import { standardScopes } from './standardScopes.js';
import { registerImprovementRoutes } from './improvementRoutes.js';
import { canAccessAudit, canEditAudit, canManageAudit, canViewAuditByProgram, parseNumberArray, readOrgViewAccess } from './auditAccess.js';
import express from 'express';
import sql from 'mssql';
import cors from 'cors';
import multer from 'multer';
import crypto from 'crypto';
import archiver from 'archiver';
import nodemailer from 'nodemailer';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEntraIdentity, getForwardedAccessToken } from './entraIdentity.js';
import { getAppRootFromImportMetaUrl, loadRuntimeEnv } from './runtime-env.js';
import { getDatabaseSchemaForHost, getEnvironmentModeForHost, normalizeEnvironmentHost, PRODUCTION_HOST, PRODUCTION_SCHEMA } from './environment-config.js';
import { registerFoeAuditRoutes } from './foeAuditRoutes.js';

// OpenShift owns its environment via Secret/Deployment env vars.
// Locally, .env is authoritative even if Windows already defines the same keys.
// This runs BEFORE database connections or the local Entra fallback are set up.
const runningInKubernetes = Boolean(process.env.KUBERNETES_SERVICE_HOST);
// Local server defaults to development even if Windows inherited NODE_ENV=production.
// A deliberate NODE_ENV value in the repository-root .env then overrides this.
if (!runningInKubernetes) process.env.NODE_ENV = 'development';
const runtimeEnv = loadRuntimeEnv({
    appRoot: getAppRootFromImportMetaUrl(import.meta.url),
    mode: runningInKubernetes ? 'production' : 'development',
    loadFiles: !runningInKubernetes,
    overrideProcessEnv: !runningInKubernetes,
    envFileLast: !runningInKubernetes
});
// Static ESM imports run before the statements above. Import SMTP settings
// only AFTER .env is loaded so even an older local smtpConfig.js that reads
// process.env at module initialization sees the correct values.
const { default: smtpConfig } = await import('./smtpConfig.js');
// Fail at startup if OpenShift has not explicitly chosen its audit schema.
const configuredEnvironmentMode = getEnvironmentModeForHost();
const configuredAuditSchema = getDatabaseSchemaForHost();

// The environment banner and database schema are driven by the same NGAT_ENV
// value. Fail closed if those ever disagree: a development banner must mean
// every environment-scoped audit/FOE write is going to [dev], never [dbo].
const expectedAuditSchemaByMode = {
    dev: 'dev',
    stg: 'stag',
    prod: 'dbo'
};
const expectedAuditSchema = expectedAuditSchemaByMode[configuredEnvironmentMode];
if (!expectedAuditSchema || configuredAuditSchema !== expectedAuditSchema) {
    throw new Error(
        `Unsafe NGAT environment/schema configuration: mode=${configuredEnvironmentMode}, schema=${configuredAuditSchema}, expected=${expectedAuditSchema || '<unknown>'}`
    );
}
console.log('[NGAT ENV] Audit/FOE mode/schema:', configuredEnvironmentMode, configuredAuditSchema);
const auditDbServer = process.env.auditserver || '';
const auditDbDatabase = process.env.auditdb || '';
const auditDbUser = process.env.audituser || '';
const auditDbPassword = process.env.auditpassword || '';
const rosterDbServer = process.env.server || '';
const rosterDbDatabase = process.env.database || '';
const rosterDbUser = process.env.user || '';
const rosterDbPassword = process.env.password || '';

console.log(`[NGAT ENV] source: ${runningInKubernetes ? 'Kubernetes Deployment / Secrets' : 'local env files (last .env wins over OS env)'}`);
console.log(`[NGAT ENV] loaded env files: ${runtimeEnv.loadedFiles.length ? runtimeEnv.loadedFiles.join(', ') : '<none>'}`);
console.log('[NGAT AUTH] local fallback:', process.env.NODE_ENV !== 'production'
    && configuredEnvironmentMode === 'dev'
    && Boolean(process.env.NGAT_DEV_EMPLOYEE_ID)
    ? 'enabled on localhost'
    : 'disabled');
console.log('[NGAT ENV] mssqlserver.js env present =', {
    auditserver: Boolean(process.env.auditserver),
    auditdb: Boolean(process.env.auditdb),
    audituser: Boolean(process.env.audituser),
    auditpassword: Boolean(process.env.auditpassword),
    server: Boolean(process.env.server),
    database: Boolean(process.env.database),
    user: Boolean(process.env.user),
    password: Boolean(process.env.password),
    APP_BASE_URL: Boolean(process.env.APP_BASE_URL),
    NODE_ENV: process.env.NODE_ENV || ''
});

const app = express();
if (process.env.NODE_ENV !== 'production') app.use(cors());
app.use(express.json());
// A public Route must ONLY expose the OAuth2 Proxy, never this app Service.
app.use('/api', async (req, res, next) => {
    if (req.path === '/healthz' || req.path === '/health') return next();
    try {
        const identity = await getEntraIdentity(req);
        req.ngatIdentitySource = identity?.source || null;
        next();
    } catch (error) {
        res.status(error.status || 502).json({ error: error.message || 'Identity resolution failed.' });
    }
});
app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'ngat' }));
// This endpoint checks end-to-end service availability for the browser banner.
// It is separate from /healthz: database outages must NOT restart a healthy Node pod.
const serviceHealth = { checkedAt: 0, ok: false, pending: null };
app.get('/api/health', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!serviceHealth.pending && Date.now() - serviceHealth.checkedAt >= 10000) {
        serviceHealth.pending = (async () => {
            let timeoutId;
            try {
                await Promise.race([
                    Promise.all([
                        pool.query('SELECT 1 AS ok'),
                        rosterPool.query('SELECT 1 AS ok')
                    ]),
                    new Promise((_, reject) => {
                        timeoutId = setTimeout(() => reject(new Error('Health check timed out')), 4000);
                    })
                ]);
                serviceHealth.ok = true;
            } catch (error) {
                serviceHealth.ok = false;
                console.warn('[NGAT HEALTH] Service dependency check failed:', error?.message || error);
            } finally {
                clearTimeout(timeoutId);
                serviceHealth.checkedAt = Date.now();
                serviceHealth.pending = null;
            }
        })();
    }
    if (serviceHealth.pending) await serviceHealth.pending;
    res.status(serviceHealth.ok ? 200 : 503).json({ ok: serviceHealth.ok, service: 'ngat' });
});

const sqlConfig = {
    server: auditDbServer,
    database: auditDbDatabase,
    user: auditDbUser,
    password: auditDbPassword,
    options: {
        encrypt: true,
        trustServerCertificate: true
    }
};

const rosterConfig = {
    server: rosterDbServer,
    database: rosterDbDatabase,
    user: rosterDbUser,
    password: rosterDbPassword,
    options: {
        encrypt: true,
        trustServerCertificate: true
    }
};
const sqlPool = new sql.ConnectionPool(sqlConfig);
const sqlPoolPromise = sqlPool.connect();
const rosterSqlPool = new sql.ConnectionPool(rosterConfig);
const rosterPoolPromise = rosterSqlPool.connect();

const buildDbState = (config) => ({
    configured: Boolean(config.server && config.database && config.user && config.password),
    connected: false,
    lastSuccessAt: null,
    lastError: null
});

const dbHealth = {
    audit: buildDbState(sqlConfig),
    roster: buildDbState(rosterConfig)
};

const requestContextStorage = new AsyncLocalStorage();

const markDbHealthy = (name) => {
    dbHealth[name] = {
        ...dbHealth[name],
        connected: true,
        lastSuccessAt: new Date().toISOString(),
        lastError: null
    };
};

const markDbUnhealthy = (name, error) => {
    dbHealth[name] = {
        ...dbHealth[name],
        connected: false,
        lastError: error?.message || String(error)
    };
};

const normalizeRow = (row) => {
    if (!row) return row;
    return Object.entries(row).reduce((acc, [key, value]) => {
        acc[key.toLowerCase()] = value;
        return acc;
    }, {});
};

const formatResult = (result) => ({
    rows: (result?.recordset ?? []).map(normalizeRow),
    rowCount: Array.isArray(result?.rowsAffected) ? (result.rowsAffected[0] || 0) : 0
});

const truncateForLog = (value, maxLength = 300) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (!text) {
        return text;
    }
    return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
};

const serializeSqlError = (error) => ({
    name: error?.name,
    message: error?.message,
    code: error?.code,
    number: error?.number,
    state: error?.state,
    class: error?.class,
    lineNumber: error?.lineNumber,
    serverName: error?.serverName,
    procName: error?.procName,
    precedingErrors: Array.isArray(error?.precedingErrors)
        ? error.precedingErrors.map((item) => ({
            message: item?.message,
            code: item?.code,
            number: item?.number,
            lineNumber: item?.lineNumber,
            procName: item?.procName
        }))
        : []
});

const logDatabaseError = (label, error, details = {}) => {
    console.error(`[DB] ${label}`, {
        ...details,
        error: serializeSqlError(error)
    });
};

process.on('unhandledRejection', (reason) => {
    console.error('[NGAT] Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (error) => {
    console.error('[NGAT] Uncaught exception:', error);
    // Continuing after an uncaught exception leaves the server in an unknown
    // state. Exit so the OpenShift Deployment can restart the container.
    process.exit(1);
});

process.on('beforeExit', (code) => {
    console.log(`[NGAT] beforeExit code=${code}`);
});

process.on('exit', (code) => {
    console.log(`[NGAT] exit code=${code}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
        console.warn(`[NGAT] Received ${signal}`);
    });
}

const applyReturningClause = (queryText) => {
    const match = queryText.match(/\sRETURNING\s+([\s\S]+)$/i);
    if (!match) return queryText;
    const returning = match[1].trim();
    let base = queryText.slice(0, match.index).trim();
    const output = returning
        .split(',')
        .map((col) => `inserted.${col.trim()}`)
        .join(', ');

    if (/^INSERT/i.test(base)) {
        base = base.replace(/\)\s*VALUES/i, `) OUTPUT ${output} VALUES`);
        return base;
    }

    if (/^UPDATE/i.test(base)) {
        const whereIndex = base.toUpperCase().indexOf(' WHERE ');
        if (whereIndex >= 0) {
            return `${base.slice(0, whereIndex)} OUTPUT ${output}${base.slice(whereIndex)}`;
        }
        return `${base} OUTPUT ${output}`;
    }

    return base;
};

const getCurrentRequestContext = () => requestContextStorage.getStore() || null;

const getCurrentAuditSchema = () => {
    return getCurrentRequestContext()?.auditSchema || PRODUCTION_SCHEMA;
};

const normalizeSchemaIdentifier = (schemaName) => String(schemaName || '')
    .trim()
    .replace(/^\[(.*)\]$/, '$1');

const formatSchemaIdentifierForSql = (schemaName) => {
    const normalizedSchemaName = normalizeSchemaIdentifier(schemaName);
    if (!normalizedSchemaName) {
        return '';
    }

    return `[${normalizedSchemaName.replace(/]/g, ']]')}]`;
};

const applyAuditSchemaToSql = (queryText, schemaName) => {
    const normalizedSchemaName = normalizeSchemaIdentifier(schemaName);
    const sqlSchemaName = formatSchemaIdentifierForSql(normalizedSchemaName);
    if (!sqlSchemaName) {
        return queryText;
    }

    // FOE is environment-scoped exactly like the normal *_r audit tables.
    // Route any legacy/current explicit FOE environment qualifier through the
    // runtime schema selected by NGAT_ENV. This keeps old SQL readable while
    // guaranteeing dev -> [dev], staging -> [stag], and prod -> [dbo].
    const foeScopedSql = queryText.replace(
        /(?:\[(?:dbo|dev|stag)\]|(?:dbo|dev|stag))\s*\.\s*\[(Fode[A-Za-z0-9_]*)\]/gi,
        (_match, tableName) => `${sqlSchemaName}.[${tableName}]`
    );

    const auditScopedSql = foeScopedSql.replace(
        /(^|[^.\w])([A-Za-z][A-Za-z0-9_]*_r)\b/gm,
        (match, prefix, tableName) => `${prefix}${sqlSchemaName}.${tableName}`
    );

    // Defense in depth: a non-production process must never execute an
    // explicitly dbo-qualified FOE query even if a future query shape escapes
    // the rewrite above.
    if (
        normalizedSchemaName.toLowerCase() !== PRODUCTION_SCHEMA.toLowerCase()
        && /(?:\[dbo\]|dbo)\s*\.\s*\[Fode[A-Za-z0-9_]*\]/i.test(auditScopedSql)
    ) {
        throw new Error(
            `Blocked FOE query against dbo while NGAT audit schema is [${normalizedSchemaName}].`
        );
    }

    return auditScopedSql;
};

const prepareSql = (queryText, { applyAuditSchema = false, schemaName = null } = {}) => {
    let sqlText = queryText;
    if (applyAuditSchema) {
        sqlText = applyAuditSchemaToSql(sqlText, schemaName || getCurrentAuditSchema());
    }
    sqlText = applyReturningClause(sqlText);
    sqlText = sqlText.replace(/\$(\d+)/g, '@p$1');
    sqlText = sqlText.replace(/([A-Za-z0-9_]+)::int\b/gi, 'CAST($1 AS int)');
    sqlText = sqlText.replace(/@p(\d+)::int\b/gi, 'CAST(@p$1 AS int)');
    return sqlText;
};

const runQuery = async (request, queryText, params = [], options = {}) => {
    const sqlText = prepareSql(queryText, options);
    params.forEach((value, idx) => {
        request.input(`p${idx + 1}`, value);
    });
    try {
        const result = await request.query(sqlText);
        return formatResult(result);
    } catch (error) {
        logDatabaseError('Query failed', error, {
            queryText: truncateForLog(queryText, 800),
            sqlText: truncateForLog(sqlText, 800),
            params: params.map((param) => truncateForLog(param, 200))
        });
        throw error;
    }
};

const rollbackTransaction = async (client, context = 'transaction') => {
    try {
        await client.query('ROLLBACK');
    } catch (rollbackError) {
        logDatabaseError(`Rollback failed during ${context}`, rollbackError);
    }
};

const pool = {
    query: async (queryText, params = []) => {
        const poolConn = await sqlPoolPromise;
        const request = poolConn.request();
        return runQuery(request, queryText, params, { applyAuditSchema: true });
    },
    queryWithSchema: async (schemaName, queryText, params = []) => {
        const poolConn = await sqlPoolPromise;
        const request = poolConn.request();
        return runQuery(request, queryText, params, { applyAuditSchema: true, schemaName });
    },
    connect: async () => {
        const poolConn = await sqlPoolPromise;
        const transaction = new sql.Transaction(poolConn);
        let inTransaction = false;

        return {
            query: async (queryText, params = []) => {
                const trimmed = queryText.trim().toUpperCase();
                if (trimmed === 'BEGIN') {
                    if (!inTransaction) {
                        await transaction.begin();
                        inTransaction = true;
                    }
                    return { rows: [], rowCount: 0 };
                }
                if (trimmed === 'COMMIT') {
                    if (inTransaction) {
                        await transaction.commit();
                        inTransaction = false;
                    }
                    return { rows: [], rowCount: 0 };
                }
                if (trimmed === 'ROLLBACK') {
                    if (inTransaction) {
                        await transaction.rollback();
                        inTransaction = false;
                    }
                    return { rows: [], rowCount: 0 };
                }

                const request = inTransaction ? new sql.Request(transaction) : poolConn.request();
                return runQuery(request, queryText, params, { applyAuditSchema: true });
            },
            release: () => { }
        };
    }
};

const rosterPool = {
    query: async (queryText, params = []) => {
        const poolConn = await rosterPoolPromise;
        const request = poolConn.request();
        return runQuery(request, queryText, params);
    }
};

const AUDITOR_FILE_UPLOAD_MAX_FILES = 25;

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 50 * 1024 * 1024,
        files: AUDITOR_FILE_UPLOAD_MAX_FILES
    }
});

const runAuditorFileUpload = (req, res) => new Promise((resolve, reject) => {
    upload.fields([
        { name: 'file', maxCount: AUDITOR_FILE_UPLOAD_MAX_FILES },
        { name: 'files', maxCount: AUDITOR_FILE_UPLOAD_MAX_FILES }
    ])(req, res, (error) => {
        if (error) {
            reject(error);
            return;
        }
        resolve();
    });
});

const getAuditorUploadFilesFromRequest = (req) => {
    const uploadedFiles = [];
    if (req?.file) {
        uploadedFiles.push(req.file);
    }
    if (Array.isArray(req?.files)) {
        uploadedFiles.push(...req.files);
    } else if (req?.files && typeof req.files === 'object') {
        Object.values(req.files).forEach((entry) => {
            if (Array.isArray(entry)) {
                uploadedFiles.push(...entry);
            }
        });
    }
    return uploadedFiles.filter(Boolean);
};

const {
    host: SMTP_HOST,
    port: SMTP_PORT,
    from: SMTP_FROM,
    secure: SMTP_SECURE = false,
    tls: SMTP_TLS
} = smtpConfig;
console.log('[SMTP DEBUG]', {
    envHostPresent: Boolean(process.env.host),
    configHostPresent: Boolean(smtpConfig.host),
    smtpHostPresent: Boolean(SMTP_HOST)
});
// Locally in NGAT dev only, accept the corporate SMTP relay's untrusted
// certificate while keeping STARTTLS encryption. Kubernetes never uses this
// exception, even if its NGAT_ENV selects the dev audit schema.
const allowLocalSmtpUntrustedCert = !runningInKubernetes
    && process.env.NODE_ENV !== 'production'
    && configuredEnvironmentMode === 'dev';
if (allowLocalSmtpUntrustedCert) {
    console.warn('[NGAT SMTP] Local dev only: SMTP certificate verification is disabled.');
}
const smtpTransport = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    tls: allowLocalSmtpUntrustedCert
        ? { ...(SMTP_TLS || {}), rejectUnauthorized: false }
        : SMTP_TLS
});

// No hardcoded identity is accepted in the deployed application.

const escapeHtmlForDebug = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const isSensitiveEnvName = (name) => /pass|secret|token|private|connectionstring|connection_string|api[_-]?key/i.test(name);

const maskEnvValueForDebug = (name, value) => {
    if (value === undefined) {
        return null;
    }
    return isSensitiveEnvName(name) ? '<redacted>' : String(value);
};

const getHeaderValue = (req, name) => req.get(name) ?? null;

const getUrlOriginFromHeader = (value) => {
    if (!value) return null;
    const candidate = String(value).split(',')[0].trim();
    if (!candidate) return null;
    try {
        return new URL(candidate).origin;
    } catch {
        return null;
    }
};

const getForwardedHost = (req) => {
    const candidates = [
        getHeaderValue(req, 'X-Forwarded-Host'),
        getHeaderValue(req, 'X-Original-Host'),
        getHeaderValue(req, 'Host')
    ];

    for (const candidate of candidates) {
        const normalized = String(candidate || '').split(',')[0].trim();
        if (normalized) {
            return normalized;
        }
    }

    return null;
};

const getRequestEnvironmentHost = (req) => {
    const headerOrigin = getUrlOriginFromHeader(getHeaderValue(req, 'Origin'))
        || getUrlOriginFromHeader(getHeaderValue(req, 'Referer'));

    if (headerOrigin) {
        try {
            return normalizeEnvironmentHost(new URL(headerOrigin).host);
        } catch {
            // Fall through to forwarded host detection.
        }
    }

    return normalizeEnvironmentHost(getForwardedHost(req) || req.hostname || '');
};

const buildAuditorFileUploadDiagnostics = (req, { auditSchema = null, auditorId = null } = {}) => {
    const uploadedFiles = getAuditorUploadFilesFromRequest(req);
    return {
        requestHost: getRequestEnvironmentHost(req),
        environmentMode: getCurrentRequestContext()?.environmentMode || getEnvironmentModeForHost(getRequestEnvironmentHost(req)),
        auditSchema,
        auditorId,
        method: req.method,
        originalUrl: req.originalUrl,
        protocol: req.protocol,
        secure: req.secure,
        hostname: req.hostname,
        ip: req.ip,
        contentType: req.get('content-type') || null,
        contentLength: req.get('content-length') || null,
        userAgent: req.get('user-agent') || null,
        fileCount: uploadedFiles.length,
        fileNames: uploadedFiles.map((file) => file.originalname || null),
        fileSizes: uploadedFiles.map((file) => file.size || null),
        mimeTypes: uploadedFiles.map((file) => file.mimetype || null)
    };
};

const serializeUploadError = (error) => ({
    name: error?.name || 'Error',
    message: error?.message || 'Unknown error',
    code: error?.code || null,
    field: error?.field || null,
    stack: error?.stack || null
});

const getAuditorFileUploadFailureResponse = (error) => {
    if (!(error instanceof multer.MulterError)) {
        return null;
    }

    if (error.code === 'LIMIT_FILE_SIZE') {
        return {
            status: 413,
            error: 'File exceeds the NGAT upload limit. Please choose a file smaller than 50MB and try again.'
        };
    }

    if (error.code === 'LIMIT_FILE_COUNT') {
        return {
            status: 400,
            error: `Too many files were selected. Upload up to ${AUDITOR_FILE_UPLOAD_MAX_FILES} files at a time.`
        };
    }

    return {
        status: 400,
        error: 'NGAT could not process that upload request.'
    };
};

const getAuditSchemaForRequest = (req) => {
    const requestHost = getRequestEnvironmentHost(req);
    return getCurrentRequestContext()?.auditSchema || getDatabaseSchemaForHost(requestHost);
};

const getForwardedProtocol = (req) => {
    const forwardedProtoHeaders = [
        getHeaderValue(req, 'X-Forwarded-Proto'),
        getHeaderValue(req, 'X-Forwarded-Protocol'),
        getHeaderValue(req, 'X-Forwarded-Scheme'),
        getHeaderValue(req, 'X-Original-Proto')
    ];

    for (const candidate of forwardedProtoHeaders) {
        const normalized = String(candidate || '').split(',')[0].trim().toLowerCase();
        if (normalized === 'http' || normalized === 'https') {
            return normalized;
        }
    }

    const xHttps = String(getHeaderValue(req, 'X-Https') || '').trim().toLowerCase();
    if (xHttps && xHttps !== 'off' && xHttps !== '0') {
        return 'https';
    }

    if (getHeaderValue(req, 'X-Arr-Ssl')) {
        return 'https';
    }

    if (req.secure) {
        return 'https';
    }

    return req.protocol || 'https';
};

const getRequestAppBaseUrl = (req) => {
    const headerOrigin = getUrlOriginFromHeader(getHeaderValue(req, 'Origin'))
        || getUrlOriginFromHeader(getHeaderValue(req, 'Referer'));
    if (headerOrigin) {
        return headerOrigin;
    }

    const forwardedHost = getForwardedHost(req);
    if (forwardedHost) {
        return `${getForwardedProtocol(req)}://${forwardedHost}`;
    }

    return process.env.APP_BASE_URL || 'http://localhost:5173';
};

const buildAppRouteUrl = (req, path = '/') => {
    const baseUrl = getRequestAppBaseUrl(req).replace(/\/+$/, '');
    const normalizedPath = `/${String(path || '').replace(/^\/+/, '')}`;
    return `${baseUrl}/#${normalizedPath}`;
};

const getAuthorizationDebug = (req, headerName = 'Authorization') => {
    const value = getHeaderValue(req, headerName);
    if (!value) {
        return {
            present: false,
            scheme: null,
            preview: null
        };
    }

    const text = String(value).trim();
    const scheme = text.split(/\s+/, 1)[0] || null;

    return {
        present: true,
        scheme,
        preview: scheme ? `${scheme} <redacted>` : '<redacted>'
    };
};

const getAuthCandidateHeaders = (req) => ({
    auth_user: getHeaderValue(req, 'AUTH_USER'),
    remote_user: getHeaderValue(req, 'REMOTE_USER'),
    x_auth_header: getHeaderValue(req, 'X-Auth-Header'),
    x_auth_user: getHeaderValue(req, 'X-Auth-User'),
    x_client_auth_user: getHeaderValue(req, 'X-Client-Auth-User'),
    x_remote_user: getHeaderValue(req, 'X-Remote-User'),
    x_logon_user: getHeaderValue(req, 'X-Logon-User'),
    x_auth_type: getHeaderValue(req, 'X-Auth-Type'),
    x_client_auth_type: getHeaderValue(req, 'X-Client-Auth-Type'),
    x_iis_windowsauthuserid: getHeaderValue(req, 'X-IIS-WindowsAuthUserId'),
    x_iisnode_auth_user: getHeaderValue(req, 'X-IISNODE-AUTH_USER'),
    x_forwarded_user: getHeaderValue(req, 'X-Forwarded-User'),
    x_original_host: getHeaderValue(req, 'X-Original-Host'),
    x_original_url: getHeaderValue(req, 'X-Original-Url'),
    x_https: getHeaderValue(req, 'X-Https'),
    x_remote_addr: getHeaderValue(req, 'X-Remote-Addr')
});

const normalizePotentialNetworkId = (value) => {
    if (value === undefined || value === null) {
        return null;
    }

    let normalized = String(value).trim();
    if (!normalized) {
        return null;
    }

    if (normalized.includes(',')) {
        normalized = normalized.split(',')[0].trim();
    }

    if (normalized.includes(';')) {
        normalized = normalized.split(';')[0].trim();
    }

    if (normalized.includes('\\')) {
        normalized = normalized.split('\\').pop().trim();
    }

    if (normalized.includes('@')) {
        normalized = normalized.split('@')[0].trim();
    }

    return normalized || null;
};

const buildAuthTransportDebug = (req) => {
    const authCandidates = getAuthCandidateHeaders(req);
    const identityFieldNames = [
        'auth_user',
        'remote_user',
        'x_auth_header',
        'x_auth_user',
        'x_client_auth_user',
        'x_remote_user',
        'x_logon_user',
        'x_iis_windowsauthuserid',
        'x_iisnode_auth_user',
        'x_forwarded_user'
    ];
    const populatedIdentityFields = identityFieldNames.filter((name) => Boolean(authCandidates[name]));
    const authorization = getAuthorizationDebug(req, 'Authorization');
    const proxyAuthorization = getAuthorizationDebug(req, 'Proxy-Authorization');

    return {
        backendSeesAuthorizationHeader: authorization.present,
        authorizationScheme: authorization.scheme,
        authorizationPreview: authorization.present ? '<redacted>' : null,
        backendSeesProxyAuthorizationHeader: proxyAuthorization.present,
        proxyAuthorizationScheme: proxyAuthorization.scheme,
        populatedIdentityFields,
        backendSeesForwardedIdentity: populatedIdentityFields.length > 0,
        backendSeesAuthType: Boolean(authCandidates.x_auth_type || authCandidates.x_client_auth_type),
        forwardedAccessTokenPresent: Boolean(getForwardedAccessToken(req)),
        note: 'Only a delegated Graph US Government access token can identify a user. IIS and browser identity headers are ignored.'
    };
};

const getDerivedNetworkIdFromRequest = (req) => req.ngatResolvedNetworkId || null;

const buildEnvDebugPayload = () => Object.fromEntries(
    Object.entries(process.env)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, value]) => [name, maskEnvValueForDebug(name, value)])
);

const authFailureLogCache = new Map();
const AUTH_FAILURE_LOG_WINDOW_MS = 5 * 60 * 1000;

const buildAuthFailureLogKey = (kind, summary, details) => [
    kind,
    summary.path,
    summary.host,
    summary.effectiveNetworkId || '',
    details?.rosterMyId || '',
    details?.auditSchema || ''
].join('|');

const summarizeRowsForAuthLog = (rows, keys) => (
    Array.isArray(rows)
        ? rows.slice(0, 3).map((row) => Object.fromEntries(
            keys.map((key) => [key, row?.[key] ?? null])
        ))
        : []
);

const buildAuthRequestSummary = (req) => {
    const derivedNetworkId = getDerivedNetworkIdFromRequest(req);
    const effectiveNetworkId = derivedNetworkId || null;
    const requestHost = getRequestEnvironmentHost(req);
    const requestContext = getCurrentRequestContext();
    const authTransport = buildAuthTransportDebug(req);

    return {
        method: req.method,
        path: req.originalUrl,
        host: requestHost,
        environmentMode: requestContext?.environmentMode || getEnvironmentModeForHost(requestHost),
        auditSchema: requestContext?.auditSchema || getDatabaseSchemaForHost(requestHost),
        derivedNetworkId,
        effectiveNetworkId,
        usedHardcodedFallback: req.ngatIdentitySource === 'local-dev-employee-id',
        identitySource: req.ngatIdentitySource || null,
        authFields: authTransport.populatedIdentityFields
    };
};

const logAuthFailure = (kind, req, details = {}) => {
    const summary = buildAuthRequestSummary(req);
    const logKey = buildAuthFailureLogKey(kind, summary, details);
    const now = Date.now();
    const previousLogAt = authFailureLogCache.get(logKey);

    if (previousLogAt && (now - previousLogAt) < AUTH_FAILURE_LOG_WINDOW_MS) {
        return;
    }

    authFailureLogCache.set(logKey, now);

    console.warn('[NGAT AUTH]', {
        kind,
        method: summary.method,
        path: summary.path,
        host: summary.host,
        environmentMode: summary.environmentMode,
        auditSchema: details.auditSchema || summary.auditSchema,
        derivedNetworkId: summary.derivedNetworkId,
        effectiveNetworkId: summary.effectiveNetworkId,
        usedHardcodedFallback: summary.usedHardcodedFallback,
        authFields: summary.authFields,
        ...details
    });
};

const buildHeaderDebugPayload = (req) => {
    const authCandidates = getAuthCandidateHeaders(req);
    const requestHost = getRequestEnvironmentHost(req);
    const requestContext = getCurrentRequestContext();

    return {
        request: {
            method: req.method,
            originalUrl: req.originalUrl,
            path: req.path,
            protocol: req.protocol,
            secure: req.secure,
            hostname: req.hostname,
            ip: req.ip,
            ips: req.ips,
            httpVersion: req.httpVersion
        },
        socket: {
            localAddress: req.socket?.localAddress ?? null,
            localPort: req.socket?.localPort ?? null,
            remoteAddress: req.socket?.remoteAddress ?? null,
            remotePort: req.socket?.remotePort ?? null
        },
        headers: Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, /authorization|cookie|token|secret|password|api-key/i.test(name) ? '<redacted>' : value])),
        rawHeaders: '<redacted>',
        authTransport: buildAuthTransportDebug(req),
        environment: {
            requestHost,
            environmentMode: requestContext?.environmentMode || getEnvironmentModeForHost(requestHost),
            auditSchema: requestContext?.auditSchema || getDatabaseSchemaForHost(requestHost),
            productionHost: PRODUCTION_HOST
        },
        authCandidates,
        networkIdPreview: {
            normalizedCandidates: Object.fromEntries(
                Object.entries(authCandidates).map(([name, value]) => [name, normalizePotentialNetworkId(value)])
            ),
            selectedByCurrentCode: getDerivedNetworkIdFromRequest(req),
            hardcodedFallback: null
        }
    };
};

const getNetworkIdFromRequest = (req) => {
    return getDerivedNetworkIdFromRequest(req);
};

app.use((req, _res, next) => {
    requestContextStorage.run({
        requestHost: getRequestEnvironmentHost(req), // for diagnostics, NOT mode selection
        environmentMode: configuredEnvironmentMode,
        auditSchema: configuredAuditSchema,
        identitySource: req.ngatIdentitySource || null
    }, next);
});

// The React banner reads the single runtime NGAT_ENV; no Vite or hostname guess.
app.get('/api/environment', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
        mode: configuredEnvironmentMode,
        auditSchema: configuredAuditSchema
    });
});

app.get(['/testheaders', '/api/testheaders'], (req, res) => {
    const payload = {
        generatedAt: new Date().toISOString(),
        process: {
            pid: process.pid,
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            cwd: process.cwd()
        },
        env: buildEnvDebugPayload(),
        diagnostics: buildHeaderDebugPayload(req),
        dbHealth
    };

    const wantsJson = req.path.startsWith('/api/')
        || String(req.query.format || '').toLowerCase() === 'json'
        || String(req.get('accept') || '').includes('application/json');

    if (wantsJson) {
        res.type('application/json').send(`${JSON.stringify(payload, null, 2)}\n`);
        return;
    }

    res.type('text/html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>NGAT Test Headers</title>
    <style>
      body {
        margin: 0;
        padding: 24px;
        font-family: Consolas, Monaco, 'Courier New', monospace;
        background: #101522;
        color: #e5ecf6;
      }
      h1, h2 {
        margin: 0 0 12px 0;
      }
      .section {
        margin-bottom: 24px;
        padding: 16px;
        border: 1px solid #2f3f5e;
        border-radius: 8px;
        background: #182235;
      }
      pre {
        margin: 0;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .hint {
        color: #9eb0cd;
        margin-bottom: 16px;
      }
    </style>
  </head>
  <body>
    <h1>NGAT IIS / Header Diagnostics</h1>
    <p class="hint">Sensitive environment values are redacted. Add <code>?format=json</code> to this URL if you want raw JSON.</p>
    <div class="section">
      <h2>Summary</h2>
      <pre>${escapeHtmlForDebug(JSON.stringify({
        generatedAt: payload.generatedAt,
        authTransport: payload.diagnostics.authTransport,
        selectedNetworkId: payload.diagnostics.networkIdPreview.selectedByCurrentCode,
        authCandidates: payload.diagnostics.authCandidates,
        request: payload.diagnostics.request,
        socket: payload.diagnostics.socket
    }, null, 2))}</pre>
    </div>
    <div class="section">
      <h2>Full Payload</h2>
      <pre>${escapeHtmlForDebug(JSON.stringify(payload, null, 2))}</pre>
    </div>
  </body>
</html>`);
});

const getRosterRowsByMyIds = async (myIds = []) => {
    const normalizedMyIds = [...new Set(
        normalizeStringArray(myIds)
            .map((myId) => String(myId).trim())
            .filter(Boolean)
    )];

    if (normalizedMyIds.length === 0) {
        return [];
    }

    const placeholders = normalizedMyIds.map((_, idx) => `$${idx + 1}`).join(', ');
    const result = await rosterPool.query(
        `SELECT rostername, email, myid, networkid
         FROM roster_r
         WHERE myid IN (${placeholders})`,
        normalizedMyIds
    );
    return result.rows;
};

const getCurrentUserInfo = async (req, { auditSchema } = {}) => {
    const identity = await getEntraIdentity(req);
    const resolvedAuditSchema = auditSchema || getAuditSchemaForRequest(req);
    let rosterRow = null;
    // Only these three SQL columns can be selected, never an untrusted header.
    for (const candidate of identity.candidates) {
        if (!['networkid', 'myid', 'email'].includes(candidate.column)) continue;
        const result = await rosterPool.query(
            `SELECT TOP 1 rostername, myid, networkid, email
             FROM roster_r WHERE LOWER(LTRIM(RTRIM([${candidate.column}]))) = LOWER(LTRIM(RTRIM($1)))`,
            [candidate.value]
        );
        if (result.rows[0]) {
            rosterRow = result.rows[0];
            req.ngatResolvedNetworkId = rosterRow.networkid;
            req.ngatRosterMatchedBy = candidate.column;
            break;
        }
    }
    if (!rosterRow) {
        logAuthFailure('roster-miss', req, {
            auditSchema: resolvedAuditSchema,
            entraObjectId: identity.entraObjectId || null,
            candidateCount: identity.candidates.length
        });
        return null;
    }

    const auditorResult = await pool.queryWithSchema(
        resolvedAuditSchema,
        `SELECT TOP 1
            a.auditorid,
            a.divisionid,
            a.active, a.viewDivisionIds, a.viewBusinessUnitIds, a.viewOperatingUnitIds,
            COALESCE(a.admin, 0) AS admin,
            COALESCE(a.cuiapproved, 0) AS cuiapproved,
            ISNULL((
                SELECT CONCAT('[', STRING_AGG(CAST(apa.programid AS NVARCHAR(MAX)), ','), ']')
                FROM auditor_program_assignments_r apa
                WHERE apa.auditorid = a.auditorid
            ), '[]') AS programids
         FROM auditors_r a
         WHERE a.myid = $1`,
        [rosterRow.myid]
    );
    const auditorRow = auditorResult.rows[0] ?? {};

    if (!auditorRow.auditorid) {
        const diagnosticAuditorResult = await pool.queryWithSchema(
            resolvedAuditSchema,
            `SELECT TOP 3
                a.auditorid,
                a.myid,
                a.divisionid,
                COALESCE(a.admin, 0) AS admin,
                COALESCE(a.cuiapproved, 0) AS cuiapproved
             FROM auditors_r a
             WHERE LOWER(LTRIM(RTRIM(a.myid))) = LOWER(LTRIM(RTRIM($1)))`,
            [rosterRow.myid]
        );
        logAuthFailure('auditor-miss', req, {
            auditSchema: resolvedAuditSchema,
            rosterMyId: rosterRow.myid,
            rosterNetworkId: rosterRow.networkid,
            diagnosticAuditorMatches: summarizeRowsForAuthLog(diagnosticAuditorResult.rows, ['auditorid', 'myid', 'divisionid', 'admin', 'cuiapproved'])
        });
    }

    return {
        ...rosterRow,
        auditorid: auditorRow.auditorid ?? null,
        divisionid: auditorRow.divisionid ?? null,
        active: auditorRow.active,
        viewAccess: readOrgViewAccess(auditorRow),
        admin: auditorRow.admin ?? 0,
        cuiapproved: auditorRow.cuiapproved ?? 0,
        programids: auditorRow.programids ?? '[]'
    };
};

const buildCuiAccessDeniedMessage = async ({ req, userInfo, auditSchema } = {}) => {
    const baseMessage = 'This audit is marked CUI. You are not CUI approved to view it.';

    if (!userInfo?.divisionid) {
        return `${baseMessage} Please contact support to request CUI access.`;
    }

    try {
        const resolvedAuditSchema = auditSchema || getAuditSchemaForRequest(req);
        const divisionResult = await pool.queryWithSchema(
            resolvedAuditSchema,
            `SELECT TOP 1 divisionname, leadid
             FROM divisions_r
             WHERE divisionid = $1`,
            [userInfo.divisionid]
        );
        const division = divisionResult.rows[0];

        if (!division?.leadid) {
            return `${baseMessage} Please contact support to request CUI access.`;
        }

        const leadAuditorResult = await pool.queryWithSchema(
            resolvedAuditSchema,
            `SELECT TOP 1 auditorid, myid, fname, lname
             FROM auditors_r
             WHERE auditorid = $1`,
            [division.leadid]
        );
        const leadAuditor = leadAuditorResult.rows[0];

        if (!leadAuditor?.myid) {
            return `${baseMessage} Please contact support to request CUI access.`;
        }

        const leadRoster = (await getRosterRowsByMyIds([leadAuditor.myid]))[0] || null;
        const leadName = String(
            leadRoster?.rostername
            || [leadAuditor.fname, leadAuditor.lname].filter(Boolean).join(' ')
            || ''
        ).trim();
        const leadEmail = String(leadRoster?.email || '').trim();

        if (leadName && leadEmail) {
            return `${baseMessage} Please contact your division lead ${leadName} (${leadEmail}) to request CUI access.`;
        }
        if (leadName) {
            return `${baseMessage} Please contact your division lead ${leadName} to request CUI access.`;
        }
        if (leadEmail) {
            return `${baseMessage} Please contact your division lead at ${leadEmail} to request CUI access.`;
        }
    } catch (error) {
        console.error('Error building CUI access denied message:', error);
    }

    return `${baseMessage} Please contact support to request CUI access.`;
};

const sendCuiAccessDenied = async (res, { req, userInfo, auditSchema } = {}) => {
    const errorMessage = await buildCuiAccessDeniedMessage({ req, userInfo, auditSchema });
    return res.status(403).json({
        success: false,
        code: 'CUI_ACCESS_DENIED',
        error: errorMessage
    });
};

const getCurrentAuditorId = async (req, { auditSchema } = {}) => {
    const userInfo = await getCurrentUserInfo(req, { auditSchema });
    return userInfo?.auditorid ?? null;
};

const sanitizeFilename = (name) => {
    return String(name || 'file').replace(/[/\\]/g, '_').replace(/"/g, '');
};

const decorateEmailForEnvironment = ({ subject, body }) => {
    if (configuredEnvironmentMode === 'prod') {
        return { subject, body };
    }

    const isDev = configuredEnvironmentMode === 'dev';
    const label = isDev ? 'NGAT DEV' : 'NGAT STAGING';
    const backgroundColor = isDev ? '#dc2626' : '#d97706';
    const environmentName = isDev ? 'DEVELOPMENT' : 'STAGING';
    const decoratedSubject = `[${label}] ${subject}`;
    const banner = `
<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="width: 100%; border-collapse: collapse; margin: 0 0 20px 0;">
  <tr>
    <td bgcolor="${backgroundColor}" style="background-color: ${backgroundColor}; color: #ffffff; padding: 18px 20px; font-family: Arial, sans-serif; font-size: 18px; font-weight: 800; line-height: 1.35; text-align: center;">
      ${environmentName} ENVIRONMENT — NOT PRODUCTION
      <div style="font-size: 14px; font-weight: 600; margin-top: 6px;">
        The action described in this email was taken in NGAT ${environmentName.toLowerCase()} mode.
      </div>
    </td>
  </tr>
</table>`.trim();

    return {
        subject: decoratedSubject,
        body: `${banner}\n${body || ''}`
    };
};

const sendSmtpEmail = async ({ toAddress, ccAddress = null, subject, body }) => {
    const identitySource = getCurrentRequestContext()?.identitySource || null;
    if (identitySource === 'local-dev-employee-id') {
        console.warn('[NGAT SMTP] Email suppressed because the request is using the local hardcoded development identity.', {
            toAddress,
            subject
        });
        return { suppressed: true, reason: 'local-dev-employee-id' };
    }

    if (!SMTP_HOST || SMTP_HOST === 'replace me') {
        throw new Error('SMTP host not configured.');
    }

    const decorated = decorateEmailForEnvironment({ subject, body });
    await smtpTransport.sendMail({
        from: SMTP_FROM,
        to: toAddress,
        cc: ccAddress || undefined,
        subject: decorated.subject,
        html: decorated.body
    });
    return { suppressed: false };
};

const queueEmail = async (_client, { toAddress, ccAddress = null, subject, body }) => {
    try {
        const sendResult = await sendSmtpEmail({ toAddress, ccAddress, subject, body });
        return {
            success: true,
            suppressed: Boolean(sendResult?.suppressed),
            suppressReason: sendResult?.reason || null
        };
    } catch (error) {
        console.error(`SMTP send failed for ${toAddress}:`, error);
        return {
            success: false,
            toAddress,
            error: error?.message || 'Unknown SMTP error'
        };
    }
};

const buildEmailButton = ({ href, label, backgroundColor, textColor }) => `
<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="border-collapse: separate;">
  <tr>
    <td bgcolor="${backgroundColor}" style="background-color: ${backgroundColor}; border-radius: 6px; mso-padding-alt: 12px 18px;">
      <a href="${href}" style="display: block; padding: 12px 18px; font-family: Arial, sans-serif; font-size: 15px; font-weight: 700; line-height: 1.2; color: ${textColor}; text-decoration: none;">
        ${label}
      </a>
    </td>
  </tr>
</table>
`.trim();

const buildStackedEmailButtons = (buttons) => `
<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="border-collapse: separate; width: 100%; max-width: 320px;">
  ${buttons.map((button, index) => `
  <tr>
    <td align="left">
      ${buildEmailButton(button)}
    </td>
  </tr>
  ${index < buttons.length - 1 ? `
  <tr>
    <td height="12" style="height: 12px; line-height: 12px; font-size: 12px;">&nbsp;</td>
  </tr>` : ''}
  `).join('')}
</table>
`.trim();

const buildEmailDetailBox = (rows = []) => `
<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="border-collapse: separate; width: 100%; background: #f3f4f6; border-radius: 6px; margin: 16px 0;">
  ${rows.map(({ label, value }) => `
  <tr>
    <td style="padding: 8px 16px; font-family: Arial, sans-serif; font-size: 14px; line-height: 1.5; color: #1f2937;">
      <strong>${label}:</strong> ${value}
    </td>
  </tr>`).join('')}
</table>
`.trim();

const buildEmailShell = ({
    title,
    subtitle = '',
    lead = '',
    detailRows = [],
    buttons = [],
    sectionTitle = '',
    sectionBody = '',
    footer = ''
}) => `
<div style="font-family: Arial, sans-serif; color: #1f2937; line-height: 1.5;">
  <h1 style="font-size: 24px; margin-bottom: 6px;">${title}</h1>
  ${subtitle ? `<h2 style="font-size: 18px; color: #1d4ed8; margin-top: 0;">${subtitle}</h2>` : ''}
  ${lead ? `<p style="font-size: 16px; margin-bottom: 12px;">${lead}</p>` : ''}
  ${detailRows.length > 0 ? `<div style="margin: 16px 0 20px;">${buildEmailDetailBox(detailRows)}</div>` : ''}
  ${buttons.length > 0 ? `<div style="margin: 16px 0 20px;">${buildStackedEmailButtons(buttons)}</div>` : ''}
  ${sectionTitle ? `<h3 style="font-size: 16px; color: #1e293b; margin-top: 24px;">${sectionTitle}</h3>` : ''}
  ${sectionBody ? `<p style="margin-top: 4px; margin-bottom: 16px;">${sectionBody}</p>` : ''}
  ${footer ? `<p style="font-size: 12px; color: #6b7280; margin-top: 20px;">${footer}</p>` : ''}
</div>
`.trim();

const buildApprovalEmail = ({ approverName, auditTitle, scheduleId, approvalLink, reviewLink, reminder = false }) => {
    const safeApprover = approverName || 'Approver';
    const safeTitle = auditTitle || `Audit ${scheduleId}`;
    const subject = `${reminder ? 'Approval Reminder' : 'Approval Request'}: ${safeTitle} (Schedule ID ${scheduleId})`;
    const body = buildEmailShell({
        title: `${reminder ? 'Approval reminder' : 'Approval request'} for Audit ${scheduleId}`,
        subtitle: 'You have been selected as an approver in NGAT',
        lead: `Hello ${safeApprover},`,
        detailRows: [
            { label: 'Audit', value: safeTitle },
            { label: 'Schedule ID', value: scheduleId }
        ],
        buttons: [
            { href: reviewLink, label: 'Review the Audit', backgroundColor: '#e5e7eb', textColor: '#1f2937' },
            { href: approvalLink, label: 'Approve', backgroundColor: 'green', textColor: '#ffffff' }
        ],
        sectionTitle: 'Next Steps',
        sectionBody: 'Review the audit details and confirm your approval when you are ready.',
        footer: 'You are receiving this email because you are listed as an approver for this audit.'
    });
    return { subject, body };
};

const buildNewAuditNotificationEmail = ({ auditTitle, scheduleId, reviewLink, planLink }) => {
    const safeTitle = auditTitle || `Audit ${scheduleId}`;
    const subject = auditTitle
        ? `Audit ${scheduleId} - ${auditTitle} has been created!`
        : `Audit ${scheduleId} has been created!`;
    const body = buildEmailShell({
        title: `Audit ${scheduleId} has been created!`,
        subtitle: 'You have completed step 1/5 of the NGAT auditing process',
        lead: safeTitle,
        buttons: [
            { href: reviewLink, label: 'Review the Audit', backgroundColor: '#e5e7eb', textColor: '#1f2937' },
            { href: planLink, label: 'Plan the Audit', backgroundColor: '#1d4ed8', textColor: '#ffffff' }
        ],
        sectionTitle: 'Next Steps',
        sectionBody: 'Finalize the planning details, prepare to conduct the audit, and capture any nonconformities that arise during the engagement.',
        footer: 'You are receiving this email because you are listed as an auditor for this audit.'
    });
    return { subject, body };
};

const buildEditAuditNotificationEmail = ({ scheduleId, reviewLink, planLink, auditTitle }) => {
    const subject = auditTitle
        ? `Audit ${scheduleId} - ${auditTitle} has been edited`
        : `Audit ${scheduleId} has been edited`;
    const body = buildEmailShell({
        title: `Audit ${scheduleId} has been edited`,
        lead: auditTitle || `Audit ${scheduleId}`,
        buttons: [
            { href: reviewLink, label: 'Review the Audit', backgroundColor: '#e5e7eb', textColor: '#1f2937' },
            { href: planLink, label: 'Plan the Audit', backgroundColor: '#1d4ed8', textColor: '#ffffff' }
        ],
        sectionTitle: 'Next Steps',
        sectionBody: 'Review the updated audit details and continue through the remaining audit steps as needed.',
        footer: 'You are receiving this email because you are listed as an auditor for this audit.'
    });
    return { subject, body };
};

const buildCancelledAuditNotificationEmail = ({ scheduleId, reviewLink, auditTitle }) => {
    const subject = auditTitle
        ? `Audit ${scheduleId} - ${auditTitle} has been cancelled`
        : `Audit ${scheduleId} has been cancelled`;
    const body = buildEmailShell({
        title: `Audit ${scheduleId} has been cancelled`,
        lead: auditTitle || `Audit ${scheduleId}`,
        buttons: [
            { href: reviewLink, label: 'Review the Audit', backgroundColor: '#e5e7eb', textColor: '#1f2937' }
        ],
        sectionTitle: 'Next Steps',
        sectionBody: 'Review the cancelled audit details for your records.',
        footer: 'You are receiving this email because you are listed as an auditor for this audit.'
    });
    return { subject, body };
};

const escapeHtml = (value) => {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};

const buildAuditorAccessRequestEmail = ({
    requestName,
    requestMyId,
    requestEmail,
    divisionName,
    reason,
    approveLink
}) => {
    const safeName = escapeHtml(requestName || 'Requester');
    const safeMyId = escapeHtml(requestMyId || 'Unknown');
    const safeDivision = escapeHtml(divisionName || 'your division');
    const safeReason = escapeHtml(reason || 'No reason provided.');
    const subject = `${requestName || 'User'} (${requestMyId || 'Unknown'}) auditor access request`;

    const mailtoSubject = `More information needed for auditor request (${requestMyId || 'Unknown'})`;
    const mailtoBody = `I am the division lead for ${divisionName || 'your division'}, and would like more information about your auditor approval request.`;
    const mailtoLink = `mailto:${encodeURIComponent(requestEmail || '')}?subject=${encodeURIComponent(mailtoSubject)}&body=${encodeURIComponent(mailtoBody)}`;

    const body = buildEmailShell({
        title: `${safeName} (${safeMyId}) is requesting to be an auditor`,
        subtitle: 'A new auditor access request is ready for review',
        detailRows: [
            { label: 'Division', value: safeDivision },
            { label: 'Reason for request', value: safeReason }
        ],
        buttons: [
            { href: approveLink, label: 'Click here to approve this request', backgroundColor: 'green', textColor: '#ffffff' },
            { href: mailtoLink, label: 'Request more information', backgroundColor: '#dc2626', textColor: '#ffffff' }
        ],
        footer: `You are receiving this email because you are listed as the division lead for ${safeDivision}.`
    });

    return { subject, body };
};

const buildImprovementSubmissionEmail = ({
    requestName,
    requestMyId,
    requestEmail,
    improvementLink,
    improvementType,
    reason
}) => {
    const safeName = escapeHtml(requestName || 'Requester');
    const safeMyId = escapeHtml(requestMyId || 'Unknown');
    const safeEmail = escapeHtml(requestEmail || 'Not provided');
    const safeType = escapeHtml(improvementType || 'Unspecified');
    const safeReason = escapeHtml(reason || 'No details provided.');
    const subject = `NGAT improvement submission - ${improvementType || 'Unspecified'} - ${requestName || 'User'} (${requestMyId || 'Unknown'})`;

    const buttons = [{
        href: escapeHtml(improvementLink),
        label: 'View improvement request',
        backgroundColor: '#003366',
        textColor: '#ffffff'
    }];
    if (requestEmail) {
        const mailtoSubject = `Re: NGAT improvement submission (${requestMyId || 'Unknown'})`;
        const mailtoLink = `mailto:${encodeURIComponent(requestEmail)}?subject=${encodeURIComponent(mailtoSubject)}`;
        buttons.push({
            href: mailtoLink,
            label: 'Reply to requester',
            backgroundColor: '#1d4ed8',
            textColor: '#ffffff'
        });
    }

    const body = buildEmailShell({
        title: `${safeName} (${safeMyId}) submitted an NGAT improvement`,
        subtitle: 'A new improvement submission is ready for review',
        detailRows: [
            { label: 'Requester name', value: safeName },
            { label: 'Requester MyID', value: safeMyId },
            { label: 'Requester email', value: safeEmail },
            { label: 'Improvement type', value: safeType },
            { label: 'Reasoning', value: safeReason }
        ],
        buttons,
        footer: 'You are receiving this email because you are the configured recipient for NGAT improvement submissions.'
    });

    return { subject, body };
};

const formatAuditorName = (firstName, lastName) => {
    const safeFirst = String(firstName ?? '').trim();
    const safeLast = String(lastName ?? '').trim();
    if (safeLast && safeFirst) {
        return `${safeLast}, ${safeFirst}`;
    }
    return safeLast || safeFirst || '';
};

const parseAuditorName = (auditorName) => {
    if (!auditorName) {
        return { firstName: '', lastName: '' };
    }
    const [rawLast = '', rawFirst = ''] = String(auditorName).split(',');
    return {
        firstName: rawFirst.trim(),
        lastName: rawLast.trim()
    };
};

const parseMaybeJsonArray = (value) => {
    if (Array.isArray(value)) {
        return value;
    }
    if (value === null || value === undefined) {
        return [];
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return [value];
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
            return [];
        }
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                return parsed;
            }
            if (parsed === null || parsed === undefined) {
                return [];
            }
            return [parsed];
        } catch (error) {
            return [];
        }
    }
    return [];
};

const normalizeNumberArray = (value) => {
    return parseMaybeJsonArray(value)
        .map((item) => {
            if (typeof item === 'number') return item;
            if (typeof item === 'string' && item.trim() !== '') {
                const num = Number(item);
                return Number.isFinite(num) ? num : null;
            }
            return null;
        })
        .filter((item) => item !== null);
};

const normalizeStringArray = (value) => {
    return parseMaybeJsonArray(value)
        .map((item) => String(item).trim())
        .filter((item) => item.length > 0);
};

const normalizeAuditArrayForStorage = (value) => {
    if (Array.isArray(value)) {
        return JSON.stringify(value);
    }
    if (value === null || value === undefined || value === '') {
        return JSON.stringify([]);
    }
    return JSON.stringify([value]);
};

const AUDIT_SELECT_BASE_COLUMNS = [
    'scheduleid',
    'previousscheduleid',
    'title',
    'audittypeid',
    'intextid',
    'customerid',
    'functionid',
    'standardids',
    'stage',
    'stagebeforeinactive',
    'expectedstartdate',
    'expectedcompletiondate',
    'startdate',
    'divisionid',
    'programids',
    'sectorid',
    'siteids',
    'businessunitids',
    'operatingunitids',
    'leadauditorid',
    'additionalauditorids',
    'comment',
    'scope',
    'safety',
    'clearance',
    'safetyequipmentids',
    'trainingrequirementids',
    'famaids',
    'intervieweeids',
    'specialconsiderations',
    'overview',
    'evaluator',
    'relateditems',
    'programmanager',
    'maleadmanager',
    'cui',
    'delaycause',
    'auditorstime',
    'approver',
    'approvedat',
    'submittedat',
    'createdat',
    'updatedat',
    'hash'
];

let auditAdditionalApproversColumnPromise = null;

const getAuditAdditionalApproversColumn = async (queryable = pool) => {
    const loadColumn = async () => {
        const result = await queryable.query(`
            SELECT TOP 1 column_name
            FROM information_schema.columns
            WHERE table_name = 'audits_r'
              AND column_name IN ('additionalapprovers', 'additionalauditors')
            ORDER BY CASE WHEN column_name = 'additionalapprovers' THEN 0 ELSE 1 END
        `);
        const columnName = result.rows[0]?.column_name;
        if (columnName === 'additionalapprovers' || columnName === 'additionalauditors') {
            return columnName;
        }
        return 'additionalapprovers';
    };

    if (queryable === pool) {
        if (!auditAdditionalApproversColumnPromise) {
            auditAdditionalApproversColumnPromise = loadColumn();
        }
        return auditAdditionalApproversColumnPromise;
    }

    return loadColumn();
};

const getAuditSelectColumns = (additionalApproversColumn) => {
    return [
        ...AUDIT_SELECT_BASE_COLUMNS,
        `${additionalApproversColumn} AS additionalapprovers`
    ].join(', ');
};

const normalizeLockedValue = (value) => {
    if (Array.isArray(value)) {
        return value.some((item) => Number(item) === 1) ? 1 : 0;
    }
    if (value && typeof value === 'object' && typeof value.length === 'number') {
        return Array.from(value).some((item) => Number(item) === 1) ? 1 : 0;
    }
    if (typeof value === 'boolean') {
        return value ? 1 : 0;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed === '') return 0;
        const num = Number(trimmed);
        if (Number.isFinite(num)) return num === 1 ? 1 : 0;
    }
    const num = Number(value);
    return Number.isFinite(num) && num === 1 ? 1 : 0;
};

const parseAuditRow = (row) => {
    const additionalApprovers = normalizeStringArray(row.additionalapprovers ?? row.additionalauditors);
    return {
        scheduleId: row.scheduleid,
        previousScheduleId: row.previousscheduleid ?? null,
        title: row.title,
        auditTypeId: row.audittypeid,
        intExtId: row.intextid,
        customerId: row.customerid,
        functionId: normalizeNumberArray(row.functionid),
        standardIds: normalizeNumberArray(row.standardids),
        stage: row.stage,
        stageBeforeInactive: row.stagebeforeinactive,
        expectedStartDate: row.expectedstartdate,
        expectedCompletionDate: row.expectedcompletiondate,
        startDate: row.startdate,
        divisionId: parseNumberArray(row.divisionid),
        programIds: parseNumberArray(row.programids),
        sectorId: row.sectorid,
        siteIds: normalizeNumberArray(row.siteids),
        businessUnitIds: parseNumberArray(row.businessunitids),
        operatingUnitIds: parseNumberArray(row.operatingunitids),
        leadAuditorId: row.leadauditorid,
        additionalAuditorIds: normalizeNumberArray(row.additionalauditorids),
        locked: normalizeLockedValue(row.locked),
        comment: row.comment,
        scope: row.scope,
        safety: row.safety,
        clearance: row.clearance,
        safetyEquipmentIds: normalizeNumberArray(row.safetyequipmentids),
        trainingRequirementIds: normalizeNumberArray(row.trainingrequirementids),
        famaIds: normalizeStringArray(row.famaids),
        intervieweeIds: normalizeStringArray(row.intervieweeids),
        specialConsiderations: row.specialconsiderations,
        overview: row.overview,
        evaluator: row.evaluator,
        relatedItems: row.relateditems,
        programManager: row.programmanager,
        maLeadManager: row.maleadmanager,
        cui: row.cui,
        delayCause: row.delaycause,
        auditorsTime: row.auditorstime,
        auditorstime: row.auditorstime,
        approver: row.approver,
        additionalApprovers,
        approvedAt: row.approvedat,
        submittedAt: row.submittedat,
        createdAt: row.createdat,
        updatedAt: row.updatedat
    };
};

const normalizeIdentifierList = (value) => {
    if (Array.isArray(value)) {
        return value
            .map((item) => String(item ?? '').trim())
            .filter(Boolean);
    }
    if (value === null || value === undefined) {
        return [];
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
            return [];
        }
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                return parsed
                    .map((item) => String(item ?? '').trim())
                    .filter(Boolean);
            }
            if (parsed !== null && parsed !== undefined) {
                const parsedValue = String(parsed).trim();
                return parsedValue ? [parsedValue] : [];
            }
        } catch {
            // fall through to treat as a plain scalar identifier
        }
        return [trimmed];
    }
    const trimmed = String(value).trim();
    return trimmed ? [trimmed] : [];
};

const resolveApproverIdentifierToMyId = async (queryable, identifier) => {
    const normalizedIdentifier = String(identifier ?? '').trim();
    if (!normalizedIdentifier) {
        return null;
    }

    const rosterRows = await getRosterRowsByMyIds([normalizedIdentifier]);
    if (rosterRows[0]?.myid) {
        return rosterRows[0].myid;
    }

    const parsedAuditorId = Number(normalizedIdentifier);
    if (Number.isFinite(parsedAuditorId)) {
        const auditorResult = await queryable.query(
            `SELECT TOP 1 myid
             FROM auditors_r
             WHERE auditorid = $1`,
            [parsedAuditorId]
        );
        if (auditorResult.rows[0]?.myid) {
            return auditorResult.rows[0].myid;
        }
    }

    return normalizedIdentifier;
};

const resolveApproverIdentifiersToMyIds = async (queryable, identifiers) => {
    const normalizedIdentifiers = [...new Set(normalizeIdentifierList(identifiers))];
    if (normalizedIdentifiers.length === 0) {
        return [];
    }

    const resolvedIdentifiers = [];
    for (const identifier of normalizedIdentifiers) {
        const resolvedMyId = await resolveApproverIdentifierToMyId(queryable, identifier);
        if (resolvedMyId && !resolvedIdentifiers.includes(resolvedMyId)) {
            resolvedIdentifiers.push(resolvedMyId);
        }
    }

    return resolvedIdentifiers;
};

const hasCuiAccess = ({ audit, userInfo }) => {
    return Number(audit?.cui) !== 1 || Number(userInfo?.cuiapproved) === 1;
};

const getAuditForAccessCheck = async (client, scheduleId) => {
    const additionalApproversColumn = await getAuditAdditionalApproversColumn(client);
    const result = await client.query(
        `SELECT ${getAuditSelectColumns(additionalApproversColumn)}, CAST(locked AS INT) AS locked FROM audits_r WHERE scheduleid = $1`,
        [Number(scheduleId)]
    );
    if (result.rows.length === 0 || Number(result.rows[0].stage) === -3) return null;
    return parseAuditRow(result.rows[0]);
};

// Test database connection
sqlPoolPromise
    .then(async () => {
        await pool.query('SELECT GETDATE()');
        markDbHealthy('audit');
        console.log('Database connected successfully');
    })
    .catch((err) => {
        markDbUnhealthy('audit', err);
        console.error('Database connection error:', err);
    });

rosterPoolPromise
    .then(async () => {
        await rosterPool.query('SELECT GETDATE()');
        markDbHealthy('roster');
        console.log('Roster database connected successfully');
    })
    .catch((err) => {
        markDbUnhealthy('roster', err);
        console.error('Roster database connection error:', err);
    });

app.get(['/api/healthz'], async (_req, res) => {
    const result = {
        ok: true,
        timestamp: new Date().toISOString(),
        pid: process.pid,
        cwd: process.cwd(),
        db: {
            audit: { ...dbHealth.audit },
            roster: { ...dbHealth.roster }
        },
        envPresent: {
            auditserver: Boolean(process.env.auditserver),
            auditdb: Boolean(process.env.auditdb),
            audituser: Boolean(process.env.audituser),
            auditpassword: Boolean(process.env.auditpassword),
            server: Boolean(process.env.server),
            database: Boolean(process.env.database),
            user: Boolean(process.env.user),
            password: Boolean(process.env.password)
        }
    };

    try {
        await pool.query('SELECT GETDATE() AS currentTime');
        markDbHealthy('audit');
        result.db.audit = { ...dbHealth.audit };
    } catch (error) {
        markDbUnhealthy('audit', error);
        result.ok = false;
        result.db.audit = { ...dbHealth.audit };
    }

    try {
        await rosterPool.query('SELECT GETDATE() AS currentTime');
        markDbHealthy('roster');
        result.db.roster = { ...dbHealth.roster };
    } catch (error) {
        markDbUnhealthy('roster', error);
        result.ok = false;
        result.db.roster = { ...dbHealth.roster };
    }

    res.status(result.ok ? 200 : 500).json(result);
});

// Normalized audit question/finding model. The legacy /nonconformances API
// remains as a flattened finding view so reports and metrics can consume findings
// without needing to know how Conduct Audit groups them.
const mapAuditFindingRow = (row) => ({
    ncId: row.findingid,
    findingId: row.findingid,
    questionId: row.questionid,
    scheduleId: row.scheduleid,
    type: row.type,
    sourceId: row.sourceid,
    section: row.section,
    subsection: row.subsection,
    question: row.question,
    questionSortOrder: row.questionsortorder,
    findingSortOrder: row.findingsortorder,
    responseNumber: Number(row.responsenumber ?? 1),
    findingType: row.findingtype,
    severity: row.severity,
    response: row.response,
    auditorComment: row.auditorcomment,
    details: row.details,
    AIN: row.ain,
    division: parseMaybeJsonArray(row.division),
    sector: parseMaybeJsonArray(row.sector),
    qma: parseMaybeJsonArray(row.qma),
    other: parseMaybeJsonArray(row.other),
    files: parseMaybeJsonArray(row.files),
    createdAt: row.findingcreatedat,
    updatedAt: row.findingupdatedat
});

const loadAuditQuestions = async (queryable, scheduleId) => {
    const result = await queryable.query(
        `SELECT
            q.questionid,
            q.scheduleid,
            q.[type],
            q.sourceid,
            q.section,
            q.subsection,
            q.question,
            q.sortorder AS questionsortorder,
            q.createdat AS questioncreatedat,
            q.updatedat AS questionupdatedat,
            f.findingid,
            f.findingtype,
            f.response,
            f.auditorcomment,
            f.details,
            f.ain,
            f.division,
            f.sector,
            f.qma,
            f.other,
            f.files,
            f.severity,
            f.sortorder AS findingsortorder,
            f.createdat AS findingcreatedat,
            f.updatedat AS findingupdatedat
         FROM audit_questions_r AS q
         LEFT JOIN audit_findings_r AS f ON f.questionid = q.questionid
         WHERE q.scheduleid = $1
         ORDER BY q.sortorder, q.questionid, f.sortorder, f.findingid`,
        [scheduleId]
    );

    const questionsById = new Map();
    for (const row of result.rows) {
        const questionId = Number(row.questionid);
        if (!questionsById.has(questionId)) {
            questionsById.set(questionId, {
                questionId,
                scheduleId: Number(row.scheduleid),
                type: row.type,
                sourceId: row.sourceid === null || row.sourceid === undefined ? null : Number(row.sourceid),
                section: row.section,
                subsection: row.subsection,
                question: row.question || '',
                sortOrder: Number(row.questionsortorder ?? 0),
                createdAt: row.questioncreatedat,
                updatedAt: row.questionupdatedat,
                findings: []
            });
        }

        if (row.findingid !== null && row.findingid !== undefined) {
            questionsById.get(questionId).findings.push({
                findingId: Number(row.findingid),
                ncId: Number(row.findingid),
                findingType: row.findingtype,
                severity: row.severity,
                response: row.response || '',
                auditorComment: row.auditorcomment || '',
                details: row.details || '',
                AIN: row.ain || '',
                division: parseMaybeJsonArray(row.division),
                sector: parseMaybeJsonArray(row.sector),
                qma: parseMaybeJsonArray(row.qma),
                other: parseMaybeJsonArray(row.other),
                files: parseMaybeJsonArray(row.files),
                sortOrder: Number(row.findingsortorder ?? 0),
                createdAt: row.findingcreatedat,
                updatedAt: row.findingupdatedat
            });
        }
    }

    return [...questionsById.values()];
};

const flattenAuditQuestions = (questions) => (questions || []).flatMap((question) =>
    (question.findings || []).map((finding, index) => ({
        ncId: finding.findingId,
        findingId: finding.findingId,
        questionId: question.questionId,
        scheduleId: question.scheduleId,
        type: question.type,
        sourceId: question.sourceId,
        section: question.section,
        subsection: question.subsection,
        question: question.question,
        questionSortOrder: question.sortOrder,
        findingSortOrder: finding.sortOrder,
        responseNumber: index + 1,
        findingType: finding.findingType,
        severity: finding.severity,
        response: finding.response,
        auditorComment: finding.auditorComment,
        details: finding.details,
        AIN: finding.AIN,
        division: finding.division,
        sector: finding.sector,
        qma: finding.qma,
        other: finding.other,
        files: finding.files,
        createdAt: finding.createdAt,
        updatedAt: finding.updatedAt
    }))
);

const attachEvidenceFileMetadata = async (queryable, findings) => {
    const fileIds = [...new Set((findings || []).flatMap((finding) => finding.files || [])
        .map(Number)
        .filter((fileId) => Number.isSafeInteger(fileId) && fileId > 0))];
    if (fileIds.length === 0) {
        for (const finding of findings || []) finding.evidenceFiles = [];
        return;
    }

    const placeholders = fileIds.map((_, idx) => `$${idx + 1}`).join(', ');
    const result = await queryable.query(
        `SELECT fileId, fileName, fileSize
         FROM auditor_files_r
         WHERE fileId IN (${placeholders})`,
        fileIds
    );
    const evidenceById = new Map(result.rows.map((file) => [
        Number(file.fileid),
        {
            fileId: Number(file.fileid),
            fileName: file.filename,
            fileSize: file.filesize
        }
    ]));

    for (const finding of findings || []) {
        finding.evidenceFiles = [...new Set((finding.files || []).map(Number))]
            .map((fileId) => evidenceById.get(fileId))
            .filter(Boolean);
    }
};

const getAuditQuestionsReadAccess = async (req, res, auditId) => {
    const userInfo = await getCurrentUserInfo(req);
    const audit = await getAuditForAccessCheck(pool, auditId);
    let approverScheduleIds = new Set();

    if (userInfo?.myid) {
        const approvalsResult = await pool.query(
            'SELECT scheduleid FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $2',
            [auditId, userInfo.myid]
        );
        if (approvalsResult.rows.length > 0) approverScheduleIds.add(auditId);
    }

    if (!audit || !userInfo || !canAccessAudit({ audit, userInfo, report: true, approverScheduleIds })) {
        res.status(404).json({ success: false, error: 'Audit not found' });
        return null;
    }
    if (!hasCuiAccess({ audit, userInfo })) {
        sendCuiAccessDenied(res, { req, userInfo });
        return null;
    }
    return { audit, userInfo };
};

// Conduct Audit consumes the nested representation so one question can own
// multiple independent responses/findings.
app.get('/api/audit-questions/:scheduleId', async (req, res) => {
    try {
        const auditId = Number(req.params.scheduleId);
        if (!Number.isSafeInteger(auditId) || auditId <= 0) {
            return res.status(404).json({ success: false, error: 'Audit not found' });
        }
        if (!await getAuditQuestionsReadAccess(req, res, auditId)) return;
        const questions = await loadAuditQuestions(pool, auditId);

        if (req.query.includeEvidenceFiles === 'true') {
            const flattened = flattenAuditQuestions(questions);
            await attachEvidenceFileMetadata(pool, flattened);
            const evidenceByFindingId = new Map(
                flattened.map((finding) => [Number(finding.findingId), finding.evidenceFiles || []])
            );
            questions.forEach((question) => {
                (question.findings || []).forEach((finding) => {
                    finding.evidenceFiles = evidenceByFindingId.get(Number(finding.findingId)) || [];
                });
            });
        }

        res.json(questions);
    } catch (error) {
        console.error('Error fetching audit questions:', error);
        if (!res.headersSent) res.status(500).json({ success: false, error: error.message });
    }
});

// Flatten findings for reports, metrics, Nonconformities, and compatibility.
app.get('/api/nonconformances/:scheduleId', async (req, res) => {
    try {
        const auditId = Number(req.params.scheduleId);
        if (!Number.isSafeInteger(auditId) || auditId <= 0) {
            return res.status(404).json({ success: false, error: 'Audit not found' });
        }
        if (!await getAuditQuestionsReadAccess(req, res, auditId)) return;

        const questions = await loadAuditQuestions(pool, auditId);
        const findings = flattenAuditQuestions(questions);
        if (req.query.includeEvidenceFiles === 'true') {
            await attachEvidenceFileMetadata(pool, findings);
        }
        res.json(findings);
    } catch (error) {
        console.error('Error fetching nonconformances:', error);
        if (!res.headersSent) res.status(500).json({ success: false, error: error.message });
    }
});

// Get files for current auditor
const auditorFilesStatusColumnsPromiseBySchema = new Map();

async function getAuditorFilesStatusColumns(schemaName) {
    const normalizedSchemaName = normalizeSchemaIdentifier(schemaName || getCurrentAuditSchema());
    const cacheKey = String(normalizedSchemaName || '');
    if (!auditorFilesStatusColumnsPromiseBySchema.has(cacheKey)) {
        auditorFilesStatusColumnsPromiseBySchema.set(cacheKey, (async () => {
            const poolConn = await sqlPoolPromise;
            const request = poolConn.request();
            return runQuery(
                request,
                `SELECT LOWER(COLUMN_NAME) AS column_name
             FROM INFORMATION_SCHEMA.COLUMNS
             WHERE LOWER(TABLE_SCHEMA) = LOWER($1)
               AND LOWER(TABLE_NAME) = LOWER('auditor_files_r')
               AND LOWER(COLUMN_NAME) IN ('active', 'archived')`,
                [normalizedSchemaName]
            );
        })()
            .then((result) => {
                const columnNames = new Set(result.rows.map((row) => row.column_name));
                return {
                    hasActiveColumn: columnNames.has('active'),
                    hasArchivedColumn: columnNames.has('archived')
                };
            })
            .catch((error) => {
                auditorFilesStatusColumnsPromiseBySchema.delete(cacheKey);
                throw error;
            }));
    }
    return auditorFilesStatusColumnsPromiseBySchema.get(cacheKey);
}

function isTruthyStatusValue(value) {
    return value === true || value === 1 || value === '1' || value === 't' || value === 'true';
}

function getAuditorFileActiveValue(row, statusColumns) {
    if (statusColumns.hasActiveColumn) {
        return isTruthyStatusValue(row.active);
    }
    if (statusColumns.hasArchivedColumn) {
        return !isTruthyStatusValue(row.archived);
    }
    return true;
}

app.get('/api/auditor-files', async (req, res) => {
    try {
        const auditSchema = getAuditSchemaForRequest(req);
        const auditorId = await getCurrentAuditorId(req, { auditSchema });
        if (!auditorId) {
            return res.status(403).json({ success: false, error: 'User is not an auditor.' });
        }

        const statusColumns = await getAuditorFilesStatusColumns(auditSchema);
        const result = await pool.queryWithSchema(
            auditSchema,
            `SELECT fileId, fileName, mimeType, fileSize, createdAt${statusColumns.hasActiveColumn ? ', active' : ''}${statusColumns.hasArchivedColumn ? ', archived' : ''}
             FROM auditor_files_r
             WHERE auditorId = $1
             ORDER BY createdAt DESC`,
            [auditorId]
        );

        const files = result.rows.map((row) => ({
            fileId: row.fileid,
            fileName: row.filename,
            mimeType: row.mimetype,
            fileSize: row.filesize,
            createdAt: row.createdat,
            active: getAuditorFileActiveValue(row, statusColumns) ? 1 : 0
        }));

        res.json(files);
    } catch (error) {
        console.error('Error fetching auditor files:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Upload file for current auditor
app.post('/api/auditor-files', async (req, res) => {
    const auditSchema = getAuditSchemaForRequest(req);
    let auditorId = null;
    let transactionClient = null;
    try {
        auditorId = await getCurrentAuditorId(req, { auditSchema });
        if (!auditorId) {
            return res.status(403).json({ success: false, error: 'User is not an auditor.' });
        }

        await runAuditorFileUpload(req, res);

        const uploadedFiles = getAuditorUploadFilesFromRequest(req);
        if (uploadedFiles.length === 0) {
            return res.status(400).json({ success: false, error: 'No file uploaded.' });
        }

        const sanitizedFiles = uploadedFiles.map((file) => ({
            fileName: sanitizeFilename(file.originalname),
            mimeType: file.mimetype,
            fileSize: file.size,
            fileHash: crypto.createHash('sha256').update(file.buffer).digest('hex'),
            fileData: file.buffer
        }));
        const selectedNameCounts = sanitizedFiles.reduce((counts, file) => {
            const normalizedName = String(file.fileName || '').trim().toLowerCase();
            if (normalizedName) {
                counts.set(normalizedName, (counts.get(normalizedName) || 0) + 1);
            }
            return counts;
        }, new Map());
        const duplicateSelectedNames = [...selectedNameCounts.entries()]
            .filter(([, count]) => count > 1)
            .map(([name]) => name);
        if (duplicateSelectedNames.length > 0) {
            return res.status(409).json({
                success: false,
                error: `Duplicate file names were selected: ${duplicateSelectedNames.join(', ')}.`
            });
        }

        const selectedFileNames = sanitizedFiles.map((file) => file.fileName);
        const duplicatePlaceholders = selectedFileNames.map((_, index) => `$${index + 2}`).join(', ');
        const duplicateCheck = await pool.queryWithSchema(
            auditSchema,
            `SELECT fileId, fileName
             FROM auditor_files_r
             WHERE auditorId = $1 AND fileName IN (${duplicatePlaceholders})`,
            [auditorId, ...selectedFileNames]
        );

        if (duplicateCheck.rowCount > 0) {
            return res.status(409).json({
                success: false,
                error: `A file with that name already exists: ${duplicateCheck.rows.map((row) => row.filename).join(', ')}.`
            });
        }

        const statusColumns = await getAuditorFilesStatusColumns(auditSchema);
        const statusInsertColumn = statusColumns.hasActiveColumn ? ', active' : (statusColumns.hasArchivedColumn ? ', archived' : '');
        const statusInsertPlaceholder = statusColumns.hasActiveColumn || statusColumns.hasArchivedColumn ? ', $7' : '';
        const statusReturning = statusColumns.hasActiveColumn ? ', active' : (statusColumns.hasArchivedColumn ? ', archived' : '');
        const statusInsertValue = statusColumns.hasActiveColumn ? [1] : (statusColumns.hasArchivedColumn ? [0] : []);
        transactionClient = await pool.connect();
        await transactionClient.query('BEGIN');

        const savedFiles = [];
        for (const file of sanitizedFiles) {
            const insertResult = await transactionClient.query(
                `INSERT INTO auditor_files_r (
                    auditorId, fileName, mimeType, fileSize, fileHash, fileData${statusInsertColumn}
                 )
                 VALUES ($1, $2, $3, $4, $5, $6${statusInsertPlaceholder})
                 RETURNING fileId, fileName, mimeType, fileSize, createdAt${statusReturning}`,
                [
                    auditorId,
                    file.fileName,
                    file.mimeType,
                    file.fileSize,
                    file.fileHash,
                    file.fileData,
                    ...statusInsertValue
                ]
            );
            const saved = insertResult.rows[0];
            savedFiles.push({
                fileId: saved.fileid,
                fileName: saved.filename,
                mimeType: saved.mimetype,
                fileSize: saved.filesize,
                createdAt: saved.createdat,
                active: getAuditorFileActiveValue(saved, statusColumns) ? 1 : 0
            });
        }

        await transactionClient.query('COMMIT');
        transactionClient.release();
        transactionClient = null;

        res.json(savedFiles);
    } catch (error) {
        if (transactionClient) {
            await rollbackTransaction(transactionClient, 'auditor file upload');
            transactionClient.release();
        }
        console.error('Error uploading auditor file:', {
            diagnostics: buildAuditorFileUploadDiagnostics(req, { auditSchema, auditorId }),
            error: serializeUploadError(error)
        });
        const uploadFailureResponse = getAuditorFileUploadFailureResponse(error);
        if (uploadFailureResponse) {
            return res.status(uploadFailureResponse.status).json({ success: false, error: uploadFailureResponse.error });
        }
        res.status(500).json({ success: false, error: error.message });
    }
});

// Download file for current auditor
app.get('/api/auditor-files/:fileId/download', async (req, res) => {
    try {
        const auditSchema = getAuditSchemaForRequest(req);
        const auditorId = await getCurrentAuditorId(req, { auditSchema });
        if (!auditorId) {
            return res.status(403).json({ success: false, error: 'User is not an auditor.' });
        }

        const { fileId } = req.params;
        const result = await pool.queryWithSchema(
            auditSchema,
            `SELECT fileName, mimeType, fileData
             FROM auditor_files_r
             WHERE fileId = $1 AND auditorId = $2`,
            [Number(fileId), auditorId]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'File not found.' });
        }

        const row = result.rows[0];
        const safeName = sanitizeFilename(row.filename);
        res.setHeader('Content-Type', row.mimetype || 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.send(row.filedata);
    } catch (error) {
        console.error('Error downloading auditor file:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

async function updateAuditorFileActiveHandler(req, res) {
    try {
        const auditSchema = getAuditSchemaForRequest(req);
        const auditorId = await getCurrentAuditorId(req, { auditSchema });
        if (!auditorId) {
            return res.status(403).json({ success: false, error: 'User is not an auditor.' });
        }

        const statusColumns = await getAuditorFilesStatusColumns(auditSchema);
        if (!statusColumns.hasActiveColumn && !statusColumns.hasArchivedColumn) {
            return res.status(501).json({ success: false, error: 'File status is not configured on this server.' });
        }

        const { fileId } = req.params;
        const activeValue = req.body?.active ? 1 : 0;
        const persistedStatusValue = statusColumns.hasActiveColumn ? activeValue : (activeValue ? 0 : 1);
        const statusAssignment = statusColumns.hasActiveColumn ? 'active = $1' : 'archived = $1';
        const statusReturning = `${statusColumns.hasActiveColumn ? ', active' : ''}${statusColumns.hasArchivedColumn ? ', archived' : ''}`;
        const result = await pool.queryWithSchema(
            auditSchema,
            `UPDATE auditor_files_r
             SET ${statusAssignment}
             WHERE fileId = $2 AND auditorId = $3
             RETURNING fileId, fileName, mimeType, fileSize, createdAt${statusReturning}`,
            [persistedStatusValue, Number(fileId), auditorId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'File not found.' });
        }

        const row = result.rows[0];
        res.json({
            success: true,
            file: {
                fileId: row.fileid,
                fileName: row.filename,
                mimeType: row.mimetype,
                fileSize: row.filesize,
                createdAt: row.createdat,
                active: getAuditorFileActiveValue(row, statusColumns) ? 1 : 0
            }
        });
    } catch (error) {
        console.error('Error updating auditor file status:', error);
        res.status(500).json({ success: false, error: error.message });
    }
}

app.post('/api/auditor-files/:fileId/active', async (req, res) => {
    return updateAuditorFileActiveHandler(req, res);
});

// Download all objective evidence files for an audit (zip)
// Both the audit-wide ZIP and question-specific downloads use the same report
// access rules; file ownership alone must not grant access to another audit.
const getObjectiveEvidenceAudit = async (req, res, auditId) => {
    if (!Number.isSafeInteger(auditId) || auditId <= 0) {
        res.status(404).json({ success: false, error: 'Audit not found' });
        return null;
    }
    const userInfo = await getCurrentUserInfo(req);
    const audit = await getAuditForAccessCheck(pool, auditId);
    let approverScheduleIds = new Set();
    if (userInfo?.myid) {
        const approvalsResult = await pool.query(
            'SELECT scheduleid FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $2',
            [auditId, userInfo.myid]
        );
        if (approvalsResult.rows.length > 0) {
            approverScheduleIds.add(auditId);
        }
    }
    if (!audit || !userInfo || !canAccessAudit({ audit, userInfo, report: true, approverScheduleIds })) {
        res.status(404).json({ success: false, error: 'Audit not found' });
        return null;
    }
    if (!hasCuiAccess({ audit, userInfo })) {
        sendCuiAccessDenied(res, { req, userInfo });
        return null;
    }
    return audit;
};

// A file may be downloaded only if its ID is linked to this saved finding/response.
app.get('/api/audits/:scheduleId/objective-evidence/:ncId/:fileId/download', async (req, res) => {
    try {
        const auditId = Number(req.params.scheduleId);
        const ncId = Number(req.params.ncId);
        const fileId = Number(req.params.fileId);
        if (![auditId, ncId, fileId].every((id) => Number.isSafeInteger(id) && id > 0)) {
            return res.status(404).json({ success: false, error: 'File not found.' });
        }
        if (!await getObjectiveEvidenceAudit(req, res, auditId)) return;

        const findingResult = await pool.query(
            `SELECT f.files
             FROM audit_findings_r AS f
             INNER JOIN audit_questions_r AS q ON q.questionid = f.questionid
             WHERE q.scheduleid = $1 AND f.findingid = $2`,
            [auditId, ncId]
        );
        const linkedIds = findingResult.rows.length > 0
            ? parseMaybeJsonArray(findingResult.rows[0].files).map(Number)
            : [];
        if (!linkedIds.includes(fileId)) {
            return res.status(404).json({ success: false, error: 'File not found.' });
        }

        const fileResult = await pool.query(
            'SELECT fileName, mimeType, fileData FROM auditor_files_r WHERE fileId = $1',
            [fileId]
        );
        if (fileResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'File not found.' });
        }
        const file = fileResult.rows[0];
        res.setHeader('Content-Type', file.mimetype || 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${sanitizeFilename(file.filename)}"`);
        res.send(file.filedata);
    } catch (error) {
        console.error('Error downloading response objective evidence:', error);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Failed to download objective evidence.' });
    }
});

// Omit filters to download all audit evidence. questionId aggregates every
// response under one question; ncId/findingId limits the ZIP to one response.
app.get('/api/audits/:scheduleId/objective-evidence.zip', async (req, res) => {
    try {
        const auditId = Number(req.params.scheduleId);
        const questionId = req.query.questionId === undefined ? null : Number(req.query.questionId);
        const findingIdValue = req.query.findingId ?? req.query.ncId;
        const findingId = findingIdValue === undefined ? null : Number(findingIdValue);

        if (questionId !== null && (!Number.isSafeInteger(questionId) || questionId <= 0)) {
            return res.status(400).json({ success: false, error: 'Valid question ID required.' });
        }
        if (findingId !== null && (!Number.isSafeInteger(findingId) || findingId <= 0)) {
            return res.status(400).json({ success: false, error: 'Valid finding ID required.' });
        }
        if (questionId !== null && findingId !== null) {
            return res.status(400).json({ success: false, error: 'Choose either questionId or findingId, not both.' });
        }
        if (!await getObjectiveEvidenceAudit(req, res, auditId)) return;

        let evidenceQuery = `
            SELECT f.findingid, f.files
            FROM audit_findings_r AS f
            INNER JOIN audit_questions_r AS q ON q.questionid = f.questionid
            WHERE q.scheduleid = $1`;
        const params = [auditId];

        if (questionId !== null) {
            evidenceQuery += ' AND q.questionid = $2';
            params.push(questionId);
        } else if (findingId !== null) {
            evidenceQuery += ' AND f.findingid = $2';
            params.push(findingId);
        }

        const evidenceResult = await pool.query(evidenceQuery, params);
        if ((questionId !== null || findingId !== null) && evidenceResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Question or finding not found.' });
        }

        const fileIdSet = new Set();
        evidenceResult.rows.forEach((row) => {
            parseMaybeJsonArray(row.files).forEach((id) => {
                const parsed = Number(id);
                if (Number.isSafeInteger(parsed) && parsed > 0) fileIdSet.add(parsed);
            });
        });

        const fileIds = Array.from(fileIdSet);
        if (fileIds.length === 0) {
            return res.status(404).json({ success: false, error: 'No objective evidence files found.' });
        }

        const fileIdPlaceholders = fileIds.map((_, idx) => `$${idx + 1}`).join(', ');
        const filesResult = await pool.query(
            `SELECT fileId, fileName, mimeType, fileData
             FROM auditor_files_r
             WHERE fileId IN (${fileIdPlaceholders})`,
            fileIds
        );

        if (filesResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'No objective evidence files found.' });
        }

        const zipName = questionId !== null
            ? `audit-${auditId}-question-${questionId}-objective-evidence.zip`
            : findingId !== null
                ? `audit-${auditId}-finding-${findingId}-objective-evidence.zip`
                : `audit-${auditId}-objective-evidence.zip`;
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);

        const archive = archiver('zip', { zlib: { level: 9 } });
        archive.on('error', (err) => {
            console.error('Error creating zip:', err);
            if (!res.headersSent) {
                res.status(500).json({ success: false, error: 'Failed to create zip.' });
            } else {
                res.end();
            }
        });
        archive.pipe(res);

        const usedNames = new Set();
        filesResult.rows.forEach((file) => {
            const safeName = sanitizeFilename(file.filename || `file-${file.fileid}`);
            let archiveName = safeName;
            if (usedNames.has(archiveName.toLowerCase())) {
                const dot = safeName.lastIndexOf('.');
                const stem = dot > 0 ? safeName.slice(0, dot) : safeName;
                const extension = dot > 0 ? safeName.slice(dot) : '';
                archiveName = `${stem}-${file.fileid}${extension}`;
                let suffix = 2;
                while (usedNames.has(archiveName.toLowerCase())) {
                    archiveName = `${stem}-${file.fileid}-${suffix++}${extension}`;
                }
            }
            usedNames.add(archiveName.toLowerCase());
            archive.append(file.filedata, { name: archiveName });
        });

        await archive.finalize();
    } catch (error) {
        console.error('Error building objective evidence zip:', error);
        if (!res.headersSent) res.status(500).json({ success: false, error: error.message });
    }
});

// Get current user info based on networkId header mapping
app.get('/api/current-user', async (req, res) => {
    try {
        const row = await getCurrentUserInfo(req);
        if (!row) {
            return res.json({
                name: 'User',
                myId: null,
                networkId: null,
                auditorId: null,
                divisionId: null,
                isAdmin: false,
                isFoeAdmin: false
            });
        }

        let isFoeAdmin = false;
        if (row.myid) {
            const foeAuditorResult = await pool.query(`
                SELECT TOP 1 [Admin]
                FROM [dbo].[FodeAuditors]
                WHERE LOWER(TRIM([MyID])) = LOWER(TRIM($1))
            `, [row.myid]);
            isFoeAdmin = Number(foeAuditorResult.rows[0]?.admin ?? 0) === 1;
        }

        res.json({
            name: row.rostername,
            myId: row.myid,
            networkId: row.networkid,
            auditorId: row.auditorid,
            divisionId: row.divisionid,
            programIds: normalizeNumberArray(row.programids),
            cuiApproved: Number(row.cuiapproved) === 1 ? 1 : 0,
            isAdmin: Boolean(row.admin),
            isFoeAdmin
        });
    } catch (error) {
        console.error('Error fetching current user:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Request auditor access (queue email to division lead)
app.post('/api/request-auditor-access', async (req, res) => {
    const client = await pool.connect();
    try {
        const userInfo = await getCurrentUserInfo(req);
        if (!userInfo?.myid) {
            return res.status(400).json({ success: false, error: 'User not found.' });
        }

        const { divisionId, reason } = req.body;
        const parsedDivisionId = parseInt(divisionId, 10);
        if (!parsedDivisionId || !reason || !String(reason).trim()) {
            return res.status(400).json({ success: false, error: 'Division and reason are required.' });
        }

        const rosterResult = await rosterPool.query(
            'SELECT rostername, email, myid FROM roster_r WHERE myid = $1',
            [userInfo.myid]
        );
        const requester = rosterResult.rows[0];
        if (!requester?.email) {
            return res.status(400).json({ success: false, error: 'Requester email not found.' });
        }

        const divisionResult = await client.query(
            'SELECT divisionname, leadid FROM divisions_r WHERE divisionid = $1',
            [parsedDivisionId]
        );
        const division = divisionResult.rows[0];
        if (!division?.leadid) {
            return res.status(400).json({ success: false, error: 'Division lead not configured.' });
        }

        const leadAuditorResult = await client.query(
            `SELECT TOP 1 myid
             FROM auditors_r
             WHERE auditorid = $1`,
            [division.leadid]
        );
        const leadMyId = leadAuditorResult.rows[0]?.myid;
        const lead = leadMyId ? (await getRosterRowsByMyIds([leadMyId]))[0] : null;
        if (!lead?.email) {
            return res.status(400).json({ success: false, error: 'Division lead email not found.' });
        }

        const approveLink = buildAppRouteUrl(req, `/admin?myid=${encodeURIComponent(requester.myid || '')}`);
        const { subject, body } = buildAuditorAccessRequestEmail({
            requestName: requester.rostername,
            requestMyId: requester.myid,
            requestEmail: requester.email,
            divisionName: division.divisionname,
            reason,
            approveLink
        });

        const emailResult = await queueEmail(client, {
            toAddress: lead.email,
            subject,
            body
        });

        res.json({
            success: true,
            emailWarning: emailResult?.success === false
                ? 'Request submitted, but the notification email failed. The request saved anyway. Contact the division lead directly.'
                : null
        });
    } catch (error) {
        console.error('Error requesting auditor access:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

registerImprovementRoutes({
    app, pool, getCurrentUserInfo,
    notifyRequest: (req, user, request) => {
        const { subject, body } = buildImprovementSubmissionEmail({
            requestName: user.rostername,
            requestMyId: user.myid,
            requestEmail: user.email,
            improvementType: request.improvementType,
            reason: request.reason,
            improvementLink: buildAppRouteUrl(req, `/submit-improvement?request=${request.improvementId}`)
        });
        return queueEmail(pool, { toAddress: 'walter.osborne@ngc.com', ccAddress: user.email || null, subject, body });
    }
});

// Get all findings across non-archived audits. This intentionally keeps the
// legacy endpoint name because metrics/report consumers already use it.
app.get('/api/nonconformances', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                q.questionid,
                q.scheduleid,
                q.[type],
                q.sourceid,
                q.section,
                q.subsection,
                q.question,
                q.sortorder AS questionsortorder,
                f.findingid,
                f.findingtype,
                f.response,
                f.auditorcomment,
                f.details,
                f.ain,
                f.division,
                f.sector,
                f.qma,
                f.other,
                f.files,
                f.severity,
                f.sortorder AS findingsortorder,
                ROW_NUMBER() OVER (
                    PARTITION BY q.questionid
                    ORDER BY f.sortorder, f.findingid
                ) AS responsenumber,
                f.createdat AS findingcreatedat,
                f.updatedat AS findingupdatedat
             FROM audit_questions_r AS q
             INNER JOIN audit_findings_r AS f ON f.questionid = q.questionid
             INNER JOIN audits_r AS a ON a.scheduleid = q.scheduleid
             WHERE a.stage <> -3
             ORDER BY q.scheduleid, q.sortorder, q.questionid, f.sortorder, f.findingid`
        );
        res.json(result.rows.map(mapAuditFindingRow));
    } catch (error) {
        console.error('Error fetching all nonconformances:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

const asPositiveIntegerOrNull = (value) => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const saveAuditQuestionsForSchedule = async (
    client,
    scheduleId,
    questions,
    {
        deletedQuestionIds = [],
        replaceOmittedQuestions = false,
        replaceOmittedFindings = true
    } = {}
) => {
    const normalizedScheduleId = asPositiveIntegerOrNull(scheduleId);
    if (!normalizedScheduleId) throw new Error('Valid scheduleId is required.');
    if (!Array.isArray(questions)) throw new Error('questions must be an array.');

    const existingQuestionResult = await client.query(
        'SELECT questionid FROM audit_questions_r WHERE scheduleid = $1',
        [normalizedScheduleId]
    );
    const existingQuestionIds = new Set(existingQuestionResult.rows.map((row) => Number(row.questionid)));
    const keptQuestionIds = new Set();

    for (let questionIndex = 0; questionIndex < questions.length; questionIndex += 1) {
        const question = questions[questionIndex] || {};
        const type = String(question.type ?? '').trim();
        if (!type) throw new Error('Every audit question requires a type.');

        let questionId = asPositiveIntegerOrNull(question.questionId);
        const sourceId = asPositiveIntegerOrNull(question.sourceId);
        const section = question.section === null || question.section === undefined || question.section === ''
            ? null : Number(question.section);
        const subsection = question.subsection === null || question.subsection === undefined || question.subsection === ''
            ? null : Number(question.subsection);
        const sortOrder = Number.isFinite(Number(question.sortOrder))
            ? Number(question.sortOrder) : questionIndex + 1;
        const questionText = String(question.question ?? '');

        if (questionId) {
            if (!existingQuestionIds.has(questionId) || keptQuestionIds.has(questionId)) {
                throw new Error('Question ID does not belong to this audit or was submitted more than once.');
            }
            const updateResult = await client.query(
                `UPDATE audit_questions_r
                 SET [type] = $1, sourceid = $2, section = $3, subsection = $4,
                     question = $5, sortorder = $6, updatedat = CURRENT_TIMESTAMP
                 WHERE questionid = $7 AND scheduleid = $8`,
                [type, sourceId, section, subsection, questionText, sortOrder, questionId, normalizedScheduleId]
            );
            if (updateResult.rowCount !== 1) {
                throw new Error('Failed to update an existing audit question.');
            }
        } else {
            const insertResult = await client.query(
                `INSERT INTO audit_questions_r
                    (scheduleid, [type], sourceid, section, subsection, question, sortorder)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING questionid`,
                [normalizedScheduleId, type, sourceId, section, subsection, questionText, sortOrder]
            );
            questionId = Number(insertResult.rows[0]?.questionid);
            if (!Number.isSafeInteger(questionId)) {
                throw new Error('Failed to create audit question.');
            }
        }
        keptQuestionIds.add(questionId);

        const existingFindingResult = await client.query(
            'SELECT findingid FROM audit_findings_r WHERE questionid = $1',
            [questionId]
        );
        const existingFindingIds = new Set(existingFindingResult.rows.map((row) => Number(row.findingid)));
        const keptFindingIds = new Set();
        const findings = Array.isArray(question.findings) ? question.findings : [];

        for (let findingIndex = 0; findingIndex < findings.length; findingIndex += 1) {
            const finding = findings[findingIndex] || {};
            let findingId = asPositiveIntegerOrNull(finding.findingId ?? finding.ncId);
            const findingType = finding.findingType === null || finding.findingType === undefined || finding.findingType === ''
                ? null : Number(finding.findingType);
            const findingSortOrder = Number.isFinite(Number(finding.sortOrder))
                ? Number(finding.sortOrder) : findingIndex + 1;
            const values = [
                findingType,
                String(finding.response ?? ''),
                String(finding.auditorComment ?? ''),
                JSON.stringify(Array.isArray(finding.division) ? finding.division : []),
                JSON.stringify(Array.isArray(finding.sector) ? finding.sector : []),
                JSON.stringify(Array.isArray(finding.qma) ? finding.qma : []),
                JSON.stringify(Array.isArray(finding.other) ? finding.other : []),
                JSON.stringify(Array.isArray(finding.files) ? finding.files : []),
                findingSortOrder
            ];

            if (findingId) {
                if (!existingFindingIds.has(findingId) || keptFindingIds.has(findingId)) {
                    throw new Error('Finding ID does not belong to its question or was submitted more than once.');
                }
                const updateResult = await client.query(
                    `UPDATE audit_findings_r
                     SET findingtype = $1, response = $2, auditorcomment = $3,
                         division = $4, sector = $5, qma = $6, other = $7,
                         files = $8, sortorder = $9,
                         details = CASE WHEN $1 = 1 THEN details ELSE N'' END,
                         severity = CASE WHEN $1 = 1 THEN severity ELSE NULL END,
                         ain = CASE WHEN $1 = 1 THEN ain ELSE N'' END,
                         updatedat = CURRENT_TIMESTAMP
                     WHERE findingid = $10 AND questionid = $11`,
                    [...values, findingId, questionId]
                );
                if (updateResult.rowCount !== 1) {
                    throw new Error('Failed to update an existing audit finding.');
                }
            } else {
                const insertResult = await client.query(
                    `INSERT INTO audit_findings_r
                        (questionid, findingtype, response, auditorcomment, details, ain,
                         division, sector, qma, other, files, severity, sortorder)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
                     RETURNING findingid`,
                    [
                        questionId,
                        findingType,
                        String(finding.response ?? ''),
                        String(finding.auditorComment ?? ''),
                        String(finding.details ?? ''),
                        String(finding.AIN ?? finding.ain ?? ''),
                        JSON.stringify(Array.isArray(finding.division) ? finding.division : []),
                        JSON.stringify(Array.isArray(finding.sector) ? finding.sector : []),
                        JSON.stringify(Array.isArray(finding.qma) ? finding.qma : []),
                        JSON.stringify(Array.isArray(finding.other) ? finding.other : []),
                        JSON.stringify(Array.isArray(finding.files) ? finding.files : []),
                        finding.severity === null || finding.severity === undefined || finding.severity === ''
                            ? null : Number(finding.severity),
                        findingSortOrder
                    ]
                );
                findingId = Number(insertResult.rows[0]?.findingid);
                if (!Number.isSafeInteger(findingId)) throw new Error('Failed to create audit finding.');
            }
            keptFindingIds.add(findingId);
        }

        if (replaceOmittedFindings) {
            for (const existingFindingId of existingFindingIds) {
                if (!keptFindingIds.has(existingFindingId)) {
                    await client.query(
                        'DELETE FROM audit_findings_r WHERE findingid = $1 AND questionid = $2',
                        [existingFindingId, questionId]
                    );
                }
            }
        }
    }

    const questionIdsToDelete = new Set(
        (Array.isArray(deletedQuestionIds) ? deletedQuestionIds : [])
            .map(asPositiveIntegerOrNull)
            .filter(Boolean)
    );

    if (replaceOmittedQuestions) {
        for (const existingQuestionId of existingQuestionIds) {
            if (!keptQuestionIds.has(existingQuestionId)) {
                questionIdsToDelete.add(existingQuestionId);
            }
        }
    }

    for (const questionIdToDelete of questionIdsToDelete) {
        if (!existingQuestionIds.has(questionIdToDelete)) {
            throw new Error('Deleted question ID does not belong to this audit.');
        }
        if (keptQuestionIds.has(questionIdToDelete)) {
            throw new Error('A question cannot be both saved and deleted.');
        }
        // Explicit child delete keeps this safe even if a copied schema lost the FK/cascade.
        await client.query('DELETE FROM audit_findings_r WHERE questionid = $1', [questionIdToDelete]);
        await client.query(
            'DELETE FROM audit_questions_r WHERE questionid = $1 AND scheduleid = $2',
            [questionIdToDelete, normalizedScheduleId]
        );
    }

    return loadAuditQuestions(client, normalizedScheduleId);
};

app.post('/api/save-audit-questions', async (req, res) => {
    const client = await pool.connect();
    try {
        const { scheduleId, questions, deletedQuestionIds } = req.body || {};
        const userInfo = await getCurrentUserInfo(req);
        const audit = await getAuditForAccessCheck(client, scheduleId);
        if (!audit || !userInfo || !canEditAudit({ audit, userInfo })) {
            return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
        }
        if (!hasCuiAccess({ audit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }

        await client.query('BEGIN');
        const savedQuestions = await saveAuditQuestionsForSchedule(
            client,
            scheduleId,
            questions,
            { deletedQuestionIds }
        );
        await client.query('COMMIT');

        res.json({
            success: true,
            message: 'Audit questions and findings saved successfully',
            questions: savedQuestions
        });
    } catch (error) {
        await rollbackTransaction(client, 'save audit questions');
        console.error('Error saving audit questions:', error);
        if (!res.headersSent) res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Compatibility for older clients during rollout. Each flattened row is grouped
// by questionId when present; otherwise it becomes its own question.
app.post('/api/save-nonconformances', async (req, res) => {
    const client = await pool.connect();
    try {
        const { scheduleId, nonconformances } = req.body || {};
        const userInfo = await getCurrentUserInfo(req);
        const audit = await getAuditForAccessCheck(client, scheduleId);
        if (!audit || !userInfo || !canEditAudit({ audit, userInfo })) {
            return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
        }
        if (!hasCuiAccess({ audit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }

        const incomingFindings = Array.isArray(nonconformances) ? nonconformances : [];
        const incomingFindingIds = [...new Set(
            incomingFindings
                .map((nc) => asPositiveIntegerOrNull(nc?.findingId ?? nc?.ncId))
                .filter(Boolean)
        )];
        const findingQuestionMap = new Map();

        if (incomingFindingIds.length > 0) {
            const placeholders = incomingFindingIds.map((_, index) => `$${index + 2}`).join(', ');
            const mappingResult = await client.query(
                `SELECT f.findingid, q.questionid
                 FROM audit_findings_r AS f
                 INNER JOIN audit_questions_r AS q ON q.questionid = f.questionid
                 WHERE q.scheduleid = $1
                   AND f.findingid IN (${placeholders})`,
                [scheduleId, ...incomingFindingIds]
            );
            mappingResult.rows.forEach((row) => {
                findingQuestionMap.set(Number(row.findingid), Number(row.questionid));
            });
        }

        const grouped = new Map();
        incomingFindings.forEach((nc, index) => {
            const incomingFindingId = asPositiveIntegerOrNull(nc?.findingId ?? nc?.ncId);
            const existingQuestionId = asPositiveIntegerOrNull(nc?.questionId)
                || findingQuestionMap.get(incomingFindingId)
                || null;
            const key = existingQuestionId ? `question:${existingQuestionId}` : `row:${index}`;
            if (!grouped.has(key)) {
                grouped.set(key, {
                    questionId: existingQuestionId,
                    type: nc?.type,
                    sourceId: nc?.sourceId ?? null,
                    section: nc?.section ?? null,
                    subsection: nc?.subsection ?? null,
                    question: nc?.question || '',
                    sortOrder: nc?.questionSortOrder ?? index + 1,
                    findings: []
                });
            }
            grouped.get(key).findings.push({
                findingId: nc?.findingId ?? nc?.ncId ?? null,
                findingType: nc?.findingType ?? null,
                severity: nc?.severity ?? null,
                response: nc?.response || '',
                auditorComment: nc?.auditorComment || '',
                details: nc?.details || '',
                AIN: nc?.AIN || '',
                division: nc?.division || [],
                sector: nc?.sector || [],
                qma: nc?.qma || [],
                other: nc?.other || [],
                files: nc?.files || [],
                sortOrder: nc?.findingSortOrder ?? grouped.get(key).findings.length + 1
            });
        });

        await client.query('BEGIN');
        const savedQuestions = await saveAuditQuestionsForSchedule(
            client,
            scheduleId,
            [...grouped.values()],
            {
                // A stale pre-multi-response browser cannot reliably represent
                // every response under a question. Update what it submitted,
                // but never delete omitted questions/findings.
                replaceOmittedQuestions: false,
                replaceOmittedFindings: false
            }
        );
        await client.query('COMMIT');

        res.json({
            success: true,
            message: 'Audit findings saved successfully',
            questions: savedQuestions,
            nonconformances: flattenAuditQuestions(savedQuestions)
        });
    } catch (error) {
        await rollbackTransaction(client, 'save legacy nonconformances');
        console.error('Error saving nonconformances:', error);
        if (!res.headersSent) res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Update one normalized finding's Nonconformities-stage fields.
app.post('/api/update-nonconformance-details', async (req, res) => {
    const client = await pool.connect();
    try {
        const { ncId, details, severity, actionItemNumber } = req.body;
        const ncLookup = await client.query(
            `SELECT q.scheduleid
             FROM audit_findings_r AS f
             INNER JOIN audit_questions_r AS q ON q.questionid = f.questionid
             WHERE f.findingid = $1 AND f.findingtype = 1`,
            [ncId]
        );
        const scheduleId = ncLookup.rows[0]?.scheduleid;
        if (!scheduleId) {
            return res.status(404).json({ success: false, error: 'Nonconformity finding not found.' });
        }

        const userInfo = await getCurrentUserInfo(req);
        const audit = await getAuditForAccessCheck(client, scheduleId);
        if (!audit || !userInfo || !canEditAudit({ audit, userInfo })) {
            return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
        }
        if (!hasCuiAccess({ audit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }

        const result = await client.query(
            `UPDATE audit_findings_r
             SET details = $1, severity = $2, ain = $3, updatedat = CURRENT_TIMESTAMP
             WHERE findingid = $4`,
            [details || '', severity || null, actionItemNumber || '', ncId]
        );
        if (result.rowCount !== 1) {
            return res.status(404).json({ success: false, error: 'Finding not found.' });
        }

        res.json({ success: true, message: 'Nonconformance details updated successfully' });
    } catch (error) {
        console.error('Error updating nonconformance details:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// PORT is reserved for the container's HTTP listener in OpenShift.
// On a local workstation, an inherited PORT=25 (SMTP) must never redirect
// the Express listener away from Vite's expected localhost:3001.
const PORT = Number(runningInKubernetes
    ? (process.env.PORT || process.env.API_PORT || 3001)
    : (process.env.API_PORT || 3001));
// A local employee-ID bypass must never be reachable from another machine.
const PREFERRED_HOST = process.env.NODE_ENV !== 'production'
    && String(process.env.NGAT_DEV_EMPLOYEE_ID || '').trim()
    ? '127.0.0.1'
    : '0.0.0.0';
const FALLBACK_HOST = '127.0.0.1';
console.log('[NGAT MSSQL DEBUG 2026-04-13] Starting mssqlserver.js');
console.log('[NGAT MSSQL DEBUG 2026-04-13] process.cwd() =', process.cwd());
console.log('[NGAT MSSQL DEBUG 2026-04-13] Preferred host =', PREFERRED_HOST);
console.log('[NGAT MSSQL DEBUG 2026-04-13] Fallback host =', FALLBACK_HOST);

function startServer(host, canFallback = true) {
    const server = app.listen(PORT, host, () => {
        console.log(`[NGAT MSSQL DEBUG 2026-04-13] Binding host/port = ${host} ${PORT}`);
        console.log(`Server running on http://${host}:${PORT}`);
        console.log(`[NGAT MSSQL READY] host=${host} port=${PORT}`);
    });

    server.on('close', () => {
        console.warn(`[NGAT MSSQL DEBUG 2026-04-13] HTTP server closed for ${host}:${PORT}`);
    });

    server.once('error', (error) => {
        console.error(`[NGAT MSSQL DEBUG 2026-04-13] Failed to bind ${host}:${PORT}`, error);
        if (canFallback && host !== FALLBACK_HOST) {
            console.warn(`[NGAT MSSQL DEBUG 2026-04-13] Falling back to ${FALLBACK_HOST}:${PORT}`);
            startServer(FALLBACK_HOST, false);
            return;
        }
        process.exit(1);
    });
}

registerFoeAuditRoutes({
    app,
    pool,
    getCurrentUserInfo,
    getRosterRowsByMyIds,
    queueEmail,
    buildAppRouteUrl
});

startServer(PREFERRED_HOST);

// ==================== LOOKUP TABLE ENDPOINTS ====================

const mapFoeSiteRow = (row) => ({
    siteId: row.siteid,
    siteName: row.site,
    parentDivisionId: row.parentdiv ?? null,
    leadAuditorIds: Array.isArray(row.leadauditorids) ? row.leadauditorids : [],
    auditorIds: Array.isArray(row.auditorids) ? row.auditorids : [],
    active: Number(row.archive ?? 0) === 1 ? 0 : 1
});

const mapFoeAuditAreaRow = (row) => ({
    auditAreaId: row.auditareaid,
    name: row.auditarea,
    parentSiteId: row.parent,
    team: row.team ?? '',
    manager: row.manager ?? '',
    active: Number(row.archive ?? 0) === 1 ? 0 : 1
});

const parseFoeSiteIdArray = (value) => {
    if (Array.isArray(value)) {
        return value.map(Number).filter((siteId) => Number.isFinite(siteId));
    }
    if (value === null || value === undefined || value === '') {
        return [];
    }
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed)
            ? parsed.map(Number).filter((siteId) => Number.isFinite(siteId))
            : [];
    } catch {
        return [];
    }
};

const normalizeFoeSiteIdArray = (siteIds) => {
    if (!Array.isArray(siteIds)) {
        return [];
    }
    return [...new Set(
        siteIds
            .map(Number)
            .filter((siteId) => Number.isFinite(siteId))
    )];
};

const mapFoeAuditorRow = (row) => ({
    auditorId: row.userid,
    myId: row.myid ?? '',
    name: row.name ?? '',
    approvedSiteIds: parseFoeSiteIdArray(row.approved),
    leadSiteIds: parseFoeSiteIdArray(row.lead),
    active: Number(row.archive ?? 0) === 1 ? 0 : 1
});

const mapFoeCustomerRow = (row) => ({
    customerId: row.customerid,
    customerName: row.customer ?? '',
    active: Number(row.archive ?? 0) === 1 ? 0 : 1
});

const mapFoeDivisionRow = (row) => ({
    divisionId: row.divisionid,
    divisionName: row.division ?? '',
    active: Number(row.archive ?? 0) === 1 ? 0 : 1
});

const mapFoeShiftRow = (row) => ({
    shiftId: row.shiftid,
    shiftName: row.shift ?? '',
    active: Number(row.archive ?? 0) === 1 ? 0 : 1
});

const getFoeSitesWithAssignments = async (queryRunner = pool) => {
    const [sitesResult, auditorsResult] = await Promise.all([
        queryRunner.query(`
            SELECT [SiteID], [Site], [ParentDiv], [Archive]
            FROM [dbo].[FodeSites]
            ORDER BY [Site]
        `),
        queryRunner.query(`
            SELECT [UserID], [Approved], [Lead]
            FROM [dbo].[FodeAuditors]
        `)
    ]);

    const normalizedAuditors = auditorsResult.rows.map((row) => ({
        auditorId: Number(row.userid),
        approvedSiteIds: parseFoeSiteIdArray(row.approved),
        leadSiteIds: parseFoeSiteIdArray(row.lead)
    }));

    return sitesResult.rows.map((row) => mapFoeSiteRow({
        ...row,
        leadauditorids: normalizedAuditors
            .filter((auditor) => auditor.leadSiteIds.includes(Number(row.siteid)))
            .map((auditor) => auditor.auditorId),
        auditorids: normalizedAuditors
            .filter((auditor) => auditor.approvedSiteIds.includes(Number(row.siteid)))
            .map((auditor) => auditor.auditorId)
    }));
};

const syncFoeSiteAssignments = async (queryRunner, siteId, leadAuditorIds = [], auditorIds = []) => {
    const normalizedSiteId = Number(siteId);
    const leadAuditorSet = new Set(normalizeFoeSiteIdArray(leadAuditorIds));
    const auditorSet = new Set(normalizeFoeSiteIdArray(auditorIds));
    const auditorsResult = await queryRunner.query(`
        SELECT [UserID], [Approved], [Lead]
        FROM [dbo].[FodeAuditors]
    `);

    for (const row of auditorsResult.rows) {
        const auditorId = Number(row.userid);
        const currentApproved = parseFoeSiteIdArray(row.approved);
        const currentLead = parseFoeSiteIdArray(row.lead);

        const nextApproved = currentApproved.filter((currentSiteId) => currentSiteId !== normalizedSiteId);
        if (auditorSet.has(auditorId)) {
            nextApproved.push(normalizedSiteId);
        }
        nextApproved.sort((left, right) => left - right);

        const nextLead = currentLead.filter((currentSiteId) => currentSiteId !== normalizedSiteId);
        if (leadAuditorSet.has(auditorId)) {
            nextLead.push(normalizedSiteId);
        }
        nextLead.sort((left, right) => left - right);

        const approvedChanged = JSON.stringify(currentApproved) !== JSON.stringify(nextApproved);
        const leadChanged = JSON.stringify(currentLead) !== JSON.stringify(nextLead);

        if (!approvedChanged && !leadChanged) {
            continue;
        }

        await queryRunner.query(`
            UPDATE [dbo].[FodeAuditors]
            SET [Approved] = $1,
                [Lead] = $2
            WHERE [UserID] = $3
        `, [
            JSON.stringify(nextApproved),
            JSON.stringify(nextLead),
            auditorId
        ]);
    }
};

app.get('/api/foe-sites', async (req, res) => {
    try {
        const result = await getFoeSitesWithAssignments();
        res.json(result);
    } catch (error) {
        console.error('Error fetching FOE sites:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/foe-sites', async (req, res) => {
    const {
        site,
        parentDivisionId = null,
        leadAuditorIds = [],
        auditorIds = []
    } = req.body;
    if (!site || !String(site).trim()) {
        return res.status(400).json({ success: false, error: 'site is required.' });
    }

    let transactionClient = null;
    try {
        transactionClient = await pool.connect();
        await transactionClient.query('BEGIN');

        const insert = await transactionClient.query(`
            INSERT INTO [dbo].[FodeSites] ([Site], [ParentDiv], [Archive])
            VALUES ($1, $2, $3)
            RETURNING [SiteID]
        `, [
            String(site).trim(),
            parentDivisionId ? Number(parentDivisionId) : null,
            0
        ]);

        const createdSiteId = Number(insert.rows[0]?.siteid);
        await syncFoeSiteAssignments(transactionClient, createdSiteId, leadAuditorIds, auditorIds);

        await transactionClient.query('COMMIT');
        transactionClient.release();
        transactionClient = null;

        const refreshedSites = await getFoeSitesWithAssignments();
        const createdSite = refreshedSites.find((row) => Number(row.siteId) === createdSiteId);
        res.status(201).json(createdSite || {
            siteId: createdSiteId,
            siteName: String(site).trim(),
            parentDivisionId: parentDivisionId ? Number(parentDivisionId) : null,
            leadAuditorIds: normalizeFoeSiteIdArray(leadAuditorIds),
            auditorIds: normalizeFoeSiteIdArray(auditorIds),
            active: 1
        });
    } catch (error) {
        if (transactionClient) {
            await rollbackTransaction(transactionClient, 'create FOE site');
            transactionClient.release();
        }
        console.error('Error creating FOE site:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/foe-sites/:siteId', async (req, res) => {
    const { siteId } = req.params;
    const {
        site,
        parentDivisionId = null,
        leadAuditorIds = [],
        auditorIds = [],
        active
    } = req.body;
    if (!site || !String(site).trim()) {
        return res.status(400).json({ success: false, error: 'site is required.' });
    }

    let transactionClient = null;
    try {
        transactionClient = await pool.connect();
        await transactionClient.query('BEGIN');

        const update = await transactionClient.query(`
            UPDATE [dbo].[FodeSites]
            SET [Site] = $1,
                [ParentDiv] = $2,
                [Archive] = $3
            WHERE [SiteID] = $4
            RETURNING [SiteID]
        `, [
            String(site).trim(),
            parentDivisionId ? Number(parentDivisionId) : null,
            Number(active ?? 1) === 1 ? 0 : 1,
            Number(siteId)
        ]);

        if (update.rowCount === 0) {
            await transactionClient.query('ROLLBACK');
            transactionClient.release();
            transactionClient = null;
            return res.status(404).json({ success: false, error: 'FOE site not found.' });
        }

        await syncFoeSiteAssignments(transactionClient, Number(siteId), leadAuditorIds, auditorIds);

        await transactionClient.query('COMMIT');
        transactionClient.release();
        transactionClient = null;

        const refreshedSites = await getFoeSitesWithAssignments();
        const updatedSite = refreshedSites.find((row) => Number(row.siteId) === Number(siteId));
        res.json(updatedSite || {
            siteId: Number(siteId),
            siteName: String(site).trim(),
            parentDivisionId: parentDivisionId ? Number(parentDivisionId) : null,
            leadAuditorIds: normalizeFoeSiteIdArray(leadAuditorIds),
            auditorIds: normalizeFoeSiteIdArray(auditorIds),
            active: 1
        });
    } catch (error) {
        if (transactionClient) {
            await rollbackTransaction(transactionClient, 'update FOE site');
            transactionClient.release();
        }
        console.error('Error updating FOE site:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/foe-audit-areas', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT [AuditAreaID], [AuditArea], [Parent], [Archive], [Team], [Manager]
            FROM [dbo].[FodeAuditAreas]
            ORDER BY [AuditArea]
        `);
        res.json(result.rows.map(mapFoeAuditAreaRow));
    } catch (error) {
        console.error('Error fetching FOE audit areas:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/foe-audit-areas', async (req, res) => {
    const { name, parentSiteId, team = '', manager = '' } = req.body;
    if (!name || !String(name).trim() || !parentSiteId) {
        return res.status(400).json({ success: false, error: 'name and parentSiteId are required.' });
    }

    try {
        const insert = await pool.query(`
            INSERT INTO [dbo].[FodeAuditAreas] ([AuditArea], [Parent], [Archive], [Team], [Manager])
            VALUES ($1, $2, $3, $4, $5)
            RETURNING [AuditAreaID], [AuditArea], [Parent], [Archive], [Team], [Manager]
        `, [
            String(name).trim(),
            Number(parentSiteId),
            0,
            String(team ?? '').trim(),
            String(manager ?? '').trim()
        ]);

        res.status(201).json(mapFoeAuditAreaRow(insert.rows[0]));
    } catch (error) {
        console.error('Error creating FOE audit area:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/foe-audit-areas/:auditAreaId', async (req, res) => {
    const { auditAreaId } = req.params;
    const { name, parentSiteId, team = '', manager = '', active } = req.body;
    if (!name || !String(name).trim() || !parentSiteId) {
        return res.status(400).json({ success: false, error: 'name and parentSiteId are required.' });
    }

    try {
        const update = await pool.query(`
            UPDATE [dbo].[FodeAuditAreas]
            SET [AuditArea] = $1,
                [Parent] = $2,
                [Archive] = $3,
                [Team] = $4,
                [Manager] = $5
            WHERE [AuditAreaID] = $6
            RETURNING [AuditAreaID], [AuditArea], [Parent], [Archive], [Team], [Manager]
        `, [
            String(name).trim(),
            Number(parentSiteId),
            Number(active ?? 1) === 1 ? 0 : 1,
            String(team ?? '').trim(),
            String(manager ?? '').trim(),
            Number(auditAreaId)
        ]);

        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'FOE audit area not found.' });
        }

        res.json(mapFoeAuditAreaRow(update.rows[0]));
    } catch (error) {
        console.error('Error updating FOE audit area:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/foe-auditors', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT [UserID], [Name], [MyID], [Approved], [Lead], [Admin], [Archive]
            FROM [dbo].[FodeAuditors]
            ORDER BY [Name]
        `);
        res.json(result.rows.map(mapFoeAuditorRow));
    } catch (error) {
        console.error('Error fetching FOE auditors:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/foe-auditors', async (req, res) => {
    const { myId, name, approvedSiteIds = [] } = req.body;
    if (!myId || !String(myId).trim() || !name || !String(name).trim()) {
        return res.status(400).json({ success: false, error: 'myId and name are required.' });
    }

    const normalizedMyId = String(myId).trim();
    const normalizedApprovedSiteIds = normalizeFoeSiteIdArray(approvedSiteIds);

    try {
        const existing = await pool.query(`
            SELECT [UserID]
            FROM [dbo].[FodeAuditors]
            WHERE LOWER(TRIM([MyID])) = LOWER(TRIM($1))
        `, [normalizedMyId]);

        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'The auditor with this MyID already exists.' });
        }

        const insert = await pool.query(`
            INSERT INTO [dbo].[FodeAuditors] ([Name], [MyID], [Approved], [Lead], [Admin], [Archive])
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING [UserID], [Name], [MyID], [Approved], [Lead], [Admin], [Archive]
        `, [
            String(name).trim(),
            normalizedMyId,
            JSON.stringify(normalizedApprovedSiteIds),
            '[]',
            0,
            0
        ]);

        res.status(201).json(mapFoeAuditorRow(insert.rows[0]));
    } catch (error) {
        console.error('Error creating FOE auditor:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/foe-auditors/:auditorId', async (req, res) => {
    const { auditorId } = req.params;
    const { myId, name, approvedSiteIds = [], active } = req.body;
    if (!myId || !String(myId).trim() || !name || !String(name).trim()) {
        return res.status(400).json({ success: false, error: 'myId and name are required.' });
    }

    const normalizedMyId = String(myId).trim();
    const normalizedApprovedSiteIds = normalizeFoeSiteIdArray(approvedSiteIds);

    try {
        const conflict = await pool.query(`
            SELECT [UserID]
            FROM [dbo].[FodeAuditors]
            WHERE LOWER(TRIM([MyID])) = LOWER(TRIM($1))
              AND [UserID] <> $2
        `, [normalizedMyId, Number(auditorId)]);

        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'The auditor with this MyID already exists.' });
        }

        const update = await pool.query(`
            UPDATE [dbo].[FodeAuditors]
            SET [MyID] = $1,
                [Name] = $2,
                [Approved] = $3,
                [Archive] = $4
            WHERE [UserID] = $5
            RETURNING [UserID], [Name], [MyID], [Approved], [Lead], [Admin], [Archive]
        `, [
            normalizedMyId,
            String(name).trim(),
            JSON.stringify(normalizedApprovedSiteIds),
            Number(active ?? 1) === 1 ? 0 : 1,
            Number(auditorId)
        ]);

        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'FOE auditor not found.' });
        }

        res.json(mapFoeAuditorRow(update.rows[0]));
    } catch (error) {
        console.error('Error updating FOE auditor:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/foe-customers', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT [CustomerID], [Customer], [Archive]
            FROM [dbo].[FodeCustomers]
            ORDER BY [Customer]
        `);
        res.json(result.rows.map(mapFoeCustomerRow));
    } catch (error) {
        console.error('Error fetching FOE customers:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/foe-customers', async (req, res) => {
    const { customer } = req.body;
    if (!customer || !String(customer).trim()) {
        return res.status(400).json({ success: false, error: 'customer is required.' });
    }

    try {
        const insert = await pool.query(`
            INSERT INTO [dbo].[FodeCustomers] ([Customer], [Archive])
            VALUES ($1, $2)
            RETURNING [CustomerID], [Customer], [Archive]
        `, [
            String(customer).trim(),
            0
        ]);

        res.status(201).json(mapFoeCustomerRow(insert.rows[0]));
    } catch (error) {
        console.error('Error creating FOE customer:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/foe-customers/:customerId', async (req, res) => {
    const { customerId } = req.params;
    const { customer, active } = req.body;
    if (!customer || !String(customer).trim()) {
        return res.status(400).json({ success: false, error: 'customer is required.' });
    }

    try {
        const update = await pool.query(`
            UPDATE [dbo].[FodeCustomers]
            SET [Customer] = $1,
                [Archive] = $2
            WHERE [CustomerID] = $3
            RETURNING [CustomerID], [Customer], [Archive]
        `, [
            String(customer).trim(),
            Number(active ?? 1) === 1 ? 0 : 1,
            Number(customerId)
        ]);

        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'FOE customer not found.' });
        }

        res.json(mapFoeCustomerRow(update.rows[0]));
    } catch (error) {
        console.error('Error updating FOE customer:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/foe-divisions', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT [DivisionID], [Division], [Archive]
            FROM [dbo].[FodeDivisions]
            ORDER BY [Division]
        `);
        res.json(result.rows.map(mapFoeDivisionRow));
    } catch (error) {
        console.error('Error fetching FOE divisions:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/foe-divisions', async (req, res) => {
    const { division } = req.body;
    if (!division || !String(division).trim()) {
        return res.status(400).json({ success: false, error: 'division is required.' });
    }

    try {
        const insert = await pool.query(`
            INSERT INTO [dbo].[FodeDivisions] ([Division], [Archive])
            VALUES ($1, $2)
            RETURNING [DivisionID], [Division], [Archive]
        `, [
            String(division).trim(),
            0
        ]);

        res.status(201).json(mapFoeDivisionRow(insert.rows[0]));
    } catch (error) {
        console.error('Error creating FOE division:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/foe-divisions/:divisionId', async (req, res) => {
    const { divisionId } = req.params;
    const { division, active } = req.body;
    if (!division || !String(division).trim()) {
        return res.status(400).json({ success: false, error: 'division is required.' });
    }

    try {
        const update = await pool.query(`
            UPDATE [dbo].[FodeDivisions]
            SET [Division] = $1,
                [Archive] = $2
            WHERE [DivisionID] = $3
            RETURNING [DivisionID], [Division], [Archive]
        `, [
            String(division).trim(),
            Number(active ?? 1) === 1 ? 0 : 1,
            Number(divisionId)
        ]);

        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'FOE division not found.' });
        }

        res.json(mapFoeDivisionRow(update.rows[0]));
    } catch (error) {
        console.error('Error updating FOE division:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/foe-shifts', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT [ShiftID], [Shift], [Archive]
            FROM [dbo].[FodeShifts]
            ORDER BY [Shift]
        `);
        res.json(result.rows.map(mapFoeShiftRow));
    } catch (error) {
        console.error('Error fetching FOE shifts:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/foe-shifts', async (req, res) => {
    const { shift } = req.body;
    if (!shift || !String(shift).trim()) {
        return res.status(400).json({ success: false, error: 'shift is required.' });
    }

    try {
        const insert = await pool.query(`
            INSERT INTO [dbo].[FodeShifts] ([Shift], [Archive])
            VALUES ($1, $2)
            RETURNING [ShiftID], [Shift], [Archive]
        `, [
            String(shift).trim(),
            0
        ]);

        res.status(201).json(mapFoeShiftRow(insert.rows[0]));
    } catch (error) {
        console.error('Error creating FOE shift:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/foe-shifts/:shiftId', async (req, res) => {
    const { shiftId } = req.params;
    const { shift, active } = req.body;
    if (!shift || !String(shift).trim()) {
        return res.status(400).json({ success: false, error: 'shift is required.' });
    }

    try {
        const update = await pool.query(`
            UPDATE [dbo].[FodeShifts]
            SET [Shift] = $1,
                [Archive] = $2
            WHERE [ShiftID] = $3
            RETURNING [ShiftID], [Shift], [Archive]
        `, [
            String(shift).trim(),
            Number(active ?? 1) === 1 ? 0 : 1,
            Number(shiftId)
        ]);

        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'FOE shift not found.' });
        }

        res.json(mapFoeShiftRow(update.rows[0]));
    } catch (error) {
        console.error('Error updating FOE shift:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all audit types
app.get('/api/audit-types', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM audit_types_r ORDER BY auditTypeId');
        const data = result.rows.map(row => ({
            auditTypeId: row.audittypeid,
            auditTypeName: row.audittypename,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching audit types:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/audit-types', async (req, res) => {
    const { auditTypeName, active = 1 } = req.body;
    if (!auditTypeName) {
        return res.status(400).json({ success: false, error: 'auditTypeName is required.' });
    }
    try {
        const existing = await pool.query(
            'SELECT auditTypeId FROM audit_types_r WHERE LOWER(TRIM(auditTypeName)) = LOWER(TRIM($1))',
            [auditTypeName]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'An audit type with that name already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO audit_types_r (auditTypeName, active) VALUES ($1, $2) RETURNING auditTypeId, auditTypeName, active',
            [auditTypeName, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating audit type:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/audit-types/:auditTypeId', async (req, res) => {
    const { auditTypeId } = req.params;
    const { auditTypeName, active = 1 } = req.body;
    if (!auditTypeName) {
        return res.status(400).json({ success: false, error: 'auditTypeName is required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT auditTypeId FROM audit_types_r WHERE LOWER(TRIM(auditTypeName)) = LOWER(TRIM($1)) AND auditTypeId <> $2',
            [auditTypeName, auditTypeId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'An audit type with that name already exists.' });
        }
        const update = await pool.query(
            'UPDATE audit_types_r SET auditTypeName = $1, active = $2 WHERE auditTypeId = $3 RETURNING auditTypeId, auditTypeName, active',
            [auditTypeName, active, auditTypeId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Audit type not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating audit type:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Customers remain available when archived so historical audits still display their names.
const toCustomerApiRow = (row) => ({
    customerId: row.customerid,
    customerName: row.customername,
    active: Number(row.active)
});

app.get('/api/customers', async (_req, res) => {
    try {
        const result = await pool.query('SELECT customerId, customerName, active FROM customers_r ORDER BY customerName');
        res.json(result.rows.map(toCustomerApiRow));
    } catch (error) {
        console.error('Error fetching customers:', error);
        res.status(500).json({ success: false, error: 'Unable to load customers. Run the NGAT 3.1.2 database script.' });
    }
});

const validateCustomerWrite = (body) => {
    const customerName = typeof body?.customerName === 'string' ? body.customerName.trim() : '';
    if (!customerName || customerName.length > 200) return null;
    return customerName;
};

app.post('/api/customers', async (req, res) => {
    const customerName = validateCustomerWrite(req.body);
    if (!customerName) return res.status(400).json({ success: false, error: 'Customer name must be 1 to 200 characters.' });
    try {
        const userInfo = await getCurrentUserInfo(req);
        if (Number(userInfo?.admin ?? 0) !== 1) {
            return res.status(403).json({ success: false, error: 'Admin access is required.' });
        }
        const duplicate = await pool.query(
            'SELECT TOP 1 customerId FROM customers_r WHERE LOWER(LTRIM(RTRIM(customerName))) = LOWER(LTRIM(RTRIM($1)))',
            [customerName]
        );
        if (duplicate.rowCount) return res.status(409).json({ success: false, error: 'A customer with that name already exists.' });
        const result = await pool.query(
            'INSERT INTO customers_r (customerName, active) VALUES ($1, 1) RETURNING customerId, customerName, active',
            [customerName]
        );
        res.status(201).json(toCustomerApiRow(result.rows[0]));
    } catch (error) {
        console.error('Error creating customer:', error);
        res.status(500).json({ success: false, error: 'Unable to create customer. Run the NGAT 3.1.2 database script.' });
    }
});

app.put('/api/customers/:customerId', async (req, res) => {
    const customerId = Number(req.params.customerId);
    const customerName = validateCustomerWrite(req.body);
    const active = Number(req.body?.active);
    if (!Number.isSafeInteger(customerId) || customerId <= 0 || !customerName || ![0, 1].includes(active)) {
        return res.status(400).json({ success: false, error: 'Valid customer ID, name, and active status are required.' });
    }
    try {
        const userInfo = await getCurrentUserInfo(req);
        if (Number(userInfo?.admin ?? 0) !== 1) {
            return res.status(403).json({ success: false, error: 'Admin access is required.' });
        }
        const duplicate = await pool.query(
            'SELECT TOP 1 customerId FROM customers_r WHERE LOWER(LTRIM(RTRIM(customerName))) = LOWER(LTRIM(RTRIM($1))) AND customerId <> $2',
            [customerName, customerId]
        );
        if (duplicate.rowCount) return res.status(409).json({ success: false, error: 'A customer with that name already exists.' });
        const result = await pool.query(
            'UPDATE customers_r SET customerName = $1, active = $2 WHERE customerId = $3 RETURNING customerId, customerName, active',
            [customerName, active, customerId]
        );
        if (!result.rowCount) return res.status(404).json({ success: false, error: 'Customer not found.' });
        res.json(toCustomerApiRow(result.rows[0]));
    } catch (error) {
        console.error('Error updating customer:', error);
        res.status(500).json({ success: false, error: 'Unable to update customer. Run the NGAT 3.1.2 database script.' });
    }
});

// Get all int/ext
app.get('/api/int-ext', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM int_ext_r ORDER BY intExtId');
        const data = result.rows.map(row => ({
            intExtId: row.intextid,
            intExtName: row.intextname
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching int/ext:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all functions
app.get('/api/functions', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM functions_r ORDER BY functionId');
        const data = result.rows.map(row => ({
            functionId: row.functionid,
            functionName: row.functionname,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching functions:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/functions', async (req, res) => {
    const { functionName, active = 1 } = req.body;
    if (!functionName) {
        return res.status(400).json({ success: false, error: 'functionName is required.' });
    }
    try {
        const existing = await pool.query(
            'SELECT functionId FROM functions_r WHERE LOWER(TRIM(functionName)) = LOWER(TRIM($1))',
            [functionName]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A function with that name already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO functions_r (functionName, active) VALUES ($1, $2) RETURNING functionId, functionName, active',
            [functionName, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating function:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/functions/:functionId', async (req, res) => {
    const { functionId } = req.params;
    const { functionName, active = 1 } = req.body;
    if (!functionName) {
        return res.status(400).json({ success: false, error: 'functionName is required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT functionId FROM functions_r WHERE LOWER(TRIM(functionName)) = LOWER(TRIM($1)) AND functionId <> $2',
            [functionName, functionId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A function with that name already exists.' });
        }
        const update = await pool.query(
            'UPDATE functions_r SET functionName = $1, active = $2 WHERE functionId = $3 RETURNING functionId, functionName, active',
            [functionName, active, functionId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Function not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating function:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all standards
app.get('/api/standards', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM standards_r ORDER BY standardId');
        const data = result.rows.map(row => ({
            standardId: row.standardid,
            standardName: row.standardname,
            standardScope: row.standardscope ?? null
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching standards:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Validate input used for both create and edit, independently of UI checks.
// Old unclassified records can be renamed without forcing a classification.
const validateStandardWrite = (body, { creating = false } = {}) => {
    const standardName = typeof body?.standardName === 'string'
        ? body.standardName.trim()
        : '';
    const standardScope = body?.standardScope;
    if (!standardName) return { error: 'Standard name is required.' };
    if (standardName.length > 100) {
        return { error: 'Standard name must be 100 characters or fewer.' };
    }
    if (!standardScopes.includes(standardScope) && !(standardScope === null && !creating)) {
        return { error: 'Choose Internal, External, or Both.' };
    }
    return { standardName, standardScope };
};

const toStandardApiRow = (row) => ({
    standardId: row.standardid,
    standardName: row.standardname,
    standardScope: row.standardscope ?? null
});

app.post('/api/standards', async (req, res) => {
    const input = validateStandardWrite(req.body, { creating: true });
    if (input.error) return res.status(400).json({ success: false, error: input.error });

    try {
        const userInfo = await getCurrentUserInfo(req);
        if (Number(userInfo?.admin ?? 0) !== 1) {
            return res.status(403).json({ success: false, error: 'Admin access is required.' });
        }
        const duplicate = await pool.query(
            'SELECT TOP 1 standardId FROM standards_r WHERE LOWER(LTRIM(RTRIM(standardName))) = LOWER(LTRIM(RTRIM($1)))',
            [input.standardName]
        );
        if (duplicate.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A standard with that name already exists.' });
        }
        const result = await pool.query(
            'INSERT INTO standards_r (standardName, standardScope) VALUES ($1, $2) RETURNING standardId, standardName, standardScope',
            [input.standardName, input.standardScope]
        );
        res.status(201).json(toStandardApiRow(result.rows[0]));
    } catch (error) {
        console.error('Error creating standard:', error);
        res.status(500).json({ success: false, error: 'Unable to create standard. Verify the NGAT 3.2 database migration has run.' });
    }
});

app.put('/api/standards/:standardId', async (req, res) => {
    const standardId = Number(req.params.standardId);
    if (!Number.isSafeInteger(standardId) || standardId <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid standard ID.' });
    }
    const input = validateStandardWrite(req.body);
    if (input.error) return res.status(400).json({ success: false, error: input.error });

    try {
        const userInfo = await getCurrentUserInfo(req);
        if (Number(userInfo?.admin ?? 0) !== 1) {
            return res.status(403).json({ success: false, error: 'Admin access is required.' });
        }
        const duplicate = await pool.query(
            'SELECT TOP 1 standardId FROM standards_r WHERE LOWER(LTRIM(RTRIM(standardName))) = LOWER(LTRIM(RTRIM($1))) AND standardId <> $2',
            [input.standardName, standardId]
        );
        if (duplicate.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A standard with that name already exists.' });
        }
        const result = await pool.query(
            'UPDATE standards_r SET standardName = $1, standardScope = $2 WHERE standardId = $3 RETURNING standardId, standardName, standardScope',
            [input.standardName, input.standardScope, standardId]
        );
        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Standard not found.' });
        }
        res.json(toStandardApiRow(result.rows[0]));
    } catch (error) {
        console.error('Error updating standard:', error);
        res.status(500).json({ success: false, error: 'Unable to update standard. Verify the NGAT 3.2 database migration has run.' });
    }
});

// Admin-only classification for existing standards. No standard names or audit
// assignments are changed by this endpoint.
app.put('/api/standards/:standardId/scope', async (req, res) => {
    const standardId = Number(req.params.standardId);
    const standardScope = req.body?.standardScope;
    if (!Number.isSafeInteger(standardId) || standardId <= 0) {
        return res.status(400).json({ success: false, error: 'Invalid standard ID.' });
    }
    if (!standardScopes.includes(standardScope)) {
        return res.status(400).json({ success: false, error: 'Choose Internal, External, or Both.' });
    }

    try {
        const userInfo = await getCurrentUserInfo(req);
        if (Number(userInfo?.admin ?? 0) !== 1) {
            return res.status(403).json({ success: false, error: 'Admin access is required.' });
        }

        const result = await pool.query(
            'UPDATE standards_r SET standardScope = $1 WHERE standardId = $2 RETURNING standardId, standardName, standardScope',
            [standardScope, standardId]
        );
        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Standard not found.' });
        }
        const row = result.rows[0];
        res.json({
            standardId: row.standardid,
            standardName: row.standardname,
            standardScope: row.standardscope
        });
    } catch (error) {
        console.error('Error updating standard classification:', error);
        res.status(500).json({ success: false, error: 'Unable to update standard classification. Verify the NGAT 3.2 database migration has run.' });
    }
});

// Get all standard texts
app.get('/api/standard-texts', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT standardid, section, subsection, text
             FROM standard_texts_r
             ORDER BY standardid, section, subsection`
        );
        const data = result.rows.map(row => ({
            standardId: row.standardid,
            section: row.section,
            subsection: row.subsection,
            text: row.text
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching standard texts:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all programs
app.get('/api/programs', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                p.*,
                ISNULL((
                    SELECT CONCAT('[', STRING_AGG(CAST(apa.auditorid AS NVARCHAR(MAX)), ','), ']')
                    FROM auditor_program_assignments_r apa
                    WHERE apa.programid = p.programid
                ), '[]') AS auditorids
            FROM programs_r p
            ORDER BY p.programid
        `);
        const data = result.rows.map(row => ({
            programId: row.programid,
            programName: row.programname,
            divisionId: row.divisionid,
            businessUnitId: row.businessunitid,
            operatingUnitId: row.operatingunitid,
            auditorIds: normalizeNumberArray(row.auditorids),
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching programs:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/programs', async (req, res) => {
    const { programName, divisionId, businessUnitId, operatingUnitId, auditorIds = [], active = 1 } = req.body;
    if (!programName?.trim()) {
        return res.status(400).json({ success: false, error: 'Program name is required.' });
    }
    const normalizedAuditorIds = [...new Set(normalizeNumberArray(auditorIds))];
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const existing = await client.query(
            'SELECT programId FROM programs_r WHERE LOWER(TRIM(programName)) = LOWER(TRIM($1)) AND (divisionId = $2 OR (divisionId IS NULL AND $2 IS NULL))',
            [programName, divisionId || null]
        );
        if (existing.rowCount > 0) {
            await rollbackTransaction(client);
            return res.status(409).json({ success: false, error: 'A program with that name already exists for this division.' });
        }
        const insert = await client.query(
            'INSERT INTO programs_r (programName, divisionId, businessUnitId, operatingUnitId, active) VALUES ($1, $2, $3, $4, $5) RETURNING programId, programName, divisionId, businessUnitId, operatingUnitId, active',
            [programName, divisionId || null, businessUnitId || null, operatingUnitId || null, active]
        );
        const saved = insert.rows[0];
        for (const auditorId of normalizedAuditorIds) {
            await client.query(
                'INSERT INTO auditor_program_assignments_r (auditorId, programId) VALUES ($1, $2)',
                [auditorId, saved.programid]
            );
        }
        await client.query('COMMIT');
        res.status(201).json({
            programId: saved.programid,
            programName: saved.programname,
            divisionId: saved.divisionid,
            businessUnitId: saved.businessunitid,
            operatingUnitId: saved.operatingunitid,
            auditorIds: normalizedAuditorIds,
            active: saved.active
        });
    } catch (error) {
        await rollbackTransaction(client);
        console.error('Error creating program:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

app.put('/api/programs/:programId', async (req, res) => {
    const { programId } = req.params;
    const { programName, divisionId, businessUnitId, operatingUnitId, auditorIds = [], active = 1 } = req.body;
    if (!programName?.trim()) {
        return res.status(400).json({ success: false, error: 'Program name is required.' });
    }
    const normalizedAuditorIds = [...new Set(normalizeNumberArray(auditorIds))];
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const conflict = await client.query(
            'SELECT programId FROM programs_r WHERE LOWER(TRIM(programName)) = LOWER(TRIM($1)) AND (divisionId = $2 OR (divisionId IS NULL AND $2 IS NULL)) AND programId <> $3',
            [programName, divisionId || null, programId]
        );
        if (conflict.rowCount > 0) {
            await rollbackTransaction(client);
            return res.status(409).json({ success: false, error: 'A program with that name already exists for this division.' });
        }
        const update = await client.query(
            'UPDATE programs_r SET programName = $1, divisionId = $2, businessUnitId = $3, operatingUnitId = $4, active = $5 WHERE programId = $6 RETURNING programId, programName, divisionId, businessUnitId, operatingUnitId, active',
            [programName, divisionId || null, businessUnitId || null, operatingUnitId || null, active, programId]
        );
        if (update.rowCount === 0) {
            await rollbackTransaction(client);
            return res.status(404).json({ success: false, error: 'Program not found.' });
        }
        await client.query('DELETE FROM auditor_program_assignments_r WHERE programId = $1', [programId]);
        for (const auditorId of normalizedAuditorIds) {
            await client.query(
                'INSERT INTO auditor_program_assignments_r (auditorId, programId) VALUES ($1, $2)',
                [auditorId, programId]
            );
        }
        await client.query('COMMIT');
        const saved = update.rows[0];
        res.json({
            programId: saved.programid,
            programName: saved.programname,
            divisionId: saved.divisionid,
            businessUnitId: saved.businessunitid,
            operatingUnitId: saved.operatingunitid,
            auditorIds: normalizedAuditorIds,
            active: saved.active
        });
    } catch (error) {
        await rollbackTransaction(client);
        console.error('Error updating program:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Archive/reactivate a legacy program without resubmitting its incomplete hierarchy.
app.patch('/api/programs/:programId/active', async (req, res) => {
    const { active } = req.body || {};
    const programId = Number(req.params.programId);
    if (![0, 1].includes(active) || !Number.isSafeInteger(programId) || programId <= 0) {
        return res.status(400).json({ success: false, error: 'Valid program ID and active flag required.' });
    }
    try {
        const updated = await pool.query(
            'UPDATE programs_r SET active = $1 WHERE programid = $2 RETURNING programid, programname, divisionid, businessunitid, operatingunitid, active',
            [active, programId]
        );
        if (!updated.rows.length) return res.status(404).json({ success: false, error: 'Program not found.' });
        const row = updated.rows[0];
        res.json({
            programId: row.programid, programName: row.programname, divisionId: row.divisionid,
            businessUnitId: row.businessunitid, operatingUnitId: row.operatingunitid, active: row.active
        });
    } catch (error) {
        console.error('Error updating program active flag:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Create division
app.post('/api/divisions', async (req, res) => {
    const { divisionName, sectorId, active = 1 } = req.body;
    if (!divisionName || !sectorId) {
        return res.status(400).json({ success: false, error: 'divisionName and sectorId are required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT divisionId FROM divisions_r WHERE LOWER(TRIM(divisionName)) = LOWER(TRIM($1))',
            [divisionName]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A division with that name already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO divisions_r (divisionName, sectorId, active) VALUES ($1, $2, $3) RETURNING divisionId, divisionName, sectorId, active',
            [divisionName, sectorId, active]
        );
        res.json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating division:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Update division
app.put('/api/divisions/:divisionId', async (req, res) => {
    const { divisionId } = req.params;
    const { divisionName, sectorId, active = 1 } = req.body;
    if (!divisionName || !sectorId) {
        return res.status(400).json({ success: false, error: 'divisionName and sectorId are required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT divisionId FROM divisions_r WHERE LOWER(TRIM(divisionName)) = LOWER(TRIM($1)) AND divisionId <> $2',
            [divisionName, divisionId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A division with that name already exists.' });
        }
        const update = await pool.query(
            'UPDATE divisions_r SET divisionName = $1, sectorId = $2, active = $3 WHERE divisionId = $4 RETURNING divisionId, divisionName, sectorId, active',
            [divisionName, sectorId, active, divisionId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Division not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating division:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all divisions
app.get('/api/divisions', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM divisions_r ORDER BY divisionId');
        const data = result.rows.map(row => ({
            divisionId: row.divisionid,
            divisionName: row.divisionname,
            sectorId: row.sectorid,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching divisions:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all sectors
app.get('/api/sectors', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM sectors_r ORDER BY sectorId');
        const data = result.rows.map(row => ({
            sectorId: row.sectorid,
            sectorName: row.sectorname
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching sectors:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all sites
app.get('/api/sites', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM sites_r ORDER BY siteId');
        const data = result.rows.map(row => ({
            siteId: row.siteid,
            address: row.address,
            city: row.city,
            state: row.state,
            country: row.country,
            divisionId: row.divisionid,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching sites:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/sites', async (req, res) => {
    const { address, city, state, country, divisionId, active = 1 } = req.body;
    if (!address || !city || !state || !country || !divisionId) {
        return res.status(400).json({ success: false, error: 'address, city, state, country, and divisionId are required.' });
    }
    try {
        const existing = await pool.query(
            `SELECT siteId FROM sites_r
             WHERE LOWER(TRIM(address)) = LOWER(TRIM($1))
               AND LOWER(TRIM(COALESCE(city, ''))) = LOWER(TRIM($2))
               AND LOWER(TRIM(COALESCE(state, ''))) = LOWER(TRIM($3))
               AND LOWER(TRIM(COALESCE(country, ''))) = LOWER(TRIM($4))`,
            [address, city, state, country]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A site with that address already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO sites_r (address, city, state, country, divisionId, active) VALUES ($1, $2, $3, $4, $5, $6) RETURNING siteId, address, city, state, country, divisionId, active',
            [address, city, state, country, divisionId, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating site:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/sites/:siteId', async (req, res) => {
    const { siteId } = req.params;
    const { address, city, state, country, divisionId, active = 1 } = req.body;
    if (!address || !city || !state || !country || !divisionId) {
        return res.status(400).json({ success: false, error: 'address, city, state, country, and divisionId are required.' });
    }
    try {
        const conflict = await pool.query(
            `SELECT siteId FROM sites_r
             WHERE LOWER(TRIM(address)) = LOWER(TRIM($1))
               AND LOWER(TRIM(COALESCE(city, ''))) = LOWER(TRIM($2))
               AND LOWER(TRIM(COALESCE(state, ''))) = LOWER(TRIM($3))
               AND LOWER(TRIM(COALESCE(country, ''))) = LOWER(TRIM($4))
               AND siteId <> $5`,
            [address, city, state, country, siteId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A site with that address already exists.' });
        }
        const update = await pool.query(
            'UPDATE sites_r SET address = $1, city = $2, state = $3, country = $4, divisionId = $5, active = $6 WHERE siteId = $7 RETURNING siteId, address, city, state, country, divisionId, active',
            [address, city, state, country, divisionId, active, siteId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Site not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating site:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all business units
app.get('/api/business-units', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM business_units_r ORDER BY businessUnitId');
        const data = result.rows.map(row => ({
            businessUnitId: row.businessunitid,
            businessUnitName: row.businessunitname,
            divisionId: row.divisionid,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching business units:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/business-units', async (req, res) => {
    const { businessUnitName, divisionId, active = 1 } = req.body;
    if (!businessUnitName || !divisionId) {
        return res.status(400).json({ success: false, error: 'businessUnitName and divisionId are required.' });
    }
    try {
        const existing = await pool.query(
            'SELECT businessUnitId FROM business_units_r WHERE LOWER(TRIM(businessUnitName)) = LOWER(TRIM($1))',
            [businessUnitName]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A business unit with that name already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO business_units_r (businessUnitName, divisionId, active) VALUES ($1, $2, $3) RETURNING businessUnitId, businessUnitName, divisionId, active',
            [businessUnitName, divisionId, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating business unit:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/business-units/:businessUnitId', async (req, res) => {
    const { businessUnitId } = req.params;
    const { businessUnitName, divisionId, active = 1 } = req.body;
    if (!businessUnitName || !divisionId) {
        return res.status(400).json({ success: false, error: 'businessUnitName and divisionId are required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT businessUnitId FROM business_units_r WHERE LOWER(TRIM(businessUnitName)) = LOWER(TRIM($1)) AND businessUnitId <> $2',
            [businessUnitName, businessUnitId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A business unit with that name already exists.' });
        }
        const update = await pool.query(
            'UPDATE business_units_r SET businessUnitName = $1, divisionId = $2, active = $3 WHERE businessUnitId = $4 RETURNING businessUnitId, businessUnitName, divisionId, active',
            [businessUnitName, divisionId, active, businessUnitId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Business unit not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating business unit:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all operating units
app.get('/api/operating-units', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM operating_units_r ORDER BY operatingUnitId');
        const data = result.rows.map(row => ({
            operatingUnitId: row.operatingunitid,
            operatingUnitName: row.operatingunitname,
            divisionId: row.divisionid,
            businessUnitId: row.businessunitid,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching operating units:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/operating-units', async (req, res) => {
    const { operatingUnitName, divisionId, businessUnitId, active = 1 } = req.body;
    if (!operatingUnitName?.trim()) {
        return res.status(400).json({ success: false, error: 'Operating Unit name is required.' });
    }
    try {
        const existing = await pool.query(
            'SELECT operatingUnitId FROM operating_units_r WHERE LOWER(TRIM(operatingUnitName)) = LOWER(TRIM($1))',
            [operatingUnitName]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'An operating unit with that name already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO operating_units_r (operatingUnitName, divisionId, businessUnitId, active) VALUES ($1, $2, $3, $4) RETURNING operatingUnitId, operatingUnitName, divisionId, businessUnitId, active',
            [operatingUnitName, divisionId || null, businessUnitId || null, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating operating unit:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/operating-units/:operatingUnitId', async (req, res) => {
    const { operatingUnitId } = req.params;
    const { operatingUnitName, divisionId, businessUnitId, active = 1 } = req.body;
    if (!operatingUnitName?.trim()) {
        return res.status(400).json({ success: false, error: 'Operating Unit name is required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT operatingUnitId FROM operating_units_r WHERE LOWER(TRIM(operatingUnitName)) = LOWER(TRIM($1)) AND operatingUnitId <> $2',
            [operatingUnitName, operatingUnitId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'An operating unit with that name already exists.' });
        }
        const update = await pool.query(
            'UPDATE operating_units_r SET operatingUnitName = $1, divisionId = $2, businessUnitId = $3, active = $4 WHERE operatingUnitId = $5 RETURNING operatingUnitId, operatingUnitName, divisionId, businessUnitId, active',
            [operatingUnitName, divisionId || null, businessUnitId || null, active, operatingUnitId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Operating unit not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating operating unit:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Archive/reactivate a legacy OU without resubmitting missing BU/Division assignments.
app.patch('/api/operating-units/:operatingUnitId/active', async (req, res) => {
    const { active } = req.body || {};
    const operatingUnitId = Number(req.params.operatingUnitId);
    if (![0, 1].includes(active) || !Number.isSafeInteger(operatingUnitId) || operatingUnitId <= 0) {
        return res.status(400).json({ success: false, error: 'Valid Operating Unit ID and active flag required.' });
    }
    try {
        const updated = await pool.query(
            'UPDATE operating_units_r SET active = $1 WHERE operatingunitid = $2 RETURNING operatingunitid, operatingunitname, divisionid, businessunitid, active',
            [active, operatingUnitId]
        );
        if (!updated.rows.length) return res.status(404).json({ success: false, error: 'Operating Unit not found.' });
        res.json(updated.rows[0]);
    } catch (error) {
        console.error('Error updating Operating Unit active flag:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all roster
app.get('/api/roster', async (req, res) => {
    try {
        const { q, ids, limit } = req.query;
        let result;

        if (ids) {
            const normalizedIds = String(ids)
                .split(',')
                .map((value) => value.trim())
                .filter(Boolean);

            if (normalizedIds.length === 0) {
                return res.json([]);
            }

            const placeholders = normalizedIds.map((_, index) => `$${index + 1}`).join(', ');
            result = await rosterPool.query(
                `SELECT * FROM roster_r WHERE myid IN (${placeholders}) ORDER BY rostername`,
                normalizedIds
            );
        } else if (q && String(q).trim()) {
            const trimmedQuery = String(q).trim();
            const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
            result = await rosterPool.query(
                `SELECT TOP ${parsedLimit} *
                 FROM roster_r
                 WHERE rostername LIKE $1 OR myid LIKE $1 OR email LIKE $1 OR networkid LIKE $1
                 ORDER BY CASE WHEN rostername LIKE $2 THEN 0 ELSE 1 END, rostername`,
                [`%${trimmedQuery}%`, `${trimmedQuery}%`]
            );
        } else {
            result = await rosterPool.query('SELECT * FROM roster_r ORDER BY rosterName');
        }

        const data = result.rows.map(row => ({
            rosterName: row.rostername,
            myId: row.myid,
            networkId: row.networkid,
            email: row.email,
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching roster:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all auditors
app.get('/api/auditors', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                a.*,
                ISNULL((
                    SELECT CONCAT('[', STRING_AGG(CAST(apa.programid AS NVARCHAR(MAX)), ','), ']')
                    FROM auditor_program_assignments_r apa
                    WHERE apa.auditorid = a.auditorid
                ), '[]') AS programids
            FROM auditors_r a
            ORDER BY a.auditorid
        `);
        const data = result.rows.map(row => ({
            auditorId: row.auditorid,
            firstName: row.fname ?? row.firstname ?? '',
            lastName: row.lname ?? row.lastname ?? '',
            auditorName: formatAuditorName(row.fname ?? row.firstname, row.lname ?? row.lastname),
            myId: row.myid,
            divisionId: row.divisionid,
            programIds: normalizeNumberArray(row.programids),
            viewAccess: readOrgViewAccess(row),
            cuiCertificationDate: row.cuicertificationdate?.toISOString().slice(0, 10) ?? null,
            cuiApproved: Number(row.cuiapproved) === 1 ? 1 : 0,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching auditors:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Only administrators can create auditors or change their access.
const requireAuditorAdmin = async (req, res, next) => {
    try {
        const user = await getCurrentUserInfo(req);
        if (Number(user?.admin) !== 1) {
            return res.status(403).json({ success: false, error: 'Admin access is required.' });
        }
        next();
    } catch (error) {
        next(error);
    }
};

const orgViewLookups = [
    ['divisionIds', 'divisions_r', 'divisionId'],
    ['businessUnitIds', 'business_units_r', 'businessUnitId'],
    ['operatingUnitIds', 'operating_units_r', 'operatingUnitId']
];

// An omitted viewAccess preserves grants for clients using the previous API.
// Sending three empty lists explicitly revokes all organizational access.
const prepareOrgViewAccess = async (client, viewAccess) => {
    if (viewAccess === undefined) return [null, null, null];
    const values = [];
    for (const [field, table, column] of orgViewLookups) {
        const ids = viewAccess?.[field];
        if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id > 0 && id <= 2147483647)) {
            throw new RangeError(`Invalid view access selection for ${field}.`);
        }
        const json = JSON.stringify([...new Set(ids)]);
        if (ids.length) {
            const missing = await client.query(
                `SELECT TOP 1 j.value FROM OPENJSON($1) j
                 WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.${column} = CAST(j.value AS INT))`,
                [json]
            );
            if (missing.rows.length) throw new RangeError(`Unknown view access selection for ${field}.`);
        }
        values.push(json);
    }
    return values;
};

const isCertificationDate = (value) => {
    if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) || value.startsWith('0000')) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

app.post('/api/auditors', requireAuditorAdmin, async (req, res) => {
    const { auditorName, firstName, lastName, myId, divisionId, programIds = [], cuiApproved = 0, active = 1 } = req.body;
    const certificationDate = req.body.cuiCertificationDate === '' ? null : req.body.cuiCertificationDate ?? null;
    if (certificationDate !== null && !isCertificationDate(certificationDate)) {
        return res.status(400).json({ success: false, error: 'Enter a valid CUI certification date.' });
    }
    const parsed = parseAuditorName(auditorName);
    const resolvedFirstName = (firstName ?? parsed.firstName ?? '').trim();
    const resolvedLastName = (lastName ?? parsed.lastName ?? '').trim();
    if (!resolvedFirstName || !resolvedLastName || !myId || !divisionId) {
        return res.status(400).json({ success: false, error: 'firstName, lastName, myId, and divisionId are required.' });
    }
    const normalizedProgramIds = [...new Set(normalizeNumberArray(programIds))];
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const viewValues = await prepareOrgViewAccess(client, req.body.viewAccess);
        const existing = await client.query('SELECT auditorId FROM auditors_r WHERE LOWER(TRIM(myId)) = LOWER(TRIM($1))', [myId]);
        if (existing.rowCount > 0) {
            await rollbackTransaction(client);
            return res.status(409).json({ success: false, error: 'An auditor with that MyID already exists.' });
        }
        const insert = await client.query(
            `INSERT INTO auditors_r (
                fname, lname, myId, divisionId, cuiapproved, active,
                viewDivisionIds, viewBusinessUnitIds, viewOperatingUnitIds, cuiCertificationDate
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING auditorId, fname, lname, myId, divisionId, cuiapproved, active,
                       viewDivisionIds, viewBusinessUnitIds, viewOperatingUnitIds, cuiCertificationDate`,
            [resolvedFirstName, resolvedLastName, myId, divisionId, Number(cuiApproved) === 1 ? 1 : 0, active, ...viewValues, certificationDate]
        );
        const saved = insert.rows[0];
        for (const programId of normalizedProgramIds) {
            await client.query(
                'INSERT INTO auditor_program_assignments_r (auditorId, programId) VALUES ($1, $2)',
                [saved.auditorid, programId]
            );
        }
        await client.query('COMMIT');
        res.status(201).json({
            auditorId: saved.auditorid,
            firstName: saved.fname,
            lastName: saved.lname,
            auditorName: formatAuditorName(saved.fname, saved.lname),
            myId: saved.myid,
            divisionId: saved.divisionid,
            programIds: normalizedProgramIds,
            viewAccess: readOrgViewAccess(saved),
            cuiCertificationDate: saved.cuicertificationdate?.toISOString().slice(0, 10) ?? null,
            cuiApproved: Number(saved.cuiapproved) === 1 ? 1 : 0,
            active: saved.active
        });
    } catch (error) {
        await rollbackTransaction(client);
        if (error instanceof RangeError) return res.status(400).json({ success: false, error: error.message });
        console.error('Error creating auditor:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

app.put('/api/auditors/:auditorId', requireAuditorAdmin, async (req, res) => {
    const { auditorId } = req.params;
    const { auditorName, firstName, lastName, myId, divisionId, programIds = [], cuiApproved = 0, active = 1 } = req.body;
    const certificationDate = req.body.cuiCertificationDate === '' ? null : req.body.cuiCertificationDate ?? null;
    if (certificationDate !== null && !isCertificationDate(certificationDate)) {
        return res.status(400).json({ success: false, error: 'Enter a valid CUI certification date.' });
    }
    const parsed = parseAuditorName(auditorName);
    const resolvedFirstName = (firstName ?? parsed.firstName ?? '').trim();
    const resolvedLastName = (lastName ?? parsed.lastName ?? '').trim();
    if (!resolvedFirstName || !resolvedLastName || !myId || !divisionId) {
        return res.status(400).json({ success: false, error: 'firstName, lastName, myId, and divisionId are required.' });
    }
    const normalizedProgramIds = [...new Set(normalizeNumberArray(programIds))];
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const viewValues = await prepareOrgViewAccess(client, req.body.viewAccess);
        const conflict = await client.query(
            'SELECT auditorId FROM auditors_r WHERE LOWER(TRIM(myId)) = LOWER(TRIM($1)) AND auditorId <> $2',
            [myId, auditorId]
        );
        if (conflict.rowCount > 0) {
            await rollbackTransaction(client);
            return res.status(409).json({ success: false, error: 'An auditor with that MyID already exists.' });
        }
        const update = await client.query(
            `UPDATE auditors_r SET fname = $1, lname = $2, myId = $3, divisionId = $4,
                 cuiapproved = $5, active = $6, viewDivisionIds = COALESCE($8, viewDivisionIds),
                 viewBusinessUnitIds = COALESCE($9, viewBusinessUnitIds),
                 viewOperatingUnitIds = COALESCE($10, viewOperatingUnitIds),
                 cuiCertificationDate = CASE WHEN $12 = 1 THEN CONVERT(date, $11, 23) ELSE cuiCertificationDate END
             WHERE auditorId = $7
             RETURNING auditorId, fname, lname, myId, divisionId, cuiapproved, active,
                       viewDivisionIds, viewBusinessUnitIds, viewOperatingUnitIds, cuiCertificationDate`,
            [resolvedFirstName, resolvedLastName, myId, divisionId, Number(cuiApproved) === 1 ? 1 : 0, active, auditorId, ...viewValues, certificationDate, req.body.cuiCertificationDate === undefined ? 0 : 1]
        );
        if (update.rowCount === 0) {
            await rollbackTransaction(client);
            return res.status(404).json({ success: false, error: 'Auditor not found.' });
        }
        await client.query('DELETE FROM auditor_program_assignments_r WHERE auditorId = $1', [auditorId]);
        for (const programId of normalizedProgramIds) {
            await client.query(
                'INSERT INTO auditor_program_assignments_r (auditorId, programId) VALUES ($1, $2)',
                [auditorId, programId]
            );
        }
        await client.query('COMMIT');
        const saved = update.rows[0];
        res.json({
            auditorId: saved.auditorid,
            firstName: saved.fname,
            lastName: saved.lname,
            auditorName: formatAuditorName(saved.fname, saved.lname),
            myId: saved.myid,
            divisionId: saved.divisionid,
            programIds: normalizedProgramIds,
            viewAccess: readOrgViewAccess(saved),
            cuiCertificationDate: saved.cuicertificationdate?.toISOString().slice(0, 10) ?? null,
            cuiApproved: Number(saved.cuiapproved) === 1 ? 1 : 0,
            active: saved.active
        });
    } catch (error) {
        await rollbackTransaction(client);
        if (error instanceof RangeError) return res.status(400).json({ success: false, error: error.message });
        console.error('Error updating auditor:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Get all safety equipment
app.get('/api/safety-equipment', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM safety_equipment_r ORDER BY safetyEquipmentId');
        const data = result.rows.map(row => ({
            safetyEquipmentId: row.safetyequipmentid,
            safetyEquipmentName: row.safetyequipmentname,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching safety equipment:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/safety-equipment', async (req, res) => {
    const { safetyEquipmentName, active = 1 } = req.body;
    if (!safetyEquipmentName) {
        return res.status(400).json({ success: false, error: 'safetyEquipmentName is required.' });
    }
    try {
        const existing = await pool.query(
            'SELECT safetyEquipmentId FROM safety_equipment_r WHERE LOWER(TRIM(safetyEquipmentName)) = LOWER(TRIM($1))',
            [safetyEquipmentName]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'Safety equipment with that name already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO safety_equipment_r (safetyEquipmentName, active) VALUES ($1, $2) RETURNING safetyEquipmentId, safetyEquipmentName, active',
            [safetyEquipmentName, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating safety equipment:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/safety-equipment/:safetyEquipmentId', async (req, res) => {
    const { safetyEquipmentId } = req.params;
    const { safetyEquipmentName, active = 1 } = req.body;
    if (!safetyEquipmentName) {
        return res.status(400).json({ success: false, error: 'safetyEquipmentName is required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT safetyEquipmentId FROM safety_equipment_r WHERE LOWER(TRIM(safetyEquipmentName)) = LOWER(TRIM($1)) AND safetyEquipmentId <> $2',
            [safetyEquipmentName, safetyEquipmentId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'Safety equipment with that name already exists.' });
        }
        const update = await pool.query(
            'UPDATE safety_equipment_r SET safetyEquipmentName = $1, active = $2 WHERE safetyEquipmentId = $3 RETURNING safetyEquipmentId, safetyEquipmentName, active',
            [safetyEquipmentName, active, safetyEquipmentId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Safety equipment not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating safety equipment:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all training requirements
app.get('/api/training-requirements', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM training_requirements_r ORDER BY trainingRequirementId');
        const data = result.rows.map(row => ({
            trainingRequirementId: row.trainingrequirementid,
            trainingRequirementName: row.trainingrequirementname,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching training requirements:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/training-requirements', async (req, res) => {
    const { trainingRequirementName, active = 1 } = req.body;
    if (!trainingRequirementName) {
        return res.status(400).json({ success: false, error: 'trainingRequirementName is required.' });
    }
    try {
        const existing = await pool.query(
            'SELECT trainingRequirementId FROM training_requirements_r WHERE LOWER(TRIM(trainingRequirementName)) = LOWER(TRIM($1))',
            [trainingRequirementName]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A training requirement with that name already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO training_requirements_r (trainingRequirementName, active) VALUES ($1, $2) RETURNING trainingRequirementId, trainingRequirementName, active',
            [trainingRequirementName, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating training requirement:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all severities
app.get('/api/severities', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM severities_r ORDER BY severityId');
        const data = result.rows.map(row => ({
            severityId: row.severityid,
            severity: row.severity
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching severities:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/training-requirements/:trainingRequirementId', async (req, res) => {
    const { trainingRequirementId } = req.params;
    const { trainingRequirementName, active = 1 } = req.body;
    if (!trainingRequirementName) {
        return res.status(400).json({ success: false, error: 'trainingRequirementName is required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT trainingRequirementId FROM training_requirements_r WHERE LOWER(TRIM(trainingRequirementName)) = LOWER(TRIM($1)) AND trainingRequirementId <> $2',
            [trainingRequirementName, trainingRequirementId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A training requirement with that name already exists.' });
        }
        const update = await pool.query(
            'UPDATE training_requirements_r SET trainingRequirementName = $1, active = $2 WHERE trainingRequirementId = $3 RETURNING trainingRequirementId, trainingRequirementName, active',
            [trainingRequirementName, active, trainingRequirementId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Training requirement not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating training requirement:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all causes
app.get('/api/causes', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM causes_r ORDER BY causeId');
        const data = result.rows.map(row => ({
            causeId: row.causeid,
            cause: row.cause,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching causes:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all every time questions
app.get('/api/everytime-questions', async (req, res) => {
    try {
        const { divisionId } = req.query;
        let query = 'SELECT * FROM everytimequestions_r';
        const params = [];
        if (divisionId) {
            params.push(divisionId);
            query += ' WHERE divisionid = $1';
        }
        query += ' ORDER BY etqId';
        const result = await pool.query(query, params);
        const data = result.rows.map(row => ({
            etqId: row.etqid,
            question: row.question,
            divisionId: row.divisionid,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching every time questions:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/everytime-questions', async (req, res) => {
    const { question, divisionId, active = 1 } = req.body;
    if (!question || !divisionId) {
        return res.status(400).json({ success: false, error: 'question and divisionId are required.' });
    }
    try {
        const existing = await pool.query(
            'SELECT etqId FROM everytimequestions_r WHERE LOWER(TRIM(question)) = LOWER(TRIM($1)) AND divisionId = $2',
            [question, divisionId]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'That question already exists for this division.' });
        }
        const insert = await pool.query(
            'INSERT INTO everytimequestions_r (question, divisionId, active) VALUES ($1, $2, $3) RETURNING etqId, question, divisionId, active',
            [question, divisionId, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating every time question:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/everytime-questions/:etqId', async (req, res) => {
    const { etqId } = req.params;
    const { question, divisionId, active = 1 } = req.body;
    if (!question || !divisionId) {
        return res.status(400).json({ success: false, error: 'question and divisionId are required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT etqId FROM everytimequestions_r WHERE LOWER(TRIM(question)) = LOWER(TRIM($1)) AND divisionId = $2 AND etqId <> $3',
            [question, divisionId, etqId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'That question already exists for this division.' });
        }
        const update = await pool.query(
            'UPDATE everytimequestions_r SET question = $1, divisionId = $2, active = $3 WHERE etqId = $4 RETURNING etqId, question, divisionId, active',
            [question, divisionId, active, etqId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Every time question not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating every time question:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/causes', async (req, res) => {
    const { cause, active = 1 } = req.body;
    if (!cause) {
        return res.status(400).json({ success: false, error: 'cause is required.' });
    }
    try {
        const existing = await pool.query(
            'SELECT causeId FROM causes_r WHERE LOWER(TRIM(cause)) = LOWER(TRIM($1))',
            [cause]
        );
        if (existing.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A delay cause with that name already exists.' });
        }
        const insert = await pool.query(
            'INSERT INTO causes_r (cause, active) VALUES ($1, $2) RETURNING causeId, cause, active',
            [cause, active]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating cause:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/causes/:causeId', async (req, res) => {
    const { causeId } = req.params;
    const { cause, active = 1 } = req.body;
    if (!cause) {
        return res.status(400).json({ success: false, error: 'cause is required.' });
    }
    try {
        const conflict = await pool.query(
            'SELECT causeId FROM causes_r WHERE LOWER(TRIM(cause)) = LOWER(TRIM($1)) AND causeId <> $2',
            [cause, causeId]
        );
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A delay cause with that name already exists.' });
        }
        const update = await pool.query(
            'UPDATE causes_r SET cause = $1, active = $2 WHERE causeId = $3 RETURNING causeId, cause, active',
            [cause, active, causeId]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Cause not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating cause:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all props
app.get('/api/props', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM props_r ORDER BY propId');
        const data = result.rows.map(row => ({
            propId: row.propid,
            PrOP: row.prop,
            sectorId: row.sectorid,
            divisionId: row.divisionid,
            siteId: row.siteid,
            buId: row.buid,
            ouId: row.ouid,
            programId: row.programid,
            propTypeId: row.proptypeid,
            active: row.active
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching props:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/props', async (req, res) => {
    const {
        PrOP,
        propTypeId,
        sectorId,
        divisionId,
        siteId,
        buId,
        ouId,
        programId,
        active = 1
    } = req.body;
    if (!PrOP || !propTypeId) {
        return res.status(400).json({ success: false, error: 'PrOP and propTypeId are required.' });
    }

    const typeValue = Number(propTypeId);
    const targetMap = {
        2: { key: 'sectorId', value: sectorId },
        3: { key: 'divisionId', value: divisionId },
        4: { key: 'siteId', value: siteId },
        5: { key: 'buId', value: buId },
        6: { key: 'ouId', value: ouId },
        7: { key: 'programId', value: programId }
    };
    const target = targetMap[typeValue];
    if (target && !target.value) {
        return res.status(400).json({ success: false, error: 'Target selection is required for this PrOP type.' });
    }

    try {
        let conflictQuery = 'SELECT propId FROM props_r WHERE LOWER(TRIM(prOP)) = LOWER(TRIM($1)) AND propTypeId = $2';
        const conflictParams = [PrOP, typeValue];
        if (target) {
            conflictQuery += ` AND ${target.key} = $3`;
            conflictParams.push(Number(target.value));
        }
        const conflict = await pool.query(conflictQuery, conflictParams);
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A matching PrOP already exists.' });
        }

        const normalized = {
            sectorId: null,
            divisionId: null,
            siteId: null,
            buId: null,
            ouId: null,
            programId: null
        };
        if (target) {
            normalized[target.key] = Number(target.value);
        }

        const insert = await pool.query(
            `INSERT INTO props_r (prOP, sectorId, divisionId, siteId, buId, ouId, programId, propTypeId, active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING propId, prOP, sectorId, divisionId, siteId, buId, ouId, programId, propTypeId, active`,
            [
                PrOP,
                normalized.sectorId,
                normalized.divisionId,
                normalized.siteId,
                normalized.buId,
                normalized.ouId,
                normalized.programId,
                typeValue,
                active
            ]
        );
        res.status(201).json(insert.rows[0]);
    } catch (error) {
        console.error('Error creating prop:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.put('/api/props/:propId', async (req, res) => {
    const { propId } = req.params;
    const {
        PrOP,
        propTypeId,
        sectorId,
        divisionId,
        siteId,
        buId,
        ouId,
        programId,
        active = 1
    } = req.body;
    if (!PrOP || !propTypeId) {
        return res.status(400).json({ success: false, error: 'PrOP and propTypeId are required.' });
    }

    const typeValue = Number(propTypeId);
    const targetMap = {
        2: { key: 'sectorId', value: sectorId },
        3: { key: 'divisionId', value: divisionId },
        4: { key: 'siteId', value: siteId },
        5: { key: 'buId', value: buId },
        6: { key: 'ouId', value: ouId },
        7: { key: 'programId', value: programId }
    };
    const target = targetMap[typeValue];
    if (target && !target.value) {
        return res.status(400).json({ success: false, error: 'Target selection is required for this PrOP type.' });
    }

    try {
        let conflictQuery = 'SELECT propId FROM props_r WHERE LOWER(TRIM(prOP)) = LOWER(TRIM($1)) AND propTypeId = $2 AND propId <> $3';
        const conflictParams = [PrOP, typeValue, propId];
        if (target) {
            conflictQuery += ` AND ${target.key} = $4`;
            conflictParams.push(Number(target.value));
        }
        const conflict = await pool.query(conflictQuery, conflictParams);
        if (conflict.rowCount > 0) {
            return res.status(409).json({ success: false, error: 'A matching PrOP already exists.' });
        }

        const normalized = {
            sectorId: null,
            divisionId: null,
            siteId: null,
            buId: null,
            ouId: null,
            programId: null
        };
        if (target) {
            normalized[target.key] = Number(target.value);
        }

        const update = await pool.query(
            `UPDATE props_r SET prOP = $1, sectorId = $2, divisionId = $3, siteId = $4, buId = $5, ouId = $6, programId = $7, propTypeId = $8, active = $9
             WHERE propId = $10
             RETURNING propId, prOP, sectorId, divisionId, siteId, buId, ouId, programId, propTypeId, active`,
            [
                PrOP,
                normalized.sectorId,
                normalized.divisionId,
                normalized.siteId,
                normalized.buId,
                normalized.ouId,
                normalized.programId,
                typeValue,
                active,
                propId
            ]
        );
        if (update.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'PrOP not found.' });
        }
        res.json(update.rows[0]);
    } catch (error) {
        console.error('Error updating prop:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all audits (optionally filter by hash)
app.get('/api/audits', async (req, res) => {
    try {
        const { hash, all, report } = req.query;
        const additionalApproversColumn = await getAuditAdditionalApproversColumn();
        let query = `SELECT ${getAuditSelectColumns(additionalApproversColumn)}, CAST(locked AS INT) AS locked FROM audits_r`;
        let params = [];

        // Never expose archived audits, even with all=true.
        const conditions = ['stage <> -3'];
        if (hash) {
            params.push(hash);
            conditions.push(`hash = $${params.length}`);
        }

        if (conditions.length > 0) {
            query += ` WHERE ${conditions.join(' AND ')}`;
        }

        query += ' ORDER BY scheduleId';

        const result = await pool.query(query, params);
        let audits = result.rows.map(parseAuditRow);

        if (all !== 'true') {
            const userInfo = await getCurrentUserInfo(req);

            if (!userInfo) {
                return res.json([]);
            }

            let approverScheduleIds = new Set();
            if (report === 'true' && userInfo.myid) {
                const approvalsResult = await pool.query(
                    'SELECT scheduleid FROM approvals_r WHERE approvermyid = $1',
                    [userInfo.myid]
                );
                approverScheduleIds = new Set(approvalsResult.rows.map((row) => row.scheduleid));
            }

            audits = audits.filter((audit) =>
                canAccessAudit({
                    audit,
                    userInfo,
                    report: report === 'true',
                    approverScheduleIds
                })
            );
            audits = audits.map((audit) => ({
                ...audit,
                canEdit: canEditAudit({ audit, userInfo }),
                canManage: canManageAudit({ audit, userInfo })
            }));
        }

        res.json(audits);
    } catch (error) {
        console.error('Error fetching audits:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

const stageColumnGroups = {
    1: [
        'title', 'auditTypeId', 'intExtId', 'customerId', 'functionId', 'standardIds',
        'expectedStartDate', 'expectedCompletionDate',
        'startDate', 'divisionId', 'programIds', 'sectorId', 'siteIds',
        'businessUnitIds', 'operatingUnitIds', 'leadAuditorId', 'additionalAuditorIds',
        'comment', 'hash'
    ],
    2: [
        'scope', 'famaIds', 'safety', 'clearance', 'safetyEquipmentIds',
        'trainingRequirementIds', 'specialConsiderations'
    ],
    3: [
        'overview', 'standardIds', 'programIds', 'intervieweeIds', 'startDate',
        'evaluator', 'programManager', 'maLeadManager', 'relatedItems', 'delayCause', 'cui', 'auditorsTime'
    ]
};

const buildStageUpdateQuery = ({ scheduleId, stageValue, targetStage, audit }) => {
    const resolvedStage = Number.isFinite(targetStage) ? Number(targetStage) : 1;
    const columns = stageColumnGroups[resolvedStage] || stageColumnGroups[1];
    const values = [];
    const clauses = [];

    columns.forEach((column) => {
        const value = audit[column];
        const serializedValue = (column === 'functionId' || column === 'divisionId')
            ? normalizeAuditArrayForStorage(value)
            : Array.isArray(value)
                ? JSON.stringify(value)
                : value;
        values.push(serializedValue);
        clauses.push(`${column} = $${values.length}`);
    });

    const computedStage = Number.isFinite(stageValue) ? stageValue : resolvedStage;
    values.push(computedStage);
    const stageParam = values.length;
    values.push(scheduleId);
    const scheduleParam = values.length;

    const query = `UPDATE audits_r SET ${clauses.join(', ')}, stage = GREATEST(stage, $${stageParam}), updatedAt = CURRENT_TIMESTAMP WHERE scheduleId = $${scheduleParam}`;
    return { query, values };
};

// Conduct Audit saves the stage-3 audit fields and normalized question/finding
// graph in one transaction so the audit cannot advance without its results.
app.post('/api/save-audit-results', async (req, res) => {
    const client = await pool.connect();
    try {
        const { audit: auditPayload, questions, deletedQuestionIds } = req.body || {};
        const scheduleId = asPositiveIntegerOrNull(auditPayload?.scheduleId);
        if (!scheduleId || !Array.isArray(questions)) {
            return res.status(400).json({ success: false, error: 'Valid audit and questions are required.' });
        }

        const userInfo = await getCurrentUserInfo(req);
        const existingAudit = await getAuditForAccessCheck(client, scheduleId);
        if (!existingAudit || !userInfo || !canEditAudit({ audit: existingAudit, userInfo })) {
            return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
        }
        if (!hasCuiAccess({ audit: existingAudit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }

        const targetStage = 3;
        const requestedStage = Number(auditPayload.stage);
        const stageValue = Number.isFinite(requestedStage)
            ? Math.max(requestedStage, targetStage)
            : targetStage;

        await client.query('BEGIN');

        const { query, values } = buildStageUpdateQuery({
            scheduleId,
            stageValue,
            targetStage,
            audit: auditPayload
        });
        const auditUpdate = await client.query(query, values);
        if (auditUpdate.rowCount !== 1) {
            throw new Error('Audit changed or could not be updated.');
        }

        const savedQuestions = await saveAuditQuestionsForSchedule(
            client,
            scheduleId,
            questions,
            { deletedQuestionIds }
        );

        await client.query('COMMIT');
        res.json({
            success: true,
            scheduleId,
            questions: savedQuestions
        });
    } catch (error) {
        await rollbackTransaction(client, 'saving audit results');
        console.error('Error saving audit results:', error);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: error.message });
        }
    } finally {
        client.release();
    }
});

// The schedule's internal/external choice determines whether a lead auditor is mandatory.
const needsInternalLeadAuditor = async (queryable, intExtId, leadAuditorId) => {
    if (intExtId === null || intExtId === undefined || intExtId === '') return false;
    if (leadAuditorId !== null && leadAuditorId !== undefined && String(leadAuditorId).trim() !== '') {
        return false;
    }
    const result = await queryable.query(
        'SELECT intExtName FROM int_ext_r WHERE intExtId = $1',
        [intExtId]
    );
    return /^internal\b/i.test(String(result.rows[0]?.intextname || '').trim());
};

const validateScheduleCustomer = async (queryable, intExtId, customerId) => {
    if (intExtId === null || intExtId === undefined || intExtId === '') return null;
    const type = await queryable.query('SELECT intExtName FROM int_ext_r WHERE intExtId = $1', [intExtId]);
    const scope = String(type.rows[0]?.intextname || '').trim();
    if (customerId === null || customerId === undefined || customerId === '') {
        return /^external\b/i.test(scope) ? 'Customer is required for external audits.' : null;
    }
    if (/^internal\b/i.test(scope)) return 'Internal audits cannot have a customer.';
    const id = Number(customerId);
    if (!Number.isSafeInteger(id) || id <= 0) return 'Choose a valid customer.';
    const customer = await queryable.query('SELECT customerId FROM customers_r WHERE customerId = $1', [id]);
    if (!customer.rowCount) return 'Customer not found.';
    return null;
};

// Update specific audit fields (for Planning, Results, etc.)
app.put('/api/audits/:scheduleId', async (req, res) => {
    const client = await pool.connect();
    try {
        const { scheduleId } = req.params;
        const updates = { ...req.body };
        const userInfo = await getCurrentUserInfo(req);
        const audit = await getAuditForAccessCheck(client, scheduleId);
        if (!audit || !userInfo || !canEditAudit({ audit, userInfo })) {
            return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
        }

        const targetStage = Number.isFinite(updates.targetStage) ? Number(updates.targetStage) : null;
        const stageValue = Number.isFinite(updates.stage) ? Number(updates.stage) : null;
        delete updates.targetStage;
        delete updates.stage;
        delete updates.stageBeforeInactive;

        if (targetStage === 1 && await needsInternalLeadAuditor(client, updates.intExtId, updates.leadAuditorId)) {
            return res.status(400).json({ success: false, error: 'Lead Auditor is required for internal audits.' });
        }
        if (targetStage === 1) {
            const customerError = await validateScheduleCustomer(client, updates.intExtId, updates.customerId);
            if (customerError) return res.status(400).json({ success: false, error: customerError });
        }

        await client.query('BEGIN');

        if (targetStage) {
            const { query, values } = buildStageUpdateQuery({
                scheduleId: parseInt(scheduleId),
                stageValue: stageValue ?? targetStage,
                targetStage,
                audit: updates
            });
            await client.query(query, values);
        } else {
            const fields = [];
            const values = [];
            let paramCount = 1;

            for (const [key, value] of Object.entries(updates)) {
                if (['scheduleid', 'previousscheduleid'].includes(key.toLowerCase())) continue;

                if (!/^[a-z][a-z0-9_]*$/i.test(key)) {
                    await rollbackTransaction(client);
                    return res.status(400).json({ success: false, error: 'Invalid audit field.' });
                }
                fields.push(`[${key}] = $${paramCount}`);
                const serializedValue = (key === 'functionId' || key === 'divisionId')
                    ? normalizeAuditArrayForStorage(value)
                    : Array.isArray(value)
                        ? JSON.stringify(value)
                        : value;
                values.push(serializedValue);
                paramCount++;
            }

            fields.push(`updatedAt = CURRENT_TIMESTAMP`);
            values.push(parseInt(scheduleId));

            const query = `UPDATE audits_r SET ${fields.join(', ')} WHERE scheduleId = $${paramCount}`;
            await client.query(query, values);
        }

        await client.query('COMMIT');
        res.json({ success: true, scheduleId: parseInt(scheduleId) });
    } catch (error) {
        await rollbackTransaction(client);
        console.error('Error updating audit:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Save/update audit
app.post('/api/audits', async (req, res) => {
    const client = await pool.connect();
    try {
        let audit = req.body;
        if (audit.previousScheduleId != null) {
            const sourceId = audit.previousScheduleId;
            if (audit.scheduleId != null || !Number.isSafeInteger(sourceId) || sourceId <= 0 || sourceId > 2147483647) {
                return res.status(400).json({ success: false, error: 'A repeat requires a valid source schedule and a new audit.' });
            }
            const userInfo = await getCurrentUserInfo(req);
            const source = await getAuditForAccessCheck(client, sourceId);
            if (!source || !userInfo?.auditorid || Number(source.stage) === -2
                || !canAccessAudit({ audit: source, userInfo }) || !hasCuiAccess({ audit: source, userInfo })) {
                return res.status(403).json({ success: false, error: 'This source audit is unavailable for repeat scheduling.' });
            }

            // Use the edited Schedule Entry fields. The actual start date belongs to Conduct Audit.
            const repeat = { previousScheduleId: sourceId, stage: 1, targetStage: 1 };
            for (const field of stageColumnGroups[1]) {
                if (field !== 'startDate') repeat[field] = audit[field];
            }
            audit = repeat;
        }
        const existingScheduleId = audit.scheduleId;
        const isNewAudit = !existingScheduleId;
        if (existingScheduleId) {
            const userInfo = await getCurrentUserInfo(req);
            const existingAudit = await getAuditForAccessCheck(client, existingScheduleId);
            if (!existingAudit || !userInfo || !canEditAudit({ audit: existingAudit, userInfo })) {
                return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
            }
        }

        const scheduleStage = audit.targetStage ?? audit.stage ?? 1;
        if (Number(scheduleStage) === 1 && await needsInternalLeadAuditor(client, audit.intExtId, audit.leadAuditorId)) {
            return res.status(400).json({ success: false, error: 'Lead Auditor is required for internal audits.' });
        }
        if (Number(scheduleStage) === 1) {
            const customerError = await validateScheduleCustomer(client, audit.intExtId, audit.customerId);
            if (customerError) return res.status(400).json({ success: false, error: customerError });
        }

        await client.query('BEGIN');

        if (audit.scheduleId) {
            const targetStage = Number.isFinite(audit.targetStage) ? Number(audit.targetStage) : Number.isFinite(audit.stage) ? Number(audit.stage) : 1;
            const stageNumber = Number.isFinite(audit.stage) ? Number(audit.stage) : targetStage;
            const { query, values } = buildStageUpdateQuery({
                scheduleId: audit.scheduleId,
                stageValue: stageNumber,
                targetStage,
                audit
            });
            await client.query(query, values);
        } else {
            // Insert new audit
            const result = await client.query(
                `INSERT INTO audits_r (
                    title, auditTypeId, intExtId, functionId, standardIds, stage,
                    expectedStartDate, expectedCompletionDate, startDate,
                    divisionId, programIds, sectorId, siteIds, businessUnitIds, operatingUnitIds,
                    leadAuditorId, additionalAuditorIds, comment, scope, safety,
                    clearance, safetyEquipmentIds, trainingRequirementIds,
                    famaIds, intervieweeIds, specialConsiderations, overview, evaluator, relatedItems,
                    programManager, maLeadManager, cui, delayCause, hash, customerId, previousScheduleId,
                    createdAt, updatedAt
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                    $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25,
                    $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36,
                    CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                );
                SELECT CAST(SCOPE_IDENTITY() AS INT) AS scheduleId;`,
                [
                    audit.title, audit.auditTypeId, audit.intExtId, normalizeAuditArrayForStorage(audit.functionId),
                    JSON.stringify(audit.standardIds), audit.stage,
                    audit.expectedStartDate, audit.expectedCompletionDate, audit.startDate,
                    normalizeAuditArrayForStorage(audit.divisionId), JSON.stringify(audit.programIds), audit.sectorId, JSON.stringify(audit.siteIds),
                    JSON.stringify(audit.businessUnitIds), JSON.stringify(audit.operatingUnitIds), audit.leadAuditorId,
                    JSON.stringify(audit.additionalAuditorIds), audit.comment, audit.scope,
                    audit.safety, audit.clearance,
                    JSON.stringify(audit.safetyEquipmentIds), JSON.stringify(audit.trainingRequirementIds), JSON.stringify(audit.famaIds),
                    JSON.stringify(audit.intervieweeIds), audit.specialConsiderations, audit.overview, audit.evaluator,
                    audit.relatedItems, audit.programManager, audit.maLeadManager, audit.cui, audit.delayCause,
                    audit.hash, audit.customerId ?? null, audit.previousScheduleId ?? null
                ]
            );
            audit.scheduleId = result.rows[0].scheduleid;
        }

        const scheduleIdToNotify = audit.scheduleId;
        const emailAuditorIds = new Set([
            audit.leadAuditorId,
            ...(Array.isArray(audit.additionalAuditorIds) ? audit.additionalAuditorIds : [])
        ].filter(Boolean));
        const targetStage = Number.isFinite(audit.targetStage)
            ? Number(audit.targetStage)
            : Number.isFinite(audit.stage)
                ? Number(audit.stage)
                : 1;
        const shouldSendScheduleEmail = isNewAudit || targetStage === 1;

        if (shouldSendScheduleEmail && scheduleIdToNotify && emailAuditorIds.size > 0) {
            const emailAuditorIdsList = Array.from(emailAuditorIds);
            const auditorPlaceholders = emailAuditorIdsList.map((_, idx) => `$${idx + 1}`).join(', ');
            const auditorResult = await client.query(
                `SELECT DISTINCT myid
                 FROM auditors_r
                 WHERE auditorid IN (${auditorPlaceholders}) AND myid IS NOT NULL`,
                emailAuditorIdsList
            );
            const auditorMyIds = auditorResult.rows.map((row) => row.myid).filter(Boolean);
            const rosterRows = await getRosterRowsByMyIds(auditorMyIds);

            const reviewLink = buildAppRouteUrl(req, `/audit/${scheduleIdToNotify}`);
            const reviewAuditLink = buildAppRouteUrl(req, `/audit/${scheduleIdToNotify}`);
            const planLink = buildAppRouteUrl(req, `/entry?type=planning&audit=${scheduleIdToNotify}`);

            const emailFailures = [];
            for (const row of rosterRows) {
                const recipientEmail = row.email;
                if (!recipientEmail) {
                    continue;
                }

                const emailPayload = isNewAudit
                    ? buildNewAuditNotificationEmail({
                        auditTitle: audit.title,
                        scheduleId: scheduleIdToNotify,
                        reviewLink: reviewAuditLink,
                        planLink
                    })
                    : buildEditAuditNotificationEmail({
                        scheduleId: scheduleIdToNotify,
                        reviewLink: reviewAuditLink,
                        planLink,
                        auditTitle: audit.title
                    });

                const emailResult = await queueEmail(client, {
                    toAddress: recipientEmail,
                    subject: emailPayload.subject,
                    body: emailPayload.body
                });
                if (emailResult?.success === false) {
                    emailFailures.push(emailResult);
                }
            }
            audit.emailWarning = emailFailures.length > 0
                ? `Audit saved, but ${emailFailures.length} notification email${emailFailures.length === 1 ? '' : 's'} failed. The audit saved anyway. Contact the auditors directly.`
                : null;
        }

        await client.query('COMMIT');
        res.json({
            success: true,
            scheduleId: audit.scheduleId,
            emailWarning: audit.emailWarning || null
        });
    } catch (error) {
        await rollbackTransaction(client, 'saving audit');
        logDatabaseError('Error saving audit', error, {
            scheduleId: req.body?.scheduleId ?? null,
            title: req.body?.title ?? null,
            stage: req.body?.stage ?? null,
            targetStage: req.body?.targetStage ?? null
        });
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});
// Negative stages: -2 = Cancelled; -3 = archived and hidden throughout NGAT.
app.post('/api/audits/:scheduleId/lifecycle', async (req, res) => {
    const client = await pool.connect();
    try {
        const scheduleId = Number(req.params.scheduleId);
        const action = req.body?.action;
        if (!Number.isSafeInteger(scheduleId) || scheduleId <= 0 ||
            !['cancel', 'reactivate', 'archive'].includes(action)) {
            return res.status(400).json({ success: false, error: 'Valid audit and lifecycle action required.' });
        }

        const userInfo = await getCurrentUserInfo(req);
        const audit = await getAuditForAccessCheck(client, scheduleId);
        if (!audit || !userInfo || !canManageAudit({ audit, userInfo })) {
            return res.status(404).json({ success: false, error: 'Audit not found.' });
        }
        if (!hasCuiAccess({ audit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }
        if (audit.locked || audit.approvedAt) {
            return res.status(409).json({ success: false, error: 'Audits awaiting approval or already approved cannot be changed.' });
        }

        let sql;
        if (action === 'cancel') {
            if (![1, 2, 3, 4].includes(Number(audit.stage))) {
                return res.status(409).json({ success: false, error: 'Only active audits can be cancelled.' });
            }
            sql = `UPDATE audits_r
                   SET stagebeforeinactive = stage, stage = -2, updatedat = CURRENT_TIMESTAMP
                   WHERE scheduleid = $1 AND stage BETWEEN 1 AND 4
                     AND COALESCE(locked, 0) = 0 AND approvedat IS NULL`;
        } else if (action === 'reactivate') {
            if (Number(audit.stage) !== -2 ||
                ![1, 2, 3, 4].includes(Number(audit.stageBeforeInactive))) {
                return res.status(409).json({ success: false, error: 'This audit cannot be reactivated.' });
            }
            sql = `UPDATE audits_r
                   SET stage = stagebeforeinactive, stagebeforeinactive = NULL,
                       updatedat = CURRENT_TIMESTAMP
                   WHERE scheduleid = $1 AND stage = -2
                     AND stagebeforeinactive BETWEEN 1 AND 4
                     AND COALESCE(locked, 0) = 0 AND approvedat IS NULL`;
        } else {
            sql = `UPDATE audits_r
                   SET stagebeforeinactive = CASE WHEN stage = -2 THEN stagebeforeinactive ELSE stage END,
                       stage = -3, updatedat = CURRENT_TIMESTAMP
                   WHERE scheduleid = $1 AND stage <> -3
                     AND COALESCE(locked, 0) = 0 AND approvedat IS NULL`;
        }

        const changed = await client.query(sql, [scheduleId]);
        if (changed.rowCount !== 1) {
            return res.status(409).json({ success: false, error: 'Audit changed. Refresh and try again.' });
        }

        let emailWarning = null;
        if (action === 'cancel') {
            try {
                const auditorIds = [...new Set([
                    audit.leadAuditorId,
                    ...(audit.additionalAuditorIds || [])
                ].filter(Boolean))];

                if (auditorIds.length > 0) {
                    const auditorPlaceholders = auditorIds.map((_, index) => `$${index + 1}`).join(', ');
                    const auditorResult = await client.query(
                        `SELECT DISTINCT myid
                         FROM auditors_r
                         WHERE auditorid IN (${auditorPlaceholders}) AND myid IS NOT NULL`,
                        auditorIds
                    );
                    const rosterRows = await getRosterRowsByMyIds(
                        auditorResult.rows.map((row) => row.myid).filter(Boolean)
                    );
                    const { subject, body } = buildCancelledAuditNotificationEmail({
                        scheduleId,
                        auditTitle: audit.title,
                        reviewLink: buildAppRouteUrl(req, `/audit/${scheduleId}`)
                    });

                    const sentTo = new Set();
                    let failedCount = 0;
                    for (const row of rosterRows) {
                        const recipientEmail = String(row.email || '').trim();
                        if (!recipientEmail || sentTo.has(recipientEmail.toLowerCase())) continue;
                        sentTo.add(recipientEmail.toLowerCase());
                        const result = await queueEmail(client, {
                            toAddress: recipientEmail,
                            subject,
                            body
                        });
                        if (result?.success === false) failedCount += 1;
                    }

                    if (failedCount > 0) {
                        emailWarning = `Audit cancelled, but ${failedCount} notification email${failedCount === 1 ? '' : 's'} failed. Contact the auditors directly.`;
                    }
                }
            } catch (emailError) {
                console.error('Audit cancelled, but cancellation notification failed:', emailError);
                emailWarning = 'Audit cancelled, but notification emails could not be sent. Contact the auditors directly.';
            }
        }

        res.json({ success: true, action, scheduleId, emailWarning });
    } catch (error) {
        console.error('Error changing audit lifecycle:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Get single audit by scheduleId
app.get('/api/audits/:scheduleId', async (req, res) => {
    try {
        const { scheduleId } = req.params;
        const { report } = req.query;
        const userInfo = await getCurrentUserInfo(req);

        if (!userInfo) {
            return res.status(404).json({ success: false, error: 'Audit not found' });
        }

        const auditId = parseInt(scheduleId);
        const additionalApproversColumn = await getAuditAdditionalApproversColumn();
        const result = await pool.query(
            `SELECT ${getAuditSelectColumns(additionalApproversColumn)}, CAST(locked AS INT) AS locked FROM audits_r WHERE scheduleid = $1`,
            [auditId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Audit not found' });
        }

        const audit = parseAuditRow(result.rows[0]);
        const isReport = report === 'true';
        let approverScheduleIds = new Set();

        if (isReport && userInfo.myid) {
            const approvalsResult = await pool.query(
                'SELECT scheduleid FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $2',
                [auditId, userInfo.myid]
            );
            if (approvalsResult.rows.length > 0) {
                approverScheduleIds.add(auditId);
            }
        }

        if (!canAccessAudit({ audit, userInfo, report: isReport, approverScheduleIds })) {
            return res.status(404).json({ success: false, error: 'Audit not found' });
        }
        if (!hasCuiAccess({ audit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }

        res.json({
            ...audit,
            canEdit: canEditAudit({ audit, userInfo }),
            canManage: canManageAudit({ audit, userInfo })
        });
    } catch (error) {
        console.error('Error fetching audit:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get approval info for an audit
app.get('/api/approvals/:scheduleId', async (req, res) => {
    try {
        const { scheduleId } = req.params;
        const userInfo = await getCurrentUserInfo(req);

        if (!userInfo) {
            return res.status(404).json({ success: false, error: 'Approval not found' });
        }

        const additionalApproversColumn = await getAuditAdditionalApproversColumn();
        const auditResult = await pool.query(
            `SELECT scheduleid, title, approvedat, CAST(locked AS INT) AS locked, approver, leadauditorid, ${additionalApproversColumn} AS additionalapprovers, additionalauditorids
             FROM audits_r
             WHERE scheduleid = $1 AND stage <> -3`,
            [parseInt(scheduleId)]
        );

        if (auditResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Approval not found' });
        }

        let approvalsResult = await pool.query(
            `SELECT approvalid, approvermyid, status, requestedat, approvedat
             FROM approvals_r
             WHERE scheduleid = $1
             ORDER BY approvalid`,
            [parseInt(scheduleId)]
        );

        const audit = auditResult.rows[0];
        const additionalAuditorIds = normalizeNumberArray(audit.additionalauditorids ?? audit.additionalAuditorIds ?? []);
        const auditorIds = new Set([
            audit.leadauditorid,
            ...additionalAuditorIds
        ].filter(Boolean));
        let auditorEmails = [];

        if (auditorIds.size > 0) {
            const auditorIdList = Array.from(auditorIds);
            const auditorPlaceholders = auditorIdList.map((_, idx) => `$${idx + 1}`).join(', ');
            const auditorResult = await pool.query(
                `SELECT DISTINCT myid
                 FROM auditors_r
                 WHERE auditorid IN (${auditorPlaceholders}) AND myid IS NOT NULL`,
                auditorIdList
            );
            const auditorMyIds = auditorResult.rows.map((row) => row.myid).filter(Boolean);
            const rosterRows = await getRosterRowsByMyIds(auditorMyIds);
            auditorEmails = rosterRows.map((row) => row.email).filter(Boolean);
        }
        const approverIds = await resolveApproverIdentifiersToMyIds(pool, audit.approver ? [audit.approver] : []);
        const additionalApproverIds = await resolveApproverIdentifiersToMyIds(pool, audit.additionalapprovers);
        let leadMyId = null;
        if (audit.leadauditorid) {
            const leadRosterResult = await pool.query(
                `SELECT TOP 1 myid
                 FROM auditors_r
                 WHERE auditorid = $1`,
                [audit.leadauditorid]
            );
            leadMyId = leadRosterResult.rows[0]?.myid ?? null;
        }

        const requiredApproverIds = new Set([
            ...approverIds,
            ...(leadMyId ? [leadMyId] : []),
            ...additionalApproverIds
        ]);

        if ((audit.locked === 1 || audit.approvedat) && requiredApproverIds.size > 0) {
            const existingIds = new Set(approvalsResult.rows.map(row => row.approvermyid));
            const missingIds = [...requiredApproverIds].filter((id) => !existingIds.has(id));

            for (const approverId of missingIds) {
                await pool.query(
                    `IF NOT EXISTS (
                        SELECT 1 FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $2
                    )
                    INSERT INTO approvals_r (scheduleid, approvermyid, status, requestedat, approvedat, createdat, updatedat)
                    VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
                    [
                        parseInt(scheduleId),
                        approverId,
                        audit.approvedat ? 'approved' : 'pending',
                        audit.approvedat || null
                    ]
                );
            }

            approvalsResult = await pool.query(
                `SELECT approvalid, approvermyid, status, requestedat, approvedat
                 FROM approvals_r
                 WHERE scheduleid = $1
                 ORDER BY approvalid`,
                [parseInt(scheduleId)]
            );
        }

        const approvals = approvalsResult.rows;
        const currentApproval = approvals.find(a => a.approvermyid === userInfo.myid);

        res.json({
            audit,
            approvals,
            currentApproval,
            canApprove: Boolean(currentApproval),
            myId: userInfo.myid,
            auditorId: userInfo.auditorid,
            auditorEmails
        });
    } catch (error) {
        console.error('Error fetching approvals:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Approve an audit
app.post('/api/approvals/:scheduleId/approve', async (req, res) => {
    const client = await pool.connect();
    try {
        const { scheduleId } = req.params;
        const userInfo = await getCurrentUserInfo(req);

        if (!userInfo?.myid) {
            return res.status(403).json({ success: false, error: 'Not authorized' });
        }

        await client.query('BEGIN');

        const approvalResult = await client.query(
            `UPDATE approvals_r
             SET status = 'approved', approvedat = CURRENT_TIMESTAMP, updatedat = CURRENT_TIMESTAMP
             WHERE scheduleid = $1 AND approvermyid = $2
             RETURNING approvalid`,
            [parseInt(scheduleId), userInfo.myid]
        );

        if (approvalResult.rows.length === 0) {
            await rollbackTransaction(client);
            return res.status(403).json({ success: false, error: 'Not authorized' });
        }

        const pendingResult = await client.query(
            `SELECT COUNT(*) AS pending
             FROM approvals_r
             WHERE scheduleid = $1 AND (status != 'approved' OR approvedat IS NULL)`,
            [parseInt(scheduleId)]
        );
        const pending = parseInt(pendingResult.rows[0]?.pending || 0, 10);
        const approved = pending === 0;

        if (approved) {
            await client.query(
                'UPDATE audits_r SET approvedat = CURRENT_TIMESTAMP WHERE scheduleid = $1',
                [parseInt(scheduleId)]
            );
        }

        await client.query('COMMIT');
        res.json({ success: true, approved });
    } catch (error) {
        await rollbackTransaction(client);
        console.error('Error approving audit:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

app.post('/api/approvals/:scheduleId/remind', async (req, res) => {
    try {
        const { scheduleId } = req.params;
        const parsedScheduleId = parseInt(scheduleId, 10);
        const userInfo = await getCurrentUserInfo(req);

        if (!userInfo?.myid) {
            return res.status(403).json({ success: false, error: 'Not authorized' });
        }

        const audit = await getAuditForAccessCheck(pool, parsedScheduleId);
        if (!audit) {
            return res.status(404).json({ success: false, error: 'Audit not found' });
        }

        if (!canManageAudit({ audit, userInfo }) && !canViewAuditByProgram({ audit, userInfo })) {
            return res.status(403).json({ success: false, error: 'Not authorized to send approval reminders for this audit' });
        }
        if (!hasCuiAccess({ audit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }

        if (!audit.locked || audit.approvedAt) {
            return res.status(400).json({ success: false, error: 'Audit is not currently awaiting approval.' });
        }

        let leadMyId = null;
        if (audit.leadAuditorId) {
            const leadRosterResult = await pool.query(
                `SELECT TOP 1 myid
                 FROM auditors_r
                 WHERE auditorid = $1`,
                [audit.leadAuditorId]
            );
            leadMyId = leadRosterResult.rows[0]?.myid ?? null;
        }

        const approverIds = await resolveApproverIdentifiersToMyIds(pool, audit.approver ? [audit.approver] : []);
        const additionalApproverIds = await resolveApproverIdentifiersToMyIds(pool, audit.additionalApprovers);
        const requiredApproverIds = [...new Set([
            ...approverIds,
            ...(leadMyId ? [leadMyId] : []),
            ...additionalApproverIds
        ])];

        if (requiredApproverIds.length === 0) {
            return res.status(400).json({ success: false, error: 'No approvers are assigned to this audit.' });
        }

        const approvalsResult = await pool.query(
            `SELECT approvermyid, approvedat
             FROM approvals_r
             WHERE scheduleid = $1`,
            [parsedScheduleId]
        );
        const approvedIds = new Set(
            approvalsResult.rows
                .filter((row) => row.approvedat)
                .map((row) => row.approvermyid)
        );

        const pendingApproverIds = requiredApproverIds.filter((approverId) => !approvedIds.has(approverId));
        if (pendingApproverIds.length === 0) {
            return res.json({
                success: true,
                sentCount: 0,
                skippedCount: requiredApproverIds.length,
                emailWarning: null,
                message: 'All approvers have already approved this audit.'
            });
        }

        const approvalLink = buildAppRouteUrl(req, `/approve/${parsedScheduleId}`);
        const reviewLink = buildAppRouteUrl(req, `/audit/${parsedScheduleId}`);
        const emailFailures = [];
        let sentCount = 0;
        let skippedCount = 0;

        for (const approverId of pendingApproverIds) {
            const approverResult = await rosterPool.query(
                'SELECT rostername, email FROM roster_r WHERE myid = $1',
                [approverId]
            );
            const approver = approverResult.rows[0];
            if (!approver?.email) {
                skippedCount += 1;
                continue;
            }

            const { subject, body } = buildApprovalEmail({
                approverName: approver.rostername,
                auditTitle: audit.title,
                scheduleId: parsedScheduleId,
                approvalLink,
                reviewLink,
                reminder: true
            });
            const emailResult = await queueEmail(pool, {
                toAddress: approver.email,
                subject,
                body
            });
            if (emailResult?.success === false) {
                emailFailures.push(emailResult);
            } else {
                sentCount += 1;
            }
        }

        const emailWarning = emailFailures.length > 0
            ? `${emailFailures.length} approval reminder email${emailFailures.length === 1 ? '' : 's'} failed. Contact the approvers directly if needed.`
            : null;

        res.json({
            success: true,
            sentCount,
            skippedCount,
            emailWarning,
            message: sentCount > 0
                ? `Sent ${sentCount} approval reminder email${sentCount === 1 ? '' : 's'}.`
                : 'No reminder emails were sent.'
        });
    } catch (error) {
        console.error('Error sending approval reminders:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get CARs for a specific audit
app.get('/api/cars/:scheduleId', async (req, res) => {
    try {
        const { scheduleId } = req.params;
        const auditId = parseInt(scheduleId, 10);
        const userInfo = await getCurrentUserInfo(req);
        const audit = await getAuditForAccessCheck(pool, auditId);
        let approverScheduleIds = new Set();

        if (userInfo?.myid) {
            const approvalsResult = await pool.query(
                'SELECT scheduleid FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $2',
                [auditId, userInfo.myid]
            );
            if (approvalsResult.rows.length > 0) {
                approverScheduleIds.add(auditId);
            }
        }

        if (!audit || !userInfo || !canAccessAudit({ audit, userInfo, report: true, approverScheduleIds })) {
            return res.status(404).json({ success: false, error: 'Audit not found' });
        }
        if (!hasCuiAccess({ audit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }

        const result = await pool.query(
            'SELECT * FROM cars_r WHERE scheduleid = $1 ORDER BY carid',
            [auditId]
        );

        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching CARs:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

const replaceCarsForSchedule = async (client, scheduleId, cars = []) => {
    await client.query(
        'DELETE FROM cars_r WHERE scheduleid = $1',
        [scheduleId]
    );

    for (const car of cars) {
        if (!car?.car) continue;
        await client.query(
            'INSERT INTO cars_r (scheduleid, car, reviewer, effective) VALUES ($1, $2, $3, $4)',
            [
                scheduleId,
                car.car,
                car.reviewer ?? null,
                car.effective ?? null
            ]
        );
    }
};

app.put('/api/cars/:scheduleId', async (req, res) => {
    const client = await pool.connect();
    try {
        const { scheduleId } = req.params;
        const { cars } = req.body;

        const parsedScheduleId = parseInt(scheduleId, 10);
        if (!parsedScheduleId) {
            return res.status(400).json({ success: false, error: 'Valid scheduleId is required.' });
        }

        const userInfo = await getCurrentUserInfo(req);
        const audit = await getAuditForAccessCheck(client, parsedScheduleId);
        if (!audit || !userInfo || !canEditAudit({ audit, userInfo })) {
            return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
        }

        await client.query('BEGIN');
        await replaceCarsForSchedule(client, parsedScheduleId, Array.isArray(cars) ? cars : []);
        await client.query('COMMIT');

        res.json({ success: true });
    } catch (error) {
        await rollbackTransaction(client);
        console.error('Error saving CARs:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Unlock an audit (set locked to 0)
app.post('/api/unlock-audit', async (req, res) => {
    const client = await pool.connect();
    try {
        const { scheduleId } = req.body;

        if (!scheduleId) {
            return res.status(400).json({ success: false, error: 'scheduleId is required' });
        }
        const userInfo = await getCurrentUserInfo(req);
        const audit = await getAuditForAccessCheck(client, scheduleId);
        if (!audit || !userInfo || !canEditAudit({ audit, userInfo })) {
            return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
        }

        await client.query('BEGIN');

        const result = await client.query(
            "UPDATE audits_r SET locked = 0, approvedat = NULL, submittedat = NULL WHERE scheduleid = $1",
            [parseInt(scheduleId)]
        );

        await client.query('DELETE FROM approvals_r WHERE scheduleid = $1', [parseInt(scheduleId)]);
        await client.query('COMMIT');

        console.log('Unlock result:', result.rowCount, 'rows affected');

        res.json({ success: true });
    } catch (error) {
        await rollbackTransaction(client);
        console.error('Error unlocking audit:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Save nonconformities data (audit updates + CARs)
app.post('/api/save-nonconformities-data', async (req, res) => {
    const client = await pool.connect();
    try {
        const { audit, cars, ncUpdates } = req.body;
        const userInfo = await getCurrentUserInfo(req);
        const existingAudit = await getAuditForAccessCheck(client, audit?.scheduleId);
        if (!existingAudit || !userInfo || !canEditAudit({ audit: existingAudit, userInfo })) {
            return res.status(403).json({ success: false, error: 'You are not assigned as an auditor on this audit.' });
        }
        if (!hasCuiAccess({ audit: existingAudit, userInfo })) {
            return sendCuiAccessDenied(res, { req, userInfo });
        }

        console.log('Received audit data:', audit);
        console.log('Received CARs data:', cars);

        await client.query('BEGIN');
        const additionalApproversColumn = await getAuditAdditionalApproversColumn(client);
        const resolvedApproverMyId = await resolveApproverIdentifierToMyId(client, audit.approver);
        const resolvedAdditionalApproverIds = await resolveApproverIdentifiersToMyIds(client, audit.additionalApprovers);
        const rawApproverIdentifiers = [...new Set([
            ...normalizeIdentifierList(audit.approver ? [audit.approver] : []),
            ...normalizeIdentifierList(audit.additionalApprovers)
        ])];
        const approverIdentifierMappings = [];
        for (const identifier of rawApproverIdentifiers) {
            const resolvedMyId = await resolveApproverIdentifierToMyId(client, identifier);
            if (resolvedMyId && resolvedMyId !== identifier) {
                approverIdentifierMappings.push({ identifier, resolvedMyId });
            }
        }

        // Update audit with nonconformities data
        const updateResult = await client.query(
            `UPDATE audits_r SET 
                approver = $1,
                leadauditorid = $2,
                ${additionalApproversColumn} = $3,
                stage = $4,
                locked = $5,
                submittedat = CASE WHEN $5 = 1 THEN COALESCE(submittedat, CURRENT_TIMESTAMP) ELSE submittedat END,
                updatedat = CURRENT_TIMESTAMP
            WHERE scheduleid = $6`,
            [
                resolvedApproverMyId,
                audit.leadAuditor,
                JSON.stringify(resolvedAdditionalApproverIds),
                audit.stage,
                audit.locked ? 1 : 0,
                audit.scheduleId
            ]
        );

        console.log('Audit update result:', updateResult.rowCount, 'rows affected');

        const titleResult = await client.query(
            'SELECT title, leadauditorid FROM audits_r WHERE scheduleid = $1',
            [audit.scheduleId]
        );
        const auditTitle = titleResult.rows[0]?.title;
        const leadAuditorId = titleResult.rows[0]?.leadauditorid;
        let leadMyId = null;
        if (leadAuditorId) {
            const leadRosterResult = await client.query(
                `SELECT TOP 1 myid
                 FROM auditors_r
                 WHERE auditorid = $1`,
                [leadAuditorId]
            );
            leadMyId = leadRosterResult.rows[0]?.myid ?? null;
        }

        const approvalMyIds = [...new Set([
            ...(resolvedApproverMyId ? [resolvedApproverMyId] : []),
            ...(leadMyId ? [leadMyId] : []),
            ...resolvedAdditionalApproverIds
        ])];

        if (audit.locked) {
            await client.query(
                'UPDATE audits_r SET approvedat = NULL WHERE scheduleid = $1',
                [audit.scheduleId]
            );

            const emailFailures = [];
            for (const { identifier, resolvedMyId } of approverIdentifierMappings) {
                await client.query(
                    `IF EXISTS (
                        SELECT 1 FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $2
                    )
                    BEGIN
                        IF EXISTS (
                            SELECT 1 FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $3
                        )
                        BEGIN
                            DELETE FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $2
                        END
                        ELSE
                        BEGIN
                            UPDATE approvals_r
                            SET approvermyid = $3,
                                updatedat = CURRENT_TIMESTAMP
                            WHERE scheduleid = $1 AND approvermyid = $2
                        END
                    END`,
                    [audit.scheduleId, identifier, resolvedMyId]
                );
            }

            for (const approverId of approvalMyIds) {
                await client.query(
                    `IF EXISTS (
                        SELECT 1 FROM approvals_r WHERE scheduleid = $1 AND approvermyid = $2
                    )
                    UPDATE approvals_r
                    SET status = 'pending', requestedat = CURRENT_TIMESTAMP, approvedat = NULL, updatedat = CURRENT_TIMESTAMP
                    WHERE scheduleid = $1 AND approvermyid = $2
                    ELSE
                    INSERT INTO approvals_r (scheduleid, approvermyid, status, requestedat, approvedat, createdat, updatedat)
                    VALUES ($1, $2, 'pending', CURRENT_TIMESTAMP, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
                    [audit.scheduleId, approverId]
                );

                const approverResult = await rosterPool.query(
                    'SELECT rostername, email FROM roster_r WHERE myid = $1',
                    [approverId]
                );
                const approver = approverResult.rows[0];
                if (approver?.email) {
                    const approvalLink = buildAppRouteUrl(req, `/approve/${audit.scheduleId}`);
                    const reviewLink = buildAppRouteUrl(req, `/audit/${audit.scheduleId}`);
                    const { subject, body } = buildApprovalEmail({
                        approverName: approver.rostername,
                        auditTitle,
                        scheduleId: audit.scheduleId,
                        approvalLink,
                        reviewLink
                    });
                    const emailResult = await queueEmail(client, {
                        toAddress: approver.email,
                        subject,
                        body
                    });
                    if (emailResult?.success === false) {
                        emailFailures.push(emailResult);
                    }
                }
            }
            audit.emailWarning = emailFailures.length > 0
                ? `Audit submitted, but ${emailFailures.length} approval request email${emailFailures.length === 1 ? '' : 's'} failed. The audit submitted anyway. Contact the approvers directly.`
                : null;

        } else {
            await client.query('DELETE FROM approvals_r WHERE scheduleid = $1', [audit.scheduleId]);
            await client.query('UPDATE audits_r SET approvedat = NULL, submittedat = NULL WHERE scheduleid = $1', [audit.scheduleId]);
        }

        await replaceCarsForSchedule(client, audit.scheduleId, Array.isArray(cars) ? cars : []);

        // Save only actual Nonconformity responses. Each response has its own
        // stable finding ID even when several findings share one question.
        for (const update of (Array.isArray(ncUpdates) ? ncUpdates : [])) {
            const findingId = asPositiveIntegerOrNull(update?.ncId ?? update?.findingId);
            if (!findingId) {
                throw new Error('Valid nonconformity finding ID required.');
            }

            const severity = update?.severity === null || update?.severity === undefined || update?.severity === ''
                ? null
                : Number(update.severity);
            const result = await client.query(
                `UPDATE audit_findings_r
                 SET details = $1, severity = $2, ain = $3, updatedat = CURRENT_TIMESTAMP
                 WHERE findingid = $4
                   AND findingtype = 1
                   AND questionid IN (
                       SELECT questionid FROM audit_questions_r WHERE scheduleid = $5
                   )`,
                [
                    String(update?.details ?? ''),
                    Number.isFinite(severity) ? severity : null,
                    String(update?.actionItemNumber ?? update?.AIN ?? ''),
                    findingId,
                    audit.scheduleId
                ]
            );

            if (result.rowCount !== 1) {
                throw new Error(`Nonconformity finding ${findingId} changed or no longer belongs to this audit.`);
            }
        }

        await client.query('COMMIT');
        console.log('Transaction committed successfully');
        res.json({
            success: true,
            emailWarning: audit.emailWarning || null
        });
    } catch (error) {
        await rollbackTransaction(client);
        console.error('Error saving nonconformities data:', error);
        console.error('Error details:', error.message);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

// Get all risk factors
app.get('/api/risk-factors', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM RiskFactors_r ORDER BY RiskFactorID');
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching risk factors:', error);
        res.status(500).json({ error: error.message });
    }
});

// Get all subcategories
app.get('/api/subcategories', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM Subcategories_r ORDER BY RiskFactorID, SubcategoryID');
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching subcategories:', error);
        res.status(500).json({ error: error.message });
    }
});

// Dev-only: view queued approval emails
app.get('/api/email-outbox', async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT emailid, toaddress, subject, body, createdat FROM email_outbox_r ORDER BY createdat DESC'
        );
        const data = result.rows.map(row => ({
            emailId: row.emailid,
            toAddress: row.toaddress,
            subject: row.subject,
            body: row.body,
            createdAt: row.createdat
        }));
        res.json(data);
    } catch (error) {
        console.error('Error fetching email outbox:', error);
        res.status(500).json({ error: error.message });
    }
});

const RISK_SCOPE_COLUMN_MAP = {
    1: null,
    2: 'sectorid',
    3: 'divisionid',
    4: 'siteid',
    5: 'buid',
    6: 'ouid',
    7: 'programid'
};

const buildRiskScope = (riskTypeId, targetId) => {
    const typeId = Number(riskTypeId);
    if (!Number.isInteger(typeId) || !Object.prototype.hasOwnProperty.call(RISK_SCOPE_COLUMN_MAP, typeId)) {
        throw new Error('Invalid riskTypeId.');
    }

    const column = RISK_SCOPE_COLUMN_MAP[typeId];
    if (!column) {
        return {
            typeId,
            column: null,
            targetId: null,
            whereClause: 'risktypeid = $1',
            params: [typeId]
        };
    }

    const parsedTargetId = Number(targetId);
    if (!Number.isInteger(parsedTargetId)) {
        throw new Error('targetId is required for the selected org group.');
    }

    return {
        typeId,
        column,
        targetId: parsedTargetId,
        whereClause: `risktypeid = $1 AND ${column} = $2`,
        params: [typeId, parsedTargetId]
    };
};

// Get risk ratings for a specific org grouping
app.get('/api/risk-ratings', async (req, res) => {
    try {
        const { riskTypeId, targetId, processArea, year } = req.query;
        const normalizedProcessArea = String(processArea || '').trim();
        const normalizedYear = year !== undefined && year !== null && year !== '' ? Number(year) : null;
        if (normalizedYear !== null && !Number.isInteger(normalizedYear)) {
            return res.status(400).json({ error: 'Invalid year.' });
        }

        if (riskTypeId === undefined || riskTypeId === null || riskTypeId === '') {
            if (!normalizedProcessArea) {
                const params = [];
                let whereClause = '';
                if (normalizedYear !== null) {
                    params.push(normalizedYear);
                    whereClause = `WHERE year = $1`;
                }
                const result = await pool.query(
                    `SELECT riskratingid, processarea, year, risktypeid, sectorid, divisionid, siteid, buid, ouid, programid, subcategoryid, rating, comments
                     FROM RiskRatings_r
                     ${whereClause}
                     ORDER BY year DESC, risktypeid, processarea, subcategoryid`,
                    params
                );
                return res.json(result.rows);
            }

            const params = [normalizedProcessArea];
            let whereClause = 'WHERE LOWER(TRIM(processarea)) = LOWER(TRIM($1))';
            if (normalizedYear !== null) {
                params.push(normalizedYear);
                whereClause += ` AND year = $2`;
            }
            const result = await pool.query(
                `SELECT riskratingid, processarea, year, risktypeid, sectorid, divisionid, siteid, buid, ouid, programid, subcategoryid, rating, comments
                 FROM RiskRatings_r
                 ${whereClause}
                 ORDER BY year DESC, risktypeid, processarea, subcategoryid`,
                params
            );
            return res.json(result.rows);
        }
        const scope = buildRiskScope(riskTypeId, targetId);
        const params = [...scope.params];
        let whereClause = scope.whereClause;
        if (normalizedProcessArea) {
            params.push(normalizedProcessArea);
            whereClause += ` AND LOWER(TRIM(processarea)) = LOWER(TRIM($${params.length}))`;
        }
        if (normalizedYear !== null) {
            params.push(normalizedYear);
            whereClause += ` AND year = $${params.length}`;
        }
        const result = await pool.query(
            `SELECT riskratingid, processarea, year, risktypeid, sectorid, divisionid, siteid, buid, ouid, programid, subcategoryid, rating, comments
             FROM RiskRatings_r
             WHERE ${whereClause}
             ORDER BY year DESC, subcategoryid`,
            params
        );
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching risk ratings:', error);
        res.status(500).json({ error: error.message });
    }
});

// Save risk ratings for an org grouping
app.post('/api/risk-ratings', async (req, res) => {
    const client = await pool.connect();
    try {
        const { riskTypeId, targetId, processArea, year, ratings } = req.body;
        const scope = buildRiskScope(riskTypeId, targetId);
        const normalizedProcessArea = String(processArea || '').trim();
        const normalizedYear = Number(year);
        if (!normalizedProcessArea) {
            return res.status(400).json({ success: false, error: 'processArea is required.' });
        }
        if (!Number.isInteger(normalizedYear)) {
            return res.status(400).json({ success: false, error: 'year is required.' });
        }

        await client.query('BEGIN');

        // Delete existing ratings for this org grouping
        const deleteParams = [...scope.params, normalizedProcessArea, normalizedYear];
        await client.query(
            `DELETE FROM RiskRatings_r WHERE ${scope.whereClause} AND LOWER(TRIM(processarea)) = LOWER(TRIM($${deleteParams.length - 1})) AND year = $${deleteParams.length}`,
            deleteParams
        );

        // Insert new ratings
        if (ratings && ratings.length > 0) {
            for (const rating of ratings) {
                await client.query(
                    `INSERT INTO RiskRatings_r (
                        processarea,
                        year,
                        risktypeid,
                        sectorid,
                        divisionid,
                        siteid,
                        buid,
                        ouid,
                        programid,
                        subcategoryid,
                        rating,
                        comments
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
                    [
                        normalizedProcessArea,
                        normalizedYear,
                        scope.typeId,
                        scope.column === 'sectorid' ? scope.targetId : null,
                        scope.column === 'divisionid' ? scope.targetId : null,
                        scope.column === 'siteid' ? scope.targetId : null,
                        scope.column === 'buid' ? scope.targetId : null,
                        scope.column === 'ouid' ? scope.targetId : null,
                        scope.column === 'programid' ? scope.targetId : null,
                        rating.subcategoryId,
                        rating.rating,
                        String(rating.comments ?? '')
                    ]
                );
            }
        }

        await client.query('COMMIT');
        res.json({ success: true });
    } catch (error) {
        await rollbackTransaction(client);
        console.error('Error saving risk ratings:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});

app.delete('/api/risk-ratings', async (req, res) => {
    const client = await pool.connect();
    try {
        const { riskTypeId, targetId, processArea, year } = req.body;
        const scope = buildRiskScope(riskTypeId, targetId);
        const normalizedProcessArea = String(processArea || '').trim();
        const normalizedYear = Number(year);
        if (!normalizedProcessArea) {
            return res.status(400).json({ success: false, error: 'processArea is required.' });
        }
        if (!Number.isInteger(normalizedYear)) {
            return res.status(400).json({ success: false, error: 'year is required.' });
        }

        const deleteParams = [...scope.params, normalizedProcessArea, normalizedYear];
        await client.query(
            `DELETE FROM RiskRatings_r
             WHERE ${scope.whereClause}
               AND LOWER(TRIM(processarea)) = LOWER(TRIM($${deleteParams.length - 1}))
               AND year = $${deleteParams.length}`,
            deleteParams
        );

        res.json({ success: true });
    } catch (error) {
        console.error('Error deleting risk ratings:', error);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        client.release();
    }
});


// Retain all original API routes, while serving the unmodified Vite UI in production.
if (process.env.NODE_ENV === 'production') {
    const distPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
    app.use(express.static(distPath, { index: 'index.html' }));
    app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/')) return next();
        res.sendFile(path.join(distPath, 'index.html'));
    });
}
