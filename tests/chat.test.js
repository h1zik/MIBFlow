/**
 * Integration tests for the chat API (routes/chatRoutes.js).
 * Boots the app on an isolated port, authenticates as two seeded users via minted
 * JWTs, and exercises the REST endpoints. Creates a few messages and deletes them
 * again at the end so it doesn't pollute the chat history.
 *
 * Run: npm run test:chat
 */
require('dotenv').config();
const { spawn } = require('child_process');
const path = require('path');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const { Op } = require('sequelize');

const sequelize = require('../config/database');
const User = require('../models/user');
const ChatMessage = require('../models/chatMessage');

const PORT = process.env.TEST_PORT || '3897';
const BASE = `http://localhost:${PORT}`;
const APP_ENTRY = path.join(__dirname, '..', 'app.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail) {
    results.push({ ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? '  — ' + detail : ''}`);
}

async function waitForServer(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try { await axios.get(`${BASE}/auth/login`, { validateStatus: () => true, timeout: 1500 }); return true; }
        catch { await sleep(300); }
    }
    return false;
}

function client(token) {
    const headers = token ? { Cookie: `token=${token}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
    return {
        get: (url) => axios.get(BASE + url, { headers, validateStatus: () => true, timeout: 10000 }),
        post: (url, body) => axios.post(BASE + url, body, { headers, validateStatus: () => true, timeout: 10000 }),
    };
}

(async () => {
    const child = spawn(process.execPath, [APP_ENTRY], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, PORT, NODE_ENV: 'test' },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    const createdIds = [];
    try {
        if (!(await waitForServer())) {
            console.error('App did not start.\n' + stderr);
            process.exitCode = 1; return;
        }
        await sequelize.authenticate();

        const [ppic, finance, qc] = await Promise.all([
            User.findOne({ where: { username: 'ppic' } }),
            User.findOne({ where: { username: 'finance' } }),
            User.findOne({ where: { username: 'qc' } }),
        ]);
        if (!ppic || !finance || !qc) throw new Error('Seeded users ppic/finance/qc not found — run the seeder first.');

        const tok = (u) => jwt.sign({ id: u.id, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
        const asPpic = client(tok(ppic));
        const asFinance = client(tok(finance));
        const noAuth = client(null);

        console.log(`\nChat API tests → ${BASE}\n`);

        // Auth guard.
        check('unauthenticated request → 401', (await noAuth.get('/api/chat/users')).status === 401);

        // Send validation.
        check('empty message → 400', (await asPpic.post('/api/chat/send', { message: '  ', recipientId: finance.id })).status === 400);
        check('missing recipient → 400', (await asPpic.post('/api/chat/send', { message: 'hi' })).status === 400);
        check('self message → 400', (await asPpic.post('/api/chat/send', { message: 'hi', recipientId: ppic.id })).status === 400);
        check('non-existent recipient → 404', (await asPpic.post('/api/chat/send', { message: 'hi', recipientId: 99999999 })).status === 404);
        check('over-long message → 400', (await asPpic.post('/api/chat/send', { message: 'x'.repeat(2001), recipientId: finance.id })).status === 400);

        // Send real messages.
        const a = await asPpic.post('/api/chat/send', { message: 'hello finance', recipientId: finance.id });
        check('ppic → finance send → 200 with id + createdAt', a.status === 200 && a.data.success && a.data.message.id && a.data.message.createdAt, `status ${a.status}`);
        if (a.data.message && a.data.message.id) createdIds.push(a.data.message.id);

        const b = await asPpic.post('/api/chat/send', { message: 'hello qc', recipientId: qc.id });
        if (b.data.message && b.data.message.id) createdIds.push(b.data.message.id);

        // Conversation filtering: ppic↔finance must include the finance message, NOT the qc one.
        const conv = await asPpic.get(`/api/chat/conversation/${finance.id}`);
        const msgs = Array.isArray(conv.data) ? conv.data : [];
        check('conversation includes the ppic↔finance message', msgs.some(m => m.id === a.data.message.id));
        check('conversation excludes the ppic↔qc message (filtered by peer)', !msgs.some(m => m.id === (b.data.message && b.data.message.id)));

        // Unread: finance should see ppic's message as unread until finance opens the conversation.
        const beforeRead = (await asFinance.get('/api/chat/unread-count')).data;
        check('finance has unread from ppic before reading', (beforeRead.bySender && beforeRead.bySender[ppic.id]) >= 1, JSON.stringify(beforeRead));

        await asFinance.get(`/api/chat/conversation/${ppic.id}`); // full load marks read
        const afterRead = (await asFinance.get('/api/chat/unread-count')).data;
        check('unread from ppic cleared after finance opens the conversation', !(afterRead.bySender && afterRead.bySender[ppic.id]), JSON.stringify(afterRead));

        // Invalid peer id.
        check('conversation with invalid peer id → 400', (await asPpic.get('/api/chat/conversation/abc')).status === 400);

    } catch (err) {
        check('test harness', false, err.message);
    } finally {
        // Clean up the messages this test created.
        try {
            if (createdIds.length) await ChatMessage.destroy({ where: { id: { [Op.in]: createdIds } } });
        } catch (e) { console.error('cleanup failed:', e.message); }
        child.kill();
        try { await sequelize.close(); } catch {}
    }

    const passed = results.filter(r => r.ok).length;
    const failed = results.filter(r => !r.ok).length;
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
})();
