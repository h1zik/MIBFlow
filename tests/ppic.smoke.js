/**
 * Automated smoke tests for PPIC pages.
 *
 * Boots the app on an isolated port, authenticates as the PPIC user by minting
 * a JWT with JWT_SECRET (the `authenticate` middleware only checks the `token`
 * cookie — the YubiKey step guards the login *form*, not the JWT), then asserts
 * every PPIC GET page renders (HTTP 200) instead of erroring.
 *
 * This is the kind of check that catches stale-schema breakage: e.g. the
 * "view production request" page pulls in OrderConsumable, whose table was
 * missing until the migrations were applied.
 *
 * Run: npm run test:ppic   (nothing else needs to be running; it starts its own app)
 */
require('dotenv').config();
const { spawn } = require('child_process');
const path = require('path');
const jwt = require('jsonwebtoken');
const axios = require('axios');

const sequelize = require('../config/database');
const User = require('../models/user');
const Order = require('../models/order');
const ProductionRequest = require('../models/productionRequest');
const ProductFormula = require('../models/productFormula');
const { Production } = require('../models/production');

const PORT = process.env.TEST_PORT || '3899';
const BASE = `http://localhost:${PORT}`;
const APP_ENTRY = path.join(__dirname, '..', 'app.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function log(status, name, detail) {
    results.push({ status, name });
    const pad = status.padEnd(4);
    console.log(`${pad}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function waitForServer(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            await axios.get(`${BASE}/auth/login`, { maxRedirects: 0, validateStatus: () => true, timeout: 1500 });
            return true;
        } catch {
            await sleep(300);
        }
    }
    return false;
}

function makeGetter(token) {
    return (url) => axios.get(BASE + url, {
        headers: token ? { Cookie: `token=${token}` } : {},
        maxRedirects: 0,
        validateStatus: () => true,
        timeout: 15000,
    });
}

// Turn an HTTP response into a smoke-test verdict for a page that should render.
function describe(res) {
    if (res.status === 200) return { ok: true };
    if (res.status === 302) return { ok: false, why: `redirected to ${res.headers.location || '?'} (auth failed?)` };
    if (res.status === 403) return { ok: false, why: 'forbidden (role/authorization)' };
    if (res.status === 404) return { ok: false, why: 'not found' };
    if (res.status >= 500) return { ok: false, why: `server error (HTTP ${res.status}) — page threw` };
    return { ok: false, why: `unexpected HTTP ${res.status}` };
}

(async () => {
    // Boot the app on an isolated port so it never collides with a running dev server.
    const child = spawn(process.execPath, [APP_ENTRY], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, PORT, NODE_ENV: 'test' },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    let exitCode = 0;
    try {
        const up = await waitForServer();
        if (!up) {
            console.error(`\nApp did not start on ${BASE} within timeout.`);
            if (stderr.trim()) console.error('App stderr:\n' + stderr.trim());
            process.exitCode = 1;
            return;
        }

        await sequelize.authenticate();
        const ppic = await User.findOne({ where: { username: 'ppic' } });
        if (!ppic) throw new Error("No 'ppic' user found — run `node seeders/seedUsers.js` first.");
        const token = jwt.sign({ id: ppic.id, role: 'PPIC' }, process.env.JWT_SECRET, { expiresIn: '1h' });
        const get = makeGetter(token);

        console.log(`\nPPIC page smoke tests → ${BASE}\n`);

        // 1) Auth guard sanity: no token must NOT serve the page.
        {
            const res = await makeGetter(null)('/dashboard/ppic');
            if (res.status === 302 || res.status === 401) log('PASS', 'auth guard: unauthenticated request is blocked');
            else log('FAIL', 'auth guard: unauthenticated request is blocked', `got HTTP ${res.status}`);
        }

        // 2) Core PPIC pages that take no parameters (hard requirements).
        const staticPages = [
            ['PPIC dashboard', '/dashboard/ppic'],
            ['Request Production form', '/ppic/requestProduction'],
            ['Production Request history', '/ppic/productionRequest/history'],
        ];
        for (const [name, url] of staticPages) {
            const v = describe(await get(url));
            log(v.ok ? 'PASS' : 'FAIL', `${name}  (GET ${url})`, v.why);
        }

        // 2b) Raw-materials lookup is a JSON/AJAX endpoint the request form calls,
        // not a page — exercise it with the params the UI actually sends.
        const formula = await ProductFormula.findOne({ order: [['id', 'DESC']] });
        if (formula) {
            const res = await get(`/ppic/rawMaterials?productId=${formula.productId}&quantity=100`);
            const okJson = res.status === 200 && res.data && Array.isArray(res.data.rawMaterials);
            log(okJson ? 'PASS' : 'FAIL', `Raw materials lookup for product #${formula.productId}  (GET /ppic/rawMaterials)`,
                okJson ? undefined : `HTTP ${res.status}`);
        } else {
            log('SKIP', 'Raw materials lookup (AJAX)', 'no ProductFormula rows in DB');
        }

        // 3) Detail pages — need a real row; SKIP (not fail) when there's no data yet.
        const order = await Order.findOne({ order: [['id', 'DESC']] });
        if (order) {
            const v = describe(await get(`/ppic/request/${order.id}`));
            log(v.ok ? 'PASS' : 'FAIL', `Request-production for order #${order.id}  (GET /ppic/request/:orderId)`, v.why);
        } else {
            log('SKIP', 'Request-production detail page', 'no Orders in DB');
        }

        const pr = await ProductionRequest.findOne({ order: [['id', 'DESC']] });
        if (pr) {
            const v = describe(await get(`/ppic/${pr.id}/view`));
            log(v.ok ? 'PASS' : 'FAIL', `View production request #${pr.id}  (GET /ppic/:id/view)`, v.why);

            const s = describe(await get(`/ppic/schedule/${pr.id}`));
            log(s.ok ? 'PASS' : 'FAIL', `Schedule production form for request #${pr.id}  (GET /ppic/schedule/:id)`, s.why);
        } else {
            log('SKIP', 'View production request page', 'no ProductionRequests in DB');
            log('SKIP', 'Schedule production form', 'no ProductionRequests in DB');
        }

        const prod = await Production.findOne({ order: [['id', 'DESC']] });
        if (prod) {
            const v = describe(await get(`/ppic/blending-guide/${prod.id}`));
            log(v.ok ? 'PASS' : 'FAIL', `Blending guide for production #${prod.id}  (GET /ppic/blending-guide/:id)`, v.why);
        } else {
            log('SKIP', 'Blending guide page', 'no Production rows in DB');
        }

        // 4) Security & validation regression checks (verify the fixes; no data mutation).
        console.log('\nSecurity & validation checks:\n');

        // 4a) rawMaterials must reject bad params with 400 (previously 500 / NaN output).
        {
            const res = await get('/ppic/rawMaterials');
            log(res.status === 400 ? 'PASS' : 'FAIL', 'rawMaterials with no params → 400', res.status !== 400 ? `got ${res.status}` : undefined);
        }
        {
            const res = await get('/ppic/rawMaterials?productId=abc&quantity=100');
            log(res.status === 400 ? 'PASS' : 'FAIL', 'rawMaterials with non-numeric productId → 400', res.status !== 400 ? `got ${res.status}` : undefined);
        }

        // 4b) Schedule routes must now reject roles other than PPIC/Production (authorize fix).
        const financeToken = jwt.sign({ id: ppic.id, role: 'Finance' }, process.env.JWT_SECRET, { expiresIn: '1h' });
        const getAsFinance = makeGetter(financeToken);
        if (pr) {
            const res = await getAsFinance(`/ppic/schedule/${pr.id}`);
            log(res.status === 403 ? 'PASS' : 'FAIL', 'schedule form blocked for Finance role → 403', res.status !== 403 ? `got ${res.status}` : undefined);
        } else {
            log('SKIP', 'schedule authorization check', 'no ProductionRequests in DB');
        }

        // 4c) The orphaned, unauthenticated retainSample route must be gone (→ 404).
        {
            const res = await axios.post(`${BASE}/ppic/qc/retainSample/1`, {}, {
                headers: { Cookie: `token=${token}` }, maxRedirects: 0, validateStatus: () => true, timeout: 10000,
            });
            log(res.status === 404 ? 'PASS' : 'FAIL', 'removed retainSample route → 404', res.status !== 404 ? `got ${res.status}` : undefined);
        }

        // 4d) The SSE notifications stream must now require authentication (was open).
        {
            const res = await axios.get(`${BASE}/notifications`, { maxRedirects: 0, validateStatus: () => true, timeout: 5000 });
            log(res.status === 401 ? 'PASS' : 'FAIL', 'notifications stream rejects unauthenticated → 401', res.status !== 401 ? `got ${res.status}` : undefined);
        }
        {
            const res = await axios.get(`${BASE}/notifications`, {
                headers: { Cookie: `token=${token}` }, responseType: 'stream', validateStatus: () => true, timeout: 5000,
            });
            const ok = res.status === 200 && /text\/event-stream/.test(res.headers['content-type'] || '');
            res.data.destroy(); // close the stream so the test doesn't hang on the open connection
            log(ok ? 'PASS' : 'FAIL', 'authenticated client opens notifications stream → 200 text/event-stream', ok ? undefined : `status ${res.status}`);
        }
    } catch (err) {
        log('FAIL', 'test harness', err.message);
    } finally {
        child.kill();
        try { await sequelize.close(); } catch {}
    }

    const passed = results.filter((r) => r.status === 'PASS').length;
    const failed = results.filter((r) => r.status === 'FAIL').length;
    const skipped = results.filter((r) => r.status === 'SKIP').length;
    console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
    process.exitCode = failed > 0 ? 1 : 0;
})();
