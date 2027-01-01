import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const MAX_HISTORY = 3;
const SLUG_RE = /^[a-z][a-z0-9-]{0,39}$/;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SHA_RE = /^[a-f0-9]{64}$/;
const COMMIT_RE = /^[a-f0-9]{40}$/;
const SAFE_PATH_RE = /^[a-zA-Z0-9_.\[\]]{1,120}$/;
const RESERVED_TITLES = new Set(['海阔仓库', '海阔仓库公开版']);
const PUBLIC_SUBMIT_URL = 'https://submit.zaofengyue.com/submit';
const SUBMIT_HOST = new URL(PUBLIC_SUBMIT_URL).hostname;
const PRIVATE_TOKEN_NAME_RE = /\b(?:hk_read|internal_sync|public_sync|review_bot|github_dispatch|github_public_dispatch|private_read|admin)_token\b/i;

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const readJSON = file => JSON.parse(readFileSync(file, 'utf8'));

function forbiddenTerms(extra = []) {
    // 直接推送和后台任务都执行基础检查，任务和环境配置只能追加。
    const terms = new Set(['haik.zaofengyue.com', SUBMIT_HOST]);
    for (const term of extra) {
        if (term.trim()) terms.add(term.trim().toLowerCase());
    }
    const apiBase = process.env.SUBMIT_API_URL || '';
    if (apiBase) {
        try { terms.add(new URL(apiBase).host.toLowerCase()); } catch {}
    }
    const envExtra = process.env.FORBIDDEN_PUBLIC_TERMS || '';
    for (const part of envExtra.split(',')) {
        const cleaned = part.trim().toLowerCase();
        if (cleaned) terms.add(cleaned);
    }
    return [...terms];
}

// 只认构建器写在 hk_lib 声明头中的单个常量，不执行客户端脚本。
function hasPublicSubmitLink(text) {
    let client, pages;
    try {
        client = JSON.parse(text);
        pages = JSON.parse(client.pages);
    } catch { return false; }
    if (!Array.isArray(pages) || !Number.isSafeInteger(client.version)) return false;
    const libs = pages.filter(p => p?.path === 'hk_lib');
    if (libs.length !== 1 || typeof libs[0].rule !== 'string') return false;
    const header = `var hkIndex, bundledClientVersion = ${client.version}, bundledTitle = "海阔仓库公开版", ` +
        'bundledHost = "https://hkpub.zaofengyue.com", bundledPublic = true, ' +
        `bundledClientPath = "client/haikuo-public.json", bundledSubmitUrl = "${PUBLIC_SUBMIT_URL}", builtIn = {`;
    return libs[0].rule.startsWith(header);
}

// 只匹配完整字段名，兼容 api_key、apiKey 和 X-API-Key 等写法。
const SENSITIVE_KEYS = new Set([
    'password', 'authorization', 'cookie', 'apikey', 'xapikey', 'apisecret', 'clientsecret',
    'secretkey', 'privatekey', 'token', 'accesstoken', 'refreshtoken', 'authtoken', 'bearertoken',
    'sessiontoken', 'hkreadtoken', 'privatereadtoken', 'internalsynctoken', 'publicsynctoken',
    'reviewbottoken', 'githubdispatchtoken', 'githubpublicdispatchtoken', 'admintoken'
]);

function sensitiveField(key, value) {
    return SENSITIVE_KEYS.has(key.toLowerCase().replace(/[\s_-]/g, '')) &&
        value !== null && value !== false && !(typeof value === 'string' && !value.trim());
}

