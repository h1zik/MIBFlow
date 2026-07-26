const { Op } = require('sequelize');
const { Order, OrderItem, Product, Packaging, Inbound, Outbound, Complain, ComplainItem, User } = require('../models');
const Production = require('../models/production').Production;
const ProductionRequest = require('../models/productionRequest');
const ComplainRework = require('../models/complainRework');
const sequelize = require('../config/database');
const { adjustStock } = require('../utils/stock');
const { ORDER_STATUS, COMPLAIN_STATUS, canOrderTransition, assertOrderTransition } = require('../utils/statuses');

exports.getProductWarehouse = async (req, res) => {
    try {
        const { inboundStartDate, inboundEndDate, outboundStartDate, outboundEndDate } = req.query;

        // Get yesterday's date and today's date for default date range
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        const yesterdayFormatted = yesterday.toISOString().split('T')[0]; // Format as YYYY-MM-DD
        
        const today = new Date();
        const todayFormatted = today.toISOString().split('T')[0]; // Format as YYYY-MM-DD

        // Default date ranges are now yesterday to today
        const defaultInboundStartDate = yesterdayFormatted;
        const defaultInboundEndDate = todayFormatted;
        const defaultOutboundStartDate = yesterdayFormatted;
        const defaultOutboundEndDate = todayFormatted;

        // Get inbound products
        const completedProductions = await Inbound.findAll({
            where: {
                type: 'Product',
                date: {
                    [Op.gte]: inboundStartDate ? new Date(inboundStartDate) : new Date(defaultInboundStartDate),
                    [Op.lte]: inboundEndDate ? new Date(new Date(inboundEndDate).setHours(23, 59, 59, 999)) : new Date(new Date(defaultInboundEndDate).setHours(23, 59, 59, 999))
                }
            },
            order: [['date', 'DESC']]
        });

        // Get outbound products
        const outboundProducts = await Outbound.findAll({
            where: {
                type: 'Product',
                date: {
                    [Op.gte]: outboundStartDate ? new Date(outboundStartDate) : new Date(defaultOutboundStartDate),
                    [Op.lte]: outboundEndDate ? new Date(new Date(outboundEndDate).setHours(23, 59, 59, 999)) : new Date(new Date(defaultOutboundEndDate).setHours(23, 59, 59, 999))
                }
            },
            include: [{
                model: Packaging,
                attributes: ['name','volume']
            }],
            order: [['date', 'DESC']]
        });

        // Transform outbound products to match the expected format
        const outboundProductDetails = outboundProducts.map(outbound => ({
            date: outbound.date,
            sonumber: outbound.soPrn || '-',
            customer: outbound.customer || '-',
            item: outbound.item || '-',
            quantity: outbound.quantity,
            packagingName: outbound.Packaging ? outbound.Packaging.name : '-',
            packagingVolume: outbound.Packaging ? ` ${outbound.Packaging.volume}L` : ''
        }));

        // Get approved orders
        const approvedOrders = await Order.findAll({
            where: { status: 'Ready to Deliver' },
            include: [
                {
                    model: OrderItem,
                    attributes: ['invoicedQuantity', 'shippedQuantity'],
                    include: [
                        {
                            model: Product,
                            attributes: ['name']
                        },
                        {
                            model: Packaging,
                            attributes: ['name']
                        }
                    ]
                }
            ]
        });

        const processedApprovedOrders = approvedOrders.map(order => ({
            id: order.id,
            deadline: order.deadline,
            updatedAt: order.updatedAt,
            customerName: order.customerName,
            sonumber: order.sonumber,
            OrderItems: order.OrderItems?.map(item => ({
                id: item.id,
                Product: item.Product,
                Packaging: item.Packaging,
                invoicedQuantity: item.invoicedQuantity,
                shippedQuantity: item.shippedQuantity
            })) || []
        }));

        // Fetch complain items for rework
        const complainItems = await ComplainItem.findAll({
            include: [{
                model: Complain,
                include: [{
                    model: Order,
                    attributes: ['sonumber', 'customerName']
                }]
            }],
            where: {
                status: {
                    [Op.in]: ['Rework Approved', 'Pending', 'Ready to Deliver']
                }
            },
            order: [['createdAt', 'DESC']]
        });

        // Fetch users for chat feature
        const users = await User.findAll({
            attributes: ['id', 'username', 'role']
        });

        res.render('dashboards/productWarehouse', {
            userRole: req.user.role,
            userId: req.user.id,
            users,
            completedProductions,
            outboundProductDetails,
            approvedOrders: processedApprovedOrders,
            inboundStartDate: inboundStartDate || defaultInboundStartDate,
            inboundEndDate: inboundEndDate || defaultInboundEndDate,
            outboundStartDate: outboundStartDate || defaultOutboundStartDate,
            outboundEndDate: outboundEndDate || defaultOutboundEndDate,
            defaultInboundStartDate: defaultInboundStartDate,
            defaultOutboundStartDate: defaultOutboundStartDate,
            defaultInboundEndDate,
            defaultOutboundEndDate,
            path: '/dashboard/productWarehouse',
            complainItems
        });
    } catch (error) {
        console.error('Error in product warehouse:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.proceedToQC = async (req, res) => {
    try {
        const { complainItemId } = req.body;

        const complainItem = await ComplainItem.findByPk(complainItemId, {
            include: [{
                model: Complain,
                attributes: ['sonumber', 'customerName']
            }]
        });

        await ComplainItem.update(
            { status: 'Sent to QC' },
            { where: { id: complainItemId } }
        );

        // Send notification to QC
        req.app.locals.sendNotification({
            type: 'newComplainQC',
            sonumber: complainItem.Complain.sonumber,
            customerName: complainItem.Complain.customerName,
            status: 'Sent to QC',
            audio: 'qc.mp3'
        });

        res.redirect('/dashboard/productWarehouse');
    } catch (error) {
        console.error('Error updating complain item status:', error);
        res.status(400).send('Bad Request');
    }
};


exports.proceedToPPIC = async (req, res) => {
    try {
        const { complainItemId } = req.body;

        const complainItem = await ComplainItem.findByPk(complainItemId, {
            include: [{
                model: Complain,
                include: [{
                    model: Order,
                    attributes: ['sonumber', 'customerName']
                }]
            }]
        });

        await ComplainItem.update(
            { status: 'Sent to PPIC' },
            { where: { id: complainItemId } }
        );

        // Send notification
        req.app.locals.sendNotification({
            type: 'ppicRework',
            sonumber: complainItem.Complain.Order.sonumber,
            customerName: complainItem.Complain.Order.customerName,
            product: complainItem.product,
            audio: 'notification.mp3'
        });

        res.redirect('/dashboard/productWarehouse');
    } catch (error) {
        console.error('Error updating complain item status:', error);
        res.status(400).send('Bad Request');
    }
};

exports.deliverRework = async (req, res) => {
    const { id } = req.params;
    const transaction = await sequelize.transaction();

    try {
        // Read the item BEFORE mutating it, so the status guard sees the real state and
        // the reworked batch number is available for the ledger.
        const complainItem = await ComplainItem.findByPk(id, {
            include: [
                {
                    model: Complain,
                    attributes: ['sonumber', 'customerName']
                },
                {
                    // ComplainItem.hasMany(ComplainRework), so the eager-loaded property is
                    // the PLURAL array `ComplainReworks`. The old code read it in the singular
                    // (`complainItem.ComplainRework`), which is always undefined, so the batch
                    // number in the goods-out ledger silently fell back to 'N/A'.
                    // (`limit` inside an include is also ignored by Sequelize, so it is gone.)
                    model: ComplainRework,
                    attributes: ['id', 'batchNumber', 'quantity', 'status', 'stockUpdated', 'createdAt']
                }
            ],
            transaction
        });

        if (!complainItem) {
            await transaction.rollback();
            req.flash('error', 'Complaint item not found.');
            return res.redirect('/dashboard/productWarehouse');
        }

        // Only an item that finished rework and is waiting to go out may be delivered.
        if (complainItem.status !== COMPLAIN_STATUS.READY_TO_DELIVER) {
            await transaction.rollback();
            req.flash('error', `This complaint item is '${complainItem.status}', not 'Ready to Deliver', so it cannot be shipped yet.`);
            return res.redirect('/dashboard/productWarehouse');
        }

        // Pick the most recent completed rework for the batch number and the real quantity.
        const reworks = (complainItem.ComplainReworks || [])
            .slice()
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        const latestRework = reworks.find(r => r.stockUpdated) || reworks[0] || null;

        // The reworked output was ADDED to product stock when the rework completed
        // (complainController.updateStock). Shipping it back to the customer must take it
        // out again — previously only an Outbound row was written and no stock was
        // deducted, so every rework cycle permanently inflated finished-goods stock.
        const shippedQuantity = Number(latestRework?.quantity ?? complainItem.quantityRejected) || 0;
        if (shippedQuantity > 0 && complainItem.productId) {
            await adjustStock(Product, complainItem.productId, -shippedQuantity, { transaction });
        }

        await ComplainItem.update(
            { status: COMPLAIN_STATUS.DELIVERED },
            { where: { id }, transaction }
        );

        // Create outbound record
        await Outbound.create({
            date: new Date(),
            soPrn: complainItem.Complain.sonumber,
            batchNumber: latestRework?.batchNumber || 'N/A',
            customer: complainItem.Complain.customerName,
            product: complainItem.product,
            item: complainItem.product,
            quantity: shippedQuantity,
            type: 'Product',
            reason: 'Rework',
            notes: `Rework delivered for complain ${complainItem.Complain.sonumber}`
        }, { transaction });

        await transaction.commit();
        req.flash('success', 'Rework delivered to the customer and stock updated.');
        res.redirect('/dashboard/productWarehouse');
    } catch (error) {
        if (!transaction.finished) await transaction.rollback();
        console.error('Error delivering rework item:', error);
        req.flash('error', error.message || 'Could not deliver this rework item.');
        res.redirect('/dashboard/productWarehouse');
    }
};

// An order item can only be topped up from the warehouse once the order itself has
// actually been released for delivery. Listing every non-Declined order here meant
// brand-new 'Pending' orders — never approved by PPIC, never produced, never invoiced —
// showed up as deliverable, and deliver-remaining then shipped them and forced the
// order to 'Approved', bypassing approval, invoicing and payment entirely.
const DELIVERABLE_ORDER_STATUSES = Object.freeze([
    ORDER_STATUS.PARTIALLY_DELIVERED,
    ORDER_STATUS.READY_TO_DELIVER,
    ORDER_STATUS.ON_DELIVERY,
]);

exports.getUndeliveredOrders = async (req, res) => {
    try {
        const undeliveredItems = await OrderItem.findAll({
            where: {
                [Op.or]: [
                    { sentQuantity: null },
                    { sentQuantity: { [Op.lt]: sequelize.col('unit') } }
                ]
            },
            include: [
                {
                    model: Order,
                    attributes: ['id', 'sonumber', 'customerName', 'status'],
                    required: true,
                    where: {
                        status: DELIVERABLE_ORDER_STATUSES
                    }
                },
                {
                    model: Product,
                    attributes: ['name']
                },
                {
                    model: Packaging,
                    attributes: ['name', 'volume']
                }
            ]
        });

        const userRole = req.user.role;

        res.render('dashboards/undeliveredOrders', {
            undeliveredItems,
            userRole,
            path: '/dashboard/undelivered-orders'
        });
    } catch (error) {
        console.error('Error fetching undelivered orders:', error);
        res.status(400).send('Bad Request');
    }
};

exports.deliverRemaining = async (req, res) => {
    const { id } = req.params;
    const { sentQuantity } = req.body;

    try {
        // Find the order item with its relations
        const orderItem = await OrderItem.findByPk(id, {
            include: [
                {
                    model: Product,
                },
                {
                    model: Packaging,
                },
                {
                    model: Order,
                }
            ]
        });

        if (!orderItem) {
            req.flash('error', 'Order item not found');
            return res.redirect('/productWarehouse/undelivered');
        }

        // The order must already be released for delivery. Without this, an order that
        // was never approved, invoiced or paid could be shipped straight from this page.
        if (!orderItem.Order || !DELIVERABLE_ORDER_STATUSES.includes(orderItem.Order.status)) {
            req.flash('error',
                `Order ${orderItem.Order?.sonumber || ''} is '${orderItem.Order?.status || 'unknown'}'. ` +
                `Only orders that Finance has released for delivery can be topped up here.`);
            return res.redirect('/productWarehouse/undelivered');
        }

        // Validate sent quantity
        const remainingUnits = orderItem.unit - (orderItem.sentQuantity || 0);
        const newSentQuantity = parseInt(sentQuantity, 10);

        if (isNaN(newSentQuantity) || newSentQuantity <= 0 || newSentQuantity > remainingUnits) {
            req.flash('error', `Enter between 1 and ${remainingUnits} packaging units.`);
            return res.redirect('/productWarehouse/undelivered');
        }

        // Calculate product quantity based on packaging units
        const productQuantityPerUnit = orderItem.quantity / orderItem.unit;
        const sentProductQuantity = productQuantityPerUnit * newSentQuantity;

        // Convert to KG for stock update if the order is in L
        const stockUpdateQuantity = orderItem.satuan === 'L' ? 
            sentProductQuantity * orderItem.Product.density : 
            sentProductQuantity;

        // Begin transaction
        const t = await sequelize.transaction();

        try {
            // Update product stock (atomic, locked, never negative)
            await adjustStock(Product, orderItem.productId, -stockUpdateQuantity, { transaction: t });

            // Update packaging stock with the entered units (integer)
            await adjustStock(Packaging, orderItem.packagingId, -newSentQuantity, { transaction: t, integer: true });

            // Update order item with sent quantities (add to existing sentQuantity)
            await OrderItem.update(
                {
                    sentQuantity: sequelize.literal(`COALESCE(sentQuantity, 0) + ${newSentQuantity}`)
                },
                {
                    where: { id: orderItem.id },
                    transaction: t
                }
            );

            // Check if this completes the order. Read inside the transaction so the
            // sentQuantity written a few lines above is visible.
            const orderItems = await OrderItem.findAll({
                where: { orderId: orderItem.orderId },
                transaction: t
            });

            const allItemsDelivered = orderItems.every(item => (item.sentQuantity || 0) >= item.unit);

            // Only move the order forward, never backwards. This used to write
            // 'Approved' / 'Partially Delivered' unconditionally, which could regress an
            // order that had already reached 'On Delivery' or 'Delivered'.
            const currentOrder = await Order.findByPk(orderItem.orderId, { transaction: t });
            if (allItemsDelivered) {
                // Everything has now physically shipped, so the order is on delivery.
                if (canOrderTransition(currentOrder.status, ORDER_STATUS.ON_DELIVERY)) {
                    await currentOrder.update({ status: ORDER_STATUS.ON_DELIVERY }, { transaction: t });
                }
            } else if (canOrderTransition(currentOrder.status, ORDER_STATUS.PARTIALLY_DELIVERED)) {
                await currentOrder.update({ status: ORDER_STATUS.PARTIALLY_DELIVERED }, { transaction: t });
            }

            // Record the goods leaving the warehouse — this movement was previously
            // invisible in the Outbound ledger.
            await Outbound.create({
                date: new Date(),
                soPrn: currentOrder.sonumber,
                batchNumber: 'N/A',
                customer: currentOrder.customerName,
                product: orderItem.Product?.name || '-',
                item: orderItem.Product?.name || '-',
                quantity: newSentQuantity,
                type: 'Product',
                reason: 'Order',
                notes: `Remaining delivery for order ${currentOrder.sonumber}`,
                packagingId: orderItem.packagingId || null
            }, { transaction: t });

            // Commit transaction
            await t.commit();

            req.flash('success', `Shipped ${newSentQuantity} unit(s). ${allItemsDelivered ? 'Order is now fully shipped.' : `${remainingUnits - newSentQuantity} unit(s) still outstanding.`}`);
            res.redirect('/productWarehouse/undelivered');
        } catch (error) {
            await t.rollback();
            console.error('Transaction error:', error);
            req.flash('error', 'An error occurred while processing the delivery');
            res.redirect('/productWarehouse/undelivered');
        }
    } catch (error) {
        console.error('Error processing delivery:', error);
        req.flash('error', 'An error occurred while processing your request');
        res.redirect('/productWarehouse/undelivered');
    }
};

exports.deliverOrder = async (req, res) => {
    const t = await sequelize.transaction();

    try {
        const { orderId } = req.body;

        const order = await Order.findByPk(orderId, { transaction: t });

        if (!order) {
            await t.rollback();
            req.flash('error', 'Order not found.');
            return res.redirect('/dashboard/productWarehouse');
        }

        // Only an order Finance has released may be shipped, and only once. Without this
        // guard a second POST wrote another set of Outbound rows for the same order.
        if (order.status !== ORDER_STATUS.READY_TO_DELIVER) {
            await t.rollback();
            req.flash('error',
                `Order ${order.sonumber} is '${order.status}'. ` +
                `Only orders marked 'Ready to Deliver' by Finance can be shipped from here.`);
            return res.redirect('/dashboard/productWarehouse');
        }

        let paymentDueDate = null;

        // TOP means the customer pays N days after delivery, so the clock starts now.
        if (order.paymentType && order.paymentType.startsWith('TOP')) {
            const days = parseInt(order.paymentType.replace('TOP', ''), 10);
            if (Number.isFinite(days)) {
                paymentDueDate = new Date();
                paymentDueDate.setDate(paymentDueDate.getDate() + days);
            }
        }

        // Get all order items with product and packaging info (inside the transaction).
        const orderItems = await OrderItem.findAll({
            where: { orderId: order.id },
            include: [
                { model: Product, attributes: ['name'] },
                { model: Packaging, attributes: ['id', 'name'] }
            ],
            transaction: t
        });

        // Work out how much of each line is invoiced but not yet shipped, BEFORE writing
        // anything. The old code wrote shippedQuantity first and then derived the Outbound
        // quantity from the same in-memory row it had just invalidated, so the goods-out
        // ledger was computed from stale values (and a replay logged rows of quantity 0).
        const shipments = orderItems.map(item => {
            const invoiced = Number(item.invoicedQuantity) || 0;
            const alreadyShipped = Number(item.shippedQuantity) || 0;
            const sent = Number(item.sentQuantity) || 0;
            // Anything allocated by PPIC but not yet invoiced still needs invoicing before
            // it can ship, so cap what we ship at what has actually been invoiced.
            const invoicedTotal = Math.max(invoiced, 0);
            return {
                item,
                sent,
                alreadyShipped,
                shipNow: Math.max(0, Math.min(invoicedTotal, sent) - alreadyShipped),
            };
        });

        const totalToShip = shipments.reduce((sum, s) => sum + s.shipNow, 0);
        if (totalToShip <= 0) {
            await t.rollback();
            req.flash('error',
                `Nothing left to ship on order ${order.sonumber} — every invoiced unit has already gone out.`);
            return res.redirect('/dashboard/productWarehouse');
        }

        for (const { item, alreadyShipped, shipNow } of shipments) {
            if (shipNow <= 0) continue;
            await OrderItem.update(
                { shippedQuantity: alreadyShipped + shipNow },
                { where: { id: item.id }, transaction: t }
            );

            await Outbound.create({
                date: new Date(),
                soPrn: order.sonumber,
                batchNumber: item.batchNumber || 'N/A',
                customer: order.customerName,
                product: item.Product?.name || '-',
                item: item.Product?.name || '-',
                quantity: shipNow,
                type: 'Product',
                reason: 'Order',
                notes: `Delivered from order ${order.sonumber}`,
                packagingId: item.Packaging?.id || null
            }, { transaction: t });
        }

        assertOrderTransition(order.status, ORDER_STATUS.ON_DELIVERY);
        await order.update(
            { status: ORDER_STATUS.ON_DELIVERY, paymentDueDate },
            { transaction: t }
        );

        await t.commit();
        req.flash('success', `Order ${order.sonumber} shipped (${totalToShip} unit(s) recorded as outbound).`);
        res.redirect('/dashboard/productWarehouse');
    } catch (error) {
        if (!t.finished) await t.rollback();
        console.error('Error delivering order:', error);
        req.flash('error', error.message || 'Could not ship this order.');
        res.redirect('/dashboard/productWarehouse');
    }
};
