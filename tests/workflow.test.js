/**
 * End-to-end workflow regression suite: Customer Order -> Delivery Completed,
 * plus the procurement and complaint/rework sub-flows.
 *
 * Walks the real HTTP endpoints as each role (JWT minted per role — the `authenticate`
 * middleware only reads the `token` cookie, so the YubiKey step that guards the login
 * *form* is not in the way), then asserts the resulting database state.
 *
 * Every check tagged F-xx pins a specific defect found in the July 2026 workflow audit,
 * so a regression re-fails the exact assertion that caught it the first time.
 *
 * Runs against an isolated database (mib_wftest) which it never shares with development
 * data. Nothing else needs to be running; the suite boots its own app instance.
 *
 *   npm run test:workflow
 */
require('dotenv').config();
process.env.DB_NAME = process.env.WF_DB_NAME || 'mib_wftest';

const { spawn } = require('child_process');
const path = require('path');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const { Op } = require('sequelize');

const PORT = process.env.WF_PORT || '3910';
const BASE = `http://localhost:${PORT}`;
const ROOT = path.join(__dirname, '..');

const sequelize = require('../config/database');
const Order = require('../models/order');
const OrderItem = require('../models/orderItem');
const Product = require('../models/product');
const Packaging = require('../models/packaging');
const RawMaterial = require('../models/rawMaterial');
const ProductionRequest = require('../models/productionRequest');
const { Production } = require('../models/production');
const RawMaterialRequest = require('../models/rawMaterialRequest');
const RawMaterialRequestVendor = require('../models/rawMaterialRequestVendor');
const PackagingRequest = require('../models/packagingRequest');
const PackagingRequestVendor = require('../models/packagingRequestVendor');
const Complain = require('../models/complain');
const ComplainItem = require('../models/complainItem');
const ComplainItemRawMaterial = require('../models/complainItemRawMaterial');
const ComplainRework = require('../models/complainRework');
const Outbound = require('../models/outbound');
const User = require('../models/user');
require('../models/associations');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function P(id, name, detail) { results.push({ s: 'PASS', id }); console.log(`  PASS  ${id}  ${name}${detail ? '\n           ' + detail : ''}`); }
function F(id, name, detail) { results.push({ s: 'FAIL', id }); console.log(`  FAIL  ${id}  ${name}${detail ? '\n           ' + String(detail).replace(/\n/g, '\n           ') : ''}`); }
function I(name, detail) { console.log(`  ....  ${name}${detail ? '  — ' + detail : ''}`); }
const ok = (cond, id, name, detail) => cond ? P(id, name) : F(id, name, detail);

