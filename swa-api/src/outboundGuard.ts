import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
// 出站目标地址校验与防 DNS 重绑定 HTTP(S) 传输层，不依赖运行时框架。

export type LookupEntry = { address: string; family: 4 | 6 };
export type LookupAllFn = (hostname: string) => Promise<readonly LookupEntry[]>;

export type GuardedFetchOptions = {
    lookupAll?: LookupAllFn;
    maxResponseBytes?: number;
    requestImpl?: {
        http: typeof http.request;
        https: typeof https.request;
    };
};

export class OutboundBlockedError extends Error {
    readonly kind: 'target_blocked' | 'redirect_blocked';

    constructor(kind: 'target_blocked' | 'redirect_blocked', message: string) {
        super(message);
        this.name = 'OutboundBlockedError';
        this.kind = kind;
    }
}

const BLOCKED_URL_ERROR = 'apiUrl must be a public http(s) endpoint (private/internal hosts blocked)';
const REDIRECT_BLOCKED_ERROR = 'Upstream redirects are not allowed';
const RESPONSE_TOO_LARGE_ERROR = 'Upstream response exceeded size limit';
const UPSTREAM_REQUEST_FAILED_ERROR = 'Upstream request failed';
const UPSTREAM_REQUEST_TIMEOUT_ERROR = 'Upstream request timed out';
const UPSTREAM_RESOLUTION_FAILED_ERROR = 'Upstream host resolution failed';
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const BLOCKED_HOST_SUFFIXES = [
    'localhost',
    'local',
    'internal',
    'arpa',
    'localdomain',
    'intranet',
    'corp',
    'lan',
] as const;

const BLOCKED_EXACT_HOSTS = new Set<string>(['metadata.goog']);

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
    if (net.isIP(ip) !== 4) {
        return null;
    }
    const parts = ip.split('.');
    if (parts.length !== 4) {
        return null;
    }
    const octets: number[] = [];
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) {
            return null;
        }
        const value = Number(part);
        if (value < 0 || value > 255) {
            return null;
        }
        octets.push(value);
    }
    return [octets[0], octets[1], octets[2], octets[3]];
}

function isPublicUnicastIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
    if (a === 0) return false; // 0.0.0.0/8
    if (a === 10) return false; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return false; // 127.0.0.0/8 (Loopback)
    if (a === 169 && b === 254) return false; // 169.254.0.0/16 (Link-Local / IMDS)
    if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
    if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (IETF Protocol)
    if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 (6to4 Relay)
    if (a === 192 && b === 168) return false; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 (Benchmarking)
    if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return false; // 224.0.0.0/4 Multicast, 240.0.0.0/4 Reserved, 255.255.255.255
    return true;
}

// 解析标准 IPv6 地址（含 :: 压缩与末尾点分十进制 IPv4）为 8 组 16 位无符号整数。
function parseIpv6Groups(ip: string): Uint16Array | null {
    if (net.isIP(ip) !== 6) {
        return null;
    }

    let normalized = ip;
    if (normalized.includes('.')) {
        const lastColon = normalized.lastIndexOf(':');
        if (lastColon === -1) {
            return null;
        }
        const ipv4Part = normalized.slice(lastColon + 1);
        const octets = parseIpv4Octets(ipv4Part);
        if (!octets) {
            return null;
        }
        const hi = ((octets[0] << 8) | octets[1]).toString(16);
        const lo = ((octets[2] << 8) | octets[3]).toString(16);
        normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const halves = normalized.split('::');
    if (halves.length > 2) {
        return null;
    }

    let rawGroups: string[];
    if (halves.length === 2) {
        const left = halves[0] ? halves[0].split(':') : [];
        const right = halves[1] ? halves[1].split(':') : [];
        const missing = 8 - (left.length + right.length);
        if (missing < 1) {
            return null;
        }
        rawGroups = [...left, ...Array<string>(missing).fill('0'), ...right];
    } else {
        rawGroups = normalized.split(':');
        if (rawGroups.length !== 8) {
            return null;
        }
    }

    const groups = new Uint16Array(8);
    for (let i = 0; i < 8; i += 1) {
        const part = rawGroups[i];
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) {
            return null;
        }
        groups[i] = Number.parseInt(part, 16);
    }
    return groups;
}

