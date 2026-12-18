import { EventEmitter } from 'node:events';
import http from 'node:http';
import type https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetLearnedAttempts } from '../../../shared/ai/attemptRunner.mjs';
import {
    getOpenAICompatibleCapabilityCacheSize,
    resetOpenAICompatibleCapabilities,
} from '../../../shared/openAICompatibleRequest.mjs';
import {
    OutboundBlockedError,
    createGuardedFetch,
    isPublicUnicastIp,
    validateOpenAiEndpointUrl,
    type LookupAllFn,
    type LookupEntry,
} from '../../../swa-api/src/outboundGuard';
import {
    MAX_BODY_BYTES,
    relayGeminiTheme,
    relayOpenAiTheme,
} from '../../../swa-api/src/relay';
// 单元测试：验证 swa-api 出站地址校验、URL 预检、防重绑定 HTTP(S) 传输层与中继端到端脱敏。

const EXPECTED_BLOCKED_URL_ERROR = 'apiUrl must be a public http(s) endpoint (private/internal hosts blocked)';

class FakeIncomingMessage extends EventEmitter {
    statusCode: number;
    statusMessage: string;
    headers: http.IncomingHttpHeaders;
    complete = false;
    destroyed = false;

    constructor(statusCode: number, headers: http.IncomingHttpHeaders = {}, statusMessage = '') {
        super();
        this.statusCode = statusCode;
        this.headers = headers;
        this.statusMessage = statusMessage;
    }

    destroy(): this {
        this.destroyed = true;
        return this;
    }
}

class FakeClientRequest extends EventEmitter {
    destroyed = false;
    writtenChunks: Buffer[] = [];
    ended = false;

    write(chunk: string | Buffer | Uint8Array): boolean {
        this.writtenChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
    }

    end(chunk?: string | Buffer | Uint8Array): this {
        if (chunk !== undefined) {
            this.write(chunk);
        }
        this.ended = true;
        return this;
    }

    destroy(): this {
        this.destroyed = true;
        return this;
    }
}

describe('isPublicUnicastIp', () => {
    it.each([
        '8.8.8.8',
        '1.1.1.1',
        '172.15.255.255',
        '172.32.0.1',
        '100.63.255.255',
        '100.128.0.1',
        '2606:4700:4700::1111',
        '2400:3200::1',
        '2002:0808:0808::1',
    ])('放行公网单播地址 %s', (ip) => {
        expect(isPublicUnicastIp(ip)).toBe(true);
    });

    it.each([
        '0.0.0.0',
        '10.0.0.1',
        '100.64.0.1',
        '100.127.255.254',
        '127.0.0.1',
        '127.255.255.254',
        '169.254.169.254',
        '172.16.0.1',
        '172.31.255.255',
        '192.0.0.1',
        '192.0.2.1',
        '192.88.99.1',
        '192.168.1.1',
        '198.18.0.1',
        '198.51.100.1',
        '203.0.113.1',
        '224.0.0.1',
        '240.0.0.1',
        '255.255.255.255',
    ])('拒绝非公网 IPv4 地址 %s', (ip) => {
        expect(isPublicUnicastIp(ip)).toBe(false);
    });

    it.each([
        '::',
        '::1',
        '::ffff:127.0.0.1',
        '::ffff:10.0.0.1',
        '::ffff:169.254.169.254',
        '::ffff:8.8.8.8',
        '::127.0.0.1',
        '64:ff9b::127.0.0.1',
        '64:ff9b:1::1',
        '100::1',
        '2001::1',
        '2001:1::1',
        '2001:1::2',
        '2001:1::3',
        '2001:1ff::1',
        '2001:2::1',
        '2001:3::1',
        '2001:4:112::1',
        '2001:10::1',
        '2001:20::1',
        '2001:db8::1',
        '2002:7f00:0001::1',
        '2002:a9fe:a9fe::1',
        '3fff::1',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'fe80::1%eth0',
        'fec0::1',
        'ff02::1',
    ])('拒绝非公网或映射/过渡 IPv6 地址 %s', (ip) => {
        expect(isPublicUnicastIp(ip)).toBe(false);
    });

    it.each([
        '',
        'not-an-ip',
        '0x7f000001',
        '2130706433',
        '0177.0.0.1',
        ' 8.8.8.8 ',
        '[2606:4700:4700::1111]',
        '256.0.0.1',
    ])('拒绝非规范 IP 字符串 %j', (raw) => {
        expect(isPublicUnicastIp(raw)).toBe(false);
    });
});

describe('validateOpenAiEndpointUrl', () => {
    it.each([
        undefined,
        '',
        '   ',
        '\t\n',
    ])('空值或纯空白返回 url 为 null (%j)', (raw) => {
        expect(validateOpenAiEndpointUrl(raw)).toEqual({ ok: true, url: null });
    });

    it.each([
        'https://api.openai.com/v1/chat/completions',
        'http://api.example.com:8080/v1',
        'https://8.8.8.8/v1',
        'https://[2606:4700:4700::1111]/v1',
    ])('放行合法公网端点 %s', (raw) => {
        const result = validateOpenAiEndpointUrl(raw);
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.url).toBeInstanceOf(URL);
            expect(result.url?.href).toBe(new URL(raw).href);
        }
    });

    it.each([
        'ftp://example.com/v1',
        'file:///etc/passwd',
        'https://user:pass@example.com/v1',
        'https://user@example.com/v1',
        'https://:pass@example.com/v1',
        'http://localhost/',
        'http://localhost./',
        'http://sub.localhost/v1',
        'http://sub.localhost./v1',
        'http://host.local/v1',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://router.home.arpa/',
        'http://intranet/v1',
        'http://0x7f000001/',
        'http://2130706433/',
        'http://0177.0.0.1/',
        'http://0177.0.0.1./',
        'http://127.0.0.1/',
        'http://100.64.0.1/',
        'http://169.254.169.254/latest/meta-data/',
        'http://255.255.255.255/',
        'http://[::]/',
        'http://[::1]/',
        'http://[::ffff:127.0.0.1]/',
        'http://[::ffff:169.254.169.254]/',
        'http://[::ffff:8.8.8.8]/',
        'http://[64:ff9b::127.0.0.1]/',
        'http://[2002:7f00:1::]/',
        'http://[2001::1]/',
        'http://[2001:db8::1]/',
        'http://[fc00::1]/',
        'http://[fd12::1]/',
        'http://[fe80::1]/',
        'http://[fe80::1%25eth0]/',
        'https://example.com:0/v1',
        'not-a-valid-url',
    ])('拒绝非法或非公网目标 %s 并返回统一消息', (raw) => {
        expect(validateOpenAiEndpointUrl(raw)).toEqual({
            ok: false,
            error: EXPECTED_BLOCKED_URL_ERROR,
        });
    });
});

