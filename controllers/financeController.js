const RawMaterialRequest = require('../models/rawMaterialRequest');
const Vendor = require('../models/vendor');
const Order = require('../models/order');
const { Op } = require('sequelize');
const Customer = require('../models/customer');
const OrderItem = require('../models/orderItem');
const Product = require('../models/product');
const RawMaterialRequestVendor = require('../models/rawMaterialRequestVendor');
const RawMaterial = require('../models/rawMaterial');
const PackagingRequest = require('../models/packagingRequest');
const PackagingRequestVendor = require('../models/packagingRequestVendor');
const Packaging = require('../models/packaging');
// `sequelize` here is the LIBRARY (used for fn/col/literal in the aggregate queries below),
// NOT the connection instance. The through-models below used to be looked up as
// `sequelize.models.rawmaterialvendor`, which is undefined on the library object and threw —
// GET /finance/rawMaterialRequests failed with HTTP 400 every single time. Import the
// through-models directly instead: no registry lookup, no case-sensitivity trap
// (the model is registered as 'RawMaterialVendor', not 'rawmaterialvendor').
const sequelize = require('sequelize');
const db = require('../config/database'); // the connection instance (transactions live here)
const RawMaterialVendor = require('../models/rawMaterialVendor');
const PackagingVendor = require('../models/packagingVendor');
const User = require('../models/user'); // Add User model import
const {
    ORDER_STATUS,
    REQUEST_STATUS,
    assertOrderTransition,
    assertVendorPoTransition,
} = require('../utils/statuses');

const getFinanceData = async () => {
    try {
        // Get income from orders
        const income = await Order.findAll({
            where: {
                status: 'Paid'
            },
            attributes: [
                [sequelize.fn('DATE', sequelize.col('createdAt')), 'date'],
                [sequelize.fn('SUM', sequelize.col('total')), 'total']
            ],
            group: [sequelize.fn('DATE', sequelize.col('createdAt'))],
            order: [[sequelize.fn('DATE', sequelize.col('createdAt')), 'ASC']],
            raw: true
        });

        // Get spending from raw materials.
        //
        // The date column MUST be qualified. A bare col('createdAt') is ambiguous once the
        // RawMaterialRequest join is added (both tables have one), so MySQL rejected the whole
        // query with "Column 'createdAt' in field list is ambiguous" on every Finance page
        // load. getFinanceData swallows its own errors and returns empty arrays, so this was
        // invisible — the dashboard's charts are currently built client-side from the
        // all* arrays, which is why nobody noticed the aggregate never worked.
        const rmDate = sequelize.fn('DATE', sequelize.col('RawMaterialRequestVendor.createdAt'));
        const rawMaterialSpending = await RawMaterialRequestVendor.findAll({
            where: {
                status: 'Paid'
            },
            include: [{
                model: RawMaterialRequest,
                // `attributes: []` on BOTH levels: the join is still needed for the price, but
                // any selected column would land in the SELECT list without being in GROUP BY,
                // which MySQL's ONLY_FULL_GROUP_BY (on by default since 5.7) rejects.
                attributes: [],
                include: [{ model: RawMaterial, attributes: [] }]
            }],
            attributes: [
                [rmDate, 'date'],
                [sequelize.literal('SUM(`RawMaterialRequestVendor`.`splitQuantity` * `RawMaterialRequest->RawMaterial`.`price`)'), 'total']
            ],
            group: [rmDate],
            order: [[rmDate, 'ASC']],
            raw: true
        });

        // Get spending from packaging (same qualification applies)
        const pkgDate = sequelize.fn('DATE', sequelize.col('PackagingRequestVendor.createdAt'));
        const packagingSpending = await PackagingRequestVendor.findAll({
            where: {
                status: 'Paid'
            },
            include: [{
                model: PackagingRequest,
                attributes: [],
                include: [{ model: Packaging, attributes: [] }]
            }],
            attributes: [
                [pkgDate, 'date'],
                [sequelize.literal('SUM(`PackagingRequestVendor`.`splitQuantity` * `PackagingRequest->Packaging`.`price`)'), 'total']
            ],
            group: [pkgDate],
            order: [[pkgDate, 'ASC']],
            raw: true
        });

        // Combine raw material and packaging spending
        const spendingByDate = {};
        [...rawMaterialSpending, ...packagingSpending].forEach(spend => {
            const date = spend.date;
            if (!spendingByDate[date]) {
                spendingByDate[date] = 0;
            }
            spendingByDate[date] += parseFloat(spend.total || 0);
        });

        const spending = Object.entries(spendingByDate).map(([date, total]) => ({
            date,
            total
        })).sort((a, b) => new Date(a.date) - new Date(b.date));

        return {
            income: income.map(i => ({
                date: i.date,
                total: parseFloat(i.total || 0)
            })),
            spending
        };
    } catch (error) {
        // Loud on purpose: a swallowed error here reads as "no spending" rather than
        // "the query is broken", which is exactly how the ambiguous-column bug above
        // survived unnoticed.
        console.error('Finance income/spending aggregate failed (income & spending will be empty):', error);
        return { income: [], spending: [] };
    }
};

