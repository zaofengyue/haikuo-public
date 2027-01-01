import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {applyPublicJob, assertPublicHygiene} from './apply_public_job.mjs';

const sha = buf => createHash('sha256').update(buf).digest('hex');

function makeTempRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'haikuo-pub-test-'));
    cpSync(new URL('../dist', import.meta.url), join(dir, 'dist'), {recursive: true});
    // 测试使用与 dist 配套的发布清单，保留已有正文与归档的授权。
    const release = new URL('../public-release.json', import.meta.url);
    if (existsSync(release)) cpSync(release, join(dir, 'public-release.json'));
    return dir;
}

function releaseBytes(root) {
    const path = join(root, 'public-release.json');
    return existsSync(path) ? readFileSync(path) : null;
}

function makeRule(title, author, version, extra = {}) {
    const buf = Buffer.from(JSON.stringify({title, author, version, find_rule: 'js:setResult([]);', ...extra}));
    return {buf, size: buf.length, sha256: sha(buf)};
}

function assertBuiltInMatchesIndex(distDir) {
    const index = JSON.parse(readFileSync(join(distDir, 'index.json'), 'utf8'));
    const clientBuf = readFileSync(join(distDir, index.client.path));
    assert.equal(clientBuf.length, index.client.size);
    assert.equal(sha(clientBuf), index.client.sha256);
    const clientPkg = JSON.parse(clientBuf.toString('utf8'));
    const lib = JSON.parse(clientPkg.pages).find(p => p.path === 'hk_lib').rule;
    const match = /builtIn = (\{[^\r\n]*\});/.exec(lib);
    assert.ok(match, 'missing builtIn');
    const {client, ...manifest} = index;
    assert.deepEqual(JSON.parse(match[1]), manifest);
    const validator = ['validClient', 'manifestError'].map(name =>
        new RegExp('^function ' + name + '\\([^]*?\\n\\}', 'm').exec(lib)[0]).join('\n');
    const error = runInNewContext(validator + '\nmanifestError(doc)', {
        doc: index, clientPath: index.client.path, publicMode: true
    }, {timeout: 1000});
    assert.equal(error, '', error);
    return {index, clientPkg};
}