// 按 2000::/3 Global Unicast 白名单校验 IPv6，并排除 IANA 保留/文档段及非公网 6to4 目标。
function isPublicUnicastIpv6Groups(groups: Uint16Array): boolean {
    const g0 = groups[0];
    // 仅允许 2000::/3，其余段（::/128、::1、::/96、::ffff:0:0/96、64:ff9b::/96、100::/64、fc00::/7、fe80::/10、fec0::/10、ff00::/8）一并拒绝。
    if ((g0 & 0xe000) !== 0x2000) {
        return false;
    }

    if (g0 === 0x2001) {
        const g1 = groups[1];
        const g2 = groups[2];
        if (g1 === 0x0000) return false; // 2001::/32 (Teredo)
        if (
            g1 === 0x0001
            && g2 === 0
            && groups[3] === 0
            && groups[4] === 0
            && groups[5] === 0
            && groups[6] === 0
            && (groups[7] === 0x0001 || groups[7] === 0x0002)
        ) {
            return false; // 2001:1::1/128, 2001:1::2/128
        }
        if (g1 === 0x0002 && g2 === 0x0000) return false; // 2001:2::/48 (Benchmarking)
        if (g1 === 0x0003) return false; // 2001:3::/32 (AMT)
        if (g1 === 0x0004 && g2 === 0x0112) return false; // 2001:4:112::/48 (AS112-v6)
        if ((g1 & 0xfff0) === 0x0010) return false; // 2001:10::/28 (ORCHID)
        if ((g1 & 0xfff0) === 0x0020) return false; // 2001:20::/28 (ORCHIDv2)
        if (g1 === 0x0db8) return false; // 2001:db8::/32 (Documentation)
    }

    if (g0 === 0x2002) {
        // 2002::/16 (6to4)：提取内嵌 32 位 IPv4 并按 IPv4 公网单播规则校验。
        const a = (groups[1] >> 8) & 0xff;
        const b = groups[1] & 0xff;
        const c = (groups[2] >> 8) & 0xff;
        const d = groups[2] & 0xff;
        return isPublicUnicastIpv4Octets(a, b, c, d);
    }

    if (g0 === 0x3fff && (groups[1] & 0xf000) === 0x0000) {
        return false; // 3fff::/20 (RFC 9637 Documentation)
    }

    return true;
}

// 判定标准 IPv4/IPv6 字面量是否为可路由的公网单播地址。
export function isPublicUnicastIp(ip: string): boolean {
    if (typeof ip !== 'string' || ip.length === 0) {
        return false;
    }
    const family = net.isIP(ip);
    if (family === 4) {
        const octets = parseIpv4Octets(ip);
        return octets !== null && isPublicUnicastIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
    }
    if (family === 6) {
        const groups = parseIpv6Groups(ip);
        return groups !== null && isPublicUnicastIpv6Groups(groups);
    }
    return false;
}

function hasAuthorityAtSign(rawUrl: string): boolean {
    const schemeEnd = rawUrl.indexOf('://');
    if (schemeEnd === -1) {
        return false;
    }
    const authorityStart = schemeEnd + 3;
    let authorityEnd = rawUrl.length;
    for (let i = authorityStart; i < rawUrl.length; i += 1) {
        const ch = rawUrl[i];
        if (ch === '/' || ch === '\\' || ch === '?' || ch === '#') {
            authorityEnd = i;
            break;
        }
    }
    return rawUrl.slice(authorityStart, authorityEnd).includes('@');
}

function isBlockedHostname(normalizedHost: string): boolean {
    if (BLOCKED_EXACT_HOSTS.has(normalizedHost)) {
        return true;
    }
    for (const suffix of BLOCKED_HOST_SUFFIXES) {
        if (normalizedHost === suffix || normalizedHost.endsWith(`.${suffix}`)) {
            return true;
        }
    }
    return false;
}

