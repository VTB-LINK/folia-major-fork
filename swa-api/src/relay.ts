import { handleGenerateTheme } from '../../worker/generate-theme';
import { handleGenerateOpenAITheme } from '../../worker/generate-theme_openai';
import {
    OutboundBlockedError,
    createGuardedFetch,
    validateOpenAiEndpointUrl,
} from './outboundGuard';
// SWA 主题无密钥中继核心：校验请求体大小与目标端点，接入受保护出站传输层并脱敏下游错误响应。

export const MAX_BODY_BYTES = 64 * 1024;

export type RelayResult = {
    status: number;
    headers: Record<string, string>;
    body: string;
};

type ParsedRelayBody = {
    data: Record<string, unknown>;
    forwardBody: string;
};

const BLOCKED_URL_ERROR = 'apiUrl must be a public http(s) endpoint (private/internal hosts blocked)';
const REDIRECT_BLOCKED_ERROR = 'Upstream redirects are not allowed';
const BODY_TOO_LARGE_ERROR = 'Request body too large';
const GENERIC_SERVER_ERROR = 'Internal Server Error';

const SAFE_CONTRACT_ERRORS = new Set<string>([
    'Missing lyricsText',
    'Server configuration error',
    'Invalid JSON response from AI',
    'Failed to generate theme JSON',
    'Method Not Allowed',
    BODY_TOO_LARGE_ERROR,
    GENERIC_SERVER_ERROR,
    'Upstream response exceeded size limit',
    'Upstream request failed',
    'Upstream request timed out',
    'Upstream host resolution failed',
    'Upstream returned an invalid HTTP response',
    'The operation was aborted',
]);

const OPENAI_API_ERROR_RE = /^OpenAI compatible API error \((\d{3})\)(?::[\s\S]*)?$/;
const MODEL_REFUSED_RE = /^Model refused request(?::[\s\S]*)?$/;
const REASONING_BUDGET_RE = /^Model "[^\r\n]+" used its entire output budget on reasoning and returned no theme\.$/;

const defaultGuardedFetch = createGuardedFetch();

const jsonResult = (status: number, payload: unknown): RelayResult => ({
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
});

const ownProp = (record: Record<string, unknown>, key: string): unknown => (
    Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
);

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

// 将原始请求体安全解析为普通对象；非法 JSON 或非对象值统一收窄为空对象，避免下游解构报错。
function parseRelayBody(rawBody: string): ParsedRelayBody {
    if (!rawBody.trim()) {
        return { data: {}, forwardBody: '{}' };
    }
    try {
        const parsed: unknown = JSON.parse(rawBody);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { data: parsed as Record<string, unknown>, forwardBody: rawBody };
        }
        return { data: {}, forwardBody: '{}' };
    } catch {
        return { data: {}, forwardBody: '{}' };
    }
}

// 剥离下游非 2xx 错误正文与模型拒绝详情，仅保留脱敏后的状态码或已知安全契约错误。
function sanitizeDownstreamErrorBody(rawBody: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawBody);
    } catch {
        return JSON.stringify({ error: GENERIC_SERVER_ERROR });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return JSON.stringify({ error: GENERIC_SERVER_ERROR });
    }

    const rawError = ownProp(parsed as Record<string, unknown>, 'error');
    if (typeof rawError !== 'string') {
        return JSON.stringify({ error: GENERIC_SERVER_ERROR });
    }

    const apiErrorMatch = OPENAI_API_ERROR_RE.exec(rawError);
    if (apiErrorMatch) {
        return JSON.stringify({ error: `OpenAI compatible API error (${apiErrorMatch[1]})` });
    }

    if (MODEL_REFUSED_RE.test(rawError)) {
        return JSON.stringify({ error: 'Model refused request' });
    }

    if (SAFE_CONTRACT_ERRORS.has(rawError) || REASONING_BUDGET_RE.test(rawError)) {
        return JSON.stringify({ error: rawError });
    }

    return JSON.stringify({ error: GENERIC_SERVER_ERROR });
}

function buildWorkerRequest(forwardBody: string): Request {
    return new Request('https://swa-api.local/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: forwardBody,
    });
}

// 中继 Gemini 主题生成请求：校验 UTF-8 字节上限、提取用户自带 GEMINI_API_KEY 并脱敏非 2xx 错误响应。
export async function relayGeminiTheme(
    rawBody: string,
    handler: (
        req: Request,
        env: Record<string, string | undefined>,
        options?: { redactErrorLogs?: boolean },
    ) => Promise<Response> = handleGenerateTheme,
): Promise<RelayResult> {
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
        return jsonResult(413, { error: BODY_TOO_LARGE_ERROR });
    }

    const { data, forwardBody } = parseRelayBody(rawBody);
    const response = await handler(
        buildWorkerRequest(forwardBody),
        {
            GEMINI_API_KEY: str(ownProp(data, 'apiKey')),
        },
        { redactErrorLogs: true },
    );

    const responseBody = await response.text();
    if (response.status < 200 || response.status >= 300) {
        return {
            status: response.status,
            headers: { 'content-type': 'application/json' },
            body: sanitizeDownstreamErrorBody(responseBody),
        };
    }

    return {
        status: response.status,
        headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
        body: responseBody,
    };
}

// 中继 OpenAI 兼容主题生成请求：执行入口 URL 预检、受保护出站 fetch 注入、拦截映射与错误正文脱敏。
export async function relayOpenAiTheme(
    rawBody: string,
    options?: { fetchImpl?: typeof fetch },
): Promise<RelayResult> {
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
        return jsonResult(413, { error: BODY_TOO_LARGE_ERROR });
    }

    const { data, forwardBody } = parseRelayBody(rawBody);
    const rawApiUrl = ownProp(data, 'apiUrl');
    if (rawApiUrl !== undefined && rawApiUrl !== null && typeof rawApiUrl !== 'string') {
        return jsonResult(400, { error: BLOCKED_URL_ERROR });
    }

    const validation = validateOpenAiEndpointUrl(typeof rawApiUrl === 'string' ? rawApiUrl : undefined);
    if (!validation.ok) {
        return jsonResult(400, { error: validation.error });
    }

    const baseFetch = options?.fetchImpl ?? defaultGuardedFetch;
    let blockedError: OutboundBlockedError | null = null;
    const trackingFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        try {
            return await baseFetch(input, init);
        } catch (error) {
            if (error instanceof OutboundBlockedError) {
                blockedError = error;
            }
            throw error;
        }
    }) as typeof fetch;

    const response = await handleGenerateOpenAITheme(
        buildWorkerRequest(forwardBody),
        {
            OPENAI_API_KEY: str(ownProp(data, 'apiKey')),
            OPENAI_API_URL: validation.url?.href,
            OPENAI_API_MODEL: str(ownProp(data, 'apiModel')),
        },
        { fetchImpl: trackingFetch, redactErrorLogs: true },
    );

    if (blockedError !== null) {
        const blocked: OutboundBlockedError = blockedError;
        if (blocked.kind === 'redirect_blocked') {
            return jsonResult(502, { error: REDIRECT_BLOCKED_ERROR });
        }
        return jsonResult(400, { error: BLOCKED_URL_ERROR });
    }

    const responseBody = await response.text();
    if (response.status < 200 || response.status >= 300) {
        return {
            status: response.status,
            headers: { 'content-type': 'application/json' },
            body: sanitizeDownstreamErrorBody(responseBody),
        };
    }

    return {
        status: response.status,
        headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
        body: responseBody,
    };
}