const FIXED_CREDENTIAL_RE = /(?:["']?\b(?:access[_-]?token|refresh[_-]?token|authorization|cookie|password|(?:x[_-]?)?api[_-]?key|api[_-]?secret|client[_-]?secret)\b["']?)\s*[:=]\s*["'](?!\s*Bearer\s*["'])[a-z0-9+_@/!$.-][^"'\n]{7,}["']/ig;

function shortPath(path) {
    return path.replace(/^\$\.?/, '').replace(/\(json\)/g, '') || 'root';
}

function exemptionId(e) {
    return `${e.rule_id}|${e.version}|${e.rule_sha256}|${e.path}|${e.match_sha256}`;
}

export function normalizeExemptions(list = []) {
    if (!Array.isArray(list)) throw new Error('公开豁免清单格式无效');
    const seen = new Map();
    for (const raw of list) {
        if (!raw || !SLUG_RE.test(raw.rule_id || '') || !Number.isSafeInteger(raw.version) || raw.version < 0 ||
            !SHA_RE.test(raw.rule_sha256 || '') || !SHA_RE.test(raw.match_sha256 || '') ||
            typeof raw.path !== 'string' || !SAFE_PATH_RE.test(raw.path)) {
            throw new Error('公开豁免条目格式无效');
        }
        const clean = {
            rule_id: raw.rule_id,
            version: raw.version,
            rule_sha256: raw.rule_sha256,
            path: raw.path,
            match_sha256: raw.match_sha256
        };
        seen.set(exemptionId(clean), clean);
    }
    return [...seen.values()].sort((a, b) => exemptionId(a).localeCompare(exemptionId(b)));
}

function hasFixedCredential(text, matchedExemptions = []) {
    function scanString(str, loc, parsedVersion) {
        FIXED_CREDENTIAL_RE.lastIndex = 0;
        let m;
        while ((m = FIXED_CREDENTIAL_RE.exec(str)) !== null) {
            const after = str.slice(m.index + m[0].length);
            if (/^\s*\+/.test(after)) continue;
            if (matchedExemptions.length && /^["']?client_secret\b/i.test(m[0])) {
                const mHash = sha256(Buffer.from(m[0], 'utf8'));
                if (matchedExemptions.some(e => e.version === parsedVersion && e.path === loc && e.match_sha256 === mHash)) {
                    continue;
                }
            }
            return true;
        }
        return false;
    }
    function walk(val, path, parsedVersion) {
        if (typeof val === 'string') {
            if (/^\s*[\[{]/.test(val)) {
                let nested;
                try { nested = JSON.parse(val); } catch {}
                if (nested !== undefined) return walk(nested, path + '(json)', parsedVersion);
            }
            return scanString(val, shortPath(path), parsedVersion);
        }
        if (Array.isArray(val)) return val.some((item, i) => walk(item, `${path}[${i}]`, parsedVersion));
        if (val && typeof val === 'object') {
            return Object.entries(val).some(([key, value]) =>
                sensitiveField(key, value) || walk(value, path === '$' ? key : `${path}.${key}`, parsedVersion));
        }
        return false;
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch { return scanString(text, 'root', null); }
    return walk(parsed, '$', parsed?.version);
}

export function assertPublicHygiene(buf, pathLabel, extraForbidden = [], exemptions = []) {
    const text = buf.toString('utf8');
    if (/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/i.test(text)) {
        throw new Error(pathLabel + ' 包含疑似 Bearer 凭据');
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
        throw new Error(pathLabel + ' 包含疑似私钥');
    }
    if (/(?:[a-z]:[\\/]+(?:users|123 download)[\\/]|\/Users\/[^/]+\/|\/home\/[^/]+\/(?:Desktop|Documents)\/)/i.test(text)) {
        throw new Error(pathLabel + ' 包含本机路径');
    }
    if (PRIVATE_TOKEN_NAME_RE.test(text)) {
        throw new Error(pathLabel + ' 包含私有令牌标识');
    }
    const digest = sha256(buf);
    const matched = exemptions.length ? normalizeExemptions(exemptions).filter(e =>
        e.rule_sha256 === digest &&
        (pathLabel === `rules/r-${e.rule_id}.json` || pathLabel === `rules/r-${e.rule_id}-v${e.version}.json`)
    ) : [];
    if (/\b(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{22,})/i.test(text) || hasFixedCredential(text, matched)) {
        throw new Error(pathLabel + ' 包含疑似固定凭据');
    }
    // pages 也是 JSON 字符串，检查域名时同时处理多层序列化的 Unicode 转义。
    const raw = text.toLowerCase();
    const lower = raw.replace(/\\+u([0-9a-f]{4})/g, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16))).toLowerCase();
    for (const term of forbiddenTerms(extraForbidden)) {
        const at = lower.indexOf(term);
        if (at < 0 && !raw.includes(term)) continue;
        if (term === SUBMIT_HOST && pathLabel === 'client/haikuo-public.json' &&
            at === lower.lastIndexOf(term) && text.includes(PUBLIC_SUBMIT_URL) && hasPublicSubmitLink(text)) continue;
        throw new Error(pathLabel + ' 包含禁用私有标识');
    }
}

function validateLabel(val) {
    return typeof val === 'string' && !!val.trim() && val === val.trim() &&
        val.length < 512 && !/[<>\r\n￥]/.test(val);
}

function validatePublishItem(item, buf, extraForbidden = [], exemptions = []) {
    if (!item || item.action !== 'publish' || typeof item.rule_id !== 'string' || !SLUG_RE.test(item.rule_id)) {
        throw new Error('无效的发布条目 rule_id');
    }
    if (!Buffer.isBuffer(buf) || !buf.length || buf.length > 1048576) {
        throw new Error(`规则 ${item.rule_id} 正文大小异常`);
    }
    if (buf.length !== item.size || sha256(buf) !== item.sha256) {
        throw new Error(`规则 ${item.rule_id} 字节数或 SHA-256 与任务快照不符`);
    }
    assertPublicHygiene(buf, `rules/r-${item.rule_id}.json`, extraForbidden, exemptions);
    const rule = JSON.parse(buf.toString('utf8'));
    if (rule.title !== item.title || rule.author !== item.author || rule.version !== item.version ||
        typeof rule.find_rule !== 'string' || !rule.find_rule.trim() ||
        !Number.isInteger(rule.version) || rule.version < 0 || rule.version > 2147483647 ||
        RESERVED_TITLES.has(item.title) ||
        [item.title, item.author, item.note, item.category].some(v => !validateLabel(v)) ||
        (item.changelog && (typeof item.changelog !== 'string' || !item.changelog.trim() ||
            item.changelog.length >= 512 || /[<>\r￥]/.test(item.changelog)))) {
        throw new Error(`规则 ${item.rule_id} 元数据无效或与正文不一致`);
    }
}

function readReleaseManifest(manifestPath) {
    if (!existsSync(manifestPath)) return {schema: 1, updatedAt: null, indexVersion: null, lastJobId: null, sourceCommit: null, rules: []};
    const doc = readJSON(manifestPath);
    if (!doc || doc.schema !== 1 || !Array.isArray(doc.rules)) {
        throw new Error('public-release.json 格式无效');
    }
    return doc;
}

function rollbackItem(item, prev, dist) {
    const h = (prev.history || []).find(x => x.version === item.history_version && x.sha256 === item.history_sha256);
    if (!h || h.version >= prev.version || prev.version >= 2147483647) throw new Error('回滚目标已变化或版本号超限');
    const raw = readFileSync(join(dist, h.path));
    const rule = JSON.parse(raw);
    if (raw.length !== h.size || sha256(raw) !== h.sha256 || rule.version !== h.version ||
        rule.title !== prev.title || rule.author !== prev.author) throw new Error('历史正文校验失败');
    const version = prev.version + 1;
    const buf = Buffer.from(JSON.stringify({...rule, version}));
    const digest = sha256(buf);
    if (item.rollback_sha256 && item.rollback_sha256 !== digest) throw new Error('回滚目标正文摘要不一致');
    return {buf, item: {...item, action: 'publish', version, size: buf.length, sha256: digest,
        title: prev.title, author: prev.author, category: prev.category, note: prev.note,
        changelog: '恢复公开历史 v' + h.version + ' 的内容'}};
}

function checkArtifacts(dist, index, indexBuf, clientBuf, releaseBuf, writes, extraForbidden, exemptions = []) {
    assertPublicHygiene(indexBuf, 'dist/index.json', extraForbidden);
    assertPublicHygiene(clientBuf, index.client.path, extraForbidden);
    if (releaseBuf) assertPublicHygiene(releaseBuf, 'public-release.json', extraForbidden);
    if (clientBuf.length !== index.client.size || sha256(clientBuf) !== index.client.sha256) {
        throw new Error('公开版客户端校验失败');
    }
    for (const r of index.rules) {
        for (const meta of [r, ...(r.history || [])]) {
            const buf = writes.get(meta.path) ?? readFileSync(join(dist, meta.path));
            if (buf.length !== meta.size || sha256(buf) !== meta.sha256) throw new Error('公开规则校验失败 ' + meta.path);
            assertPublicHygiene(buf, meta.path, extraForbidden, exemptions);
        }
    }
}

export function applyPublicJob(distDir, job, fileBuffers, {manifestPath, extraForbidden = [], exemptions = [], archiveCommit} = {}) {
    if (archiveCommit !== undefined && !COMMIT_RE.test(archiveCommit)) throw new Error('下架前的 Git 提交无效');
    if (!job || !UUID_RE.test(job.job_id || '') || !Array.isArray(job.items) || !job.items.length) {
        throw new Error('发布任务格式无效');
    }
    const dist = resolve(distDir);
    const repoRoot = dirname(dist);
    const releaseFile = manifestPath ? resolve(manifestPath) : join(repoRoot, 'public-release.json');
    const indexPath = join(dist, 'index.json');
    const index = readJSON(indexPath);
    if (index.schema !== 2 || !Array.isArray(index.rules) || index.client?.path !== 'client/haikuo-public.json' || !Number.isSafeInteger(index.version) || index.version < 0) {
        throw new Error('公开版 dist/index.json 格式无效');
    }
    if (job.public_index_version > index.version) throw new Error('公开仓库目录落后于任务中的线上版本');
    const manifest = readReleaseManifest(releaseFile);
    const prevExemptions = normalizeExemptions(manifest.exemptions || []);
    // 旧清单只证明存量正文和历史归档。任务目标（包括重试）须使用本次领取的授权。
    const targets = new Set(job.items.filter(i => i?.action === 'publish' || i?.action === 'rollback')
        .map(i => i.rule_id + '|' + (i.action === 'rollback' ? i.version + 1 : i.version)));
    const targeted = e => targets.has(e.rule_id + '|' + e.version);
    const candidateExemptions = normalizeExemptions([
        ...prevExemptions.filter(e => !targeted(e)),
        ...normalizeExemptions(exemptions).filter(targeted)
    ]);
    const releaseMap = new Map(manifest.rules.map(r => [r.rule_id, r]));
    const retired = new Map((manifest.retired || []).map(r => [r.rule_id, r]));
    if (manifest.indexVersion !== null && manifest.indexVersion !== index.version) {
        throw new Error('发布清单与公开目录版本不一致');
    }
    const clientPath = join(dist, index.client.path);
    const requestHash = sha256(Buffer.from(JSON.stringify(job.items)));
    const retry = manifest.lastJobId === job.job_id;
    if (retry && manifest.requestHash !== requestHash) throw new Error('同一任务的快照已改变');

    const writes = new Map();
    const removals = new Set();
    const verifyChecks = [];
    const verifyRemoved = [];
    const existingPaths = new Set(index.rules.flatMap(r => [r.path, ...(r.history || []).map(h => h.path)]));
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    let changed = !existsSync(releaseFile);
    // 首次从已发布目录迁移全部存量规则，不从个人目录补选。
    for (const r of index.rules) {
        const id = r.id.slice(2);
        if (r.sourceId !== 'r' || r.id !== 'r/' + id || !SLUG_RE.test(id) ||
            r.path !== 'rules/r-' + id + '.json' ||
            (r.history || []).some(h => !Number.isInteger(h.version) || h.version < 0 ||
                h.path !== 'rules/r-' + id + '-v' + h.version + '.json')) throw new Error('公开规则路径异常');
        const saved = releaseMap.get(id);
        if (retired.has(id) || (saved && (saved.version !== r.version || saved.sha256 !== r.sha256))) {
            throw new Error('发布清单与公开规则不一致');
        }
        if (!saved && manifest.requestHash) throw new Error('发布清单缺少已发布规则');
        if (!saved || r.sourceName !== '官方仓库' || saved.sourceName !== '官方仓库') changed = true;
        r.sourceName = '官方仓库';
        const {history, ...entry} = r;
        releaseMap.set(id, {...saved, ...entry, rule_id: id});
    }
    if (releaseMap.size !== index.rules.length) throw new Error('发布清单包含未知规则');
    const seen = new Set();
    for (let item of job.items) {
        if (!item || typeof item.rule_id !== 'string' || !SLUG_RE.test(item.rule_id) || seen.has(item.rule_id)) {
            throw new Error('任务中包含无效或重复的 rule_id');
        }
        seen.add(item.rule_id);
        const rid = 'r/' + item.rule_id;
        const path = 'rules/r-' + item.rule_id + '.json';
        const idx = index.rules.findIndex(r => r.id === rid);
        const prev = idx >= 0 ? index.rules[idx] : null;

        if (retry || retired.get(item.rule_id)?.jobId === job.job_id || releaseMap.get(item.rule_id)?.jobId === job.job_id) {
            if (item.action === 'remove') {
                if (prev || retired.get(item.rule_id)?.jobId !== job.job_id) throw new Error('下架结果已变化');
                verifyRemoved.push(...retired.get(item.rule_id).removed);
            } else {
                const expected = item.action === 'rollback' ? item.version + 1 : item.version;
                if (!prev || prev.version !== expected || (item.action === 'publish' && prev.sha256 !== item.sha256) ||
                    (item.action === 'rollback' && item.rollback_sha256 && prev.sha256 !== item.rollback_sha256)) {
                    throw new Error('已发布快照已变化');
                }
                verifyChecks.push({path, sha256: prev.sha256, size: prev.size});
            }
            continue;
        }
        if (item.action === 'remove' || item.action === 'rollback') {
            if (!prev || prev.version !== item.version || prev.sha256 !== item.sha256) {
                throw new Error('公开规则版本或 SHA-256 冲突');
            }
        }
        if (item.action === 'remove') {
            retired.set(item.rule_id, {rule_id: item.rule_id, version: prev.version, sha256: prev.sha256,
                title: prev.title, author: prev.author, jobId: job.job_id,
                ...(archiveCommit ? {archiveCommit} : {}),
                removed: [prev.path, ...(prev.history || []).map(h => h.path)]});
            removals.add(prev.path);
            verifyRemoved.push(prev.path);
            for (const h of prev.history || []) {
                removals.add(h.path);
                verifyRemoved.push(h.path);
            }
            index.rules.splice(idx, 1);
            releaseMap.delete(item.rule_id);
            changed = true;
            continue;
        }

        let buf;
        if (item.action === 'rollback') {
            ({item, buf} = rollbackItem(item, prev, dist));
        }
        if (item.action !== 'publish') throw new Error(`未知发布动作：${item.action}`);
        if (!SHA_RE.test(item.sha256 || '')) throw new Error(`规则 ${item.rule_id} 缺少有效 SHA-256`);

        if (prev && prev.version === item.version && prev.sha256 === item.sha256) {
            verifyChecks.push({path, sha256: prev.sha256, size: prev.size});
            continue;
        }

        if ('previous_sha256' in item && item.previous_sha256 !== (prev?.sha256 ?? null)) {
            throw new Error('公开规则基准快照已变化');
        }
        const last = retired.get(item.rule_id);
        if (last && (item.version <= last.version || item.title !== last.title || item.author !== last.author)) {
            throw new Error('重新上架须保持规则身份，且版本号必须高于 v' + last.version);
        }
        retired.delete(item.rule_id);
        buf ??= fileBuffers instanceof Map ? fileBuffers.get(item.rule_id) : fileBuffers?.[item.rule_id];
        validatePublishItem(item, buf, extraForbidden, candidateExemptions);

        // 只信任服务端锁定任务的授权，不从用户上传的规则正文读取。
        if (!prev && item.allow_same_title !== true && index.rules.some(r => r.sourceId === 'r' && r.title === item.title && r.id !== rid)) {
            throw new Error(`公开版已存在其他 ID 的同名规则：${item.title}`);
        }
        if (prev) {
            if (prev.title !== item.title || prev.author !== item.author) {
                throw new Error(`规则 ${item.rule_id} 名称或作者与公开版不一致`);
            }
            if (item.version <= prev.version) {
                throw new Error(`规则 ${item.rule_id} 版本号（v${item.version}）不能低于或等于公开版（v${prev.version}）`);
            }
        } else if (existingPaths.has(path) || existsSync(join(dist, path))) {
            throw new Error(`规则路径已被占用：${path}`);
        }

        const entry = {
            id: rid,
            sourceId: 'r',
            sourceName: '官方仓库',
            title: item.title,
            author: item.author,
            category: item.category,
            note: item.note,
            version: item.version,
            path,
            size: item.size,
            sha256: item.sha256
        };
        if (item.changelog) entry.changelog = item.changelog;

        if (prev) {
            const archive = path.slice(0, -5) + '-v' + prev.version + '.json';
            if (existingPaths.has(archive) || existsSync(join(dist, archive))) {
                throw new Error(`归档路径冲突：${archive}`);
            }
            const oldBuf = readFileSync(join(dist, prev.path));
            if (sha256(oldBuf) !== prev.sha256) throw new Error(`公开版旧文件摘要异常：${prev.path}`);
            const history = [
                {version: prev.version, path: archive, size: prev.size, sha256: prev.sha256},
                ...(prev.history || [])
            ];
            if (history.some(h => !Number.isSafeInteger(h.version) || h.version < 0 ||
                h.path !== path.slice(0, -5) + '-v' + h.version + '.json')) {
                throw new Error(`历史归档路径异常：${item.rule_id}`);
            }
            entry.history = history.slice(0, MAX_HISTORY);
            writes.set(archive, oldBuf);
            existingPaths.add(archive);
            for (const expired of history.slice(MAX_HISTORY)) {
                writes.delete(expired.path);
                removals.add(expired.path);
            }
            index.rules[idx] = entry;
        } else {
            index.rules.push(entry);
        }

        existingPaths.add(path);
        writes.set(path, buf);
        removals.delete(path);
        verifyChecks.push({path, sha256: entry.sha256, size: entry.size});
        releaseMap.set(item.rule_id, {
            rule_id: item.rule_id,
            id: rid,
            sourceId: 'r',
            sourceName: '官方仓库',
            title: entry.title,
            author: entry.author,
            category: entry.category,
            note: entry.note,
            ...(entry.changelog ? {changelog: entry.changelog} : {}),
            version: entry.version,
            path,
            size: entry.size,
            sha256: entry.sha256,
            sourceCommit: job.source_commit || null,
            jobId: job.job_id,
            publishedAt: now
        });
        changed = true;
    }

    const liveVersions = new Set();
    for (const r of index.rules) {
        const rid = r.id.slice(2);
        liveVersions.add(`${rid}|${r.version}|${r.sha256}`);
        for (const h of r.history || []) liveVersions.add(`${rid}|${h.version}|${h.sha256}`);
    }
    const activeExemptions = candidateExemptions.filter(e => liveVersions.has(`${e.rule_id}|${e.version}|${e.rule_sha256}`));
    if (JSON.stringify(activeExemptions) !== JSON.stringify(prevExemptions)) changed = true;

    // 重试时 HEAD 可能已经是删除后的提交，只认首次移除时保存的版本。
    const refs=new Set(job.items.filter(i=>i.action==='remove').map(i=>retired.get(i.rule_id)?.archiveCommit));
    const [saved]=refs;
    if (refs.size>1 || (saved!==undefined && !COMMIT_RE.test(saved))) throw new Error('下架历史提交不一致');
    function result(indexBuf) {
        return {changed, indexVersion: index.version, verify: {
            jobId: job.job_id, indexVersion: index.version, indexSha256: sha256(indexBuf), changed,
            ...(saved ? {archiveCommit:saved} : {}),
            checks: [index.client, ...verifyChecks], removed: verifyRemoved
        }};
    }
    if (!changed) {
        const indexBuf = readFileSync(indexPath);
        checkArtifacts(dist, index, indexBuf, readFileSync(clientPath), readFileSync(releaseFile), writes, extraForbidden, activeExemptions);
        return result(indexBuf);
    }

    if (index.version >= 2147483647) throw new Error('目录版本号已达上限');
    index.version++;
    index.updatedAt = now;
    const clientPkg = readJSON(clientPath);
    const pages = JSON.parse(clientPkg.pages);
    const lib = pages.find(p => p.path === 'hk_lib');
    if (!lib) throw new Error('公开版客户端包缺少 hk_lib');
    const {client, ...catalogManifest} = index;
    const replaced = lib.rule.replace(/builtIn = \{[^\r\n]*\};/, () => 'builtIn = ' + JSON.stringify(catalogManifest) + ';');
    if (replaced === lib.rule) throw new Error('无法定位客户端 builtIn');
    lib.rule = replaced;
    clientPkg.pages = JSON.stringify(pages);
    const clientBuf = Buffer.from(JSON.stringify(clientPkg));
    client.size = clientBuf.length;
    client.sha256 = sha256(clientBuf);
    const indexBuf = Buffer.from(JSON.stringify(index));
    if (client.size > 262144 || indexBuf.length > 262144 || index.rules.length > 500) {
        throw new Error('超出公开版目录或客户端容量上限');
    }
    const nextManifest = {
        schema: 1,
        updatedAt: now,
        indexVersion: index.version,
        lastJobId: job.job_id,
        requestHash,
        retired: [...retired.values()],
        ...(activeExemptions.length ? {exemptions: activeExemptions} : {}),
        sourceCommit: job.source_commit || null,
        rules: [...releaseMap.values()].sort((a, b) => a.rule_id.localeCompare(b.rule_id))
    };
    const releaseBuf = Buffer.from(JSON.stringify(nextManifest, null, 2) + '\n');
    checkArtifacts(dist, index, indexBuf, clientBuf, releaseBuf, writes, extraForbidden, activeExemptions);

    mkdirSync(join(dist, 'rules'), {recursive: true});
    for (const [rel, buf] of writes) writeFileSync(join(dist, rel), buf);
    for (const rel of removals) {
        const full = join(dist, rel);
        if (existsSync(full)) unlinkSync(full);
    }
    writeFileSync(clientPath, clientBuf);
    writeFileSync(indexPath, indexBuf);

    writeFileSync(releaseFile, releaseBuf);
    return result(indexBuf);
}

function apiConfig() {
    const base = (process.env.SUBMIT_API_URL || '').replace(/\/+$/, '');
    const token = process.env.PUBLIC_SYNC_TOKEN || '';
    if (!base || !token || new URL(base).protocol !== 'https:') {
        throw new Error('缺少 HTTPS SUBMIT_API_URL 或 PUBLIC_SYNC_TOKEN');
    }
    return {base, token};
}

async function apiJson(path, body, claim) {
    const {base, token} = apiConfig();
    const res = await fetch(base + path, {
        redirect: 'error',
        method: body ? 'POST' : 'GET',
        headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
            ...(claim ? {'X-Public-Claim': claim} : {})},
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch {}
    if (!res.ok || data.ok !== true) {
        throw new Error(data.error || `发布服务请求失败 HTTP ${res.status}`);
    }
    return data;
}

async function apiBytes(path, claim) {
    const {base, token} = apiConfig();
    const res = await fetch(base + path, {
        redirect: 'error',
        method: 'GET',
        headers: {Authorization: 'Bearer ' + token, Accept: 'application/json', 'X-Public-Claim': claim}
    });
    if (!res.ok) throw new Error(`下载任务文件失败 HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
}

async function main() {
    const cmd = process.argv[2] || 'apply';
    const jobId = (process.env.JOB_ID || process.argv[3] || '').trim();
    if (!UUID_RE.test(jobId)) throw new Error('缺少有效的 JOB_ID');

    const claimFile = '.public_job_claim.json';
    if (cmd === 'ack') {
        const claim = readJSON(claimFile);
        if (claim.job_id !== jobId || !UUID_RE.test(claim.claim_id)) throw new Error('任务领取凭据无效');
        const status = process.argv[4] || 'published';
        const note = process.argv.slice(5).join(' ').trim();
        const body={job_id:jobId,status,note:note || undefined};
        if (status==='published') {
            const verified=readJSON('.public_job_verify.json');
            if (verified.jobId!==jobId || (verified.archiveCommit!==undefined && !COMMIT_RE.test(verified.archiveCommit)))
                throw new Error('发布回执与核对记录不符');
            if (verified.archiveCommit) body.archive_commit=verified.archiveCommit;
        }
        await apiJson('/internal/public/ack', body, claim.claim_id);
        console.log('ack', jobId, status);
        return;
    }

    if (cmd === 'apply') {
        const {job, claim_id, forbiddenHosts, exemptions = []} = await apiJson('/internal/public/job?job_id=' + encodeURIComponent(jobId));
        if (job.job_id !== jobId || !UUID_RE.test(claim_id)) throw new Error('任务 ID 或领取凭据无效');
        writeFileSync(claimFile, JSON.stringify({job_id: jobId, claim_id}), {mode: 0o600});
        if (!Array.isArray(forbiddenHosts) || !forbiddenHosts.length || forbiddenHosts.some(h => !h)) {
            throw new Error('缺少私有域名校验配置');
        }
        const fileBuffers = new Map();
        const previous = readReleaseManifest(resolve('public-release.json'));
        const index = readJSON(resolve('dist/index.json'));
        for (const item of job.items) {
            if (item.action === 'publish' && previous.lastJobId !== jobId &&
                !index.rules.some(r => r.id === 'r/' + item.rule_id && r.sha256 === item.sha256 && r.version === item.version)) {
                const buf = await apiBytes(
                    `/internal/public/file?job_id=${encodeURIComponent(jobId)}&rule_id=${encodeURIComponent(item.rule_id)}`, claim_id
                );
                fileBuffers.set(item.rule_id, buf);
            }
        }
        // 工作流检出的是运行时的 main，可能已经领先于触发时的 GITHUB_SHA。
        const archiveCommit=job.items.some(item=>item.action==='remove')
            ? execFileSync('git',['rev-parse','--verify','HEAD^{commit}'],{encoding:'utf8'}).trim() : undefined;
        const result = applyPublicJob(resolve('dist'), job, fileBuffers, {extraForbidden: forbiddenHosts, exemptions,archiveCommit});
        writeFileSync('.public_job_verify.json', JSON.stringify(result.verify));
        console.log('已应用公开任务', jobId, 'changed=' + result.changed, 'indexVersion=' + result.indexVersion);
        return;
    }

    throw new Error('未知命令：' + cmd);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(err => {
        console.error(err.message || '公开任务执行失败');
        process.exitCode = 1;
    });
}