// 预检 OpenAI 兼容端点 URL：空值返回 url=null，否则要求为无凭据的公网 http(s) 目标。
export function validateOpenAiEndpointUrl(
    rawUrl: string | undefined,
): { ok: true; url: URL | null } | { ok: false; error: string } {
    if (rawUrl === undefined) {
        return { ok: true, url: null };
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return { ok: true, url: null };
    }

    if (hasAuthorityAtSign(trimmed)) {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }

    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }
    if (url.username !== '' || url.password !== '') {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }
    if (url.port === '0') {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }

    const rawHostname = url.hostname.toLowerCase();
    if (!rawHostname) {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }

    if (rawHostname.startsWith('[') || rawHostname.endsWith(']')) {
        if (!rawHostname.startsWith('[') || !rawHostname.endsWith(']')) {
            return { ok: false, error: BLOCKED_URL_ERROR };
        }
        const ipv6Literal = rawHostname.slice(1, -1);
        if (net.isIP(ipv6Literal) !== 6 || !isPublicUnicastIp(ipv6Literal)) {
            return { ok: false, error: BLOCKED_URL_ERROR };
        }
        return { ok: true, url };
    }

    if (net.isIP(rawHostname) === 4) {
        if (!isPublicUnicastIp(rawHostname)) {
            return { ok: false, error: BLOCKED_URL_ERROR };
        }
        return { ok: true, url };
    }

    if (
        rawHostname.startsWith('.')
        || rawHostname.includes('..')
        || rawHostname.includes('%')
        || /[\s\u0000-\u001f\u007f]/.test(rawHostname)
    ) {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }

    const normalizedHost = rawHostname.endsWith('.') ? rawHostname.slice(0, -1) : rawHostname;
    if (!normalizedHost || !normalizedHost.includes('.') || net.isIP(normalizedHost) !== 0) {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }
    if (isBlockedHostname(normalizedHost)) {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }

    const tld = normalizedHost.slice(normalizedHost.lastIndexOf('.') + 1);
    if (/^\d+$/.test(tld) || /^0x[0-9a-f]+$/i.test(tld)) {
        return { ok: false, error: BLOCKED_URL_ERROR };
    }

    return { ok: true, url };
}

async function defaultLookupAll(hostname: string): Promise<readonly LookupEntry[]> {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    const out: LookupEntry[] = [];
    for (const record of records) {
        if (record.family === 4 || record.family === 6) {
            out.push({ address: record.address, family: record.family });
        }
    }
    return out;
}

// 创建绑定到单次预检 IP 列表的自定义 lookup，防止连接阶段二次 DNS 解析导致重绑定。
function createPinnedLookup(pinned: readonly LookupEntry[]): http.RequestOptions['lookup'] {
    return ((
        _hostname: string,
        optionsOrCallback: unknown,
        maybeCallback?: unknown,
    ) => {
        const hasOptions = typeof optionsOrCallback !== 'function';
        const options = hasOptions && optionsOrCallback && typeof optionsOrCallback === 'object'
            ? (optionsOrCallback as { all?: boolean; family?: number })
            : {};
        const callback = (hasOptions ? maybeCallback : optionsOrCallback) as (
            err: NodeJS.ErrnoException | null,
            address?: string | LookupEntry[],
            family?: number,
        ) => void;

        const requestedFamily = options.family === 4 || options.family === 6 ? options.family : 0;
        const candidates = requestedFamily
            ? pinned.filter((entry) => entry.family === requestedFamily)
            : pinned;

        process.nextTick(() => {
            if (candidates.length === 0) {
                const err: NodeJS.ErrnoException = new Error('No matching pinned address');
                err.code = 'ENOTFOUND';
                callback(err);
                return;
            }
            if (options.all) {
                callback(null, candidates.map((entry) => ({ address: entry.address, family: entry.family })));
                return;
            }
            callback(null, candidates[0].address, candidates[0].family);
        });
    }) as http.RequestOptions['lookup'];
}