exports.getFinanceRawMaterialRequests = async (req, res) => {
    try {
        const rawMaterialRequestsVendors = await RawMaterialRequestVendor.findAll({
            where: {
                status: ['Approved', 'Pending', 'Paid']
            },
            include: [
                { 
                    model: RawMaterialRequest,
                    include: [{ 
                        model: RawMaterial, 
                        attributes: ['price', 'density'],
                        include: [{
                            model: Vendor,
                            through: {
                                model: RawMaterialVendor,
                                attributes: ['price']
                            }
                        }]
                    }]
                },
                { model: Vendor }
            ]
        });

        const packagingRequestVendors = await PackagingRequestVendor.findAll({
            where: {
                status: ['Approved', 'Pending', 'Paid']
            },
            include: [
                { 
                    model: PackagingRequest,
                    include: [{ 
                        model: Packaging,
                        include: [{
                            model: Vendor,
                            through: {
                                model: PackagingVendor,
                                attributes: ['price']
                            }
                        }]
                    }]
                },
                { model: Vendor }
            ]
        });

        const orders = await Order.findAll({
            where: {
                status: ['Approved', 'Paid', 'Ready to Deliver']
            },
            include: [
                {
                    model: OrderItem,
                    as: 'OrderItems',
                    include: [{
                        model: Product,
                        attributes: ['name']
                    }]
                },
                {
                    model: Customer,
                    attributes: ['name']
                }
            ]
        });
        const userRole = req.user.role;
        // Get finance data for graphs
        const { income, spending } = await getFinanceData();

        // Fetch users for chat feature
        const users = await User.findAll({
            attributes: ['id', 'username', 'role']
        });

        res.render('dashboards/finance', {
            orders,
            rawMaterialRequestsVendors,
            packagingRequestVendors,
            // chart datasets (the view reads all* for the buying/selling charts)
            allOrders: orders,
            allRawMaterialRequestsVendors: rawMaterialRequestsVendors,
            allPackagingRequestVendors: packagingRequestVendors,
            userRole,
            userId: req.user.id,
            users, // Add users data
            path: '/dashboard/finance',
            financeData: {
                income,
                spending
            }
        });
    } catch (error) {
        console.error('Error fetching requests for finance:', error);
        res.status(400).send('Something went wrong. Please try again.');
    }
};


