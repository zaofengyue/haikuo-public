import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import worker from './worker.mjs';
import {assertPublicHygiene, normalizeExemptions} from './scripts/apply_public_job.mjs';

const base = 'https://test.invalid';
let reads = 0;
const ASSETS = {
    async fetch(r) {
        reads++;
        assert.equal(r.headers.has('Authorization'), false);
        assert.equal(r.headers.has('Cookie'), false);
        const path = new URL(r.url).pathname;
        try { return new Response(readFileSync('dist' + path)); }
        catch { return new Response(null, {status: 404}); }
    }
};
function run(path, method = 'GET') {
    return worker.fetch(new Request(base + path, {method, headers: {
        Authorization: 'Bearer ignore-me', Cookie: 'test=value'
    }}), {ASSETS});
}
function loadPublicExemptions() {
    if (!existsSync('public-release.json')) return [];
    const manifest = verifyPublicFile(readFileSync('public-release.json'), 'public-release.json');
    return normalizeExemptions(manifest.exemptions || []);
}
function verifyPublicFile(bytes, path, exemptions = []) {
    assertPublicHygiene(bytes, path, [], exemptions);
    return JSON.parse(bytes);
}

test('公开静态直出配置与兜底 Worker 路径限制', async () => {
    const conf = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
    assert.equal(conf.assets.run_worker_first, false);
    assert.equal(conf.preview_urls, false);
    assert.equal(conf.workers_dev, false);
    const headersFile = readFileSync('dist/_headers', 'utf8');
    assert.match(headersFile, /Cache-Control:\s*public,\s*no-cache/);
    assert.match(headersFile, /X-Content-Type-Options:\s*nosniff/);
    assert.match(headersFile, /Referrer-Policy:\s*no-referrer/);
    const n = reads;
    assert.equal((await run('/index.json?key=1')).status, 404);
    assert.equal((await run('/index.json', 'POST')).status, 405);
    assert.equal((await run('/.dev.vars')).status, 404);
    assert.equal((await run('/client/other.json')).status, 404);
    assert.equal(reads, n);
    assert.equal((await run('/rules/absent.json')).status, 404);
    assert.equal(await (await run('/index.json', 'HEAD')).text(), '');
});
test('公开目录和实际发布文件一一对应，不含凭据或本机路径', async () => {
    const res = await run('/index.json');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Cache-Control'), /no-cache/);
    const index = verifyPublicFile(await res.text(), 'index.json');
    assert.equal(index.schema, 2);
    assert.ok(Array.isArray(index.rules));
    const names = new Map();
    for (const r of index.rules) {
        if (names.has(r.sourceId)) assert.equal(r.sourceName, names.get(r.sourceId), '同一来源的名称必须一致');
        names.set(r.sourceId, r.sourceName);
    }
    // Git 不保留空文件夹。全部下架后本地可能还有空的 rules/，远端检出时则没有。
    const entries = readdirSync('dist').sort();
    assert.deepEqual(entries.filter(f => f !== 'rules'), ['_headers', 'client', 'index.json']);
    const expectedRuleFiles = index.rules.flatMap(r => [r.path, ...(r.history || []).map(h => h.path)]).sort();
    assert.equal(new Set(expectedRuleFiles).size, expectedRuleFiles.length);
    const actual = entries.includes('rules') ? readdirSync('dist/rules').map(f => 'rules/' + f) : [];
    assert.deepEqual(actual.sort(), expectedRuleFiles);
    assert.deepEqual(readdirSync('dist/client').sort(), ['haikuo-public.json']);
    assert.equal(index.client.path, 'client/haikuo-public.json');
    const clientData = Buffer.from(await (await run('/' + index.client.path)).arrayBuffer());
    assert.equal(createHash('sha256').update(clientData).digest('hex'), index.client.sha256);
    assert.equal(clientData.length, index.client.size);
    const clientPkg = verifyPublicFile(clientData, index.client.path);
    assert.equal(clientPkg.title, '海阔仓库公开版');
    assert.equal(clientPkg.author, 'R');
    assert.equal(clientPkg.version, index.client.version);
    const lib = JSON.parse(clientPkg.pages).find(p => p.path === 'hk_lib').rule;
    const embedded = /builtIn = (\{[^\r\n]*\});/.exec(lib);
    assert.ok(embedded, '找不到内置目录');
    const {client, ...manifest} = index;
    assert.deepEqual(JSON.parse(embedded[1]), manifest, '公开版内置目录与发布目录不一致');
    const exemptions = loadPublicExemptions();
    for (const r of index.rules) {
        const data = Buffer.from(await (await run('/' + r.path)).arrayBuffer());
        assert.equal(createHash('sha256').update(data).digest('hex'), r.sha256);
        assert.equal(data.length, r.size);
        const rule = verifyPublicFile(data, r.path, exemptions);
        for (const k of ['author', 'title', 'version']) assert.equal(rule[k], r[k]);
        assert.equal(typeof rule.find_rule, 'string');
        assert.ok(rule.find_rule.trim());
        let previous = r.version;
        for (const h of r.history || []) {
            assert.ok(Number.isInteger(h.version) && h.version >= 0 && h.version < previous);
            previous = h.version;
            assert.equal(h.path, 'rules/' + r.id.replace('/', '-') + '-v' + h.version + '.json');
            const hData = Buffer.from(await (await run('/' + h.path)).arrayBuffer());
            assert.equal(createHash('sha256').update(hData).digest('hex'), h.sha256);
            assert.equal(hData.length, h.size);
            const hRule = verifyPublicFile(hData, h.path, exemptions);
            assert.equal(hRule.title, r.title);
            assert.equal(hRule.author, r.author);
            assert.equal(hRule.version, h.version);
            assert.equal(typeof hRule.find_rule, 'string');
            assert.ok(hRule.find_rule.trim());
        }
    }
});