function normalizeRequestHeaders(
    headersInit: HeadersInit | undefined,
    targetHost: string,
    bodyBuffer: Buffer | null,
): Record<string, string> {
    const out: Record<string, string> = {};
    const keyByLower = new Map<string, string>();

    const append = (rawName: string, rawValue: string) => {
        const lower = rawName.toLowerCase();
        if (lower === 'host') {
            return;
        }
        const existingKey = keyByLower.get(lower);
        if (existingKey !== undefined) {
            out[existingKey] = `${out[existingKey]}, ${rawValue}`;
        } else {
            keyByLower.set(lower, rawName);
            out[rawName] = rawValue;
        }
    };

    if (headersInit instanceof Headers) {
        headersInit.forEach((value, key) => {
            append(key, value);
        });
    } else if (Array.isArray(headersInit)) {
        for (const [key, value] of headersInit) {
            append(key, value);
        }
    } else if (headersInit && typeof headersInit === 'object') {
        for (const [key, value] of Object.entries(headersInit)) {
            if (value !== undefined) {
                append(key, String(value));
            }
        }
    }

    if (bodyBuffer !== null && !keyByLower.has('content-length') && !keyByLower.has('transfer-encoding')) {
        out['Content-Length'] = String(bodyBuffer.byteLength);
    }

    out.Host = targetHost;
    return out;
}

async function normalizeRequestBody(bodyInit: BodyInit | null | undefined): Promise<Buffer | null> {
    if (bodyInit === undefined || bodyInit === null) {
        return null;
    }
    if (typeof bodyInit === 'string') {
        return Buffer.from(bodyInit, 'utf8');
    }
    if (bodyInit instanceof Uint8Array) {
        return Buffer.from(bodyInit.buffer, bodyInit.byteOffset, bodyInit.byteLength);
    }
    if (bodyInit instanceof ArrayBuffer) {
        return Buffer.from(bodyInit);
    }
    if (ArrayBuffer.isView(bodyInit)) {
        return Buffer.from(bodyInit.buffer, bodyInit.byteOffset, bodyInit.byteLength);
    }
    if (bodyInit instanceof URLSearchParams) {
        return Buffer.from(bodyInit.toString(), 'utf8');
    }
    if (typeof Blob !== 'undefined' && bodyInit instanceof Blob) {
        return Buffer.from(await bodyInit.arrayBuffer());
    }
    throw new TypeError('Unsupported request body type');
}

function createAbortError(reason: unknown): Error {
    if (reason instanceof Error && reason.name === 'TimeoutError') {
        const err = new Error(UPSTREAM_REQUEST_TIMEOUT_ERROR);
        err.name = 'TimeoutError';
        return err;
    }
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    return err;
}

// 让不支持 AbortSignal 的异步操作与 signal 竞态，保证取消时及时拒绝且不遗留监听或未处理拒绝。
function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        void promise.catch(() => undefined);
        return Promise.reject(createAbortError(signal.reason));
    }

    return new Promise<T>((resolve, reject) => {
        let settled = false;

        const onAbort = () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            void promise.catch(() => undefined);
            reject(createAbortError(signal.reason));
        };

        signal.addEventListener('abort', onAbort, { once: true });

        promise.then(
            (value) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error: unknown) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}

function toSafeNetworkError(error: unknown, signal: AbortSignal | undefined): Error {
    if (signal?.aborted) {
        return createAbortError(signal.reason);
    }
    if (error instanceof OutboundBlockedError) {
        return error;
    }
    const code = error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '';
    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
        const err = new Error(UPSTREAM_REQUEST_TIMEOUT_ERROR);
        err.name = 'TimeoutError';
        return err;
    }
    return new Error(UPSTREAM_REQUEST_FAILED_ERROR);
}

type SupportedContentEncoding = 'gzip' | 'deflate' | 'br';
type DecoderStream = zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress;

const MAX_CONTENT_ENCODING_LAYERS = 3;

