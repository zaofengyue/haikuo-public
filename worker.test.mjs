import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import worker from './worker.mjs';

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
test('公开只读服务限制路径、方法与查询参数，禁用默认域名预览', async () => {
    const conf = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
    assert.equal(conf.assets.run_worker_first, true);
    assert.equal(conf.preview_urls, false);
    assert.equal(conf.workers_dev, false);
    const n = reads;
    assert.equal((await run('/index.json?key=1')).status, 404);
    assert.equal((await run('/index.json', 'POST')).status, 405);
    assert.equal((await run('/.dev.vars')).status, 404);
    assert.equal((await run('/client/haikuo-v2.json')).status, 404);
    assert.equal(reads, n);
    assert.equal((await run('/rules/absent.json')).status, 404);
    assert.equal(await (await run('/index.json', 'HEAD')).text(), '');
});
test('公开目录和实际发布文件一一对应，不含私有域名或凭据', async () => {
    const res = await run('/index.json');
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('haik.zaofengyue.com'));
    assert.ok(!text.includes('HK_READ_TOKEN'));
    const index = JSON.parse(text);
    assert.equal(index.schema, 2);
    assert.ok(index.rules.length);
    assert.deepEqual(readdirSync('dist').sort(), ['client', 'index.json', 'rules']);
    const expectedRuleFiles = index.rules.flatMap(r => [r.path, ...(r.history || []).map(h => h.path)]).sort();
    assert.deepEqual(readdirSync('dist/rules').map(f => 'rules/' + f).sort(), expectedRuleFiles);
    assert.deepEqual(readdirSync('dist/client').sort(), ['haikuo-public.json']);
    assert.equal(index.client.path, 'client/haikuo-public.json');
    const clientData = Buffer.from(await (await run('/' + index.client.path)).arrayBuffer());
    assert.equal(createHash('sha256').update(clientData).digest('hex'), index.client.sha256);
    assert.equal(clientData.length, index.client.size);
    assert.ok(!clientData.toString('utf8').includes('haik.zaofengyue.com'));
    const clientPkg = JSON.parse(clientData);
    assert.equal(clientPkg.title, '海阔仓库公开版');
    assert.equal(clientPkg.author, 'R');
    assert.equal(clientPkg.version, index.client.version);
    const lib = JSON.parse(clientPkg.pages).find(p => p.path === 'hk_lib').rule;
    const embedded = /builtIn = (\{[^\r\n]*\});/.exec(lib);
    assert.ok(embedded, '找不到内置目录');
    const {client, ...manifest} = index;
    assert.deepEqual(JSON.parse(embedded[1]), manifest, '公开版内置目录与发布目录不一致');
    for (const r of index.rules) {
        const data = Buffer.from(await (await run('/' + r.path)).arrayBuffer());
        assert.equal(createHash('sha256').update(data).digest('hex'), r.sha256);
        assert.equal(data.length, r.size);
        const rule = JSON.parse(data);
        for (const k of ['author', 'title', 'version']) assert.equal(rule[k], r[k]);
        assert.equal(typeof rule.find_rule, 'string');
        assert.ok(rule.find_rule.trim());
        for (const h of r.history || []) {
            const hData = Buffer.from(await (await run('/' + h.path)).arrayBuffer());
            assert.equal(createHash('sha256').update(hData).digest('hex'), h.sha256);
            assert.equal(hData.length, h.size);
            const hRule = JSON.parse(hData);
            assert.equal(hRule.title, r.title);
            assert.equal(hRule.author, r.author);
            assert.equal(hRule.version, h.version);
        }
    }
});
