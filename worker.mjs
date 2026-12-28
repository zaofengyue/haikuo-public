// 公开只读规则服务。仅放行目录、规则正文与公开版客户端包，不支持任何写入。
const paths = /^\/(?:index\.json|rules\/[a-z0-9-]+\.json|client\/haikuo-public\.json)$/;
const baseHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
};

function empty(status) {
    return new Response(null, {status, headers: {...baseHeaders, 'Cache-Control': 'no-store'}});
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.protocol !== 'https:' || url.search || !paths.test(url.pathname)) return empty(404);
        if (request.method !== 'GET' && request.method !== 'HEAD') return empty(405);
        // 只向绑定的静态资源服务传路径，不透传请求头或 Cookie。
        const file = await env.ASSETS.fetch(new Request(url.href));
        if (file.status !== 200) return empty(file.status === 404 ? 404 : 502);
        const cache = url.pathname === '/index.json' ? 'public, max-age=60' : 'public, max-age=300';
        return new Response(request.method === 'HEAD' ? null : file.body, {
            headers: {...baseHeaders, 'Cache-Control': cache, 'Content-Type': 'application/json; charset=utf-8'}
        });
    }
};
