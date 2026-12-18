import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { MAX_BODY_BYTES, relayGeminiTheme, relayOpenAiTheme } from './relay';
// SWA 托管函数 HTTP 注册入口：转发匿名无密钥 AI 主题请求至中继层。

const TOO_LARGE_RESPONSE: HttpResponseInit = {
    status: 413,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ error: 'Request body too large' }),
};

// 在读取正文前按 Content-Length 快速拒绝明显超限的请求；缺失或伪造头仍由中继层按 UTF-8 字节兜底。
function hasOversizedContentLength(request: HttpRequest): boolean {
    const rawLength = request.headers.get('content-length');
    if (rawLength === null) {
        return false;
    }
    const declaredBytes = Number(rawLength.trim());
    return Number.isFinite(declaredBytes) && declaredBytes > MAX_BODY_BYTES;
}

app.http('generate-theme', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'generate-theme',
    handler: async (request): Promise<HttpResponseInit> => {
        if (hasOversizedContentLength(request)) {
            return TOO_LARGE_RESPONSE;
        }
        return relayGeminiTheme(await request.text());
    },
});

app.http('generate-theme_openai', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'generate-theme_openai',
    handler: async (request): Promise<HttpResponseInit> => {
        if (hasOversizedContentLength(request)) {
            return TOO_LARGE_RESPONSE;
        }
        return relayOpenAiTheme(await request.text());
    },
});