describe('createGuardedFetch', () => {
    it.each<[string, LookupEntry[]]>([
        ['空 DNS 记录', []],
        ['私网 IPv4 记录', [{ address: '127.0.0.1', family: 4 }]],
        ['非公网 IPv6 记录', [{ address: 'fc00::1', family: 6 }]],
        ['公网与私网混合记录', [
            { address: '93.184.216.34', family: 4 },
            { address: '169.254.169.254', family: 4 },
        ]],
    ])('在发包前拦截 %s', async (_label, records) => {
        const lookupAll = vi.fn<LookupAllFn>(async () => records);
        const httpRequest = vi.fn();
        const httpsRequest = vi.fn();
        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: httpRequest as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        await expect(guardedFetch('https://api.example.com/v1')).rejects.toMatchObject({
            name: 'OutboundBlockedError',
            kind: 'target_blocked',
            message: EXPECTED_BLOCKED_URL_ERROR,
        });
        expect(lookupAll).toHaveBeenCalledTimes(1);
        expect(httpRequest).not.toHaveBeenCalled();
        expect(httpsRequest).not.toHaveBeenCalled();
    });

    it('锁定首次 DNS 结果防止重绑定、过滤伪造 Host 并设置 HTTPS SNI', async () => {
        let lookupCalls = 0;
        const lookupAll = vi.fn<LookupAllFn>(async () => {
            lookupCalls += 1;
            if (lookupCalls === 1) {
                return [
                    { address: '93.184.216.34', family: 4 },
                    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
                ];
            }
            return [{ address: '127.0.0.1', family: 4 }];
        });

        let capturedOptions: https.RequestOptions | undefined;
        let capturedRequest: FakeClientRequest | undefined;
        const httpsRequest = vi.fn((options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            capturedOptions = options;
            const req = new FakeClientRequest();
            capturedRequest = req;
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(200, { 'content-type': 'application/json' }, 'OK');
                onResponse(res as unknown as http.IncomingMessage);
                res.emit('data', Buffer.from('{"ok":true}'));
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const response = await guardedFetch(new URL('https://api.example.com:8443/v1/chat?x=1'), {
            method: 'POST',
            headers: {
                host: '169.254.169.254',
                Host: 'evil.internal',
                'X-Trace': 'ok',
            },
            body: '{"hello":"world"}',
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
        expect(lookupAll).toHaveBeenCalledTimes(1);
        expect(lookupAll).toHaveBeenCalledWith('api.example.com');
        expect(capturedOptions).toBeDefined();
        expect(capturedOptions?.servername).toBe('api.example.com');

        const headers = capturedOptions?.headers as Record<string, string>;
        const hostKeys = Object.keys(headers).filter((key) => key.toLowerCase() === 'host');
        expect(hostKeys).toEqual(['Host']);
        expect(headers.Host).toBe('api.example.com:8443');
        expect(headers['X-Trace']).toBe('ok');
        expect(Buffer.concat(capturedRequest?.writtenChunks ?? []).toString('utf8')).toBe('{"hello":"world"}');

        const customLookup = capturedOptions?.lookup as unknown as (
            hostname: string,
            optionsOrCb: unknown,
            cb?: unknown,
        ) => void;
        expect(typeof customLookup).toBe('function');

        const allResult = await new Promise<LookupEntry[]>((resolve, reject) => {
            customLookup('api.example.com', { all: true }, (err: Error | null, addresses: LookupEntry[]) => {
                if (err) reject(err);
                else resolve(addresses);
            });
        });
        expect(allResult).toEqual([
            { address: '93.184.216.34', family: 4 },
            { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        ]);

        const singleWithOptions = await new Promise<{ address: string; family: number }>((resolve, reject) => {
            customLookup('api.example.com', { all: false }, (err: Error | null, address: string, family: number) => {
                if (err) reject(err);
                else resolve({ address, family });
            });
        });
        expect(singleWithOptions).toEqual({ address: '93.184.216.34', family: 4 });

        const singleWithoutOptions = await new Promise<{ address: string; family: number }>((resolve, reject) => {
            customLookup('api.example.com', (err: Error | null, address: string, family: number) => {
                if (err) reject(err);
                else resolve({ address, family });
            });
        });
        expect(singleWithoutOptions).toEqual({ address: '93.184.216.34', family: 4 });

        expect(lookupAll).toHaveBeenCalledTimes(1);
    });

    it('兼容 Request 输入、多种 Headers 形态、Uint8Array/ArrayBuffer 请求体，且对公网 IP 字面量不设 SNI', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const calls: Array<{ options: https.RequestOptions; body: Buffer }> = [];

        const httpsRequest = vi.fn((options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                calls.push({ options, body: Buffer.concat(req.writtenChunks) });
                const res = new FakeIncomingMessage(200, { 'content-type': 'text/plain' });
                onResponse(res as unknown as http.IncomingMessage);
                res.emit('data', Buffer.from('ok'));
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const reqInput = new Request('https://1.1.1.1/v1', {
            method: 'POST',
            headers: new Headers([['HOST', 'spoof.local'], ['X-From-Req', '1']]),
            body: 'from-request',
        });
        await guardedFetch(reqInput);

        await guardedFetch('https://[2606:4700:4700::1111]/v1', {
            method: 'POST',
            headers: [['host', 'spoof.local'], ['X-Tuple', '2']],
            body: new Uint8Array([65, 66, 67]),
        });

        const arrayBuf = new Uint8Array([88, 89]).buffer;
        await guardedFetch('https://api.example.com/v1', {
            method: 'POST',
            headers: new Headers([['Host', 'spoof.local'], ['X-Headers', '3']]),
            body: arrayBuf,
        });

        expect(lookupAll).toHaveBeenCalledTimes(1);
        expect(calls).toHaveLength(3);

        expect(calls[0].options.servername).toBeUndefined();
        expect((calls[0].options.headers as Record<string, string>).Host).toBe('1.1.1.1');
        expect(calls[0].body.toString('utf8')).toBe('from-request');

        expect(calls[1].options.servername).toBeUndefined();
        expect(calls[1].options.hostname).toBe('2606:4700:4700::1111');
        expect((calls[1].options.headers as Record<string, string>).Host).toBe('[2606:4700:4700::1111]');
        expect(calls[1].body.toString('utf8')).toBe('ABC');

        expect(calls[2].options.servername).toBe('api.example.com');
        expect((calls[2].options.headers as Record<string, string>).Host).toBe('api.example.com');
        expect(calls[2].body.toString('utf8')).toBe('XY');
    });

    it.each([301, 302, 303, 307, 308])('拦截 %i 重定向、立即销毁响应流且不发起二次请求', async (statusCode) => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        let observedRes: FakeIncomingMessage | undefined;
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(statusCode, {
                    location: 'http://169.254.169.254/latest/meta-data/',
                });
                observedRes = res;
                onResponse(res as unknown as http.IncomingMessage);
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const error = await guardedFetch('https://api.example.com/v1').catch((err: unknown) => err);
        expect(error).toBeInstanceOf(OutboundBlockedError);
        expect(error).toMatchObject({
            kind: 'redirect_blocked',
            message: 'Upstream redirects are not allowed',
        });
        expect(observedRes?.destroyed).toBe(true);
        expect(httpsRequest).toHaveBeenCalledTimes(1);
    });

    it.each([204, 205, 304])('对无 Location 头的 null-body 状态码 %i 正常返回空 body Response', async (statusCode) => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(statusCode, {});
                onResponse(res as unknown as http.IncomingMessage);
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const response = await guardedFetch('https://api.example.com/v1');
        expect(response.status).toBe(statusCode);
        expect(response.body).toBeNull();
    });

    it('带 Location 头的 304 响应按重定向拦截并销毁流', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        let observedRes: FakeIncomingMessage | undefined;
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(304, {
                    location: 'http://169.254.169.254/latest/meta-data/',
                });
                observedRes = res;
                onResponse(res as unknown as http.IncomingMessage);
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const error = await guardedFetch('https://api.example.com/v1').catch((err: unknown) => err);
        expect(error).toBeInstanceOf(OutboundBlockedError);
        expect(error).toMatchObject({
            kind: 'redirect_blocked',
            message: 'Upstream redirects are not allowed',
        });
        expect(observedRes?.destroyed).toBe(true);
        expect(httpsRequest).toHaveBeenCalledTimes(1);
    });

    it('无 Location 且携带超限 Content-Length 的 304 响应（无正文）不被误拒', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(304, {
                    'content-length': '1024',
                    etag: '"cached"',
                });
                onResponse(res as unknown as http.IncomingMessage);
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            maxResponseBytes: 256,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const response = await guardedFetch('https://api.example.com/v1');
        expect(response.status).toBe(304);
        expect(response.body).toBeNull();
        expect(response.headers.get('content-length')).toBe('1024');
    });

    it('HEAD 响应携带超限 Content-Length（无正文）不被误拒', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(200, { 'content-length': '1024' });
                onResponse(res as unknown as http.IncomingMessage);
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            maxResponseBytes: 256,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const response = await guardedFetch('https://api.example.com/v1', { method: 'HEAD' });
        expect(response.status).toBe(200);
        expect(response.headers.get('content-length')).toBe('1024');
        expect(await response.text()).toBe('');
    });

    it('超过 maxResponseBytes 时立即销毁响应流并报错', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        let observedRes: FakeIncomingMessage | undefined;
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(200, {});
                observedRes = res;
                onResponse(res as unknown as http.IncomingMessage);
                res.emit('data', Buffer.alloc(64, 0x61));
                res.emit('data', Buffer.alloc(64, 0x62));
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            maxResponseBytes: 100,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        await expect(guardedFetch('https://api.example.com/v1')).rejects.toThrow('Upstream response exceeded size limit');
        expect(observedRes?.destroyed).toBe(true);
    });

    it('AbortSignal 已中止时立即拒绝且不发包；传输中中止时销毁请求并清理监听', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        let activeReq: FakeClientRequest | undefined;
        const httpsRequest = vi.fn(() => {
            const req = new FakeClientRequest();
            activeReq = req;
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const alreadyAborted = new AbortController();
        alreadyAborted.abort();
        await expect(guardedFetch('https://api.example.com/v1', { signal: alreadyAborted.signal })).rejects.toMatchObject({
            name: 'AbortError',
        });
        expect(lookupAll).not.toHaveBeenCalled();
        expect(httpsRequest).not.toHaveBeenCalled();

        const liveController = new AbortController();
        const removeListenerSpy = vi.spyOn(liveController.signal, 'removeEventListener');
        const pending = guardedFetch('https://api.example.com/v1', { signal: liveController.signal });
        await new Promise((resolve) => setTimeout(resolve, 10));
        liveController.abort();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(activeReq?.destroyed).toBe(true);
        expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it('底层网络错误不泄露内网 IP 或端口细节', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const httpsRequest = vi.fn(() => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const err = Object.assign(new Error('connect ECONNREFUSED 10.0.0.8:8443'), { code: 'ECONNREFUSED' });
                req.emit('error', err);
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const error = await guardedFetch('https://api.example.com/v1').catch((err: unknown) => err) as Error;
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toBe('Upstream request failed');
        expect(error.message).not.toContain('10.0.0.8');
        expect(error.message).not.toContain('8443');
    });

    it('DNS 解析挂起期间触发 AbortSignal 及时以 AbortError 拒绝且不发起底层请求', async () => {
        let rejectLookup: ((reason?: unknown) => void) | undefined;
        const lookupAll = vi.fn<LookupAllFn>(() => new Promise((_resolve, reject) => {
            rejectLookup = reject;
        }));
        const httpRequest = vi.fn();
        const httpsRequest = vi.fn();
        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: httpRequest as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const controller = new AbortController();
        const removeListenerSpy = vi.spyOn(controller.signal, 'removeEventListener');
        const pending = guardedFetch('https://api.example.com/v1', { signal: controller.signal });
        controller.abort();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(lookupAll).toHaveBeenCalledTimes(1);
        expect(httpRequest).not.toHaveBeenCalled();
        expect(httpsRequest).not.toHaveBeenCalled();
        expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));

        // 取消后原 DNS Promise 即使晚些拒绝也不得产生未处理拒绝。
        rejectLookup?.(new Error('late dns error'));
        await new Promise((resolve) => setTimeout(resolve, 10));
    }, 1500);

    it('请求体异步读取挂起期间触发 AbortSignal 及时以 AbortError 拒绝且不发起底层请求', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const httpRequest = vi.fn();
        const httpsRequest = vi.fn();
        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: httpRequest as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        let rejectBodyRead: ((reason?: unknown) => void) | undefined;
        const hangingRequest = new Request('https://api.example.com/v1', {
            method: 'POST',
            body: 'seed',
        });
        vi.spyOn(hangingRequest, 'arrayBuffer').mockImplementation(() => new Promise((_resolve, reject) => {
            rejectBodyRead = reject;
        }));

        const reqController = new AbortController();
        const reqRemoveSpy = vi.spyOn(reqController.signal, 'removeEventListener');
        const pendingReq = guardedFetch(hangingRequest, { signal: reqController.signal });
        await new Promise((resolve) => setTimeout(resolve, 10));
        reqController.abort();

        await expect(pendingReq).rejects.toMatchObject({ name: 'AbortError' });
        expect(httpRequest).not.toHaveBeenCalled();
        expect(httpsRequest).not.toHaveBeenCalled();
        expect(reqRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));

        rejectBodyRead?.(new Error('late body error'));

        const hangingBlob = new Blob(['seed']);
        vi.spyOn(hangingBlob, 'arrayBuffer').mockImplementation(() => new Promise(() => {}));
        const blobController = new AbortController();
        const pendingBlob = guardedFetch('https://api.example.com/v1', {
            method: 'POST',
            body: hangingBlob,
            signal: blobController.signal,
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        blobController.abort();

        await expect(pendingBlob).rejects.toMatchObject({ name: 'AbortError' });
        expect(httpRequest).not.toHaveBeenCalled();
        expect(httpsRequest).not.toHaveBeenCalled();
    }, 1500);

    it('收到 upgrade 事件时立即拒绝并销毁 socket 与请求', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        let observedReq: FakeClientRequest | undefined;
        let observedRes: FakeIncomingMessage | undefined;
        const fakeSocket = { destroy: vi.fn() };
        const httpsRequest = vi.fn(() => {
            const req = new FakeClientRequest();
            observedReq = req;
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(101, { upgrade: 'websocket', connection: 'Upgrade' });
                observedRes = res;
                req.emit('upgrade', res, fakeSocket, Buffer.alloc(0));
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        await expect(guardedFetch('https://api.example.com/v1')).rejects.toThrow('Upstream returned an invalid HTTP response');
        expect(fakeSocket.destroy).toHaveBeenCalledTimes(1);
        expect(observedRes?.destroyed).toBe(true);
        expect(observedReq?.destroyed).toBe(true);
    }, 1500);

    it('未收到响应前 req 触发 close 事件时及时拒绝而不悬挂', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const httpsRequest = vi.fn(() => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                req.emit('close');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        await expect(guardedFetch('https://api.example.com/v1')).rejects.toThrow('Upstream request failed');
    }, 1500);

    it.each<[string, string, Buffer]>([
        ['gzip', 'gzip', zlib.gzipSync(Buffer.from('{"ok":"gzip"}', 'utf8'))],
        ['x-gzip', 'x-gzip', zlib.gzipSync(Buffer.from('{"ok":"x-gzip"}', 'utf8'))],
        ['deflate', 'deflate', zlib.deflateSync(Buffer.from('{"ok":"deflate"}', 'utf8'))],
        ['br', 'br', zlib.brotliCompressSync(Buffer.from('{"ok":"br"}', 'utf8'))],
        ['多层编码 gzip, br', 'gzip, br', zlib.brotliCompressSync(zlib.gzipSync(Buffer.from('{"ok":"multi"}', 'utf8')))],
    ])('自动解压 %s 响应并移除 content-encoding 与 content-length 头', async (_label, encodingHeader, encodedBody) => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(200, {
                    'content-type': 'application/json',
                    'content-encoding': encodingHeader,
                    'content-length': String(encodedBody.byteLength),
                    'x-trace': 'kept',
                });
                onResponse(res as unknown as http.IncomingMessage);
                res.emit('data', encodedBody);
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const response = await guardedFetch('https://api.example.com/v1');
        expect(response.status).toBe(200);
        expect(response.headers.get('content-encoding')).toBeNull();
        expect(response.headers.get('content-length')).toBeNull();
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(response.headers.get('x-trace')).toBe('kept');
        expect(await response.json()).toEqual({ ok: expect.any(String) });
    });

    it('Content-Encoding 为 identity 时透传正文，空体带 gzip 时返回空响应且不报错', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const responses: Array<{ headers: http.IncomingHttpHeaders; body?: Buffer }> = [
            { headers: { 'content-type': 'application/json', 'content-encoding': 'identity' }, body: Buffer.from('{"plain":1}') },
            { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '0' } },
        ];
        let callIndex = 0;

        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const current = responses[callIndex];
            callIndex += 1;
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(200, current.headers);
                onResponse(res as unknown as http.IncomingMessage);
                if (current.body) {
                    res.emit('data', current.body);
                }
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const identityRes = await guardedFetch('https://api.example.com/v1');
        expect(identityRes.status).toBe(200);
        expect(await identityRes.json()).toEqual({ plain: 1 });

        const emptyGzipRes = await guardedFetch('https://api.example.com/v1');
        expect(emptyGzipRes.status).toBe(200);
        expect(emptyGzipRes.headers.get('content-encoding')).toBeNull();
        expect(emptyGzipRes.headers.get('content-length')).toBeNull();
        expect(await emptyGzipRes.text()).toBe('');
    });

    it('gzip 压缩炸弹在解压后超过 maxResponseBytes 时立即拒绝并销毁响应流', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const compressedBomb = zlib.gzipSync(Buffer.alloc(64 * 1024, 0x61));
        expect(compressedBomb.byteLength).toBeLessThan(1024);

        let observedRes: FakeIncomingMessage | undefined;
        let observedReq: FakeClientRequest | undefined;
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            observedReq = req;
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(200, {
                    'content-type': 'application/json',
                    'content-encoding': 'gzip',
                    'content-length': String(compressedBomb.byteLength),
                });
                observedRes = res;
                onResponse(res as unknown as http.IncomingMessage);
                res.emit('data', compressedBomb);
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            maxResponseBytes: 1024,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        await expect(guardedFetch('https://api.example.com/v1')).rejects.toThrow('Upstream response exceeded size limit');
        expect(observedRes?.destroyed).toBe(true);
        expect(observedReq?.destroyed).toBe(true);
    });

    it('损坏的 gzip 正文拒绝为 Upstream request failed 且不抛出未捕获异常', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        let observedRes: FakeIncomingMessage | undefined;
        let observedReq: FakeClientRequest | undefined;
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            observedReq = req;
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(200, {
                    'content-type': 'application/json',
                    'content-encoding': 'gzip',
                });
                observedRes = res;
                onResponse(res as unknown as http.IncomingMessage);
                res.emit('data', Buffer.from('not-valid-gzip-stream', 'utf8'));
                res.complete = true;
                res.emit('end');
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        const error = await guardedFetch('https://api.example.com/v1').catch((err: unknown) => err) as Error;
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toBe('Upstream request failed');
        expect(observedRes?.destroyed).toBe(true);
        expect(observedReq?.destroyed).toBe(true);
    });

    it.each([
        ['不受支持的编码 zstd', 'zstd'],
        ['超过 3 层的嵌套编码', 'gzip, gzip, gzip, gzip'],
    ])('拒绝 %s 并销毁流', async (_label, encodingHeader) => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        let observedRes: FakeIncomingMessage | undefined;
        let observedReq: FakeClientRequest | undefined;
        const httpsRequest = vi.fn((_options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            observedReq = req;
            queueMicrotask(() => {
                const res = new FakeIncomingMessage(200, {
                    'content-type': 'application/json',
                    'content-encoding': encodingHeader,
                });
                observedRes = res;
                onResponse(res as unknown as http.IncomingMessage);
            });
            return req as unknown as http.ClientRequest;
        });

        const guardedFetch = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: vi.fn() as unknown as typeof http.request,
                https: httpsRequest as unknown as typeof https.request,
            },
        });

        await expect(guardedFetch('https://api.example.com/v1')).rejects.toThrow('Upstream request failed');
        expect(observedRes?.destroyed).toBe(true);
        expect(observedReq?.destroyed).toBe(true);
    });
});

