import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

const missing = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'].filter(name => !process.env[name]?.trim());
if (missing.length) {
    console.error('::error::Missing GitHub Actions repository secrets: ' + missing.join(', '));
    process.exit(1);
}
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
if (config.name !== 'haikuo-public' || config.routes?.length !== 1 ||
    config.routes[0].pattern !== 'hkpub.zaofengyue.com' || config.routes[0].custom_domain !== true ||
    config.assets.run_worker_first !== false || config.workers_dev !== false || config.preview_urls !== false) {
    throw new Error('Unexpected deployment target or unsafe asset routing');
}
const args = ['node_modules/wrangler/bin/wrangler.js', 'deploy'];
if (process.argv.includes('--dry-run')) args.push('--dry-run');
const run = spawnSync(process.execPath, args, {env: process.env, stdio: 'inherit'});
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
