/**
 * Create + seed the isolated database used by tests/workflow.test.js.
 *
 * Drops and recreates the test schema, then inserts the minimum master data the
 * Customer Order -> Delivery workflow needs: one user per role, a customer, two products
 * with formulas, three raw materials (one deliberately at zero stock to exercise the
 * shortage path), two packagings (one at zero stock), two vendors, two tanks, consumables.
 *
 * Never touches the development/production database — it only ever writes to
 * WF_DB_NAME (default `mib_wftest`).
 *
 *   npm run test:workflow   (runs this first, then the suite)
 */
require('dotenv').config();

const TEST_DB = process.env.WF_DB_NAME || 'mib_wftest';
if (TEST_DB === process.env.DB_NAME) {
    console.error(`Refusing to run: the test database name ('${TEST_DB}') matches DB_NAME. ` +
        `This script drops the schema — point WF_DB_NAME at a throwaway database.`);
    process.exit(1);
}
process.env.DB_NAME = TEST_DB;

const { Sequelize } = require('sequelize');
const sequelize = require('../config/database');
const bcrypt = require('bcryptjs');

const User = require('../models/user');
const Customer = require('../models/customer');
const Product = require('../models/product');
const RawMaterial = require('../models/rawMaterial');
const Packaging = require('../models/packaging');
const ProductFormula = require('../models/productFormula');
const Vendor = require('../models/vendor');
const Tank = require('../models/tank');
const Consumable = require('../models/consumable');
require('../models/associations');

(async () => {
    // Create the schema if it doesn't exist yet, so the suite runs on a clean machine.
    const admin = new Sequelize('', process.env.DB_USER, process.env.DB_PASSWORD, {
        host: process.env.DB_HOST, dialect: process.env.DB_DIALECT, logging: false,
    });
    await admin.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
    await admin.query(`CREATE DATABASE \`${TEST_DB}\``);
    await admin.close();

    await sequelize.sync({ force: true });

    const hash = await bcrypt.hash('test1234', 10);
    const roles = ['Marketing', 'PPIC', 'Production', 'QC', 'Finance', 'Purchase',
        'Raw Material Warehouse', 'Product Warehouse', 'R&D'];
    for (const r of roles) {
        await User.create({ username: r.toLowerCase().replace(/[^a-z]/g, ''), password: hash, role: r });
    }

    await Customer.create({
        name: 'Budi', phone: '08111', email: 'budi@acme.co.id',
        alamat: 'Jl. Test 1', perusahaan: 'PT ACME', cp: 'Budi'
    });

    const rmA = await RawMaterial.create({ name: 'Base Oil A', stock: 10000, price: 15000, form: 'Liquid', density: 0.87 });
    const rmB = await RawMaterial.create({ name: 'Additive B', stock: 10000, price: 40000, form: 'Liquid', density: 0.95 });
    const rmC = await RawMaterial.create({ name: 'Scarce C', stock: 0, price: 90000, form: 'Solid', density: null });

    await Packaging.create({ name: 'Drum 200L', volume: 200, stock: 500, price: 250000 });
    await Packaging.create({ name: 'Pail 20L', volume: 20, stock: 0, price: 35000 });

    const p1 = await Product.create({ name: 'Oli Mesin X', density: 0.87, stock: 0, price: 20000 });
    await ProductFormula.create({ productId: p1.id, rawMaterialId: rmA.id, percentage: 60 });
    await ProductFormula.create({ productId: p1.id, rawMaterialId: rmB.id, percentage: 40 });

    const p2 = await Product.create({ name: 'Grease Y', density: 0.95, stock: 0, price: 35000 });
    await ProductFormula.create({ productId: p2.id, rawMaterialId: rmA.id, percentage: 50 });
    await ProductFormula.create({ productId: p2.id, rawMaterialId: rmC.id, percentage: 50 });

    await Vendor.create({ name: 'PT Vendor Satu', address: 'Jl. V1', contact: '021' });
    await Vendor.create({ name: 'PT Vendor Dua', address: 'Jl. V2', contact: '022' });

    await Tank.create({ name: 'T1', volume: 1000 });
    await Tank.create({ name: 'T2', volume: 5000 });

    for (const [name, fee] of [['Sticker', 500], ['Pallet', 1000], ['Wrap', 200], ['Handling', 1500],
        ['Logistic', 2500], ['Triplek', 300], ['Peti', 1200], ['Kabel Ties', 100]]) {
        await Consumable.create({ name, fee });
    }

    console.log('SEEDED');
    await sequelize.close();
})().catch(e => { console.error('SEED FAIL', e); process.exit(1); });