function c(role, id) {
    const token = jwt.sign({ id, role }, process.env.JWT_SECRET, { expiresIn: '3h' });
    // Minimal cookie jar: express-session issues connect.sid, and req.flash lives in the
    // session. Without carrying it back, every request starts a fresh session and the flash
    // set by a POST is invisible to the GET that follows the redirect.
    const jar = { token };
    const cookieHeader = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const absorb = (res) => {
        const set = res.headers && res.headers['set-cookie'];
        if (Array.isArray(set)) {
            for (const line of set) {
                const [pair] = line.split(';');
                const idx = pair.indexOf('=');
                if (idx > 0) jar[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
            }
        }
        return res;
    };
    const base = { maxRedirects: 0, validateStatus: () => true, timeout: 25000 };
    const H = (extra = {}) => ({ Cookie: cookieHeader(), ...extra });
    const client = {
        jar,
        rawGet: (u, headers, t) => axios.get(BASE + u, { ...base, timeout: t || base.timeout, headers: H(headers) }).then(absorb),
        rawPost: (u, body, headers) => axios.post(BASE + u, body, { ...base, headers: H(headers) }).then(absorb),
    };
    return {
        ...client,
        get: (u, t) => client.rawGet(u, { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }, t),
        // A browser form post: HTML-preferring Accept, so handlers answer with redirect+flash.
        form: (u, b) => client.rawPost(u, b, {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        }),
        // An AJAX/API caller: JSON only.
        json: (u, b) => client.rawPost(u, b, { 'Content-Type': 'application/json', Accept: 'application/json' }),
        mp: (u, fields, files) => {
            const bd = '----rg42'; const ch = [];
            for (const [k, v] of fields) ch.push(Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
            for (const [k, fn, ct, tp] of (files || [])) {
                ch.push(Buffer.from(`--${bd}\r\nContent-Disposition: form-data; name="${k}"; filename="${fn}"\r\nContent-Type: ${tp}\r\n\r\n`));
                ch.push(Buffer.from(ct)); ch.push(Buffer.from('\r\n'));
            }
            ch.push(Buffer.from(`--${bd}--\r\n`));
            return client.rawPost(u, Buffer.concat(ch), {
                'Content-Type': `multipart/form-data; boundary=${bd}`,
                Accept: 'text/html,*/*;q=0.8',
            });
        },
    };
}

(async () => {
    const child = spawn(process.execPath, [path.join(ROOT, 'app.js')], {
        cwd: ROOT, env: { ...process.env, PORT, DB_NAME: process.env.DB_NAME, NODE_ENV: 'development', DB_LOGGING: 'false' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', d => log += d.toString());
    child.stderr.on('data', d => log += d.toString());
    const dl = Date.now() + 40000;
    while (Date.now() < dl) { try { await axios.get(`${BASE}/auth/login`, { validateStatus: () => true, timeout: 1500 }); break; } catch { await sleep(300); } }
    await sequelize.authenticate();

    const mkt = c('Marketing', 1), ppic = c('PPIC', 2), prod = c('Production', 3),
        qc = c('QC', 4), fin = c('Finance', 5), pur = c('Purchase', 6),
        rmw = c('Raw Material Warehouse', 7), pw = c('Product Warehouse', 8);
    const today = new Date().toISOString().slice(0, 10);
    const plus7 = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);

    try {
        console.log('\n=== BOOT / STARTUP ===\n');
        ok(!/circular dependency/i.test(log), 'note', 'No circular-dependency warning on boot',
            log.split('\n').filter(l => /circular/i.test(l)).join('\n'));

        console.log('\n=== DASHBOARDS ===\n');
        for (const [n, cl, u] of [['Marketing', mkt, '/dashboard/marketing'], ['PPIC', ppic, '/dashboard/ppic'],
            ['Production', prod, '/dashboard/production'], ['QC', qc, '/dashboard/qc'],
            ['Finance', fin, '/dashboard/finance'], ['Purchase', pur, '/dashboard/purchase'],
            ['RM Warehouse', rmw, '/dashboard/raw-material-warehouse'], ['Product WH', pw, '/productWarehouse']]) {
            const r = await cl.get(u);
            ok(r.status === 200, 'dash', `${n} dashboard renders`, `HTTP ${r.status} ${String(r.data).slice(0, 200)}`);
        }

        // ---------------- F-06 ----------------
        console.log('\n=== F-06 Finance purchase-request page ===\n');
        {
            const r = await fin.get('/finance/rawMaterialRequests');
            ok(r.status === 200, 'F-06', 'GET /finance/rawMaterialRequests renders (was permanently HTTP 400)', `HTTP ${r.status}`);
        }

        console.log('\n=== HAPPY PATH: order -> production -> QC -> stock ===\n');
        const orderFields = [
            ['customerId', '1'], ['products[0][productId]', '1'], ['products[0][quantity]', '5000'],
            ['products[0][satuan]', 'L'], ['products[0][packaging][0][packagingId]', '1'],
            ['products[0][packaging][0][quantity]', '25'], ['paymentType', 'TOP30'], ['tax', 'PPN 11%'],
            ['deadlineOption', 'no'], ['consumables[]', 'Pallet'],
        ];
        let r = await mkt.mp('/orders/create', orderFields, [['po', 'po.pdf', '%PDF', 'application/pdf']]);
        let order = await Order.findOne({ order: [['id', 'DESC']] });
        ok(r.status === 302 && !!order, 'flow', `Marketing created order ${order?.sonumber}`, `HTTP ${r.status}`);
        const ORDER = order.id;

        // ---------------- F-02 ----------------
        console.log('\n=== F-02 order advances to On Production ===\n');
        r = await ppic.form('/production/request',
            `orderId=${ORDER}&productId=1&productName=${encodeURIComponent('Oli Mesin X')}&quantity=4350&prodreqnumber=RG-1&products%5B1%5D%5Bpackagings%5D%5B1%5D%5Bquantity%5D=25`);
        let pr = await ProductionRequest.findOne({ where: { prodreqnumber: 'RG-1' } });
        order = await Order.findByPk(ORDER);
        ok(!!pr, 'flow', `ProductionRequest ${pr?.prodreqnumber} created`, `HTTP ${r.status}`);
        ok(order.status === 'On Production', 'F-02',
            "Order advances to 'On Production' on the request that completes the set", `status='${order.status}'`);
        const PR = pr.id;

        // ---------------- F-12 ----------------
        console.log('\n=== F-12 duplicate production requests ===\n');
        r = await ppic.form('/production/request',
            `orderId=${ORDER}&productId=1&productName=${encodeURIComponent('Oli Mesin X')}&quantity=4350&prodreqnumber=RG-1&products%5B1%5D%5Bpackagings%5D%5B1%5D%5Bquantity%5D=25`);
        let cnt = await ProductionRequest.count({ where: { orderId: ORDER } });
        ok(cnt === 1, 'F-12a', 'Same prodreqnumber rejected', `count=${cnt} HTTP ${r.status}`);

        const rmABefore = (await RawMaterial.findByPk(1)).stock;
        r = await ppic.form('/production/request',
            `orderId=${ORDER}&productId=1&productName=${encodeURIComponent('Oli Mesin X')}&quantity=4350&prodreqnumber=&products%5B1%5D%5Bpackagings%5D%5B1%5D%5Bquantity%5D=25`);
        cnt = await ProductionRequest.count({ where: { orderId: ORDER } });
        const rmAAfter = (await RawMaterial.findByPk(1)).stock;
        ok(cnt === 1 && rmAAfter === rmABefore, 'F-12b',
            'EMPTY prodreqnumber no longer bypasses the guard (no duplicate, no extra stock deduction)',
            `count=${cnt}, raw material ${rmABefore} -> ${rmAAfter}, HTTP ${r.status}`);

        r = await ppic.form('/production/request',
            `orderId=${ORDER}&productId=1&productName=${encodeURIComponent('Oli Mesin X')}&quantity=100&prodreqnumber=RG-1-NEW&products%5B1%5D%5Bpackagings%5D%5B1%5D%5Bquantity%5D=1`);
        cnt = await ProductionRequest.count({ where: { orderId: ORDER } });
        ok(cnt === 1, 'F-12c', 'A fresh prodreqnumber for the same (order, product) is also rejected', `count=${cnt} HTTP ${r.status}`);

        // ---------------- F-04 / F-19 ----------------
        console.log('\n=== F-04 / F-19 production scheduling ===\n');
        await prod.form(`/production/approve/${PR}`, '');
        r = await prod.form(`/production/schedule/${PR}`,
            `startDate=${today}&deadlineDate=${plus7}&quantity=4350&selectedTanks%5B%5D=2&stirSequences%5B%5D=1`);
        let prods = await Production.findAll({ where: { productionRequestId: PR } });
        ok(prods.length === 1, 'flow', `Production scheduled (1 batch)`, `count=${prods.length} HTTP ${r.status}`);
        ok(prods[0]?.status === 'Scheduled', 'F-19',
            "Production row created with status 'Scheduled' (QC 'Upcoming' panel can populate)", `status='${prods[0]?.status}'`);

        r = await prod.form(`/production/schedule/${PR}`,
            `startDate=${today}&deadlineDate=${plus7}&quantity=4350&selectedTanks%5B%5D=2&stirSequences%5B%5D=1`);
        prods = await Production.findAll({ where: { productionRequestId: PR } });
        ok(prods.length === 1 && r.status === 409, 'F-04a', 'Re-scheduling the same request is rejected (409)',
            `count=${prods.length} HTTP ${r.status}`);

        // Date validation + tank double-booking need a second request; make one on order 2.
        const o2 = await Order.create({
            customerName: 'PT ACME', customerId: 1, status: 'Pending', paymentType: 'CBD',
            po: 'x.pdf', sonumber: `RG2-${Date.now()}/SO/MIB/VII/26`, total: 1, pallet: 'false', tax: 'Non Pajak',
        });
        await ppic.form('/production/request',
            `orderId=${o2.id}&productId=1&productName=${encodeURIComponent('Oli Mesin X')}&quantity=100&prodreqnumber=RG-2&products%5B1%5D%5Bpackagings%5D%5B1%5D%5Bquantity%5D=1`);
        const pr2 = await ProductionRequest.findOne({ where: { prodreqnumber: 'RG-2' } });

        r = await prod.form(`/production/schedule/${pr2.id}`,
            `startDate=&deadlineDate=&quantity=100&selectedTanks%5B%5D=1&stirSequences%5B%5D=1`);
        ok(r.status === 400 && /valid start date/i.test(String(r.data)), 'F-04b',
            'Missing schedule dates rejected with a readable message', `HTTP ${r.status}`);

        r = await prod.form(`/production/schedule/${pr2.id}`,
            `startDate=${plus7}&deadlineDate=${today}&quantity=100&selectedTanks%5B%5D=1&stirSequences%5B%5D=1`);
        ok(r.status === 400 && /earlier than the start/i.test(String(r.data)), 'F-04c',
            'Deadline before start date rejected', `HTTP ${r.status}`);

        r = await prod.form(`/production/schedule/${pr2.id}`,
            `startDate=${today}&deadlineDate=${plus7}&quantity=100&selectedTanks%5B%5D=2&stirSequences%5B%5D=1`);
        ok(r.status === 409 && /already booked/i.test(String(r.data)), 'F-04d',
            'Tank already booked by an unfinished production in the same window is rejected', `HTTP ${r.status}`);

        // Schedule it into the free tank so it can be used for the batch-collision test.
        r = await prod.form(`/production/schedule/${pr2.id}`,
            `startDate=${today}&deadlineDate=${plus7}&quantity=100&selectedTanks%5B%5D=1&stirSequences%5B%5D=1`);
        const prod2 = await Production.findOne({ where: { productionRequestId: pr2.id } });
        ok(!!prod2, 'F-04e', 'A different free tank still schedules normally', `HTTP ${r.status}`);

        // ---------------- F-07 ----------------
        console.log('\n=== F-07 batch number uniqueness ===\n');
        const PRODUCTION = prods[0].id;
        await prod.json(`/production/produceBatch/${PRODUCTION}`, {});
        await prod.json(`/production/produceBatch/${prod2.id}`, {});
        const b1 = (await Production.findByPk(PRODUCTION)).batchNumber;
        const b2 = (await Production.findByPk(prod2.id)).batchNumber;
        I('batch numbers', `#${PRODUCTION}=${b1}  #${prod2.id}=${b2}`);
        ok(b1 && b2 && b1 !== b2, 'F-07', 'Two batches get distinct batch numbers', `${b1} vs ${b2}`);
        // And a collision is now impossible at the DB level.
        let uniqueEnforced = false;
        try {
            await Production.update({ batchNumber: b1 }, { where: { id: prod2.id } });
        } catch (e) { uniqueEnforced = e.name === 'SequelizeUniqueConstraintError'; }
        ok(uniqueEnforced, 'F-07b', 'Unique index on Production.batchNumber rejects a duplicate');

        // ---------------- F-13 ----------------
        console.log('\n=== QC + F-13 status whitelist ===\n');
        await prod.json(`/production/sendToQC/${PRODUCTION}`, {});
        r = await qc.json(`/qc/updateStatus/${PRODUCTION}`, { qcStatus: 'Pass', qcComment: 'ok' });
        ok((await Production.findByPk(PRODUCTION)).qcStatus === 'Pass', 'flow', 'Production passes QC', `HTTP ${r.status}`);
        r = await qc.mp(`/qc/retainSample/${PRODUCTION}`,
            [['retainedSampleVolume', '250'], ['expiredDate', plus7], ['noRack', 'R-01']],
            [['bgscan', 'bg.pdf', '%PDF', 'application/pdf']]);
        ok((await Production.findByPk(PRODUCTION)).sampleRetained, 'flow', 'Retained sample recorded', `HTTP ${r.status}`);

        // ---------------- F-03: production stock-in is idempotent (was already OK) ----------------
        console.log('\n=== Production stock-in ===\n');
        const pStockBefore = (await Product.findByPk(1)).stock;
        r = await prod.json(`/production/updateStock/${PRODUCTION}`, { realQuantity: 4350 });
        const pStockAfter = (await Product.findByPk(1)).stock;
        ok(pStockAfter > pStockBefore, 'flow', `Product stock ${pStockBefore} -> ${pStockAfter}`, `HTTP ${r.status}`);
        r = await prod.json(`/production/updateStock/${PRODUCTION}`, { realQuantity: 4350 });
        ok((await Product.findByPk(1)).stock === pStockAfter, 'flow', 'Production stock-in stays idempotent');
        order = await Order.findByPk(ORDER);
        ok(order.status === 'Production Completed', 'flow', `Order auto-advanced to '${order.status}'`);

        // ---------------- F-30 ----------------
        console.log('\n=== F-30 sentQuantities keyed by OrderItem id ===\n');
        const items = await OrderItem.findAll({ where: { orderId: ORDER }, order: [['id', 'ASC']] });
        const pkgBefore = (await Packaging.findByPk(1)).stock;
        r = await ppic.form(`/orders/approve/${ORDER}`, `sentQuantities%5B${items[0].id}%5D=25`);
        order = await Order.findByPk(ORDER);
        const itemsAfter = await OrderItem.findAll({ where: { orderId: ORDER }, order: [['id', 'ASC']] });
        const pkgAfter = (await Packaging.findByPk(1)).stock;
        ok(order.status === 'Approved' && itemsAfter[0].sentQuantity === 25 && (pkgBefore - pkgAfter) === 25,
            'F-30', 'Approval accepts quantities keyed by OrderItem id',
            `status=${order.status} sent=${itemsAfter[0].sentQuantity} pkg ${pkgBefore}->${pkgAfter} HTTP ${r.status}`);

        // ---------------- F-11 ----------------
        console.log('\n=== F-11 payment gate + no status regression ===\n');
        // TOP30 order: shipping before payment is legitimate.
        r = await fin.json(`/finance/proceedDelivery/${ORDER}`, {});
        order = await Order.findByPk(ORDER);
        ok(order.status === 'Ready to Deliver', 'F-11a',
            'TOP order may proceed to delivery before payment (deferred terms respected)', `status=${order.status} HTTP ${r.status}`);

        r = await fin.json(`/finance/markAsPaid/${ORDER}`, {});
        order = await Order.findByPk(ORDER);
        ok(order.status === 'Ready to Deliver' && order.isPaid === true, 'F-11b',
            "Mark as Paid records payment without rolling 'Ready to Deliver' back to 'Paid'",
            `status=${order.status} isPaid=${order.isPaid} HTTP ${r.status}`);

        // A CBD order must NOT be shippable before payment.
        const cbd = await Order.create({
            customerName: 'PT ACME', customerId: 1, status: 'Approved', paymentType: 'CBD',
            po: 'x.pdf', sonumber: `CBD-${Date.now()}/SO/MIB/VII/26`, total: 1, pallet: 'false', tax: 'Non Pajak',
        });
        await OrderItem.create({ orderId: cbd.id, productId: 1, packagingId: 1, quantity: 200, total: 1, unit: 1, satuan: 'L', sentQuantity: 1 });
        r = await fin.json(`/finance/proceedDelivery/${cbd.id}`, {});
        const cbdAfter = await Order.findByPk(cbd.id);
        ok(r.status === 409 && cbdAfter.status === 'Approved', 'F-11c',
            'CBD order cannot be pushed to the warehouse unpaid', `HTTP ${r.status} status=${cbdAfter.status}`);
        await fin.json(`/finance/markAsPaid/${cbd.id}`, {});
        r = await fin.json(`/finance/proceedDelivery/${cbd.id}`, {});
        ok((await Order.findByPk(cbd.id)).status === 'Ready to Deliver', 'F-11d',
            'CBD order proceeds once paid', `HTTP ${r.status}`);

        // ---------------- F-15 ----------------
        console.log('\n=== F-15 warehouse shipping ===\n');
        const outBefore = await Outbound.count({ where: { type: 'Product' } });
        r = await pw.form('/productWarehouse/deliver', `orderId=${ORDER}`);
        order = await Order.findByPk(ORDER);
        const outRows = await Outbound.findAll({ where: { type: 'Product', soPrn: order.sonumber } });
        ok(order.status === 'On Delivery', 'flow', `Order shipped -> '${order.status}'`, `HTTP ${r.status}`);
        ok(outRows.length > 0 && outRows.every(o => Number(o.quantity) > 0), 'F-15a',
            'Outbound rows carry a real quantity (were logged as 0 from stale values)',
            outRows.map(o => `${o.item}=${o.quantity}`).join(', '));

        r = await pw.form('/productWarehouse/deliver', `orderId=${ORDER}`);
        const outAfter = await Outbound.count({ where: { type: 'Product' } });
        ok(outAfter === outBefore + outRows.length, 'F-15b',
            'Replaying "Deliver" writes no extra Outbound rows', `${outBefore} -> ${outAfter}`);

        // ---------------- F-24 ----------------
        console.log('\n=== F-24 order status guards ===\n');
        r = await mkt.form(`/orders/deliver/${ORDER}`, '');
        order = await Order.findByPk(ORDER);
        ok(order.status === 'Delivered', 'flow', `Marketing closed the order -> '${order.status}'`, `HTTP ${r.status}`);
        ok(!!order.paymentDueDate, 'flow', `TOP payment due date set (${order.paymentDueDate})`);

        r = await ppic.form(`/orders/decline/${ORDER}`, '');
        order = await Order.findByPk(ORDER);
        ok(order.status === 'Delivered', 'F-24a', 'A Delivered order can no longer be Declined', `status=${order.status}`);

        const fresh = await Order.create({
            customerName: 'PT ACME', customerId: 1, status: 'Pending', paymentType: 'CBD',
            po: 'x.pdf', sonumber: `DEL-${Date.now()}/SO/MIB/VII/26`, total: 1, pallet: 'false', tax: 'Non Pajak',
        });
        r = await mkt.form(`/orders/deliver/${fresh.id}`, '');
        ok((await Order.findByPk(fresh.id)).status === 'Pending', 'F-24b',
            'A Pending order cannot jump straight to Delivered', `status=${(await Order.findByPk(fresh.id)).status}`);

        // ---------------- F-23 ----------------
        r = await ppic.form(`/orders/process/${fresh.id}`, '');
        ok(r.status === 404, 'F-23', 'Orphan POST /orders/process/:id is gone (404)', `HTTP ${r.status}`);

        // ---------------- F-27 / F-26 ----------------
        r = await pur.form('/rawMaterial/ppic/assignVendor/1', 'vendorId=1');
        const r2 = await pur.form('/ppic/assignVendor/1', 'vendorId=1');
        const r3 = await pur.json('/packaging-request/purchase/forwardToFinance/1', {});
        ok(r.status === 404 && r2.status === 404, 'F-27', 'Dead-end assignVendor routes are gone (404)', `${r.status}/${r2.status}`);
        ok(r3.status === 404, 'F-26', 'No-op forwardToFinance route is gone (404)', `HTTP ${r3.status}`);

        // ---------------- F-09 ----------------
        console.log('\n=== F-09 undelivered queue ===\n');
        const leak = await Order.create({
            customerName: 'PT ACME', customerId: 1, status: 'Pending', paymentType: 'CBD',
            po: 'x.pdf', sonumber: `LEAK-${Date.now()}/SO/MIB/VII/26`, total: 1, pallet: 'false', tax: 'Non Pajak',
        });
        const leakItem = await OrderItem.create({ orderId: leak.id, productId: 1, packagingId: 1, quantity: 200, total: 1, unit: 1, satuan: 'L', sentQuantity: 0 });
        r = await pw.get('/productWarehouse/undelivered');
        ok(r.status === 200 && !String(r.data).includes(leak.sonumber), 'F-09a',
            'Un-approved order no longer appears in the undelivered queue', `HTTP ${r.status}`);
        const stockBefore = (await Product.findByPk(1)).stock;
        r = await pw.form(`/productWarehouse/deliver-remaining/${leakItem.id}`, 'sentQuantity=1');
        const stockAfterLeak = (await Product.findByPk(1)).stock;
        ok(stockAfterLeak === stockBefore && (await Order.findByPk(leak.id)).status === 'Pending', 'F-09b',
            'deliver-remaining refuses an order Finance has not released (no stock moved)',
            `stock ${stockBefore} -> ${stockAfterLeak}, status=${(await Order.findByPk(leak.id)).status}`);

        // ---------------- Procurement: F-25, F-17, F-08, F-10, F-13, F-03, F-14 ----------------
        console.log('\n=== PROCUREMENT SUB-FLOW ===\n');
        const o3 = await Order.create({
            customerName: 'PT ACME', customerId: 1, status: 'Pending', paymentType: 'CBD',
            po: 'x.pdf', sonumber: `PRC-${Date.now()}/SO/MIB/VII/26`, total: 1, pallet: 'false', tax: 'Non Pajak',
        });

        // F-28: shortage now flashes + redirects instead of a raw text page.
        // ppic.form() sends a browser-like Accept and carries the session cookie, so the
        // flash set here survives to the GET that follows the redirect.
        r = await ppic.form('/production/request',
            `orderId=${o3.id}&productId=2&productName=${encodeURIComponent('Grease Y')}&quantity=950&prodreqnumber=PRC-1&products%5B2%5D%5Bpackagings%5D%5B1%5D%5Bquantity%5D=5`);
        ok(r.status === 302 && (r.headers.location || '').includes(`/ppic/request/${o3.id}`), 'F-28a',
            'Browser form post: raw-material shortage redirects back to the request page (was a raw 400 text page)',
            `HTTP ${r.status} -> ${r.headers.location}`);

        // Follow the redirect: the page must actually render the flash naming the shortfall.
        {
            const follow = await ppic.get(`/ppic/request/${o3.id}`);
            const html = String(follow.data);
            const showsFlash = /Stok bahan baku belum cukup/.test(html) && /Scarce C/.test(html);
            ok(follow.status === 200 && showsFlash, 'F-28b',
                'The redirected page shows the shortfall message naming the missing material',
                `HTTP ${follow.status}, flash present=${showsFlash}`);
        }

        // An API/XHR caller still gets JSON.
        r = await ppic.json('/production/request', {
            orderId: o3.id, productId: 2, productName: 'Grease Y', quantity: 950,
            prodreqnumber: 'PRC-2', products: { 2: { packagings: { 1: { quantity: 5 } } } },
        });
        ok(r.status === 400 && r.data && r.data.success === false, 'F-28c',
            'JSON caller still receives a structured error', `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);

        r = await ppic.json('/rawMaterial/requestRawMaterial', { orderId: o3.id, materialName: 'Scarce C', quantity: 500 });
        const rmr = await RawMaterialRequest.findOne({ order: [['id', 'DESC']] });
        ok(!!rmr, 'flow', `RawMaterialRequest for '${rmr?.materialName}' created`, `HTTP ${r.status}`);
        const RMR = rmr.id;

        // F-14: request with no vendors cannot be completed
        r = await ppic.json(`/rawMaterial/complete/${RMR}`, {});
        ok(r.status === 400 && /no vendor/i.test(JSON.stringify(r.data)), 'F-14a',
            'Request with ZERO vendors cannot be marked Completed', `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);

        // F-25: split before realQuantity gives an actionable message
        r = await pur.json(`/rawMaterial/splitQuantity/${RMR}`, {
            vendorIds: [1], splitQuantities: [500], taxes: ['PPN 11%'], paymentTypes: ['CBD'],
        });
        ok(r.status === 400 && /Real Quantity/i.test(JSON.stringify(r.data)), 'F-25',
            'Split without Real Quantity names the missing step', `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);

        await pur.json(`/purchase/setRealQuantity/${RMR}`, { realQuantity: 500 });

        // F-17: fractional split now accepted
        r = await pur.json(`/rawMaterial/splitQuantity/${RMR}`, {
            vendorIds: [1, 2], splitQuantities: [250.5, 249.5], taxes: ['PPN 11%', 'PPN 11%'], paymentTypes: ['CBD', 'CBD'],
        });
        let rmvs = await RawMaterialRequestVendor.findAll({ where: { rawMaterialRequestId: RMR }, order: [['id', 'ASC']] });
        ok(r.status < 400 && rmvs.length === 2, 'F-17',
            'Fractional raw-material split [250.5, 249.5] is accepted', `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
        I('vendor splits', rmvs.map(v => `v${v.vendorId}=${v.splitQuantity} ${v.ponumber} ${v.status}`).join(', '));

        const V1 = rmvs[0].id, V2 = rmvs[1].id;

        // F-10: pay before approve is rejected
        r = await fin.json(`/finance/payRawMaterial/${V1}`, {});
        ok(r.status === 409 && (await RawMaterialRequestVendor.findByPk(V1)).status === 'Pending', 'F-10a',
            'Finance cannot pay a vendor PO that was never approved', `HTTP ${r.status}`);
        r = await fin.json(`/finance/deliverRawMaterial/${V1}`, {});
        ok(r.status === 409, 'F-10b', 'Finance cannot mark an unapproved PO as On Delivery', `HTTP ${r.status}`);

        await fin.json(`/finance/approveRawMaterial/${V1}`, {});
        // CBD must be paid before shipping
        r = await fin.json(`/finance/deliverRawMaterial/${V1}`, {});
        ok(r.status === 409 && /bukan TOP/i.test(JSON.stringify(r.data)), 'F-10c',
            'CBD vendor PO must be paid before the vendor ships', `HTTP ${r.status}`);
        await fin.json(`/finance/payRawMaterial/${V1}`, {});
        r = await fin.json(`/finance/deliverRawMaterial/${V1}`, {});
        ok((await RawMaterialRequestVendor.findByPk(V1)).status === 'On Delivery', 'F-10d',
            'Approved + Paid PO ships normally', `HTTP ${r.status}`);

        // F-08: re-splitting after Finance acted is rejected
        r = await pur.json(`/rawMaterial/splitQuantity/${RMR}`, {
            vendorIds: [1], splitQuantities: [500], taxes: ['PPN 11%'], paymentTypes: ['CBD'],
        });
        rmvs = await RawMaterialRequestVendor.findAll({ where: { rawMaterialRequestId: RMR } });
        ok(r.status === 409 && rmvs.some(v => v.id === V1), 'F-08a',
            'Re-submitting a split no longer destroys vendor rows Finance has acted on',
            `HTTP ${r.status}, V1 still present=${rmvs.some(v => v.id === V1)}`);

        // F-13 + F-03: QC whitelist and stock-in idempotency
        await rmw.json(`/rawMaterial/received/${V1}`, {});
        await rmw.json(`/rawMaterial/testToQC/${V1}`, {});
        r = await qc.json(`/qc/updateStatusRawMaterial/${V1}`, { qcStatus: 'NotARealStatus', qcComment: 'x' });
        ok(r.status === 400 && (await RawMaterialRequestVendor.findByPk(V1)).qcStatus === 'Pending', 'F-13a',
            'QC raw-material endpoint rejects an unknown status', `HTTP ${r.status}`);
        r = await qc.json(`/qc/updateStatusRawMaterial/${V1}`, { qcStatus: 'Pass', qcComment: 'ok' });
        ok(r.status === 400 && /Batch number and expiry/i.test(JSON.stringify(r.data)), 'F-13b',
            'A Pass verdict requires batch number + expiry date', `HTTP ${r.status}`);
        await qc.json(`/qc/updateStatusRawMaterial/${V1}`, { qcStatus: 'Pass', qcComment: 'ok', batchNumber: 'B-RM-1', expiredDate: plus7 });

        const scarceBefore = (await RawMaterial.findByPk(3)).stock;
        r = await rmw.json(`/rawMaterial/updateStock/${V1}`, { realQuantity: 300 });
        const scarceMid = (await RawMaterial.findByPk(3)).stock;
        ok(scarceMid > scarceBefore, 'flow', `Raw material stocked in ${scarceBefore} -> ${scarceMid}`, `HTTP ${r.status}`);
        r = await rmw.json(`/rawMaterial/updateStock/${V1}`, { realQuantity: 300 });
        const scarceAfter = (await RawMaterial.findByPk(3)).stock;
        ok(r.status === 400 && scarceAfter === scarceMid, 'F-03a',
            'Raw-material stock-in cannot be replayed', `HTTP ${r.status}, stock ${scarceMid} -> ${scarceAfter}`);

        // F-14b: parent request with an open vendor cannot close
        r = await ppic.json(`/rawMaterial/complete/${RMR}`, {});
        ok(r.status === 400, 'F-14b', 'Parent request with an open vendor delivery cannot be completed', `HTTP ${r.status}`);

        // Packaging side: F-03 + F-08
        console.log('\n=== PACKAGING SUB-FLOW ===\n');
        r = await ppic.json('/packaging-request', { orderId: o3.id, packagingName: 'Pail 20L', quantity: 50 });
        const pkr = await PackagingRequest.findOne({ order: [['id', 'DESC']] });
        ok(!!pkr, 'flow', `PackagingRequest for '${pkr?.packagingName}' created`, `HTTP ${r.status}`);
        r = await ppic.json('/packaging-request', { orderId: o3.id, packagingName: 'Pail 20L', quantity: 50 });
        const pkrCount = await PackagingRequest.count({ where: { orderId: o3.id, packagingId: 2 } });
        ok(pkrCount === 1, 'F-18', 'Duplicate packaging request de-duplicated (already worked; kept working)', `count=${pkrCount}`);

        await pur.json(`/packaging-request/purchase/setRealQuantity/${pkr.id}`, { realQuantity: 50 });
        r = await pur.json(`/packaging-request/purchase/submitSplitQuantities/${pkr.id}`, {
            vendorIds: [1], splitQuantities: [50], taxes: ['PPN 11%'], paymentTypes: ['TOP30'],
        });
        let pkvs = await PackagingRequestVendor.findAll({ where: { packagingRequestId: pkr.id } });
        ok(pkvs.length === 1, 'flow', 'Packaging vendor split created', `HTTP ${r.status}`);
        const PKV = pkvs[0].id;

        await fin.json(`/packaging-request/finance/approve/${PKV}`, {});
        await fin.json(`/packaging-request/finance/pay/${PKV}`, {});
        r = await pur.json(`/packaging-request/purchase/submitSplitQuantities/${pkr.id}`, {
            vendorIds: [2], splitQuantities: [50], taxes: ['PPN 11%'], paymentTypes: ['CBD'],
        });
        pkvs = await PackagingRequestVendor.findAll({ where: { packagingRequestId: pkr.id } });
        ok(r.status === 409 && pkvs.some(v => v.id === PKV), 'F-08b',
            'Re-submitting a packaging split no longer deletes the already-Paid vendor row',
            `HTTP ${r.status}, paid row present=${pkvs.some(v => v.id === PKV)}`);

        await rmw.json(`/packaging-request/received/${PKV}`, {});
        await rmw.json(`/packaging-request/testToQC/${PKV}`, {});
        r = await qc.json(`/packaging-request/qc/updateStatus/${PKV}`, { qcStatus: 'Nonsense' });
        ok(r.status === 400, 'F-13c', 'QC packaging endpoint rejects an unknown status', `HTTP ${r.status}`);
        await qc.json(`/packaging-request/qc/updateStatus/${PKV}`, { qcStatus: 'Pass', qcComment: 'ok' });
        const pailBefore = (await Packaging.findByPk(2)).stock;
        r = await rmw.json(`/packaging-request/updateStock/${PKV}`, { realQuantity: 50 });
        const pailMid = (await Packaging.findByPk(2)).stock;
        ok(pailMid > pailBefore, 'flow', `Packaging stocked in ${pailBefore} -> ${pailMid}`, `HTTP ${r.status}`);
        r = await rmw.json(`/packaging-request/updateStock/${PKV}`, { realQuantity: 50 });
        ok(r.status === 400 && (await Packaging.findByPk(2)).stock === pailMid, 'F-03b',
            'Packaging stock-in cannot be replayed', `HTTP ${r.status}`);

        // ---------------- COMPLAINT / REWORK: F-01, F-05, F-20, F-21, F-22, F-14 ----------------
        console.log('\n=== COMPLAINT / REWORK SUB-FLOW ===\n');
        await Product.update({ stock: 50000 }, { where: { id: 1 } });
        const dOrder = await Order.create({
            customerName: 'PT ACME', customerId: 1, status: 'Delivered', paymentType: 'CBD',
            po: 'x.pdf', sonumber: `CMP-${Date.now()}/SO/MIB/VII/26`, total: 1, pallet: 'false', tax: 'Non Pajak',
        });
        await OrderItem.create({ orderId: dOrder.id, productId: 1, packagingId: 1, quantity: 400, total: 1, unit: 2, satuan: 'L', sentQuantity: 2 });

        const stockBeforeCmp = (await Product.findByPk(1)).stock;
        r = await mkt.json('/complain/create', {
            orderId: dOrder.id, sonumber: dOrder.sonumber, customerName: dOrder.customerName,
            items: [{ product: 'Oli Mesin X', quantityRejected: 200, notes: 'Warna keruh' }],
        });
        const cmp = await Complain.findOne({ order: [['id', 'DESC']] });
        let ci = await ComplainItem.findOne({ where: { complainId: cmp.id } });
        ok(!!ci, 'flow', `Complaint ${cmp.sonumber} created`, `HTTP ${r.status}`);
        const stockAfterCmp = (await Product.findByPk(1)).stock;
        ok(stockAfterCmp === stockBeforeCmp, 'F-22',
            'Returned goods stay OUT of the sellable stock pool (cannot be allocated to a new order)',
            `stock ${stockBeforeCmp} -> ${stockAfterCmp}`);

        // Invalid payloads are now rejected atomically.
        r = await mkt.json('/complain/create', {
            orderId: dOrder.id, sonumber: dOrder.sonumber, customerName: 'PT ACME',
            items: [{ product: 'Oli Mesin X', quantityRejected: 5 }, { product: 'Does Not Exist', quantityRejected: 5 }],
        });
        const cmpCount = await Complain.count();
        ok(r.status === 400, 'F-22b', 'A complaint naming an unknown product is rejected without writing a partial record',
            `HTTP ${r.status}, complaints=${cmpCount}`);

        await pw.form('/productWarehouse/proceed-to-qc', `complainItemId=${ci.id}`);
        await qc.form('/qc/proceed-to-rework', `complainItemId=${ci.id}`);
        await pw.form('/productWarehouse/proceed-to-ppic', `complainItemId=${ci.id}`);
        await ppic.form(`/complain/request-rework/${ci.id}`, '');
        ci = await ComplainItem.findByPk(ci.id);
        ok(ci.status === 'Sent to Production', 'flow', `Complaint routed to Production (${ci.status})`);

        // ---------------- F-01: the connection leak ----------------
        console.log('\n=== F-01 rework scheduling: no connection leak ===\n');
        const cmp2 = await Complain.create({ orderId: dOrder.id, sonumber: dOrder.sonumber, customerName: 'PT ACME', status: 'Open' });
        const ci2 = await ComplainItem.create({ complainId: cmp2.id, productId: 1, product: 'Oli Mesin X', quantityRejected: 10, notes: 'leak test', status: 'Sent to Production' });
        await ComplainItemRawMaterial.create({ complainItemId: ci2.id, rawMaterialName: 'Scarce C', quantity: 999999, unit: 'KG' });

        let allFast = true;
        for (let i = 1; i <= 8; i++) {
            const t0 = Date.now();
            const rr = await prod.form(`/complain/scheduleRework/${ci2.id}`,
                `startDate=${today}&deadlineDate=${plus7}&quantity=10&tanks%5B%5D=1&stirSequences%5B%5D=1`)
                .catch(e => ({ status: 'TIMEOUT/' + e.code }));
            const ms = Date.now() - t0;
            if (rr.status !== 400 || ms > 5000) allFast = false;
            if (i <= 2 || i >= 7) I(`attempt #${i}`, `HTTP ${rr.status} in ${ms}ms`);
        }
        const health = await prod.get('/dashboard/production', 15000).catch(e => ({ status: 'TIMEOUT/' + e.code }));
        ok(allFast && health.status === 200, 'F-01',
            '8 failed rework attempts leak no connections — the app still serves pages',
            `all fast=${allFast}, dashboard HTTP ${health.status}`);
        ok(!/ConnectionAcquireTimeout/i.test(log), 'F-01b', 'No connection-pool timeouts in the server log');

        // Validation messages instead of raw Sequelize errors
        r = await prod.form(`/complain/scheduleRework/${ci2.id}`, `startDate=${today}&deadlineDate=${plus7}&quantity=10`);
        ok(r.status === 400 && /select at least one tank/i.test(String(r.data)), 'F-01c',
            'Missing tanks gives a readable message (was a raw "WHERE parameter id" error)', `HTTP ${r.status}`);

        // ---------------- F-05 / F-20 / F-21 ----------------
        console.log('\n=== F-05 / F-20 / F-21 rework accounting ===\n');
        r = await prod.form(`/complain/scheduleRework/${ci.id}`,
            `startDate=${today}&deadlineDate=${plus7}&quantity=200&tanks%5B%5D=1&stirSequences%5B%5D=1`);
        let rw = await ComplainRework.findOne({ where: { complainItemId: ci.id }, order: [['id', 'DESC']] });
        ok(!!rw, 'flow', `Rework scheduled #${rw?.id} qty=${rw?.quantity}`, `HTTP ${r.status}`);

        r = await prod.form(`/complain/scheduleRework/${ci.id}`,
            `startDate=${today}&deadlineDate=${plus7}&quantity=200&tanks%5B%5D=1&stirSequences%5B%5D=1`);
        const rwCount = await ComplainRework.count({ where: { complainItemId: ci.id } });
        ok(rwCount === 1, 'F-01d', 'Rework cannot be scheduled twice (raw material consumed once)', `count=${rwCount} HTTP ${r.status}`);

        await prod.json(`/complain/produceBatch/${rw.id}`, {});
        await prod.json(`/complain/sendToQC/${rw.id}`, {});
        await qc.json(`/qc/updateReworkStatus/${rw.id}`, { qcStatus: 'Pass', qcComment: 'ok' });
        rw = await ComplainRework.findByPk(rw.id);

        const sBefore = (await Product.findByPk(1)).stock;
        await prod.form(`/complain/updateStock/${rw.id}`, 'realQuantity=200');
        const sMid = (await Product.findByPk(1)).stock;
        await prod.form(`/complain/proceedToDeliver/${rw.id}`, '');
        r = await pw.form(`/complain/deliver-rework/${ci.id}`, '');
        const sAfter = (await Product.findByPk(1)).stock;
        ci = await ComplainItem.findByPk(ci.id);
        const rwOut = await Outbound.findOne({ where: { reason: 'Rework' }, order: [['id', 'DESC']] });

        ok(ci.status === 'Delivered', 'flow', `Rework redelivered (${ci.status})`, `HTTP ${r.status}`);
        ok(sMid > sBefore && sAfter === sBefore, 'F-05',
            'Rework output is added to stock and deducted again on redelivery (net zero, no inflation)',
            `stock ${sBefore} -> ${sMid} -> ${sAfter}`);
        ok(rwOut && rwOut.batchNumber === rw.batchNumber, 'F-20',
            'Rework Outbound row carries the real batch number', `ledger='${rwOut?.batchNumber}' actual='${rw.batchNumber}'`);

        r = await ppic.json(`/complain/complete/${cmp.id}`, {});
        const cmpAfter = await Complain.findByPk(cmp.id);
        const ciFinal = await ComplainItem.findByPk(ci.id);
        // Complains.status is ENUM('Open','In Progress','Scheduled','Resolved','Closed') — a
        // different vocabulary from the item's 'Completed'.
        ok(cmpAfter.status === 'Closed' && ciFinal.status === 'Completed', 'F-21',
            'Closing a complaint closes the parent Complain row too (Closed) and its items (Completed)',
            `Complain.status='${cmpAfter.status}' item='${ciFinal.status}' HTTP ${r.status}`);

        const emptyCmp = await Complain.create({ orderId: dOrder.id, sonumber: dOrder.sonumber, customerName: 'PT ACME', status: 'Open' });
        r = await ppic.json(`/complain/complete/${emptyCmp.id}`, {});
        ok(r.status === 400, 'F-14c', 'A complaint with zero items cannot be completed', `HTTP ${r.status}`);

        // ---------------- F-16 ----------------
        console.log('\n=== F-16 username uniqueness ===\n');
        let dupRejected = false;
        try { await User.create({ username: 'ppic', role: 'PPIC', password: 'x' }); }
        catch (e) { dupRejected = e.name === 'SequelizeUniqueConstraintError'; }
        ok(dupRejected, 'F-16', 'Duplicate username rejected by the unique index');

        // ---------------- AUTHORIZATION ----------------
        console.log('\n=== AUTHORIZATION ===\n');
        for (const [role, cl, method, url] of [
            ['Marketing', mkt, 'POST', `/orders/approve/${o3.id}`],
            ['Production', prod, 'POST', `/finance/markAsPaid/${o3.id}`],
            ['QC', qc, 'GET', '/dashboard/finance'],
            ['Purchase', pur, 'GET', '/productWarehouse'],
        ]) {
            const res2 = method === 'GET' ? await cl.get(url) : await cl.form(url, '');
            ok(res2.status === 403, 'authz', `${role} blocked from ${method} ${url}`, `HTTP ${res2.status}`);
        }

        console.log('\n=== SERVER LOG ===\n');
        // Constraint violations we deliberately provoke in this suite are expected; anything
        // else in the log is a real problem.
        const EXPECTED = /SequelizeUniqueConstraintError|Duplicate entry/;
        const errs = [...new Set(log.split('\n').filter(l =>
            /TypeError|ReferenceError|Sequelize\w*Error|Unhandled|ConnectionAcquireTimeout/.test(l)
            && !EXPECTED.test(l)))];
        if (errs.length) {
            F('log', 'Unexpected error lines in the server log');
            // Print each with 6 lines of following context so the cause is identifiable.
            const lines = log.split('\n');
            for (const e of errs.slice(0, 6)) {
                const i = lines.findIndex(l => l === e);
                console.log('    --- ' + e.trim());
                lines.slice(Math.max(0, i - 4), i + 4).forEach(l => console.log('      | ' + l.trim().slice(0, 190)));
            }
        } else {
            P('log', 'No unexpected errors in the server log');
        }
    } catch (e) {
        F('harness', 'suite crashed', e.stack || e.message);
    } finally {
        child.kill();
        await sequelize.close().catch(() => {});
    }

    const pass = results.filter(x => x.s === 'PASS').length;
    const fail = results.filter(x => x.s === 'FAIL').length;
    console.log(`\n${'='.repeat(52)}\n  ${pass} passed, ${fail} failed`);
    if (fail) console.log('  failing: ' + results.filter(x => x.s === 'FAIL').map(x => x.id).join(', '));
    process.exitCode = fail ? 1 : 0;
})();