function isNullBodyStatus(status: number): boolean {
    return status === 204 || status === 205 || status === 304;
}

// 解析逗号分隔的 Content-Encoding 编码链（支持 gzip/x-gzip/deflate/br，忽略 identity，最多 3 层）。
function parseContentEncodings(
    rawHeader: string | string[] | undefined,
): { ok: true; encodings: SupportedContentEncoding[] } | { ok: false } {
    if (rawHeader === undefined) {
        return { ok: true, encodings: [] };
    }
    const values = Array.isArray(rawHeader) ? rawHeader : [rawHeader];
    const encodings: SupportedContentEncoding[] = [];
    for (const value of values) {
        for (const part of value.split(',')) {
            const token = part.trim().toLowerCase();
            if (!token || token === 'identity') {
                continue;
            }
            if (token === 'gzip' || token === 'x-gzip') {
                encodings.push('gzip');
            } else if (token === 'deflate') {
                encodings.push('deflate');
            } else if (token === 'br') {
                encodings.push('br');
            } else {
                return { ok: false };
            }
            if (encodings.length > MAX_CONTENT_ENCODING_LAYERS) {
                return { ok: false };
            }
        }
    }
    return { ok: true, encodings };
}

function createDecoderStream(encoding: SupportedContentEncoding): DecoderStream {
    switch (encoding) {
        case 'gzip':
            return zlib.createGunzip();
        case 'deflate':
            return zlib.createInflate();
        case 'br':
            return zlib.createBrotliDecompress();
    }
}

function toWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
    const headers = new Headers();
    for (const [key, value] of Object.entries(rawHeaders)) {
        if (value === undefined) {
            continue;
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                headers.append(key, item);
            }
        } else {
            headers.append(key, value);
        }
    }
    return headers;
}

