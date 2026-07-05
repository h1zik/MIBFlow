/**
 * Unit tests for the notification routing hub (utils/notificationHub.js).
 * Pure/in-memory — no server or DB. Verifies that notifications reach only the
 * roles that should receive them, and that delivery is robust to dead clients.
 *
 * Run: npm run test:notifications
 */
const { NotificationHub } = require('../utils/notificationHub');

let passed = 0, failed = 0;
function check(name, cond, detail) {
    if (cond) { passed++; console.log(`PASS  ${name}`); }
    else { failed++; console.log(`FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
}

// A fake SSE response that records what was written (and can simulate a dead socket).
function fakeClient(throwOnWrite = false) {
    const writes = [];
    return {
        writes,
        res: { write: (chunk) => { if (throwOnWrite) throw new Error('socket closed'); writes.push(chunk); } },
        received: () => writes.filter(w => w.startsWith('data: ') && !w.includes('"ping"')),
    };
}
const gotType = (client, type) => client.writes.some(w => w.includes(`"type":"${type}"`));

// --- role targeting: a type goes only to its audience ---
{
    const hub = new NotificationHub();
    const finance = fakeClient();
    const ppic = fakeClient();
    hub.addClient(finance.res, { role: 'Finance', userId: 1 });
    hub.addClient(ppic.res, { role: 'PPIC', userId: 2 });

    const delivered = hub.send({ type: 'newFinanceOrder', sonumber: 'SO-1' });
    check('newFinanceOrder reaches Finance', gotType(finance, 'newFinanceOrder'));
    check('newFinanceOrder does NOT reach PPIC (no leak)', !gotType(ppic, 'newFinanceOrder'));
    check('newFinanceOrder delivered count = 1', delivered === 1, `got ${delivered}`);
}

// --- multi-role types reach every listed role ---
{
    const hub = new NotificationHub();
    const pw = fakeClient(), prod = fakeClient(), finance = fakeClient();
    hub.addClient(pw.res, { role: 'Product Warehouse' });
    hub.addClient(prod.res, { role: 'Production' });
    hub.addClient(finance.res, { role: 'Finance' });

    hub.send({ type: 'rework', product: 'X' });
    check('rework reaches Product Warehouse', gotType(pw, 'rework'));
    check('rework reaches Production', gotType(prod, 'rework'));
    check('rework does NOT reach Finance', !gotType(finance, 'rework'));

    hub.send({ type: 'qcRejectSebagianRawMaterial', material: 'Y' });
    const purchase = fakeClient(); hub.addClient(purchase.res, { role: 'Purchase' });
    hub.send({ type: 'qcRejectSebagianRawMaterial', material: 'Z' });
    check('qcRejectSebagianRawMaterial reaches Purchase', gotType(purchase, 'qcRejectSebagianRawMaterial'));
}

// --- unknown type falls back to broadcast (never silently dropped) ---
{
    const hub = new NotificationHub();
    const a = fakeClient(), b = fakeClient();
    hub.addClient(a.res, { role: 'Finance' });
    hub.addClient(b.res, { role: 'PPIC' });
    const delivered = hub.send({ type: 'somethingBrandNew' });
    check('unknown type broadcasts to all clients', gotType(a, 'somethingBrandNew') && gotType(b, 'somethingBrandNew'));
    check('unknown type delivered count = 2', delivered === 2, `got ${delivered}`);
}

// --- explicit role override wins over type map ---
{
    const hub = new NotificationHub();
    const qc = fakeClient(), finance = fakeClient();
    hub.addClient(qc.res, { role: 'QC' });
    hub.addClient(finance.res, { role: 'Finance' });
    hub.send({ type: 'newFinanceOrder' }, { roles: ['QC'] });
    check('explicit roles override routes to QC', gotType(qc, 'newFinanceOrder'));
    check('explicit roles override excludes Finance', !gotType(finance, 'newFinanceOrder'));
}

// --- userId targeting ---
{
    const hub = new NotificationHub();
    const u1 = fakeClient(), u2 = fakeClient();
    hub.addClient(u1.res, { role: 'Finance', userId: 100 });
    hub.addClient(u2.res, { role: 'Finance', userId: 200 });
    hub.send({ type: 'newFinanceOrder' }, { userId: 100 });
    check('userId targeting reaches only that user', gotType(u1, 'newFinanceOrder') && !gotType(u2, 'newFinanceOrder'));
}

// --- a dead client is pruned and does not break delivery to others ---
{
    const hub = new NotificationHub();
    const dead = fakeClient(true); // throws on write
    const alive = fakeClient();
    hub.addClient(dead.res, { role: 'Finance' });
    hub.addClient(alive.res, { role: 'Finance' });
    check('hub has 2 clients before send', hub.size === 2, `size ${hub.size}`);
    hub.send({ type: 'newFinanceOrder' });
    check('live client still received despite a dead peer', gotType(alive, 'newFinanceOrder'));
    check('dead client was pruned', hub.size === 1, `size ${hub.size}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