describe('createGuardedFetch 真实 node:http 本地服务器集成验证', () => {
    let server: http.Server;
    let serverPort = 0;
    let requestCount = 0;

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            requestCount += 1;
            if (req.url === '/ok') {
                const chunks: Buffer[] = [];
                req.on('data', (chunk: Buffer) => chunks.push(chunk));
                req.on('end', () => {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        host: req.headers.host,
                        body: Buffer.concat(chunks).toString('utf8'),
                    }));
                });
                return;
            }
            if (req.url === '/gzip') {
                const body = zlib.gzipSync(Buffer.from(JSON.stringify({ codec: 'gzip' }), 'utf8'));
                res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-encoding': 'gzip',
                    'content-length': String(body.byteLength),
                });
                res.end(body);
                return;
            }
            if (req.url === '/deflate') {
                const body = zlib.deflateSync(Buffer.from(JSON.stringify({ codec: 'deflate' }), 'utf8'));
                res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-encoding': 'deflate',
                    'content-length': String(body.byteLength),
                });
                res.end(body);
                return;
            }
            if (req.url === '/br') {
                const body = zlib.brotliCompressSync(Buffer.from(JSON.stringify({ codec: 'br' }), 'utf8'));
                res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-encoding': 'br',
                    'content-length': String(body.byteLength),
                });
                res.end(body);
                return;
            }
            if (req.url === '/gzip-bomb') {
                const body = zlib.gzipSync(Buffer.alloc(32 * 1024, 0x7a));
                res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-encoding': 'gzip',
                    'content-length': String(body.byteLength),
                });
                res.end(body);
                return;
            }
            if (req.url === '/gzip-corrupt') {
                const body = Buffer.from('corrupt-gzip-payload', 'utf8');
                res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-encoding': 'gzip',
                    'content-length': String(body.byteLength),
                });
                res.end(body);
                return;
            }
            if (req.url === '/gzip-empty') {
                res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-encoding': 'gzip',
                    'content-length': '0',
                });
                res.end();
                return;
            }
            if (req.url === '/redirect') {
                res.writeHead(302, {
                    location: 'http://169.254.169.254/latest/meta-data/',
                });
                res.end('redirecting');
                return;
            }
            if (req.url === '/huge') {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.write(Buffer.alloc(1024, 0x78));
                res.end();
                return;
            }
            if (req.url === '/no-content') {
                res.writeHead(204);
                res.end();
                return;
            }
            if (req.url === '/not-modified') {
                res.writeHead(304, { etag: '"v1"', 'content-length': '1024' });
                res.end();
                return;
            }
            if (req.url === '/not-modified-redirect') {
                res.writeHead(304, { location: 'http://169.254.169.254/latest/meta-data/' });
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });

        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => {
                const address = server.address() as AddressInfo;
                serverPort = address.port;
                resolve();
            });
        });
    });

    afterAll(async () => {
        await new Promise<void>((resolve, reject) => {
            server.close((err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    });

    const createLocalBridgedFetch = (maxResponseBytes = 256, targetPort = serverPort) => {
        const pinnedPublicIp = '93.184.216.34';
        const lookupObservations: LookupEntry[][] = [];
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: pinnedPublicIp, family: 4 }]);

        const bridgedHttpRequest: typeof http.request = ((
            options: http.RequestOptions,
            callback?: (res: http.IncomingMessage) => void,
        ) => {
            const guardedLookup = options.lookup as unknown as (
                hostname: string,
                opts: { all: true },
                cb: (err: Error | null, addresses: LookupEntry[]) => void,
            ) => void;

            const routedLookup: http.RequestOptions['lookup'] = ((
                hostname: string,
                optsOrCb: unknown,
                maybeCb?: unknown,
            ) => {
                const hasOpts = typeof optsOrCb !== 'function';
                const opts = hasOpts && optsOrCb && typeof optsOrCb === 'object'
                    ? (optsOrCb as { all?: boolean })
                    : {};
                const cb = (hasOpts ? maybeCb : optsOrCb) as (
                    err: NodeJS.ErrnoException | null,
                    address?: string | LookupEntry[],
                    family?: number,
                ) => void;

                guardedLookup(hostname, { all: true }, (err, addresses) => {
                    if (err) {
                        cb(err as NodeJS.ErrnoException);
                        return;
                    }
                    lookupObservations.push(addresses);
                    if (opts.all) {
                        cb(null, [{ address: '127.0.0.1', family: 4 }]);
                    } else {
                        cb(null, '127.0.0.1', 4);
                    }
                });
            }) as http.RequestOptions['lookup'];

            return http.request({
                ...options,
                port: targetPort,
                lookup: routedLookup,
            }, callback);
        }) as unknown as typeof http.request;

        const guardedFetch = createGuardedFetch({
            lookupAll,
            maxResponseBytes,
            requestImpl: {
                http: bridgedHttpRequest,
                https: vi.fn() as unknown as typeof https.request,
            },
        });

        return { guardedFetch, lookupAll, lookupObservations, pinnedPublicIp };
    };

    it('通过真实 HTTP 往返验证自定义 lookup 调用与 Host 头透传', async () => {
        requestCount = 0;
        const { guardedFetch, lookupAll, lookupObservations, pinnedPublicIp } = createLocalBridgedFetch();

        const response = await guardedFetch('http://api.example.test/ok', {
            method: 'POST',
            headers: {
                host: '169.254.169.254',
                'content-type': 'application/json',
            },
            body: '{"ping":1}',
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            host: 'api.example.test',
            body: '{"ping":1}',
        });
        expect(lookupAll).toHaveBeenCalledTimes(1);
        expect(lookupObservations).toEqual([[{ address: pinnedPublicIp, family: 4 }]]);
        expect(requestCount).toBe(1);
    });

    it('真实 302 响应被拒绝且绝不跟随 Location', async () => {
        requestCount = 0;
        const { guardedFetch } = createLocalBridgedFetch();

        await expect(guardedFetch('http://api.example.test/redirect')).rejects.toMatchObject({
            name: 'OutboundBlockedError',
            kind: 'redirect_blocked',
            message: 'Upstream redirects are not allowed',
        });
        expect(requestCount).toBe(1);
    });

    it('真实超大响应流被截断销毁并报错', async () => {
        requestCount = 0;
        const { guardedFetch } = createLocalBridgedFetch(128);

        await expect(guardedFetch('http://api.example.test/huge')).rejects.toThrow('Upstream response exceeded size limit');
        expect(requestCount).toBe(1);
    });

    it('真实 204 响应返回空 body Response', async () => {
        requestCount = 0;
        const { guardedFetch } = createLocalBridgedFetch();

        const response = await guardedFetch('http://api.example.test/no-content');
        expect(response.status).toBe(204);
        expect(response.body).toBeNull();
        expect(requestCount).toBe(1);
    });

    it('真实无 Location 头的 304 返回空 body Response，带 Location 头的 304 被拦截', async () => {
        requestCount = 0;
        const { guardedFetch } = createLocalBridgedFetch();

        const notModified = await guardedFetch('http://api.example.test/not-modified');
        expect(notModified.status).toBe(304);
        expect(notModified.body).toBeNull();
        expect(notModified.headers.get('etag')).toBe('"v1"');
        expect(notModified.headers.get('content-length')).toBe('1024');

        await expect(guardedFetch('http://api.example.test/not-modified-redirect')).rejects.toMatchObject({
            name: 'OutboundBlockedError',
            kind: 'redirect_blocked',
            message: 'Upstream redirects are not allowed',
        });
        expect(requestCount).toBe(2);
    });

    it('真实上游返回 101 Switching Protocols 时及时拒绝并断开连接', async () => {
        const sockets = new Set<net.Socket>();
        const rawServer = net.createServer((socket) => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
            socket.once('data', () => {
                socket.write(
                    'HTTP/1.1 101 Switching Protocols\r\n'
                    + 'Upgrade: websocket\r\n'
                    + 'Connection: Upgrade\r\n\r\n',
                );
            });
        });

        await new Promise<void>((resolve) => {
            rawServer.listen(0, '127.0.0.1', () => resolve());
        });
        const rawPort = (rawServer.address() as AddressInfo).port;

        try {
            const { guardedFetch } = createLocalBridgedFetch(256, rawPort);
            await expect(guardedFetch('http://api.example.test/upgrade', {
                headers: {
                    Connection: 'Upgrade',
                    Upgrade: 'websocket',
                },
            })).rejects.toThrow('Upstream returned an invalid HTTP response');
        } finally {
            for (const socket of sockets) {
                socket.destroy();
            }
            await new Promise<void>((resolve, reject) => {
                rawServer.close((err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        }
    }, 2000);

    it.each([
        ['gzip', '/gzip'],
        ['deflate', '/deflate'],
        ['br', '/br'],
    ])('真实 HTTP 上游返回 %s 压缩 JSON 时透明解压并移除压缩相关头', async (codec, path) => {
        requestCount = 0;
        const { guardedFetch } = createLocalBridgedFetch(4096);

        const response = await guardedFetch(`http://api.example.test${path}`);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-encoding')).toBeNull();
        expect(response.headers.get('content-length')).toBeNull();
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(await response.json()).toEqual({ codec });
        expect(requestCount).toBe(1);
    });

    it('真实 HTTP 上游返回 gzip 压缩炸弹、损坏流与 0 字节空流时行为正确', async () => {
        requestCount = 0;
        const { guardedFetch } = createLocalBridgedFetch(512);

        await expect(guardedFetch('http://api.example.test/gzip-bomb')).rejects.toThrow('Upstream response exceeded size limit');
        await expect(guardedFetch('http://api.example.test/gzip-corrupt')).rejects.toThrow('Upstream request failed');

        const emptyRes = await guardedFetch('http://api.example.test/gzip-empty');
        expect(emptyRes.status).toBe(200);
        expect(emptyRes.headers.get('content-encoding')).toBeNull();
        expect(emptyRes.headers.get('content-length')).toBeNull();
        expect(await emptyRes.text()).toBe('');
        expect(requestCount).toBe(3);
    });

    const withChunkedDeflateServer = async (
        run: (ctx: {
            port: number;
            waitForFirstChunkFlushed: () => Promise<http.ServerResponse>;
            waitForConnectionClosed: () => Promise<void>;
        }) => Promise<void>,
    ) => {
        const sockets = new Set<net.Socket>();
        let resolveFirstFlushed!: (res: http.ServerResponse) => void;
        const firstFlushed = new Promise<http.ServerResponse>((resolve) => {
            resolveFirstFlushed = resolve;
        });
        let resolveClosed!: () => void;
        const connectionClosed = new Promise<void>((resolve) => {
            resolveClosed = resolve;
        });

        const chunkedServer = http.createServer((req, res) => {
            req.socket.on('close', () => resolveClosed());
            res.on('close', () => resolveClosed());
            res.writeHead(200, {
                'content-type': 'application/json',
                'content-encoding': 'deflate',
            });
            res.flushHeaders();
            const compressed = zlib.deflateSync(Buffer.from(JSON.stringify({ ok: true }), 'utf8'));
            const firstChunk = Buffer.concat([compressed, Buffer.from('trail', 'utf8')]);
            res.write(firstChunk, () => {
                resolveFirstFlushed(res);
            });
        });
        chunkedServer.on('connection', (socket) => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
        });

        await new Promise<void>((resolve) => {
            chunkedServer.listen(0, '127.0.0.1', () => resolve());
        });
        const port = (chunkedServer.address() as AddressInfo).port;

        try {
            await run({
                port,
                waitForFirstChunkFlushed: () => firstFlushed,
                waitForConnectionClosed: () => connectionClosed,
            });
        } finally {
            for (const socket of sockets) {
                socket.destroy();
            }
            await new Promise<void>((resolve, reject) => {
                chunkedServer.close((err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        }
    };

    it('真实分块 deflate 响应提前结束压缩流后继续发送超限尾随字节时必须拒绝并断连', async () => {
        await withChunkedDeflateServer(async ({ port, waitForFirstChunkFlushed, waitForConnectionClosed }) => {
            const { guardedFetch } = createLocalBridgedFetch(256, port);
            let settled = false;
            const pending = guardedFetch('http://api.example.test/chunked-deflate');
            void pending.then(
                () => { settled = true; },
                () => { settled = true; },
            );

            const serverRes = await waitForFirstChunkFlushed();
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(settled).toBe(false);

            serverRes.write(Buffer.alloc(300, 0x78));
            await expect(pending).rejects.toThrow('Upstream response exceeded size limit');
            await waitForConnectionClosed();
        });
    }, 3000);

    it('真实分块 deflate 响应在压缩流结束但 HTTP 未结束期间触发 AbortSignal 及时拒绝并断连', async () => {
        await withChunkedDeflateServer(async ({ port, waitForFirstChunkFlushed, waitForConnectionClosed }) => {
            const { guardedFetch } = createLocalBridgedFetch(256, port);
            const controller = new AbortController();
            let settled = false;
            const pending = guardedFetch('http://api.example.test/chunked-deflate', {
                signal: controller.signal,
            });
            void pending.then(
                () => { settled = true; },
                () => { settled = true; },
            );

            await waitForFirstChunkFlushed();
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(settled).toBe(false);

            controller.abort();
            await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
            await waitForConnectionClosed();
        });
    }, 3000);

    it('真实分块 deflate 响应带少量尾随字节须等待 HTTP 完整结束后才 resolve 并返回正确解压正文', async () => {
        await withChunkedDeflateServer(async ({ port, waitForFirstChunkFlushed }) => {
            const { guardedFetch } = createLocalBridgedFetch(256, port);
            let settled = false;
            const pending = guardedFetch('http://api.example.test/chunked-deflate');
            void pending.then(
                () => { settled = true; },
                () => { settled = true; },
            );

            const serverRes = await waitForFirstChunkFlushed();
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(settled).toBe(false);

            serverRes.write(Buffer.from('more', 'utf8'));
            serverRes.end();
            const response = await pending;
            expect(response.status).toBe(200);
            expect(response.headers.get('content-encoding')).toBeNull();
            expect(response.headers.get('content-length')).toBeNull();
            expect(await response.json()).toEqual({ ok: true });
        });
    }, 3000);
});

describe('relayOpenAiTheme 与 relayGeminiTheme 端到端中继验证', () => {
    const validDualThemePayload = JSON.stringify({
        light: {
            name: '晨雾微光',
            description: '戴上耳机的那一刻，微风拂过清晨的街道。',
            backgroundColor: '#f5f2eb',
            primaryColor: '#1f2937',
            accentColor: '#2563eb',
            secondaryColor: '#4b5563',
            wordColors: [{ word: '晨雾', color: '#2563eb' }],
            lyricsIcons: ['Sun'],
        },
        dark: {
            name: '夜雨星辰',
            description: '微醺的夏夜吹拂过一阵安静的海风。',
            backgroundColor: '#111827',
            primaryColor: '#f3f4f6',
            accentColor: '#60a5fa',
            secondaryColor: '#9ca3af',
            wordColors: [{ word: '晨雾', color: '#60a5fa' }],
            lyricsIcons: ['Moon'],
        },
    });

    const createMockGuardedFetch = (
        lookupAll: LookupAllFn,
        onUpstreamRequest: (
            options: https.RequestOptions,
            requestBody: Buffer,
        ) => { status: number; headers?: http.IncomingHttpHeaders; body?: string | Buffer; statusMessage?: string },
    ) => {
        const sendMock = vi.fn((options: https.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                const payload = onUpstreamRequest(options, Buffer.concat(req.writtenChunks));
                const res = new FakeIncomingMessage(
                    payload.status,
                    payload.headers ?? { 'content-type': 'application/json' },
                    payload.statusMessage ?? '',
                );
                onResponse(res as unknown as http.IncomingMessage);
                if (!res.destroyed) {
                    if (payload.body !== undefined) {
                        const chunk = Buffer.isBuffer(payload.body)
                            ? payload.body
                            : Buffer.from(payload.body, 'utf8');
                        if (chunk.byteLength > 0) {
                            res.emit('data', chunk);
                        }
                    }
                    res.complete = true;
                    res.emit('end');
                }
            });
            return req as unknown as http.ClientRequest;
        });

        const fetchImpl = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: sendMock as unknown as typeof http.request,
                https: sendMock as unknown as typeof https.request,
            },
        });

        return { fetchImpl, sendMock };
    };

    afterEach(() => {
        resetOpenAICompatibleCapabilities();
        resetLearnedAttempts();
        vi.restoreAllMocks();
    });

    it('请求体超过 64KB UTF-8 字节上限时返回 413（含多字节中文字符边界）', async () => {
        const fetchImpl = vi.fn();
        const geminiHandler = vi.fn();

        const oversizedAscii = JSON.stringify({
            lyricsText: 'a'.repeat(MAX_BODY_BYTES),
            apiKey: 'sk-test',
        });
        expect(Buffer.byteLength(oversizedAscii, 'utf8')).toBeGreaterThan(MAX_BODY_BYTES);

        const multiBytePayload = JSON.stringify({
            lyricsText: '乐'.repeat(22000),
            apiKey: 'sk-test',
        });
        expect(multiBytePayload.length).toBeLessThan(MAX_BODY_BYTES);
        expect(Buffer.byteLength(multiBytePayload, 'utf8')).toBeGreaterThan(MAX_BODY_BYTES);

        for (const payload of [oversizedAscii, multiBytePayload]) {
            const openAiRes = await relayOpenAiTheme(payload, {
                fetchImpl: fetchImpl as unknown as typeof fetch,
            });
            expect(openAiRes.status).toBe(413);
            expect(JSON.parse(openAiRes.body)).toEqual({ error: 'Request body too large' });

            const geminiRes = await relayGeminiTheme(payload, geminiHandler);
            expect(geminiRes.status).toBe(413);
            expect(JSON.parse(geminiRes.body)).toEqual({ error: 'Request body too large' });
        }

        expect(fetchImpl).not.toHaveBeenCalled();
        expect(geminiHandler).not.toHaveBeenCalled();
    });

    it.each<[string, unknown]>([
        ['私网 IPv4', 'http://127.0.0.1/v1'],
        ['云元数据地址', 'http://169.254.169.254/latest/meta-data/'],
        ['IPv6 映射地址', 'http://[::ffff:169.254.169.254]/v1'],
        ['尾点 localhost.', 'http://localhost./v1'],
        ['保留后缀 .internal', 'http://metadata.google.internal/v1'],
        ['带凭据 URL', 'https://user:pass@api.example.com/v1'],
        ['数组类型 apiUrl', ['https://api.example.com/v1']],
        ['数字类型 apiUrl', 12345],
        ['对象类型 apiUrl', { href: 'https://api.example.com/v1' }],
        ['布尔类型 apiUrl', true],
    ])('入口直接拒绝非法 apiUrl（%s）且不调用 fetchImpl', async (_label, apiUrl) => {
        const fetchImpl = vi.fn();
        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl,
        }), { fetchImpl: fetchImpl as unknown as typeof fetch });

        expect(result.status).toBe(400);
        expect(JSON.parse(result.body)).toEqual({ error: EXPECTED_BLOCKED_URL_ERROR });
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
        'null',
        '[]',
        '123',
        '"plain-string"',
        '{bad-json',
        '',
    ])('JSON body 为 %j 时不抛未捕获异常并按空对象安全处理', async (rawBody) => {
        const fetchImpl = vi.fn();
        const openAiResult = await relayOpenAiTheme(rawBody, {
            fetchImpl: fetchImpl as unknown as typeof fetch,
        });
        expect(openAiResult.status).toBe(400);
        expect(JSON.parse(openAiResult.body)).toEqual({ error: 'Missing lyricsText' });
        expect(fetchImpl).not.toHaveBeenCalled();

        const geminiResult = await relayGeminiTheme(rawBody);
        expect(geminiResult.status).toBe(400);
        expect(JSON.parse(geminiResult.body)).toEqual({ error: 'Missing lyricsText' });
    });

    it.each<[string, LookupEntry[]]>([
        ['IPv6 映射云元数据地址', [{ address: '::ffff:169.254.169.254', family: 6 }]],
        ['链路本地 IPv6 地址', [{ address: 'fe80::1', family: 6 }]],
        ['私网 IPv4 地址', [{ address: '10.0.0.8', family: 4 }]],
        ['公网与私网混合记录', [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.8', family: 4 },
        ]],
    ])('DNS 解析命中 %s 时返回 400、不发起连接且不泄露内部信息', async (_label, records) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const lookupAll = vi.fn<LookupAllFn>(async () => records);
        const { fetchImpl, sendMock } = createMockGuardedFetch(lookupAll, () => ({
            status: 200,
            body: '{}',
        }));

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl: 'https://custom-dns.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(400);
        expect(JSON.parse(result.body)).toEqual({ error: EXPECTED_BLOCKED_URL_ERROR });
        expect(result.body).not.toContain('169.254.169.254');
        expect(result.body).not.toContain('fe80::1');
        expect(result.body).not.toContain('10.0.0.8');
        expect(lookupAll).toHaveBeenCalledTimes(1);
        expect(sendMock).not.toHaveBeenCalled();
    });

    it('下游返回 302 重定向至内网地址时返回 502 且不跟随重定向', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const { fetchImpl, sendMock } = createMockGuardedFetch(lookupAll, () => ({
            status: 302,
            headers: { location: 'http://169.254.169.254/' },
            body: 'redirecting to metadata',
        }));

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl: 'https://redirect.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(502);
        expect(JSON.parse(result.body)).toEqual({ error: 'Upstream redirects are not allowed' });
        expect(result.body).not.toContain('169.254.169.254');
        expect(sendMock).toHaveBeenCalledTimes(1);
    });

    it.each<[number, string, string]>([
        [500, '<html>\n<body>Secret Internal Admin Token: sk-internal-123</body>\n</html>', 'text/html'],
        [404, JSON.stringify({ error: { message: 'internal stack trace at 10.0.0.5' } }), 'application/json'],
    ])('下游返回 %i 含敏感正文时出口仅保留脱敏状态码消息', async (status, upstreamBody, contentType) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const { fetchImpl } = createMockGuardedFetch(lookupAll, () => ({
            status,
            headers: { 'content-type': contentType },
            body: upstreamBody,
        }));

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl: 'https://sensitive-err.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(500);
        expect(JSON.parse(result.body)).toEqual({ error: `OpenAI compatible API error (${status})` });
        expect(result.body).not.toContain('Secret Internal');
        expect(result.body).not.toContain('sk-internal-123');
        expect(result.body).not.toContain('10.0.0.5');
    });

    it('模型 refusal 携带敏感下游文本时脱敏为 Model refused request', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const { fetchImpl } = createMockGuardedFetch(lookupAll, () => ({
            status: 200,
            body: JSON.stringify({
                choices: [{
                    finish_reason: 'stop',
                    message: { refusal: 'secret-policy-dump sk-internal-123\nline2' },
                }],
            }),
        }));

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl: 'https://refusal.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(500);
        expect(JSON.parse(result.body)).toEqual({ error: 'Model refused request' });
        expect(result.body).not.toContain('secret-policy-dump');
        expect(result.body).not.toContain('sk-internal-123');
    });

    it('下游 200 返回非 JSON HTML 正文时不回显解析片段而降级为 Internal Server Error', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const { fetchImpl } = createMockGuardedFetch(lookupAll, () => ({
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html>Secret Internal Portal</html>',
        }));

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl: 'https://html-200.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(500);
        expect(JSON.parse(result.body)).toEqual({ error: 'Internal Server Error' });
        expect(result.body).not.toContain('Secret Internal');
    });

    it('保持已知安全契约错误与受保护网络错误文案不变', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const unusedFetch = vi.fn();

        const missingLyrics = await relayOpenAiTheme(JSON.stringify({
            apiKey: 'sk-test',
        }), { fetchImpl: unusedFetch as unknown as typeof fetch });
        expect(missingLyrics.status).toBe(400);
        expect(JSON.parse(missingLyrics.body)).toEqual({ error: 'Missing lyricsText' });

        const missingKey = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
        }), { fetchImpl: unusedFetch as unknown as typeof fetch });
        expect(missingKey.status).toBe(500);
        expect(JSON.parse(missingKey.body)).toEqual({ error: 'Server configuration error' });

        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const invalidAiJson = createMockGuardedFetch(lookupAll, () => ({
            status: 200,
            body: JSON.stringify({
                choices: [{ finish_reason: 'stop', message: { content: 'not valid json {{{' } }],
            }),
        }));
        const invalidJsonRes = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl: 'https://invalid-json.example.test/v1',
        }), { fetchImpl: invalidAiJson.fetchImpl });
        expect(invalidJsonRes.status).toBe(500);
        expect(JSON.parse(invalidJsonRes.body)).toEqual({ error: 'Invalid JSON response from AI' });

        const emptyChoices = createMockGuardedFetch(lookupAll, () => ({
            status: 200,
            body: JSON.stringify({ choices: [] }),
        }));
        const emptyRes = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl: 'https://empty-choices.example.test/v1',
        }), { fetchImpl: emptyChoices.fetchImpl });
        expect(emptyRes.status).toBe(500);
        expect(JSON.parse(emptyRes.body)).toEqual({ error: 'Failed to generate theme JSON' });

        const exhausted = createMockGuardedFetch(lookupAll, () => ({
            status: 200,
            body: JSON.stringify({
                choices: [{ finish_reason: 'length', message: { content: '' } }],
                usage: { completion_tokens_details: { reasoning_tokens: 8192 } },
            }),
        }));
        const exhaustedRes = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiModel: 'custom-reasoner',
            apiUrl: 'https://exhausted.example.test/v1',
        }), { fetchImpl: exhausted.fetchImpl });
        expect(exhaustedRes.status).toBe(500);
        expect(JSON.parse(exhaustedRes.body)).toEqual({
            error: 'Model "custom-reasoner" used its entire output budget on reasoning and returned no theme.',
        });

        const failingRequest = vi.fn(() => {
            const req = new FakeClientRequest();
            queueMicrotask(() => {
                req.emit('error', Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:443'), { code: 'ECONNREFUSED' }));
            });
            return req as unknown as http.ClientRequest;
        });
        const guardedNetworkErr = createGuardedFetch({
            lookupAll,
            requestImpl: {
                http: failingRequest as unknown as typeof http.request,
                https: failingRequest as unknown as typeof https.request,
            },
        });
        const netErrRes = await relayOpenAiTheme(JSON.stringify({
            lyricsText: 'la la la',
            apiKey: 'sk-test',
            apiUrl: 'https://neterr.example.test/v1',
        }), { fetchImpl: guardedNetworkErr });
        expect(netErrRes.status).toBe(500);
        expect(JSON.parse(netErrRes.body)).toEqual({ error: 'Upstream request failed' });
        expect(netErrRes.body).not.toContain('10.0.0.9');
    });

    it('公网兼容端点首次 400 拒绝 response_format 时正常降级重试并返回 200 主题', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => {});
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const sentBodies: Array<Record<string, unknown>> = [];

        const { fetchImpl, sendMock } = createMockGuardedFetch(lookupAll, (_options, requestBody) => {
            const parsed = JSON.parse(requestBody.toString('utf8')) as Record<string, unknown>;
            sentBodies.push(parsed);
            if (parsed.response_format !== undefined) {
                return {
                    status: 400,
                    body: JSON.stringify({
                        error: {
                            message: 'Unsupported parameter: response_format',
                            param: 'response_format',
                            code: 'unsupported_parameter',
                        },
                    }),
                };
            }
            return {
                status: 200,
                body: JSON.stringify({
                    choices: [{
                        finish_reason: 'stop',
                        message: { content: validDualThemePayload },
                    }],
                }),
            };
        });

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: '晨雾微光中的歌',
            apiKey: 'sk-test',
            apiUrl: 'https://compat.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(200);
        expect(sendMock).toHaveBeenCalledTimes(2);
        expect(sentBodies.map((body) => body.response_format !== undefined)).toEqual([true, false]);

        const theme = JSON.parse(result.body) as {
            light: { name: string; provider: string; fontStyle: string };
            dark: { name: string; provider: string; fontStyle: string };
        };
        expect(theme.light.name).toBe('晨雾微光');
        expect(theme.light.provider).toBe('OpenAI Compatible');
        expect(theme.dark.name).toBe('夜雨星辰');
        expect(theme.dark.provider).toBe('OpenAI Compatible');
    });

    it('relayGeminiTheme 透传 GEMINI_API_KEY 到自定义 handler 并返回响应', async () => {
        const captured: { method?: string; body?: unknown; env?: Record<string, string | undefined> } = {};
        const customHandler = vi.fn(async (req: Request, env: Record<string, string | undefined>) => {
            captured.method = req.method;
            captured.body = await req.json();
            captured.env = env;
            return Response.json({ light: { name: '晴空' }, dark: { name: '夜空' } }, { status: 200 });
        });

        const result = await relayGeminiTheme(JSON.stringify({
            lyricsText: '夏风与星海',
            apiKey: 'gemini-user-key',
        }), customHandler);

        expect(customHandler).toHaveBeenCalledTimes(1);
        expect(captured.method).toBe('POST');
        expect(captured.body).toEqual({ lyricsText: '夏风与星海', apiKey: 'gemini-user-key' });
        expect(captured.env).toEqual({ GEMINI_API_KEY: 'gemini-user-key' });
        expect(result.status).toBe(200);
        expect(result.headers['content-type']).toContain('application/json');
        expect(JSON.parse(result.body)).toEqual({ light: { name: '晴空' }, dark: { name: '夜空' } });
    });

    it('上游返回 200 gzip 压缩的合法双色主题 JSON 时正确解压并返回 200 主题结果', async () => {
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const compressedSuccess = zlib.gzipSync(Buffer.from(JSON.stringify({
            choices: [{
                finish_reason: 'stop',
                message: { content: validDualThemePayload },
            }],
        }), 'utf8'));

        const { fetchImpl, sendMock } = createMockGuardedFetch(lookupAll, () => ({
            status: 200,
            headers: {
                'content-type': 'application/json',
                'content-encoding': 'gzip',
                'content-length': String(compressedSuccess.byteLength),
            },
            body: compressedSuccess,
        }));

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: '晨雾微光中的歌',
            apiKey: 'sk-test',
            apiUrl: 'https://gzip-ok.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(200);
        expect(sendMock).toHaveBeenCalledTimes(1);
        const theme = JSON.parse(result.body) as {
            light: { name: string; provider: string };
            dark: { name: string; provider: string };
        };
        expect(theme.light.name).toBe('晨雾微光');
        expect(theme.light.provider).toBe('OpenAI Compatible');
        expect(theme.dark.name).toBe('夜雨星辰');
    });

    it('上游返回 400 gzip 压缩的 response_format 拒绝错误时正常协商降级重试并返回 200 主题', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => {});
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const sentBodies: Array<Record<string, unknown>> = [];

        const compressedReject = zlib.gzipSync(Buffer.from(JSON.stringify({
            error: {
                message: 'Unsupported parameter: response_format',
                param: 'response_format',
                code: 'unsupported_parameter',
            },
        }), 'utf8'));
        const compressedSuccess = zlib.gzipSync(Buffer.from(JSON.stringify({
            choices: [{
                finish_reason: 'stop',
                message: { content: validDualThemePayload },
            }],
        }), 'utf8'));

        const { fetchImpl, sendMock } = createMockGuardedFetch(lookupAll, (_options, requestBody) => {
            const parsed = JSON.parse(requestBody.toString('utf8')) as Record<string, unknown>;
            sentBodies.push(parsed);
            if (parsed.response_format !== undefined) {
                return {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                        'content-encoding': 'gzip',
                        'content-length': String(compressedReject.byteLength),
                    },
                    body: compressedReject,
                };
            }
            return {
                status: 200,
                headers: {
                    'content-type': 'application/json',
                    'content-encoding': 'gzip',
                    'content-length': String(compressedSuccess.byteLength),
                },
                body: compressedSuccess,
            };
        });

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: '晨雾微光中的歌',
            apiKey: 'sk-test',
            apiUrl: 'https://gzip-retry.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(200);
        expect(sendMock).toHaveBeenCalledTimes(2);
        expect(sentBodies.map((body) => body.response_format !== undefined)).toEqual([true, false]);
        const theme = JSON.parse(result.body) as {
            light: { name: string; provider: string };
            dark: { name: string; provider: string };
        };
        expect(theme.light.name).toBe('晨雾微光');
        expect(theme.dark.name).toBe('夜雨星辰');
    });

    it('relayGeminiTheme 对非 2xx 敏感错误正文同样执行脱敏，同时保留已知安全契约错误', async () => {
        const sensitiveHandler = vi.fn(async () => Response.json(
            { error: 'GoogleGenerativeAI Error: [500] upstream internal detail secret-token-xyz at 10.0.0.9' },
            { status: 500 },
        ));
        const sanitized = await relayGeminiTheme(JSON.stringify({
            lyricsText: '夏风与星海',
            apiKey: 'gemini-user-key',
        }), sensitiveHandler);

        expect(sanitized.status).toBe(500);
        expect(JSON.parse(sanitized.body)).toEqual({ error: 'Internal Server Error' });
        expect(sanitized.body).not.toContain('secret-token-xyz');
        expect(sanitized.body).not.toContain('10.0.0.9');

        const contractHandler = vi.fn(async () => Response.json(
            { error: 'Missing lyricsText' },
            { status: 400 },
        ));
        const contractRes = await relayGeminiTheme(JSON.stringify({ apiKey: 'gemini-user-key' }), contractHandler);
        expect(contractRes.status).toBe(400);
        expect(JSON.parse(contractRes.body)).toEqual({ error: 'Missing lyricsText' });
    });

    it('relayOpenAiTheme 在服务端日志中也剥离下游敏感错误响应正文', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const lookupAll = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const { fetchImpl } = createMockGuardedFetch(lookupAll, () => ({
            status: 500,
            headers: { 'content-type': 'text/html' },
            body: '<html>Secret Internal Token: sk-log-leak-999 at 10.20.30.40</html>',
        }));

        const result = await relayOpenAiTheme(JSON.stringify({
            lyricsText: '海边的风',
            apiKey: 'sk-test',
            apiUrl: 'https://log-redact.example.test/v1',
        }), { fetchImpl });

        expect(result.status).toBe(500);
        expect(JSON.parse(result.body)).toEqual({ error: 'OpenAI compatible API error (500)' });

        const loggedText = [
            ...warnSpy.mock.calls.flat().map(String),
            ...errorSpy.mock.calls.flat().map(String),
        ].join('\n');
        expect(loggedText).not.toContain('sk-log-leak-999');
        expect(loggedText).not.toContain('10.20.30.40');

        warnSpy.mockClear();
        errorSpy.mockClear();
        const { fetchImpl: invalidJsonFetch } = createMockGuardedFetch(lookupAll, () => ({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                choices: [{
                    finish_reason: 'stop',
                    message: { content: 'not-json-secret-payload-sk-parse-leak-777' },
                }],
            }),
        }));
        const invalidJsonRes = await relayOpenAiTheme(JSON.stringify({
            lyricsText: '海边的风',
            apiKey: 'sk-test',
            apiUrl: 'https://log-redact-parse.example.test/v1',
        }), { fetchImpl: invalidJsonFetch });
        expect(invalidJsonRes.status).toBe(500);
        expect(JSON.parse(invalidJsonRes.body)).toEqual({ error: 'Invalid JSON response from AI' });
        const parseLoggedText = [
            ...warnSpy.mock.calls.flat().map(String),
            ...errorSpy.mock.calls.flat().map(String),
        ].join('\n');
        expect(parseLoggedText).not.toContain('sk-parse-leak-777');
    });

    it('出站被拒绝或下游失败的匿名请求不写入能力缓存，且成功记录数受上限约束', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        resetOpenAICompatibleCapabilities();

        const privateLookup = vi.fn<LookupAllFn>(async () => [{ address: '10.0.0.8', family: 4 }]);
        const blockedFetch = createGuardedFetch({ lookupAll: privateLookup });

        for (let i = 0; i < 10; i += 1) {
            const res = await relayOpenAiTheme(JSON.stringify({
                lyricsText: '测试歌词',
                apiKey: 'sk-test',
                apiUrl: `https://blocked-${i}.example.test/v1`,
                apiModel: `model-${i}`,
            }), { fetchImpl: blockedFetch });
            expect(res.status).toBe(400);
        }
        expect(getOpenAICompatibleCapabilityCacheSize()).toBe(0);

        const publicLookup = vi.fn<LookupAllFn>(async () => [{ address: '93.184.216.34', family: 4 }]);
        const { fetchImpl: failFetch } = createMockGuardedFetch(publicLookup, () => ({
            status: 401,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: { message: 'Invalid API key' } }),
        }));
        const failRes = await relayOpenAiTheme(JSON.stringify({
            lyricsText: '测试歌词',
            apiKey: 'sk-bad',
            apiUrl: 'https://auth-fail.example.test/v1',
            apiModel: 'custom-model',
        }), { fetchImpl: failFetch });
        expect(failRes.status).toBe(500);
        expect(getOpenAICompatibleCapabilityCacheSize()).toBe(0);

        const { fetchImpl: okFetch } = createMockGuardedFetch(publicLookup, () => ({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                choices: [{ finish_reason: 'stop', message: { content: validDualThemePayload } }],
            }),
        }));
        for (let i = 0; i < 270; i += 1) {
            const okRes = await relayOpenAiTheme(JSON.stringify({
                lyricsText: '测试歌词',
                apiKey: 'sk-ok',
                apiUrl: `https://ok-${i}.example.test/v1`,
                apiModel: `model-${i}`,
            }), { fetchImpl: okFetch });
            expect(okRes.status).toBe(200);
        }
        expect(getOpenAICompatibleCapabilityCacheSize()).toBe(256);
    });
});