// 构造受出站护栏保护的 fetch 实现：全记录 DNS 公网校验、连接 IP 锁定、拒绝 3xx 重定向与响应体限额。
export function createGuardedFetch(options?: GuardedFetchOptions): typeof fetch {
    const lookupAll: LookupAllFn = options?.lookupAll ?? defaultLookupAll;
    const maxResponseBytes = typeof options?.maxResponseBytes === 'number'
        && Number.isFinite(options.maxResponseBytes)
        && options.maxResponseBytes > 0
        ? Math.floor(options.maxResponseBytes)
        : DEFAULT_MAX_RESPONSE_BYTES;
    const requestImpl = {
        http: options?.requestImpl?.http ?? http.request,
        https: options?.requestImpl?.https ?? https.request,
    };

    const guardedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const isRequestInput = typeof Request !== 'undefined' && input instanceof Request;
        const rawUrl = typeof input === 'string'
            ? input
            : input instanceof URL
                ? input.toString()
                : input.url;

        const validation = validateOpenAiEndpointUrl(rawUrl);
        if (!validation.ok || !validation.url) {
            throw new OutboundBlockedError(
                'target_blocked',
                validation.ok ? BLOCKED_URL_ERROR : validation.error,
            );
        }
        const url = validation.url;

        const signal: AbortSignal | undefined = init?.signal ?? (isRequestInput ? input.signal : undefined);
        if (signal?.aborted) {
            throw createAbortError(signal.reason);
        }

        const method = (init?.method ?? (isRequestInput ? input.method : 'GET')).toUpperCase();
        const headersInit: HeadersInit | undefined = init?.headers ?? (isRequestInput ? input.headers : undefined);

        const rawHostname = url.hostname.toLowerCase();
        const isIpv6Literal = rawHostname.startsWith('[') && rawHostname.endsWith(']');
        const literalCandidate = isIpv6Literal ? rawHostname.slice(1, -1) : rawHostname;
        const literalFamily = net.isIP(literalCandidate);
        const isIpLiteral = literalFamily === 4 || literalFamily === 6;
        const connectHost = isIpLiteral
            ? literalCandidate
            : (rawHostname.endsWith('.') ? rawHostname.slice(0, -1) : rawHostname);

        let pinnedRecords: LookupEntry[];
        if (isIpLiteral) {
            if (!isPublicUnicastIp(literalCandidate)) {
                throw new OutboundBlockedError('target_blocked', BLOCKED_URL_ERROR);
            }
            pinnedRecords = [{ address: literalCandidate, family: literalFamily }];
        } else {
            let resolved: readonly LookupEntry[];
            try {
                resolved = await raceWithSignal(lookupAll(connectHost), signal);
            } catch (error) {
                if (error instanceof OutboundBlockedError) {
                    throw error;
                }
                if (signal?.aborted) {
                    throw createAbortError(signal.reason);
                }
                throw new Error(UPSTREAM_RESOLUTION_FAILED_ERROR);
            }

            if (signal?.aborted) {
                throw createAbortError(signal.reason);
            }

            if (!Array.isArray(resolved) || resolved.length === 0) {
                throw new OutboundBlockedError('target_blocked', BLOCKED_URL_ERROR);
            }

            const validated: LookupEntry[] = [];
            for (const entry of resolved) {
                if (
                    !entry
                    || typeof entry.address !== 'string'
                    || (entry.family !== 4 && entry.family !== 6)
                    || net.isIP(entry.address) !== entry.family
                    || !isPublicUnicastIp(entry.address)
                ) {
                    throw new OutboundBlockedError('target_blocked', BLOCKED_URL_ERROR);
                }
                validated.push({ address: entry.address, family: entry.family });
            }
            pinnedRecords = validated;
        }

        let bodyBuffer: Buffer | null = null;
        if (init?.body !== undefined) {
            bodyBuffer = await raceWithSignal(normalizeRequestBody(init.body), signal);
        } else if (isRequestInput && input.body !== null && method !== 'GET' && method !== 'HEAD') {
            bodyBuffer = Buffer.from(await raceWithSignal(input.arrayBuffer(), signal));
        }

        if (signal?.aborted) {
            throw createAbortError(signal.reason);
        }

        const isHttps = url.protocol === 'https:';
        const requestHeaders = normalizeRequestHeaders(headersInit, url.host, bodyBuffer);
        const requestOptions: https.RequestOptions = {
            protocol: url.protocol,
            hostname: connectHost,
            port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
            path: `${url.pathname}${url.search}`,
            method,
            headers: requestHeaders,
            agent: false,
            lookup: createPinnedLookup(pinnedRecords),
            ...(isHttps && !isIpLiteral ? { servername: connectHost } : {}),
        };

        const sendRequest = isHttps ? requestImpl.https : requestImpl.http;

        return new Promise<Response>((resolve, reject) => {
            let settled = false;
            let activeReq: http.ClientRequest | null = null;
            let activeRes: http.IncomingMessage | null = null;
            let activeDecoders: DecoderStream[] = [];

            const destroyAllStreams = () => {
                const decoders = activeDecoders;
                activeDecoders = [];
                for (const decoder of decoders) {
                    if (!decoder.destroyed) {
                        decoder.destroy();
                    }
                }
                activeRes?.destroy();
                activeReq?.destroy();
            };

            const cleanup = () => {
                if (signal) {
                    signal.removeEventListener('abort', onAbort);
                }
            };

            const settleResolve = (response: Response) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(response);
            };

            const settleReject = (error: Error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            };

            const failAndDestroy = (error: Error) => {
                settleReject(error);
                destroyAllStreams();
            };

            const onAbort = () => {
                failAndDestroy(createAbortError(signal?.reason));
            };

            let req: http.ClientRequest;
            try {
                req = sendRequest(requestOptions, (res) => {
                    activeRes = res;
                    res.on('error', (error) => {
                        failAndDestroy(toSafeNetworkError(error, signal));
                    });

                    const status = res.statusCode ?? 0;
                    if (status >= 300 && status < 400 && (status !== 304 || res.headers.location !== undefined)) {
                        failAndDestroy(new OutboundBlockedError('redirect_blocked', REDIRECT_BLOCKED_ERROR));
                        return;
                    }
                    if (status < 200 || status > 599) {
                        failAndDestroy(new Error('Upstream returned an invalid HTTP response'));
                        return;
                    }

                    const hasBody = !isNullBodyStatus(status) && method !== 'HEAD';
                    let encodings: SupportedContentEncoding[] = [];

                    // RFC 9110 允许 304 与 HEAD 响应在无正文时携带表示原 200 大小的 Content-Length；仅对有正文响应做头部预拒与编码校验，流式上限仍兜底。
                    if (hasBody) {
                        const contentLengthHeader = res.headers['content-length'];
                        if (typeof contentLengthHeader === 'string') {
                            const declaredLength = Number(contentLengthHeader);
                            if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
                                failAndDestroy(new Error(RESPONSE_TOO_LARGE_ERROR));
                                return;
                            }
                        }

                        const parsedEncodings = parseContentEncodings(res.headers['content-encoding']);
                        if (!parsedEncodings.ok) {
                            failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                            return;
                        }
                        encodings = parsedEncodings.encodings;
                    }

                    const chunks: Buffer[] = [];
                    let rawBytes = 0;
                    let decodedBytes = 0;
                    let resEnded = false;
                    let entryEnded = false;
                    let decoderEnded = false;

                    const resumeResponseIfPaused = () => {
                        if (!settled && !resEnded && !res.destroyed && typeof res.resume === 'function') {
                            res.resume();
                        }
                    };

                    const finishResponse = (bodyChunks: Buffer[], totalLength: number, decompressed: boolean) => {
                        try {
                            const headers = toWebHeaders(res.headers);
                            if (decompressed) {
                                headers.delete('content-encoding');
                                headers.delete('content-length');
                            }
                            const statusText = res.statusMessage ?? '';
                            if (isNullBodyStatus(status)) {
                                settleResolve(new Response(null, { status, statusText, headers }));
                            } else {
                                const merged = Buffer.concat(bodyChunks, totalLength);
                                const copy = new Uint8Array(merged.byteLength);
                                copy.set(merged);
                                settleResolve(new Response(copy, { status, statusText, headers }));
                            }
                            const decoders = activeDecoders;
                            activeDecoders = [];
                            for (const decoder of decoders) {
                                if (!decoder.destroyed) {
                                    decoder.destroy();
                                }
                            }
                        } catch {
                            failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                        }
                    };

                    // 懒创建逆序解压流链，每层输出均受 maxResponseBytes 限制以防嵌套或高压缩比炸弹。
                    const ensureDecoderPipeline = (): DecoderStream => {
                        if (activeDecoders.length > 0) {
                            return activeDecoders[0];
                        }
                        const decoders: DecoderStream[] = [];
                        for (let i = encodings.length - 1; i >= 0; i -= 1) {
                            decoders.push(createDecoderStream(encodings[i]));
                        }
                        activeDecoders = decoders;

                        for (let i = 0; i < decoders.length; i += 1) {
                            const decoder = decoders[i];
                            decoder.on('error', () => {
                                chunks.length = 0;
                                failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                            });
                            if (i < decoders.length - 1) {
                                let stageBytes = 0;
                                decoder.on('data', (stageChunk: Buffer | string) => {
                                    if (settled) return;
                                    const stageBuf = Buffer.isBuffer(stageChunk) ? stageChunk : Buffer.from(stageChunk);
                                    stageBytes += stageBuf.byteLength;
                                    if (stageBytes > maxResponseBytes) {
                                        chunks.length = 0;
                                        failAndDestroy(new Error(RESPONSE_TOO_LARGE_ERROR));
                                    }
                                });
                                decoder.pipe(decoders[i + 1]);
                            }
                        }

                        decoders[0].on('end', () => {
                            entryEnded = true;
                            resumeResponseIfPaused();
                        });

                        const tailDecoder = decoders[decoders.length - 1];
                        tailDecoder.on('data', (outChunk: Buffer | string) => {
                            if (settled) return;
                            const outBuf = Buffer.isBuffer(outChunk) ? outChunk : Buffer.from(outChunk);
                            decodedBytes += outBuf.byteLength;
                            if (decodedBytes > maxResponseBytes) {
                                chunks.length = 0;
                                failAndDestroy(new Error(RESPONSE_TOO_LARGE_ERROR));
                                return;
                            }
                            chunks.push(outBuf);
                        });
                        tailDecoder.on('end', () => {
                            if (settled) return;
                            decoderEnded = true;
                            if (resEnded) {
                                finishResponse(chunks, decodedBytes, true);
                                return;
                            }
                            resumeResponseIfPaused();
                        });
                        tailDecoder.on('close', () => {
                            if (!settled && !decoderEnded) {
                                chunks.length = 0;
                                failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                            }
                        });

                        return decoders[0];
                    };

                    res.on('data', (chunk: Buffer | string) => {
                        if (settled) return;
                        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        rawBytes += buf.byteLength;
                        if (rawBytes > maxResponseBytes) {
                            chunks.length = 0;
                            failAndDestroy(new Error(RESPONSE_TOO_LARGE_ERROR));
                            return;
                        }
                        if (buf.byteLength === 0) {
                            return;
                        }
                        if (encodings.length === 0) {
                            chunks.push(buf);
                            return;
                        }
                        if (decoderEnded || entryEnded) {
                            return;
                        }
                        try {
                            const entryDecoder = ensureDecoderPipeline();
                            if (settled || decoderEnded || entryEnded || entryDecoder.destroyed || entryDecoder.writableEnded) {
                                return;
                            }
                            const canContinue = entryDecoder.write(buf);
                            if (!canContinue && !settled && !decoderEnded && !entryEnded && typeof res.pause === 'function') {
                                res.pause();
                                entryDecoder.once('drain', () => {
                                    resumeResponseIfPaused();
                                });
                            }
                        } catch {
                            chunks.length = 0;
                            failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                        }
                    });

                    res.on('end', () => {
                        if (settled) return;
                        resEnded = true;
                        if (encodings.length === 0) {
                            finishResponse(chunks, rawBytes, false);
                            return;
                        }
                        if (activeDecoders.length === 0) {
                            finishResponse([], 0, true);
                            return;
                        }
                        if (decoderEnded) {
                            finishResponse(chunks, decodedBytes, true);
                            return;
                        }
                        try {
                            const entryDecoder = activeDecoders[0];
                            if (!entryDecoder.destroyed && !entryDecoder.writableEnded) {
                                entryDecoder.end();
                            }
                        } catch {
                            chunks.length = 0;
                            failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                        }
                    });

                    res.on('aborted', () => {
                        chunks.length = 0;
                        failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                    });

                    res.on('close', () => {
                        if (!settled && (!resEnded || !res.complete)) {
                            chunks.length = 0;
                            failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                        }
                    });
                });
            } catch (error) {
                failAndDestroy(toSafeNetworkError(error, signal));
                return;
            }

            activeReq = req;

            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            }

            req.on('error', (error) => {
                failAndDestroy(toSafeNetworkError(error, signal));
            });

            req.on('upgrade', (res, socket) => {
                settleReject(new Error('Upstream returned an invalid HTTP response'));
                res.destroy();
                socket.destroy();
                destroyAllStreams();
            });

            req.on('close', () => {
                if (!settled && activeRes === null) {
                    failAndDestroy(new Error(UPSTREAM_REQUEST_FAILED_ERROR));
                }
            });

            req.on('timeout', () => {
                const err = new Error(UPSTREAM_REQUEST_TIMEOUT_ERROR);
                err.name = 'TimeoutError';
                failAndDestroy(err);
            });

            try {
                if (bodyBuffer !== null && bodyBuffer.byteLength > 0) {
                    req.end(bodyBuffer);
                } else {
                    req.end();
                }
            } catch (error) {
                failAndDestroy(toSafeNetworkError(error, signal));
            }
        });
    };

    return guardedFetch as typeof fetch;
}