exports.approveRawMaterialRequest = async (req, res) => {
    try {
        const requestId = req.params.id;
        const request = await RawMaterialRequestVendor.findByPk(requestId, {
            include: [{ model: RawMaterialRequest, include: [RawMaterial] }]
        });

        if (!request) {
            return res.status(404).json({ success: false, message: 'Raw material request not found' });
        }

        try {
            assertVendorPoTransition(request.status, REQUEST_STATUS.APPROVED);
        } catch (e) {
            return res.status(e.statusCode || 409).json({ success: false, message: e.message });
        }

        request.status = REQUEST_STATUS.APPROVED;
        await request.save();

        // Generate new actions HTML based on payment type
        let newActions = '';
        if (request.paymentType === 'CBD' || request.paymentType === 'DP') {
            newActions = `
                <div class="action-buttons">
                    <button class="btn btn-success paid-request-btn" data-id="${request.id}">
                        <i class="bi bi-cash"></i>
                        Mark as Paid
                    </button>
                </div>
            `;
        } else {
            newActions = `
                <div class="action-buttons">
                    <button class="btn btn-primary deliver-request-btn" data-id="${request.id}" data-payment="${request.paymentType}">
                        <i class="bi bi-truck"></i>
                        Deliver
                    </button>
                </div>
            `;
        }

        res.json({ 
            success: true, 
            status: 'Approved',
            newActions
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server Error' });
    }
};

exports.declineRawMaterialRequest = async (req, res) => {
    try {
        const requestId = req.params.id;
        const request = await RawMaterialRequestVendor.findByPk(requestId);

        if (!request) {
            return res.status(404).json({ success: false, message: 'Raw material request not found' });
        }

        try {
            assertVendorPoTransition(request.status, REQUEST_STATUS.DECLINED);
        } catch (e) {
            return res.status(e.statusCode || 409).json({ success: false, message: e.message });
        }

        request.status = REQUEST_STATUS.DECLINED;
        await request.save();

        res.json({ 
            success: true, 
            status: 'Declined',
            newActions: '<div class="action-buttons"></div>' // No actions for declined requests
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server Error' });
    }
};

exports.payRawMaterialRequest = async (req, res) => {
    const { id } = req.params;
    try {
        const requestVendor = await RawMaterialRequestVendor.findByPk(id, {
            include: RawMaterialRequest
        });

        if (!requestVendor) {
            return res.status(404).json({ success: false, message: 'Request not found' });
        }

        // A vendor PO must be Approved before it can be paid. This was only enforced by
        // which button the UI happened to render, so a direct POST could pay an
        // unapproved PO.
        try {
            assertVendorPoTransition(requestVendor.status, REQUEST_STATUS.PAID);
        } catch (e) {
            return res.status(e.statusCode || 409).json({
                success: false,
                message: `${e.message} PO harus disetujui (Approved) lebih dulu sebelum dibayar.`
            });
        }

        requestVendor.status = REQUEST_STATUS.PAID;
        await requestVendor.save();

        const newActions = `
            <div class="action-buttons">
                <button class="btn btn-primary deliver-request-btn" data-id="${requestVendor.id}" data-payment="${requestVendor.paymentType}">
                    <i class="bi bi-truck"></i>
                    Deliver
                </button>
            </div>
        `;

        res.json({ 
            success: true, 
            status: 'Paid',
            newActions
        });
    } catch (error) {
        console.error('Error paying for raw material request vendor:', error);
        res.status(400).json({ success: false, message: error.message });
    }
};

// An order is on deferred terms when its payment type is TOP<n> ("bayar n hari setelah
// kirim"). Those orders are legitimately shipped before payment; CBD/DP orders are not.
const isDeferredPayment = (order) => !!(order.paymentType && order.paymentType.startsWith('TOP'));

exports.markAsPaid = async (req, res) => {
    const { orderId } = req.params;

    try {
        const order = await Order.findByPk(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        // Record the payment on `isPaid` unconditionally — that flag is the real
        // "has the customer paid?" fact and is what the order-history page reads.
        //
        // Only move the *workflow* status to 'Paid' while the order is still waiting to
        // ship. Writing it blindly used to drag a 'Ready to Deliver' order backwards, and
        // because the Product Warehouse queue only lists 'Ready to Deliver', the order
        // vanished from the warehouse until Finance clicked Proceed Delivery a second time.
        // This matters most for TOP orders, which are paid *after* they ship.
        const canStillMoveToPaid = [ORDER_STATUS.APPROVED, ORDER_STATUS.PARTIALLY_DELIVERED]
            .includes(order.status);

        await order.update({
            isPaid: true,
            ...(canStillMoveToPaid ? { status: ORDER_STATUS.PAID } : {}),
        });

        const newActions = order.status === ORDER_STATUS.PAID
            ? `
            <div class="action-buttons">
                <button class="btn btn-primary proceed-delivery-btn" data-id="${order.id}">
                    <i class="bi bi-truck"></i>
                    Proceed Delivery
                </button>
            </div>
        `
            : '<div class="action-buttons"></div>';

        res.json({
            success: true,
            status: order.status,
            isPaid: true,
            newActions
        });
    } catch (error) {
        console.error('Error marking as paid:', error);
        res.status(500).json({ success: false, message: 'Error marking as paid' });
    }
};

exports.proceedDelivery = async (req, res) => {
    const { orderId } = req.params;
    const transaction = await db.transaction();

    try {
        const order = await Order.findByPk(orderId, {
            include: [{
                model: OrderItem,
                as: 'OrderItems'
            }],
            transaction
        });

        if (!order) {
            await transaction.rollback();
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        // Guard the transition instead of writing the status blindly.
        try {
            assertOrderTransition(order.status, ORDER_STATUS.READY_TO_DELIVER);
        } catch (e) {
            await transaction.rollback();
            return res.status(e.statusCode || 409).json({ success: false, message: e.message });
        }

        // Payment gate. TOP orders ship first and are invoiced on terms, so they may
        // proceed straight from 'Approved'. Everything else (CBD, DP) must be settled
        // first — previously any order could be pushed to the warehouse unpaid.
        if (!isDeferredPayment(order) && !order.isPaid && order.status !== ORDER_STATUS.PAID) {
            await transaction.rollback();
            return res.status(409).json({
                success: false,
                message: `Order ini bertipe pembayaran ${order.paymentType || '-'} (bukan TOP), ` +
                    `jadi harus ditandai Paid lebih dulu sebelum dikirim ke gudang.`
            });
        }

        // Update invoicedQuantity for each OrderItem
        for (const orderItem of order.OrderItems) {
            await OrderItem.update(
                { invoicedQuantity: orderItem.sentQuantity },
                { where: { id: orderItem.id }, transaction }
            );
        }

        // Change order status to "Ready to Deliver"
        await order.update({ status: ORDER_STATUS.READY_TO_DELIVER }, { transaction });

        await transaction.commit();

        // Send notification to product warehouse
        req.app.locals.sendNotification({
            type: 'newDeliveryOrder',
            sonumber: order.sonumber,
            customerName: order.customerName,
            status: ORDER_STATUS.READY_TO_DELIVER,
            audio: 'product.mp3'
        });

        // No more actions needed after proceeding to delivery
        const newActions = '<div class="action-buttons"></div>';

        res.json({
            success: true,
            status: ORDER_STATUS.READY_TO_DELIVER,
            newActions
        });

    } catch (error) {
        if (!transaction.finished) await transaction.rollback();
        console.error('Error proceeding delivery:', error);
        res.status(500).json({ success: false, message: 'Error proceeding delivery' });
    }
};

// Packaging request functions
exports.approvePackaging = async (req, res) => {
    try {
        const requestId = req.params.id;
        const request = await PackagingRequestVendor.findByPk(requestId, {
            include: [{ model: PackagingRequest, include: [Packaging] }]
        });

        if (!request) {
            return res.status(404).json({ success: false, message: 'Packaging request vendor not found' });
        }

        try {
            assertVendorPoTransition(request.status, REQUEST_STATUS.APPROVED);
        } catch (e) {
            return res.status(e.statusCode || 409).json({ success: false, message: e.message });
        }

        request.status = REQUEST_STATUS.APPROVED;
        await request.save();

        // Generate new actions HTML based on payment type
        let newActions = '';
        if (request.paymentType === 'CBD' || request.paymentType === 'DP') {
            newActions = `
                <div class="action-buttons">
                    <button class="btn btn-success paid-packaging-btn" data-id="${request.id}">
                        <i class="bi bi-cash"></i>
                        Mark as Paid
                    </button>
                </div>
            `;
        } else {
            newActions = `
                <div class="action-buttons">
                    <button class="btn btn-primary deliver-packaging-btn" data-id="${request.id}" data-payment="${request.paymentType}">
                        <i class="bi bi-truck"></i>
                        Deliver
                    </button>
                </div>
            `;
        }

        res.json({ 
            success: true, 
            status: 'Approved',
            newActions
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server Error' });
    }
};

exports.declinePackaging = async (req, res) => {
    try {
        const requestId = req.params.id;
        const request = await PackagingRequestVendor.findByPk(requestId);

        if (!request) {
            return res.status(404).json({ success: false, message: 'Packaging request vendor not found' });
        }

        try {
            assertVendorPoTransition(request.status, REQUEST_STATUS.DECLINED);
        } catch (e) {
            return res.status(e.statusCode || 409).json({ success: false, message: e.message });
        }

        request.status = REQUEST_STATUS.DECLINED;
        await request.save();

        res.json({ 
            success: true, 
            status: 'Declined',
            newActions: '<div class="action-buttons"></div>' // No actions for declined requests
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server Error' });
    }
};

exports.payPackaging = async (req, res) => {
    const { id } = req.params;
    try {
        const request = await PackagingRequestVendor.findByPk(id, {
            include: PackagingRequest
        });

        if (!request) {
            return res.status(404).json({ success: false, message: 'Request not found' });
        }

        // Must be Approved before it can be paid (see payRawMaterialRequest).
        try {
            assertVendorPoTransition(request.status, REQUEST_STATUS.PAID);
        } catch (e) {
            return res.status(e.statusCode || 409).json({
                success: false,
                message: `${e.message} PO harus disetujui (Approved) lebih dulu sebelum dibayar.`
            });
        }

        request.status = REQUEST_STATUS.PAID;
        await request.save();

        const newActions = `
            <div class="action-buttons">
                <button class="btn btn-primary deliver-packaging-btn" data-id="${request.id}" data-payment="${request.paymentType}">
                    <i class="bi bi-truck"></i>
                    Deliver
                </button>
            </div>
        `;

        res.json({
            success: true,
            status: REQUEST_STATUS.PAID,
            newActions
        });
    } catch (error) {
        console.error('Error paying for packaging request:', error);
        res.status(400).json({ success: false, message: error.message });
    }
};

exports.deliverPackaging = async (req, res) => {
    try {
        const { id } = req.params;
        const request = await PackagingRequestVendor.findByPk(id, {
            include: PackagingRequest
        });

        if (!request) {
            return res.status(404).json({ success: false, message: 'Packaging request vendor not found' });
        }

        // CBD/DP POs must be paid before the vendor ships; TOP POs ship on terms.
        try {
            assertVendorPoTransition(request.status, 'On Delivery');
        } catch (e) {
            return res.status(e.statusCode || 409).json({ success: false, message: e.message });
        }
        if (!request.paymentType || !request.paymentType.startsWith('TOP')) {
            if (request.status !== REQUEST_STATUS.PAID) {
                return res.status(409).json({
                    success: false,
                    message: `PO ini bertipe pembayaran ${request.paymentType || '-'} (bukan TOP), jadi harus dibayar lebih dulu.`
                });
            }
        }

        let paymentDueDate = null;

        if (request.paymentType && request.paymentType.startsWith('TOP')) {
            const days = parseInt(request.paymentType.replace('TOP', ''), 10);
            if (Number.isFinite(days)) {
                paymentDueDate = new Date();
                paymentDueDate.setDate(paymentDueDate.getDate() + days);
            }
        }

        request.status = 'On Delivery';
        request.paymentDueDate = paymentDueDate;
        await request.save();

        // Send SSE notification for finance
        req.app.locals.sendNotification({
            type: 'newDeliveryPackaging',
            status: 'On Delivery',
            audio: 'raw.mp3'
        });

        res.json({ 
            success: true,
            status: 'On Delivery',
            newActions: '<div class="action-buttons"></div>' // No more actions after delivery
        });

    } catch (error) {
        console.error('Error delivering packaging request:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
};

exports.markOrderPaid = async (req, res) => {
    const { id } = req.params;

    try {
        const order = await Order.findByPk(id);
        if (!order) {
            return res.status(404).send('Order not found');
        }

        // Update the isPaid status
        await order.update({ isPaid: true });

        res.redirect('/finance/orderHistory');
    } catch (error) {
        console.error('Error marking order as paid:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.deliverRawMaterial = async (req, res) => {
    try {
        const { id } = req.params;
        const rawMaterialRequestVendor = await RawMaterialRequestVendor.findByPk(id, {
            include: [{
                model: RawMaterialRequest,
                attributes: ['id', 'materialName']
            }]
        });

        if (!rawMaterialRequestVendor) {
            return res.status(404).json({ success: false, message: 'Raw material request vendor not found' });
        }

        // CBD/DP POs must be paid before the vendor ships; TOP POs ship on terms.
        try {
            assertVendorPoTransition(rawMaterialRequestVendor.status, 'On Delivery');
        } catch (e) {
            return res.status(e.statusCode || 409).json({ success: false, message: e.message });
        }
        const pt = rawMaterialRequestVendor.paymentType;
        if (!pt || !pt.startsWith('TOP')) {
            if (rawMaterialRequestVendor.status !== REQUEST_STATUS.PAID) {
                return res.status(409).json({
                    success: false,
                    message: `PO ini bertipe pembayaran ${pt || '-'} (bukan TOP), jadi harus dibayar lebih dulu.`
                });
            }
        }

        let paymentDueDate = null;

        if (pt && pt.startsWith('TOP')) {
            const days = parseInt(pt.replace('TOP', ''), 10);
            if (Number.isFinite(days)) {
                paymentDueDate = new Date();
                paymentDueDate.setDate(paymentDueDate.getDate() + days);
            }
        }

        rawMaterialRequestVendor.status = 'On Delivery';
        rawMaterialRequestVendor.paymentDueDate = paymentDueDate;
        await rawMaterialRequestVendor.save();

        // Send SSE notification for finance
        req.app.locals.sendNotification({
            type: 'newDeliveryRawMaterial',
            status: 'On Delivery',
            materialName: rawMaterialRequestVendor.RawMaterialRequest.materialName,
            audio: 'raw.mp3'
        });

        res.json({ 
            success: true,
            status: 'On Delivery',
            newActions: '<div class="action-buttons"></div>' // No more actions after delivery
        });

    } catch (error) {
        console.error('Error delivering raw material request vendor:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
};


// In your controller file, e.g., topController.js
exports.getTopList = async (req, res) => {
    try {
        // Fetch all orders with TOP payment type
        const topOrders = await Order.findAll({
            where: {
                paymentType: {
                    [Op.like]: 'TOP%'
                }
            }
        });

        // Fetch all raw material requests with TOP payment type
        const topRawMaterialRequests = await RawMaterialRequest.findAll({
            where: {
                paymentType: {
                    [Op.like]: 'TOP%'
                }
            }
        });

        const userRole = req.user.role;
        const today = new Date(); // Current date

        // Render the TOP list page with the retrieved data
        res.render('orders/topList', { 
            topOrders, 
            topRawMaterialRequests, 
            userRole, 
            today,
            path: '/orders/topList'
        });
    } catch (error) {
        console.error('Error fetching TOP list:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.getRawMaterialRequestHistory = async (req, res) => {
    try {
        const { startDate, endDate, sortOrder = 'asc' } = req.query;

        const dateFilter = {};
        if (startDate) dateFilter[Op.gte] = new Date(startDate);
        if (endDate) dateFilter[Op.lte] = new Date(endDate);

        const requestFilter = {
            where: {},
            include: [
                {
                    model: RawMaterialRequest,
                    attributes: ['materialName', 'realQuantity'],
                    include: [
                        {
                            model: RawMaterial,
                            attributes: ['density']  // Fetch the density from the RawMaterial model
                        }
                    ]
                },
                {
                    model: Vendor,
                    attributes: ['name'],
                }
            ],
            order: [['createdAt', sortOrder.toUpperCase()]]
        };

        // Fetch raw material request vendors with paymentType containing 'TOP' and not paid
        const topRequests = await RawMaterialRequestVendor.findAll({
            ...requestFilter,
            where: {
                ...(Object.keys(dateFilter).length && { createdAt: dateFilter }),
                paymentType: {
                    [Op.like]: 'TOP%'
                },
                '$RawMaterialRequest.isPaid$': false
            }
        });

        // Fetch raw material request vendors with either:
        // 1. paymentType other than 'TOP', or
        // 2. paymentType 'TOP' and isPaid is true
        const otherRequests = await RawMaterialRequestVendor.findAll({
            ...requestFilter,
            where: {
                ...(Object.keys(dateFilter).length && { createdAt: dateFilter }),
                [Op.or]: [
                    {
                        paymentType: {
                            [Op.notLike]: 'TOP%'
                        }
                    },
                    {
                        [Op.and]: [
                            {
                                paymentType: {
                                    [Op.like]: 'TOP%'
                                }
                            },
                            {
                                '$RawMaterialRequest.isPaid$': true
                            }
                        ]
                    }
                ]
            }
        });

        const userRole = req.user.role;
        res.render('products/rawMaterialRequestHistory', { 
            topRequests, 
            otherRequests, 
            userRole, 
            sortOrder, 
            startDate, 
            endDate,
            path: '/finance/rawMaterialRequestHistory'
        });
    } catch (error) {
        console.error('Error fetching raw material request history:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.getOrderHistory = async (req, res) => {
    try {
        const { startDate, endDate, sortOrder = 'asc' } = req.query;

        const dateFilter = {};
        if (startDate) dateFilter[Op.gte] = new Date(startDate);
        if (endDate) dateFilter[Op.lte] = new Date(endDate);

        const baseOrderFilter = {
            where: {},
            include: [
                {
                    model: Customer,
                    attributes: ['id', 'name']
                },
                {
                    model: OrderItem,
                    as: 'OrderItems',
                    attributes: [
                        [sequelize.fn('SUM', sequelize.col('quantity')), 'totalQuantity']
                    ],
                    required: false
                }
            ],
            group: ['Order.id', 'Customer.id'],
            order: [['createdAt', sortOrder.toUpperCase()]],
            raw: true
        };

        // Fetch orders with paymentType containing 'TOP' and not paid, excluding declined orders
        const topOrders = await Order.findAll({
            ...baseOrderFilter,
            where: {
                ...(Object.keys(dateFilter).length && { createdAt: dateFilter }),
                paymentType: {
                    [Op.like]: 'TOP%'
                },
                isPaid: false,
                status: {
                    [Op.ne]: 'Declined'
                }
            }
        });

        // Fetch orders with either:
        // 1. paymentType other than 'TOP', or
        // 2. paymentType 'TOP' and isPaid is true
        // And exclude declined orders in both cases
        const otherOrders = await Order.findAll({
            ...baseOrderFilter,
            where: {
                ...(Object.keys(dateFilter).length && { createdAt: dateFilter }),
                status: {
                    [Op.ne]: 'Declined'
                },
                [Op.or]: [
                    {
                        paymentType: {
                            [Op.notLike]: 'TOP%'
                        }
                    },
                    {
                        [Op.and]: [
                            {
                                paymentType: {
                                    [Op.like]: 'TOP%'
                                }
                            },
                            {
                                isPaid: true
                            }
                        ]
                    }
                ]
            }
        });

        const userRole = req.user.role;
        res.render('orders/orderHistory', { 
            topOrders, 
            otherOrders, 
            userRole, 
            sortOrder, 
            startDate, 
            endDate,
            path: '/finance/orderHistory'
        });
    } catch (error) {
        console.error('Error fetching order history:', error);
        res.status(500).send('Internal Server Error');
    }
};