test('新增公开规则转换 sourceName 为官方仓库，不改变客户端版本，并写入仓库根目录 public-release.json', () => {
    const root = makeTempRepo();
    try {
        const distDir = join(root, 'dist');
        const beforeIdx = JSON.parse(readFileSync(join(distDir, 'index.json'), 'utf8'));
        const beforeClientVer = beforeIdx.client.version;
        const rule = makeRule('全新测试规则', '作者甲', 1);
        const job = {
            job_id: randomUUID(),
            source_commit: 'personal-index:v25->public-index:v20',
            items: [{
                rule_id: 'fresh-demo',
                action: 'publish',
                title: '全新测试规则',
                author: '作者甲',
                category: '工具',
                note: '测试简介',
                changelog: '首版公开',
                version: 1,
                size: rule.size,
                sha256: rule.sha256
            }]
        };
        const res = applyPublicJob(distDir, job, new Map([['fresh-demo', rule.buf]]));
        assert.equal(res.changed, true);
        assert.equal(res.indexVersion, beforeIdx.version + 1);

        const {index, clientPkg} = assertBuiltInMatchesIndex(distDir);
        assert.equal(index.client.version, beforeClientVer);
        assert.equal(clientPkg.version, beforeClientVer);

        const entry = index.rules.find(r => r.id === 'r/fresh-demo');
        assert.ok(entry);
        assert.equal(entry.sourceId, 'r');
        assert.equal(entry.sourceName, '官方仓库');
        assert.equal(entry.author, '作者甲');
        assert.equal(entry.submitted, undefined);
        assert.ok(!existsSync(join(distDir, 'public-release.json')), 'public-release.json 不能放进 dist');
        const manifest = JSON.parse(readFileSync(join(root, 'public-release.json'), 'utf8'));
        assert.equal(manifest.indexVersion, index.version);
        assert.equal(manifest.rules.length, index.rules.length);
        assert.ok(index.rules.every(r => r.sourceName === '官方仓库'));
        assert.equal(res.verify.indexSha256, sha(readFileSync(join(distDir, 'index.json'))));
        assert.ok(res.verify.checks.some(c => c.path === index.client.path));
        assert.ok(manifest.rules.some(r => r.rule_id === 'fresh-demo' && r.sourceName === '官方仓库'));

        // 幂等重跑同一快照不重复升版
        const retry = applyPublicJob(distDir, job, new Map());
        assert.equal(retry.changed, false);
        assert.equal(retry.indexVersion, res.indexVersion);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

test('更新规则保留最多 3 个历史版本，下架规则删除正文与全部归档', () => {
    const root = makeTempRepo();
    try {
        const distDir = join(root, 'dist');
        publishSample(distDir, 1);
        const baseIdx = JSON.parse(readFileSync(join(distDir, 'index.json'), 'utf8'));
        const existing = baseIdx.rules.find(r => r.id === 'r/test-archive-demo');
        assert.ok(existing);
        let currentVer = existing.version;
        for (let step = 1; step <= 4; step++) {
            const nextVer = currentVer + step;
            const rule = makeRule(existing.title, existing.author, nextVer);
            const res = applyPublicJob(distDir, {
                job_id: randomUUID(),
                source_commit: `test:step-${step}`,
                items: [{
                    rule_id: 'test-archive-demo',
                    action: 'publish',
                    title: existing.title,
                    author: existing.author,
                    category: existing.category,
                    note: existing.note,
                    version: nextVer,
                    size: rule.size,
                    sha256: rule.sha256
                }]
            }, new Map([['test-archive-demo', rule.buf]]));
            assert.equal(res.changed, true);
        }
        const {index} = assertBuiltInMatchesIndex(distDir);
        const updated = index.rules.find(r => r.id === 'r/test-archive-demo');
        assert.equal(updated.sourceName, '官方仓库');
        assert.equal(updated.history.length, 3);
        const oldestArchived = `rules/r-test-archive-demo-v${existing.version}.json`;
        assert.equal(existsSync(join(distDir, oldestArchived)), false, '超过 3 个的旧归档应被清理');
        for (const h of updated.history) {
            assert.equal(existsSync(join(distDir, h.path)), true);
        }

        // 下架规则
        const removed = applyPublicJob(distDir, {
            job_id: randomUUID(),
            source_commit: 'test:remove',
            items: [{
                rule_id: 'test-archive-demo',
                action: 'remove',
                version: updated.version,
                sha256: updated.sha256
            }]
        }, new Map());
        assert.equal(removed.changed, true);
        const afterRemove = assertBuiltInMatchesIndex(distDir).index;
        assert.equal(afterRemove.rules.some(r => r.id === 'r/test-archive-demo'), false);
        assert.equal(existsSync(join(distDir, 'rules/r-test-archive-demo.json')), false);
        for (const h of updated.history) {
            assert.equal(existsSync(join(distDir, h.path)), false);
        }
        const manifest = JSON.parse(readFileSync(join(root, 'public-release.json'), 'utf8'));
        assert.equal(manifest.rules.some(r => r.rule_id === 'test-archive-demo'), false);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});

test('拒绝 SHA 不符、敏感凭据、私有标识与同名异 ID 规则', () => {
    const root = makeTempRepo();
    try {
        const distDir = join(root, 'dist');
        const clean = makeRule('安全测试', '作者', 1);
        assert.throws(() => applyPublicJob(distDir, {
            job_id: randomUUID(),
            items: [{rule_id: 'bad-sha', action: 'publish', title: '安全测试', author: '作者', category: '工具', note: 'n', version: 1, size: clean.size, sha256: '0'.repeat(64)}]
        }, new Map([['bad-sha', clean.buf]])), /SHA-256/);

        const leaky = makeRule('泄露测试', '作者', 1, {comment: 'Authorization: Bearer abcdefghijklmnopqrstuvwx'});
        assert.throws(() => applyPublicJob(distDir, {
            job_id: randomUUID(),
            items: [{rule_id: 'leak-1', action: 'publish', title: '泄露测试', author: '作者', category: '工具', note: 'n', version: 1, size: leaky.size, sha256: leaky.sha256}]
        }, new Map([['leak-1', leaky.buf]])), /Bearer/);

        const customForbidden = makeRule('私域测试', '作者', 1, {comment: 'https://private.example.invalid/x'});
        assert.throws(() => applyPublicJob(distDir, {
            job_id: randomUUID(),
            items: [{rule_id: 'leak-2', action: 'publish', title: '私域测试', author: '作者', category: '工具', note: 'n', version: 1, size: customForbidden.size, sha256: customForbidden.sha256}]
        }, new Map([['leak-2', customForbidden.buf]]), {extraForbidden: ['private.example.invalid']}), /禁用私有标识/);

        publishSample(distDir, 1);
        const dupTitle = makeRule('临时归档测试', '作者', 1);
        assert.throws(() => applyPublicJob(distDir, {
            job_id: randomUUID(),
            items: [{rule_id: 'other-id', action: 'publish', title: '临时归档测试', author: '作者', category: '动漫', note: 'n', version: 1, size: dupTitle.size, sha256: dupTitle.sha256}]
        }, new Map([['other-id', dupTitle.buf]])), /同名规则/);
        publishSample(distDir,1,{rule_id:'independent',allow_same_title:true});
        publishSample(distDir,2,{rule_id:'independent',allow_same_title:true});
        publishSample(distDir,3);
        const same=JSON.parse(readFileSync(join(distDir,'index.json'))).rules.filter(r=>r.title==='临时归档测试');
        assert.deepEqual(same.map(r=>[r.id,r.version,r.history[0].path]),[
            ['r/test-archive-demo',3,'rules/r-test-archive-demo-v1.json'],
            ['r/independent',2,'rules/r-independent-v1.json']
        ]);
        assert.ok(same.every(r=>!('allow_same_title' in r)));
        assertBuiltInMatchesIndex(distDir);
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
});


function publishSample(dist, version, extra = {}, options = {}) {
    const title = '临时归档测试', author = '作者';
    const {buf, size, sha256} = makeRule(title, author, version, {comment: '内容' + version});
    const item = {rule_id: 'test-archive-demo', action: 'publish', title, author, category: '工具',
        note: '说明', version, size, sha256, ...extra};
    return applyPublicJob(dist, {job_id: randomUUID(), items: [item]}, {[item.rule_id]: buf}, options);
}

test('下架脚本回传删除前的真实 Git 提交，推送后重跑仍引用同一版本',t=>{
    const root=makeTempRepo(),dist=join(root,'dist');
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    publishSample(dist,1);
    const item=JSON.parse(readFileSync(join(dist,'index.json'))).rules.find(r=>r.id==='r/test-archive-demo');
    const job={job_id:randomUUID(),items:[{action:'remove',rule_id:'test-archive-demo',version:1,sha256:item.sha256}]};
    const env={...process.env,JOB_ID:job.job_id,SUBMIT_API_URL:'https://mock.invalid',PUBLIC_SYNC_TOKEN:'test-only'};
    for(const name of ['GIT_DIR','GIT_INDEX_FILE','GIT_WORK_TREE','GIT_COMMON_DIR']) delete env[name];
    const options={cwd:root,env,encoding:'utf8'};
    const git=(...args)=>execFileSync('git',args,options).trim();
    git('init','-q','--object-format=sha1');
    function commit(){
        git('add','-f','--','dist','public-release.json');
        git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false',
            '-c','core.hooksPath=.no-hooks','commit','-qm','fixture');
        return git('rev-parse','HEAD');
    }
    const before=commit();
    const script=fileURLToPath(new URL('./apply_public_job.mjs',import.meta.url));
    writeFileSync(join(root,'mock.mjs'),`
        import {writeFileSync} from 'node:fs';
        globalThis.fetch=async(url,opts)=>{
            if(url.startsWith('https://mock.invalid/internal/public/job?'))return Response.json({
                ok:true,job:${JSON.stringify(job)},claim_id:'${randomUUID()}',forbiddenHosts:['private.invalid']});
            if(url!=='https://mock.invalid/internal/public/ack')throw Error('unexpected URL');
            writeFileSync('ack.json',opts.body);
            return Response.json({ok:true});
        };
    `);
    const run=(...args)=>execFileSync(process.execPath,['--import','./mock.mjs',script,...args],options);
    run('apply');
    assert.notEqual(commit(),before);
    run('apply');
    run('ack',job.job_id,'published');
    assert.equal(JSON.parse(readFileSync(join(root,'ack.json'))).archive_commit,before);
    run('ack',job.job_id,'failed');
    assert.equal(JSON.parse(readFileSync(join(root,'ack.json'))).archive_commit,undefined);
});

test('全局回滚使用历史正文升版，重试不重复升版，下架保留最高版本', t => {
    const root = makeTempRepo();
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dist = join(root, 'dist');
    const current = () => assertBuiltInMatchesIndex(dist).index.rules.find(r => r.id === 'r/test-archive-demo');
    publishSample(dist, 8);
    const ten = publishSample(dist, 10);
    const prev = current(), h = prev.history[0];
    const item = {rule_id: 'test-archive-demo', action: 'rollback', version: 10, sha256: prev.sha256,
        history_version: h.version, history_sha256: h.sha256};
    const job = {job_id: randomUUID(), items: [item]};
    assert.throws(() => applyPublicJob(dist, {...job, items: [{...item, history_sha256: 'a'.repeat(64)}]}, {}), /回滚目标/);
    const restored = applyPublicJob(dist, job, {});
    const now = current();
    assert.equal(now.version, 11);
    assert.equal(restored.indexVersion, ten.indexVersion + 1);
    const body = JSON.parse(readFileSync(join(dist, now.path)));
    assert.equal(body.comment, '内容8');
    assert.equal(body.version, 11);
    assert.equal(now.history[0].version, 10);
    assert.equal(applyPublicJob(dist, job, {}).changed, false);
    assert.equal(current().version, 11);
    const remove = {job_id: randomUUID(), items: [{rule_id: item.rule_id, action: 'remove', version: 11}]};
    for (const sha256 of [undefined, prev.sha256]) {
        remove.items[0].sha256 = sha256;
        assert.throws(() => applyPublicJob(dist, remove, {}), /SHA-256/);
    }
    remove.items[0].sha256 = now.sha256;
    assert.throws(()=>applyPublicJob(dist,remove,{}, {archiveCommit:'main'}),/Git 提交无效/);
    const archiveCommit='1'.repeat(40);
    const removed = applyPublicJob(dist, remove, {},{archiveCommit});
    assert.equal(removed.verify.archiveCommit,archiveCommit);
    const retry=applyPublicJob(dist, remove, {},{archiveCommit:'2'.repeat(40)});
    assert.deepEqual(retry.verify.removed, removed.verify.removed);
    assert.equal(retry.verify.archiveCommit,archiveCommit);
    assert.equal(retry.changed,false);
    assert.throws(() => publishSample(dist, 8), /高于 v11/);
    assert.throws(() => publishSample(dist, 11), /高于 v11/);
    publishSample(dist, 12);
    assert.equal(current().version, 12);
});

test('元数据及最终成品都须通过私域检查，失败时不写入', t => {
    const root = makeTempRepo();
    const originalRelease = releaseBytes(root);
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dist = join(root, 'dist');
    const before = readFileSync(join(dist, 'index.json'));
    for (const field of ['note', 'changelog', 'category']) {
        assert.throws(() => publishSample(dist, 1, {[field]: 'https://private.example.invalid/'},
            {extraForbidden: ['private.example.invalid']}), /禁用私有标识/);
    }
    assert.deepEqual(readFileSync(join(dist, 'index.json')), before);
    assert.deepEqual(releaseBytes(root), originalRelease);
    assert.equal(existsSync(join(dist, 'rules/r-test-archive-demo.json')), false);
});

test('递归检查内嵌 pages：拦截转义固定凭据，放行动态拼接写法', t => {
    const root = makeTempRepo();
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dist = join(root, 'dist');

    const bad = makeRule('子页硬编码凭据', '作者', 1, {
        pages: JSON.stringify([{path: 'p0', name: '页', rule: 'js:var h = {"Cookie": "SESSDATA=secret123456789"};'}])
    });
    assert.throws(() => applyPublicJob(dist, {
        job_id: randomUUID(),
        items: [{rule_id: 'nested-bad', action: 'publish', title: '子页硬编码凭据', author: '作者', category: '工具', note: '说明', version: 1, size: bad.size, sha256: bad.sha256}]
    }, new Map([['nested-bad', bad.buf]])), /固定凭据/);

    const dyn = makeRule('子页动态拼接', '作者', 1, {
        pages: JSON.stringify([{path: 'p0', name: '页', rule: 'js:var h = {"Cookie": "sid=" + getVar("tk")};'}])
    });
    const res = applyPublicJob(dist, {
        job_id: randomUUID(),
        items: [{rule_id: 'nested-dyn', action: 'publish', title: '子页动态拼接', author: '作者', category: '工具', note: '说明', version: 1, size: dyn.size, sha256: dyn.sha256}]
    }, new Map([['nested-dyn', dyn.buf]]));
    assert.equal(res.changed, true);
});

test('结构化凭据禁止公开，预检不会改写目录、归档、发布清单或客户端', t => {
    const root = makeTempRepo();
    const originalRelease = releaseBytes(root);
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dist = join(root, 'dist');
    const before = readFileSync(join(dist, 'index.json'));
    const client = join(dist, JSON.parse(before).client.path);
    const original = readFileSync(client);
    const dummy = 'DUMMY_TEST_VALUE_ONLY';
    for (const extra of [
        {api_key: dummy}, {headers: {'X-API-Key': dummy}}, {options: {apiKey: 'x'}},
        {pages: JSON.stringify([{config: JSON.stringify({client_secret: dummy}, null, 2)}], null, 2)},
        {settings: [{authorization: dummy}]}, {refreshToken: dummy}
    ]) {
        const rule = makeRule('凭据测试', '作者', 1, extra);
        const item = {rule_id: 'test-sensitive', action: 'publish', title: '凭据测试', author: '作者',
            version: 1, note: '说明', category: '工具', size: rule.size, sha256: rule.sha256};
        assert.throws(() => applyPublicJob(dist, {job_id: randomUUID(), items: [item]},
            {[item.rule_id]: rule.buf}), err => /固定凭据/.test(err.message) && !err.message.includes(dummy));
        assert.throws(() => assertPublicHygiene(rule.buf, 'test.json'), /固定凭据/);
    }
    assert.doesNotThrow(() => assertPublicHygiene(JSON.stringify({api_key: '', token: null, key: '普通键', tokenCount: 3}), 'ok.json'));
    assert.deepEqual(readFileSync(join(dist, 'index.json')), before);
    assert.deepEqual(readFileSync(client), original);
    assert.deepEqual(releaseBytes(root), originalRelease);
    assert.equal(existsSync(join(dist, 'rules/r-test-sensitive.json')), false);
});

test('精确哈希白名单写入 public-release.json，仅放行匹配快照并在下架后自动清理', t => {
    const root = makeTempRepo();
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dist = join(root, 'dist');
    const previous = JSON.parse(releaseBytes(root) || '{}').exemptions || [];
    const dummySecret = 'DUMMY_OFFICIAL_CLIENT_CONSTANT_12345';
    const literal = `"client_secret": "${dummySecret}"`;
    const matchSha = createHash('sha256').update(literal).digest('hex');
    const rule = makeRule('官方常量', '作者', 1, {pages: JSON.stringify([{rule: `const p = {${literal}};`}])});
    const item = {rule_id: 'official', action: 'publish', title: '官方常量', author: '作者',
        version: 1, note: '说明', category: '工具', size: rule.size, sha256: rule.sha256};
    const ex = {rule_id: 'official', version: 1, rule_sha256: rule.sha256, path: 'pages[0].rule', match_sha256: matchSha};

    // 无白名单拦截
    assert.throws(() => applyPublicJob(dist, {job_id: randomUUID(), items: [item]}, new Map([['official', rule.buf]])), /固定凭据/);
    // 有白名单放行并写入 public-release.json（仅哈希）
    const job = {job_id: randomUUID(), items: [item]};
    const res = applyPublicJob(dist, job, new Map([['official', rule.buf]]), {exemptions: [ex]});
    const saved = releaseBytes(root);
    assert.throws(() => applyPublicJob(dist, job, new Map(), {exemptions: []}), /固定凭据/);
    assert.deepEqual(releaseBytes(root), saved);
    assert.equal(applyPublicJob(dist, job, new Map(), {exemptions: [ex]}).changed, false);
    assert.equal(res.changed, true);
    const manifest = JSON.parse(readFileSync(join(root, 'public-release.json'), 'utf8'));
    assert.deepEqual(manifest.exemptions.filter(e => e.rule_id === 'official'), [ex]);
    assert.ok(!JSON.stringify(manifest).includes(dummySecret));
    // 当前文件与归档命名均通过校验；改路径或夹带其他凭据立即失败
    assert.doesNotThrow(() => assertPublicHygiene(rule.buf, 'rules/r-official.json', [], manifest.exemptions));
    assert.doesNotThrow(() => assertPublicHygiene(rule.buf, 'rules/r-official-v1.json', [], manifest.exemptions));
    assert.throws(() => assertPublicHygiene(rule.buf, 'rules/r-other.json', [], manifest.exemptions), /固定凭据/);
    const withExtra = makeRule('官方常量', '作者', 1, {
        pages: JSON.stringify([{rule: `const p = {${literal}};`}]),
        api_key: 'EXTRA_DUMMY_VALUE'
    });
    assert.throws(() => assertPublicHygiene(withExtra.buf, 'rules/r-official.json', [], manifest.exemptions), /固定凭据/);

    // 下架规则后自动清理对应白名单
    applyPublicJob(dist, {
        job_id: randomUUID(),
        items: [{rule_id: 'official', action: 'remove', title: '官方常量', author: '作者', version: 1, sha256: rule.sha256}]
    }, new Map());
    const afterRemove = JSON.parse(readFileSync(join(root, 'public-release.json'), 'utf8'));
    assert.deepEqual(afterRemove.exemptions || [], previous);
});

test('精确指纹也不能豁免其他凭据或硬性拦截项', () => {
    for (const key of ['Cookie', 'password', 'access_token', 'authorization', 'api_key', 'clientSecret', 'client-secret']) {
        const literal = key + ': "DUMMY_VALUE_SAMPLE"';
        const rule = makeRule('示例', '作者', 1, {find_rule: 'js:const x = {' + literal + '};'});
        const forged = {rule_id: 'demo', version: 1, rule_sha256: rule.sha256, path: 'find_rule', match_sha256: sha(literal)};
        assert.throws(() => assertPublicHygiene(rule.buf, 'rules/r-demo.json', [], [forged]), /固定凭据/);
    }
    const literal = 'client_secret: "Bearer ' + 'x'.repeat(24) + '"';
    const rule = makeRule('示例', '作者', 1, {find_rule: 'js:const x = {' + literal + '};'});
    assert.throws(() => assertPublicHygiene(rule.buf, 'rules/r-demo.json', [], [{
        rule_id: 'demo', version: 1, rule_sha256: rule.sha256, path: 'find_rule', match_sha256: sha(literal)
    }]), /Bearer/);
});

test('回滚需要新正文的独立授权，历史授权仅保留给归档', t => {
    const root = makeTempRepo();
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dist = join(root, 'dist');
    const literal = 'client_secret: "DUMMY_VALUE_SAMPLE"';
    const demo = {rule_id: 'test-restore', title: '回滚常量', author: '示例', category: '工具', note: '说明'};
    const rule = v => makeRule(demo.title, demo.author, v, v === 2 ? {} : {find_rule: 'js:const x = {' + literal + '};'});
    const grant = v => ({rule_id: demo.rule_id, version: v, rule_sha256: rule(v).sha256,
        path: 'find_rule', match_sha256: sha(literal)});
    for (const version of [1, 2]) {
        const {buf, size, sha256} = rule(version);
        const item = {...demo, action: 'publish', version, size, sha256};
        applyPublicJob(dist, {job_id: randomUUID(), items: [item]}, new Map([[demo.rule_id, buf]]),
            {exemptions: version === 1 ? [grant(1)] : []});
    }
    const item = {...demo, action: 'rollback', version: 2, sha256: rule(2).sha256,
        history_version: 1, history_sha256: rule(1).sha256, rollback_sha256: rule(3).sha256};
    const job = {job_id: randomUUID(), items: [item]};
    const run = exemptions => applyPublicJob(dist, job, new Map(), {exemptions});
    assert.throws(() => run([grant(1)]), /固定凭据/);
    assert.throws(() => run([{...grant(3), rule_sha256: rule(1).sha256}]), /固定凭据/);
    assert.equal(run([grant(3)]).changed, true);
    assert.deepEqual(JSON.parse(releaseBytes(root)).exemptions.filter(e => e.rule_id === demo.rule_id), [grant(1), grant(3)]);
    assert.throws(() => run([]), /固定凭据/);
    assert.equal(run([grant(3)]).changed, false);
});

test('直接推送与后台发布都只允许 hk_lib 声明一次固定投稿地址', () => {
    const path = 'client/haikuo-public.json';
    const raw = readFileSync(new URL('../dist/' + path, import.meta.url), 'utf8');
    const url = 'https://submit.zaofengyue.com/submit';
    const client = JSON.parse(raw);
    const pages = JSON.parse(client.pages);
    const lib = pages.find(p => p.path === 'hk_lib');
    assert.ok(lib.rule.includes('bundledSubmitUrl = "' + url + '"'));
    const pack = list => JSON.stringify({...client, pages: JSON.stringify(list)});
    const invalid = [
        ...['-help', '/help', '?page=1', '#faq'].map(suffix => raw.replace(url, url + suffix)),
        raw.replace(url, 'https://submit.zaofengyue.com/admin'),
        raw.replace('bundledSubmitUrl =', 'otherLink ='),
        pack(pages.map(p => p === lib ? {...p, path: 'hk_other'} : p)),
        pack([...pages, {...lib, rule: ''}]),
        JSON.stringify({...client, note: url}),
        JSON.stringify({...client, note: url}).replace('"note":"https://submit.', '"note":"https://submit\\u002e'),
        JSON.stringify({url})
    ];
    for (const hosts of [[], ['haik.zaofengyue.com', 'submit.zaofengyue.com']]) {
        assert.doesNotThrow(() => assertPublicHygiene(raw, path, hosts));
        for (const data of invalid) {
            assert.throws(() => assertPublicHygiene(data, path, hosts), /禁用私有标识/);
        }
    }
    assert.throws(() => assertPublicHygiene(raw, path, [url]), /禁用私有标识/);
});

test('后台任务发布后投稿入口仍有效，受限域名写入元数据时保持原快照', t => {
    const root = makeTempRepo();
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dist = join(root, 'dist');
    const options = {extraForbidden: ['haik.zaofengyue.com', 'submit.zaofengyue.com']};
    const url = 'https://submit.zaofengyue.com/submit';
    publishSample(dist, 1, {}, options);
    const {index} = assertBuiltInMatchesIndex(dist);
    const client = join(dist, index.client.path);
    const before = readFileSync(client);
    const release = releaseBytes(root);
    assert.ok(before.includes(url));
    assert.throws(() => publishSample(dist, 2, {note: url}, options), /禁用私有标识/);
    assert.deepEqual(readFileSync(client), before);
    assert.deepEqual(releaseBytes(root), release);
    assert.deepEqual(assertBuiltInMatchesIndex(dist).index, index);
});

test('默认拦截私有和投稿域名，扩展列表不能覆盖基础限制', () => {
    for (const path of ['client/haikuo-public.json', 'rules/r-demo.json', 'rules/r-demo-v1.json',
        'dist/index.json', 'public-release.json']) {
        for (const url of ['https://HAIK.zaofengyue.com', 'https://submit.zaofengyue.com/submit']) {
            const data = Buffer.from(JSON.stringify({url}));
            assert.throws(() => assertPublicHygiene(data, path), /禁用私有标识/);
            assert.throws(() => assertPublicHygiene(data, path, ['other.invalid']), /禁用私有标识/);
        }
    }
});
