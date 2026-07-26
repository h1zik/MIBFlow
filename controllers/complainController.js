const { Order, OrderItem, Complain, ComplainItem, Product, ComplainItemRawMaterial, ComplainRework } = require('../models/associations');
const Tank = require('../models/tank');
const ComplainTank = require('../models/complainTank');
const RawMaterial = require('../models/rawMaterial');
const Inbound = require('../models/inbound');
const Outbound = require('../models/outbound');
const sequelize = require('../config/database');
const { adjustStock } = require('../utils/stock');
const { COMPLAIN_STATUS, COMPLAIN_PARENT_STATUS } = require('../utils/statuses');

exports.getCreateComplain = async (req, res) => {
    try {
        // Get all orders with their items and products
        const orders = await Order.findAll({
            where: { status: 'Delivered' },
            include: [{
                model: OrderItem,
                include: [{
                    model: Product,
                    attributes: ['id', 'name']
                }]
            }]
        });

        // Process orders to combine products with same name
        const processedOrders = orders.map(order => {
            const productMap = new Map();
            
            order.OrderItems.forEach(item => {
                if (item.Product) {  // Only process if Product exists
                    const productKey = item.Product.name;
                    if (!productMap.has(productKey)) {
                        productMap.set(productKey, {
                            Product: {
                                id: item.Product.id,
                                name: item.Product.name
                            }
                        });
                    }
                }
            });

            const orderData = order.toJSON();
            return {
                ...orderData,
                OrderItems: Array.from(productMap.values())
            };
        });

        res.render('complain/create', {
            orders: processedOrders,
            user: req.user,
            userRole: req.user.role,
            path: '/complain/create'
        });
    } catch (error) {
        console.error('Error fetching orders:', error);
        res.status(500).send('Error fetching orders');
    }
};

// Add function for getting schedule rework form
exports.getScheduleReworkForm = async (req, res) => {
    try {
        const complainItem = await ComplainItem.findByPk(req.params.id, {
            include: [
                {
                    model: Complain,
                    include: [Order]
                },
                {
                    model: ComplainItemRawMaterial,
                    attributes: ['id', 'rawMaterialName', 'quantity']
                }
            ]
        });

        if (!complainItem) {
            return res.status(404).send('Complain item not found');
        }

        const userRole = req.user.role;

        const tanks = await Tank.findAll();
        res.render('production/scheduleRework', {
            complainItem,
            userRole,
            complainItemsRawMaterials: complainItem.ComplainItemRawMaterials.map(cirm => ({
                id: cirm.id,
                name: cirm.rawMaterialName,
                quantity: cirm.quantity
            })),
            tanks,
            error: req.query.error || null,
            path: '/production/scheduleRework'
        });
    } catch (error) {
        console.error('Error fetching complain:', error);
        res.status(500).send('Internal Server Error');
    }
};

// Add function for scheduling rework
exports.scheduleRework = async (req, res) => {
    const { startDate, deadlineDate, quantity, tanks, stirSequences } = req.body;

    // NOTE: do NOT open a transaction here. The actual writes below run inside a
    // managed `sequelize.transaction(async t => ...)` block, which commits/rolls back
    // on its own. A second transaction opened here was never finished, so every early
    // return (missing raw material, not enough stock, tank too small) and every error
    // leaked one pooled connection permanently — a handful of failed rework attempts
    // exhausted the pool and the whole app stopped serving DB-backed pages.

    try {
        // First get all required data without transaction
        const complainItem = await ComplainItem.findByPk(req.params.id, {
            include: [
                {
                    model: Complain,
                    include: [Order]
                },
                {
                    model: ComplainItemRawMaterial,
                    attributes: ['id', 'rawMaterialName', 'quantity']
                }
            ]
        });

        if (!complainItem) {
            return res.status(404).send('Complain item not found');
        }

        // Re-render helper so every validation failure below looks the same to the user
        // instead of leaking a raw Sequelize message.
        const renderError = async (message) => res.status(400).render('production/scheduleRework', {
            error: message,
            complainItem,
            complainItemsRawMaterials: complainItem.ComplainItemRawMaterials,
            tanks: await Tank.findAll(),
            userRole: req.user.role,
            path: '/production/scheduleRework'
        });

        // Don't schedule the same rework twice: once ComplainRework rows exist the raw
        // material has already been consumed, so a re-submit would consume it again.
        const existingRework = await ComplainRework.count({ where: { complainItemId: complainItem.id } });
        if (existingRework > 0) {
            return renderError('This complaint item has already been scheduled for rework.');
        }

        // Validate the form input. Without this an omitted tank list reaches
        // Tank.findAll({ where: { id: undefined } }) and surfaces as an opaque
        // 'WHERE parameter "id" has invalid "undefined" value' error page.
        const tankIds = Array.isArray(tanks) ? tanks : (tanks != null ? [tanks] : []);
        if (tankIds.length === 0) {
            return renderError('Please select at least one tank for the rework.');
        }
        const reworkQuantity = parseFloat(quantity);
        if (!Number.isFinite(reworkQuantity) || reworkQuantity <= 0) {
            return renderError('Please enter a valid rework quantity.');
        }
        if (!startDate || !deadlineDate) {
            return renderError('Please provide both a start date and a deadline date.');
        }
        if (new Date(deadlineDate) < new Date(startDate)) {
            return renderError('The deadline date cannot be earlier than the start date.');
        }
        // stirSequences is indexed per tank below; normalize so a missing value can't throw.
        const stirSeq = Array.isArray(stirSequences) ? stirSequences : (stirSequences != null ? [stirSequences] : []);

        // Get raw materials from complain item
        const rawMaterials = complainItem.ComplainItemRawMaterials.map(cirm => ({
            name: cirm.rawMaterialName,
            quantity: cirm.quantity
        }));

        // Validate raw materials stock
        for (const rawMaterial of rawMaterials) {
            const material = await RawMaterial.findOne({
                where: { name: rawMaterial.name }
            });

            if (!material) {
                return renderError(`Raw material not found: ${rawMaterial.name}`);
            }

            if (material.stock < rawMaterial.quantity) {
                return renderError(
                    `Not enough stock for raw material "${rawMaterial.name}": ` +
                    `need ${rawMaterial.quantity}, have ${material.stock}. ` +
                    `Ask PPIC to raise a purchase request for this material first.`
                );
            }
        }

        // Validate tank capacity and create rework splits
        const selectedTanks = await Tank.findAll({ where: { id: tankIds } });
        if (selectedTanks.length === 0) {
            return renderError('The selected tank(s) could not be found.');
        }
        let totalReworkCapacity = 0;

        const reworkSplits = [];

        selectedTanks.forEach((tank, index) => {
            const stirCount = parseInt(stirSeq[index]) || 1;
            const tankCapacity = tank.volume * stirCount;
            totalReworkCapacity += tankCapacity;

            for (let i = 0; i < stirCount; i++) {
                reworkSplits.push({
                    tankId: tank.id,
                    quantity: tank.volume,
                    stirSequence: i + 1
                });
            }
        });

        if (totalReworkCapacity < reworkQuantity) {
            return renderError(
                `Selected tanks hold ${totalReworkCapacity}L in total, which is not enough for ` +
                `the rework quantity of ${reworkQuantity}. Select a larger tank or add more stir sequences.`
            );
        }

        // Start transaction only for database modifications
        let remainingQuantity = reworkQuantity;

        // Start transaction for database modifications
        await sequelize.transaction(async (t) => {
            for (const split of reworkSplits) {
                if (remainingQuantity <= 0) break;

                const actualQuantity = Math.min(split.quantity, remainingQuantity);
                remainingQuantity -= actualQuantity;

                // Create ComplainRework entry for each tank split
                const complainRework = await ComplainRework.create({
                    complainItemId: complainItem.id,
                    startDate,
                    deadlineDate,
                    quantity: actualQuantity,
                    status: 'Scheduled',
                    stirSequence: split.stirSequence
                }, { transaction: t });

                // Create ComplainTank entry
                await ComplainTank.create({
                    complainId: complainItem.Complain.id,
                    tankId: split.tankId
                }, { transaction: t });

                // Associate tank with the rework
                await complainRework.addTank(split.tankId, { transaction: t });

                // Subtract proportional raw material quantities
                for (const cirm of complainItem.ComplainItemRawMaterials) {
                    const material = await RawMaterial.findOne({
                        where: { name: cirm.rawMaterialName },
                        transaction: t,
                        lock: t.LOCK.UPDATE
                    });
                    
                    if (material) {
                        const proportionalQuantity = (cirm.quantity / reworkQuantity) * actualQuantity;
                        // Go through the central helper so the stock can never go negative
                        // and the rounding matches every other stock mutation.
                        await adjustStock(RawMaterial, material.id, -proportionalQuantity, { transaction: t });

                        // Create outbound record for raw material usage
                        await Outbound.create({
                            date: new Date(),
                            soPrn: complainItem.Complain.sonumber,
                            batchNumber: 'N/A',
                            customer: 'Internal Rework',
                            product: material.name,
                            item: material.name,
                            quantity: proportionalQuantity,
                            type: 'Raw Material',
                            reason: 'Rework',
                            notes: `Used for rework of complain ${complainItem.Complain.sonumber}`
                        }, { transaction: t });
                    }
                }
            }

            // Update complain item status
            await complainItem.update({ status: 'Scheduled' }, { transaction: t });
        });

        res.redirect('/dashboard/production');
    } catch (error) {
        console.error('Error scheduling rework:', error);
        
        return res.status(400).render('production/scheduleRework', {
            error: 'Error scheduling rework: ' + error.message,
            complainItem: await ComplainItem.findByPk(req.params.id, {
                include: [
                    {
                        model: Complain,
                        include: [Order]
                    },
                    {
                        model: ComplainItemRawMaterial,
                        attributes: ['id', 'rawMaterialName', 'quantity']
                    }
                ]
            }),
            complainItemsRawMaterials: (await ComplainItem.findByPk(req.params.id, {
                include: [ComplainItemRawMaterial]
            }))?.ComplainItemRawMaterials || [],
            tanks: await Tank.findAll(),
            userRole: req.user.role,
            path: '/production/scheduleRework'
        });
    }
};

exports.createComplain = async (req, res) => {
    // One transaction for the whole complaint. Previously each item was written
    // independently, so a product that could not be found halfway through left a
    // half-built complaint committed behind the 500.
    const transaction = await sequelize.transaction();

    try {
        const { orderId, sonumber, customerName, items } = req.body;

        if (!Array.isArray(items) || items.length === 0) {
            await transaction.rollback();
            return res.status(400).json({ success: false, message: 'A complaint needs at least one item.' });
        }

        // Validate every item up front so nothing is written for a bad payload.
        const resolved = [];
        for (const item of items) {
            const quantityRejected = parseFloat(item.quantityRejected);
            if (!Number.isFinite(quantityRejected) || quantityRejected <= 0) {
                await transaction.rollback();
                return res.status(400).json({
                    success: false,
                    message: `Rejected quantity for "${item.product}" must be a positive number.`
                });
            }
            const product = await Product.findOne({ where: { name: item.product }, transaction });
            if (!product) {
                await transaction.rollback();
                return res.status(400).json({ success: false, message: `Product not found: ${item.product}` });
            }
            resolved.push({ product, quantityRejected, notes: item.notes });
        }

        // Create the complain
        const complain = await Complain.create({
            orderId,
            sonumber,
            customerName,
            status: COMPLAIN_PARENT_STATUS.OPEN
        }, { transaction });

        for (const { product, quantityRejected, notes } of resolved) {
            await ComplainItem.create({
                complainId: complain.id,
                productId: product.id,
                product: product.name,
                quantityRejected,
                notes
            }, { transaction });

            // Deliberately NOT added to Product.stock.
            //
            // Product.stock is the sellable pool that PPIC allocates from when approving
            // orders, and returned goods are rejected material awaiting QC and rework —
            // booking them in would let a defective batch be allocated to a new customer.
            // They only become sellable stock when the rework passes QC, which is where
            // complainController.updateStock adds the reworked output (and
            // productWarehouseController.deliverRework takes it out again on redelivery),
            // so the two sides balance across the cycle.
            //
            // The Inbound row is therefore a movement record for the physical return, not a
            // stock increase. It is labelled as such so the report cannot be mistaken for
            // sellable arrivals — previously the row carried a bare positive quantity next
            // to a comment claiming it was negative, and nothing said stock was untouched.
            await Inbound.create({
                date: new Date(),
                poSoNumber: sonumber,
                batchNumber: 'N/A', // No batch number for returns
                item: product.name,
                vendor: customerName,
                quantity: quantityRejected,
                expiredDate: new Date(new Date().setFullYear(new Date().getFullYear() + 2)),
                type: 'Product',
                reason: 'Complain',
                notes: `RETUR CUSTOMER (belum masuk stok jual — menunggu QC/rework). ${notes || ''}`.trim()
            }, { transaction });
        }

        await transaction.commit();

        // Notify only after the complaint is safely committed.
        try {
            req.app.locals.sendNotification({
                type: 'newComplain',
                sonumber: sonumber,
                customerName: customerName,
                status: COMPLAIN_STATUS.OPEN,
                audio: 'product.mp3'
            });
        } catch (notifyErr) {
            console.error('Complaint committed but notification failed:', notifyErr);
        }

        res.json({ success: true, message: 'Complain created successfully' });
    } catch (error) {
        if (!transaction.finished) await transaction.rollback();
        console.error('Error creating complain:', error);
        res.status(500).json({ success: false, message: error.message || 'Error creating complain' });
    }
};

exports.getComplains = async (req, res) => {
    try {
        const complains = await Complain.findAll({
            include: [{
                model: ComplainItem,
                attributes: ['id', 'productId', 'product', 'quantityRejected', 'notes', 'status']
            }],
            order: [['createdAt', 'DESC']]
        });

        res.render('complain/list', {
            complains: complains,
            user: req.user,
            userRole: req.user.role,
            path: '/complain'
        });
    } catch (error) {
        console.error('Error fetching complains:', error);
        res.status(500).send('Error fetching complains');
    }
};

exports.requestRework = async (req, res) => {
    try {
        const { complainItemId } = req.params;
        
        // Find the complain item
        const complainItem = await ComplainItem.findByPk(complainItemId, {
            include: [{
                model: Complain,
                include: ['Order']
            }]
        });

        if (!complainItem) {
            return res.status(404).json({ error: 'Complain item not found' });
        }

        // Update status to indicate it's sent to production
        await complainItem.update({ status: 'Sent to Production' });

        // Send notification to production
        req.app.locals.sendNotification({
            type: 'rework',
            sonumber: complainItem.Complain.Order.sonumber,
            customerName: complainItem.Complain.Order.customerName,
            product: complainItem.product,
            audio: 'production.mp3'
        });

        res.redirect('/dashboard/ppic');
    } catch (error) {
        console.error('Error requesting rework:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

exports.produceBatch = async (req, res) => {
    const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1);
    const { id } = req.params;

    try {
        const complainRework = await ComplainRework.findByPk(id, {
            include: [
                {
                    model: Tank,
                    attributes: ['name']
                },
                {
                    model: ComplainItem,
                    include: [Complain]
                }
            ]
        });

        if (!complainRework) {
            if (wantsJson) return res.status(404).json({ success: false, message: 'Rework not found' });
            return res.status(404).send('Rework not found');
        }

        // Idempotency: once a batch number exists, don't regenerate/overwrite it.
        if (complainRework.batchNumber) {
            if (wantsJson) return res.json({ success: true });
            return res.redirect('/dashboard/production');
        }

        if (!complainRework.Tanks || complainRework.Tanks.length === 0) {
            if (wantsJson) return res.status(400).json({ success: false, message: 'No tank assigned to this rework.' });
            return res.status(400).send('No tank assigned to this rework.');
        }

        // Generate the batch number
        const currentDate = new Date();
        const day = String(currentDate.getDate()).padStart(2, '0');
        const month = String(currentDate.getMonth() + 1).padStart(2, '0');
        const year = String(currentDate.getFullYear()).slice(-2);
        const tankName = complainRework.Tanks[0].name;
        const stirSequence = String(complainRework.stirSequence).padStart(2, '0');

        const batchNumber = `RW${day}.${month}.${year}.${tankName}-${stirSequence}`;

        // Update the rework with the generated batch number
        complainRework.batchNumber = batchNumber;
        await complainRework.save();

        if (wantsJson) return res.json({ success: true });
        res.redirect('/dashboard/production');
    } catch (error) {
        console.error('Error producing batch:', error);
        if (wantsJson) return res.status(500).json({ success: false, message: 'Internal Server Error' });
        res.status(500).send('Internal Server Error');
    }
};

exports.sendToQC = async (req, res) => {
    const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1);
    const { id } = req.params;

    try {
        const complainRework = await ComplainRework.findByPk(id, {
            include: [
                {
                    model: ComplainItem,
                    include: [Complain]
                }
            ]
        });

        if (!complainRework) {
            if (wantsJson) return res.status(404).json({ success: false, message: 'Rework not found' });
            return res.status(404).send({ error: 'Rework not found' });
        }

        // Don't re-open QC on an already-completed rework (would wipe its QC result).
        if (complainRework.stockUpdated || complainRework.status === 'Completed') {
            if (wantsJson) return res.status(400).json({ success: false, message: 'This rework is already completed.' });
            return res.status(400).send('This rework is already completed.');
        }

        complainRework.qcStatus = 'Pending';
        await complainRework.save();

        // Send notification to QC
        req.app.locals.sendNotification({
            type: 'newQCRequest',
            batchNumber: complainRework.batchNumber,
            source: 'Complain',
            status: 'Pending',
            audio: 'qc.mp3'
        });

        if (wantsJson) return res.json({ success: true });
        res.redirect('/dashboard/production');
    } catch (error) {
        console.error('Error sending to QC:', error);
        if (wantsJson) return res.status(500).json({ success: false, message: 'Internal Server Error' });
        res.status(500).send('Internal Server Error');
    }
};

exports.proceedToDeliver = async (req, res) => {
    const { id } = req.params;
    const transaction = await sequelize.transaction();

    try {
        const rework = await ComplainRework.findByPk(id, {
            include: [{
                model: ComplainItem,
                include: [{
                    model: Complain,
                    attributes: ['sonumber', 'customerName']
                }]
            }],
            transaction
        });

        if (!rework) {
            await transaction.rollback();
            return res.status(404).send('Rework not found');
        }

        // Update rework status to Completed
        rework.status = 'Completed';
        await rework.save({ transaction });

        // Check if all reworks for this complainItem are completed
        const allReworks = await ComplainRework.findAll({
            where: { complainItemId: rework.complainItemId },
            transaction
        });

        const allCompleted = allReworks.every(r => r.status === 'Completed');

        if (allCompleted) {
            // Update complainItem status to Ready to Deliver
            await ComplainItem.update(
                { status: 'Ready to Deliver' },
                { 
                    where: { id: rework.complainItemId },
                    transaction 
                }
            );
        }

        await transaction.commit();
        res.redirect('/dashboard/production');
    } catch (error) {
        await transaction.rollback();
        console.error('Error proceeding to deliver:', error);
        res.status(500).send('Error proceeding to deliver');
    }
};

exports.updateStock = async (req, res) => {
    const { id } = req.params;
    let { realQuantity } = req.body;

    // Convert and validate realQuantity (must be a positive number).
    realQuantity = parseFloat(realQuantity);
    if (isNaN(realQuantity) || realQuantity <= 0) {
        return res.status(400).send('Invalid quantity value. Please enter a valid positive number.');
    }

    const transaction = await sequelize.transaction();

    try {
        const complainRework = await ComplainRework.findByPk(id, {
            include: [
                {
                    model: ComplainItem,
                    attributes: ['product', 'productId']
                }
            ],
            transaction
        });

        if (!complainRework) {
            await transaction.rollback();
            return res.status(404).send('Rework not found');
        }

        if (complainRework.qcStatus !== 'Pass') {
            await transaction.rollback();
            return res.status(400).send('Rework has not passed QC');
        }

        // Idempotency guard: never add rework stock twice.
        if (complainRework.stockUpdated || complainRework.status === 'Completed') {
            await transaction.rollback();
            return res.status(400).send('Stock has already been updated for this rework.');
        }

        // Find the product using productId
        const product = await Product.findByPk(complainRework.ComplainItem.productId, { transaction });

        if (!product) {
            await transaction.rollback();
            return res.status(404).send('Product not found');
        }

        // Add reworked quantity to product stock (atomic, locked) — same path as normal production.
        await adjustStock(Product, product.id, realQuantity, { transaction });

        // Create inbound record so reworked output is traceable like normal production.
        await Inbound.create({
            date: new Date(),
            poSoNumber: 'N/A',
            batchNumber: complainRework.batchNumber,
            item: product.name,
            vendor: 'Internal Production (Rework)',
            quantity: realQuantity,
            expiredDate: new Date(new Date().setFullYear(new Date().getFullYear() + 2)),
            type: 'Produk',
            reason: 'Dari Rework',
            notes: 'Created from rework production'
        }, { transaction });

        // Update rework record
        await complainRework.update(
            {
                quantity: Number(realQuantity.toFixed(2)),
                stockUpdated: true,
                status: 'Completed'
            },
            { transaction }
        );

        await transaction.commit();
        return res.redirect('/dashboard/production');
    } catch (error) {
        await transaction.rollback();
        console.error('Error updating stock:', error);
        return res.status(500).send('Error updating stock. Please try again.');
    }
};

exports.viewComplain = async (req, res) => {
    try {
        const complain = await Complain.findByPk(req.params.id, {
            include: [{
                model: ComplainItem,
                attributes: ['id', 'productId', 'product', 'quantityRejected', 'notes', 'status']
            }],
            order: [[ComplainItem, 'createdAt', 'DESC']]
        });

        if (!complain) {
            return res.status(404).send('Complain not found');
        }

        res.render('complain/view', {
            complain: complain,
            user: req.user,
            userRole: req.user.role,
            path: '/complain'
        });
    } catch (error) {
        console.error('Error fetching complain:', error);
        res.status(500).send('Error fetching complain');
    }
};

exports.updateComplainStatus = async (req, res) => {
    try {
        const { id, status } = req.body;
        
        await Complain.update(
            { status },
            { where: { id } }
        );

        res.json({ success: true, message: 'Status updated successfully' });
    } catch (error) {
        console.error('Error updating complain status:', error);
        res.status(500).json({ success: false, message: 'Error updating status' });
    }
};

exports.setRawMaterialChoice = async (req, res) => {
    const { id } = req.params;
    const { choice } = req.body;

    try {
        const rework = await ComplainRework.findByPk(id);
        if (!rework) {
            return res.status(404).send('Rework not found');
        }

        rework.rawMaterialChoice = choice;
        await rework.save();

        res.redirect('/dashboard/production');
    } catch (error) {
        console.error('Error setting raw material choice:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.addRawMaterial = async (req, res) => {
    const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1);
    const { id } = req.params;
    const { rawMaterialId } = req.body;
    const quantity = parseFloat(req.body.quantity);
    const transaction = await sequelize.transaction();

    try {
        if (isNaN(quantity) || quantity <= 0) {
            await transaction.rollback();
            if (wantsJson) return res.status(400).json({ success: false, message: 'Invalid quantity value. Please enter a valid positive number.' });
            return res.status(400).send('Invalid quantity value. Please enter a valid positive number.');
        }

        const rework = await ComplainRework.findByPk(id, {
            include: [ComplainItem],
            transaction
        });

        if (!rework) {
            await transaction.rollback();
            if (wantsJson) return res.status(404).json({ success: false, message: 'Rework not found' });
            return res.status(404).send('Rework not found');
        }

        // Idempotency guard: don't add raw material (and deduct stock) twice.
        if (rework.rawMaterialAdded) {
            await transaction.rollback();
            if (wantsJson) return res.status(400).json({ success: false, message: 'Raw material has already been added for this rework.' });
            return res.status(400).send('Raw material has already been added for this rework.');
        }

        const rawMaterial = await RawMaterial.findByPk(rawMaterialId, {
            transaction,
            lock: transaction.LOCK.UPDATE
        });
        if (!rawMaterial) {
            await transaction.rollback();
            if (wantsJson) return res.status(404).json({ success: false, message: 'Raw material not found' });
            return res.status(404).send('Raw material not found');
        }

        // Check if there's enough stock
        if (rawMaterial.stock < quantity) {
            await transaction.rollback();
            if (wantsJson) return res.status(400).json({ success: false, message: 'Not enough raw material stock' });
            return res.status(400).send('Not enough raw material stock');
        }

        // Create ComplainItemRawMaterial record
        await ComplainItemRawMaterial.create({
            complainItemId: rework.complainItemId,
            rawMaterialId,
            rawMaterialName: rawMaterial.name,
            quantity,
            unit: 'KG'  // Set unit to KG by default
        }, { transaction });

        // Update raw material stock (atomic, locked, never negative)
        await adjustStock(RawMaterial, rawMaterialId, -quantity, { transaction });

        // Update rework status
        rework.rawMaterialAdded = true;
        await rework.save({ transaction });

        await transaction.commit();
        if (wantsJson) return res.json({ success: true });
        res.redirect('/dashboard/production');
    } catch (error) {
        await transaction.rollback();
        console.error('Error adding raw material:', error);
        if (wantsJson) return res.status(500).json({ success: false, message: 'Internal Server Error' });
        res.status(500).send('Internal Server Error');
    }
};

exports.quarantine = async (req, res) => {
    const { id } = req.params;

    try {
        const rework = await ComplainRework.findByPk(id);
        if (!rework) {
            return res.status(404).send('Rework not found');
        }

        rework.status = 'Quarantined';
        await rework.save();

        res.redirect('/dashboard/production');
    } catch (error) {
        console.error('Error quarantining rework:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.completeComplain = async (req, res) => {
    const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1);
    const { complainId } = req.params;
    const transaction = await sequelize.transaction();

    try {
        // Find all items for this complain
        const complainItems = await ComplainItem.findAll({
            where: { complainId },
            transaction
        });

        // A complaint with NO items must not close. `[].every()` is true, so an empty
        // complaint used to be accepted as Completed.
        if (complainItems.length === 0) {
            await transaction.rollback();
            const message = 'Cannot complete this complaint: it has no items.';
            if (wantsJson) return res.status(400).json({ success: false, message });
            return res.status(400).send(message);
        }

        // Check if all items are resolved — delivered back to the customer, or written off
        // as quarantined/rejected by QC.
        const RESOLVED = [COMPLAIN_STATUS.DELIVERED, COMPLAIN_STATUS.QUARANTINED, COMPLAIN_STATUS.REJECTED];
        const outstanding = complainItems.filter(item => !RESOLVED.includes(item.status));
        if (outstanding.length > 0) {
            await transaction.rollback();
            const message = `Cannot complete this complaint: ${outstanding.length} of ${complainItems.length} items are not resolved yet ` +
                `(${outstanding.map(i => i.status).join(', ')}).`;
            if (wantsJson) return res.status(400).json({ success: false, message });
            return res.status(400).send(message);
        }

        await ComplainItem.update(
            { status: COMPLAIN_STATUS.COMPLETED },
            {
                where: { complainId },
                transaction
            }
        );

        // Close the parent Complain too. Only the items were updated before, so
        // views/complain/list.ejs — which renders Complain.status — showed every finished
        // complaint as still 'Open', with no way to tell open from closed.
        //
        // NOTE the different vocabulary: Complains.status is an
        // ENUM('Open','In Progress','Scheduled','Resolved','Closed'), so the item's
        // 'Completed' is NOT a legal value here — writing it fails at the database.
        await Complain.update(
            { status: COMPLAIN_PARENT_STATUS.CLOSED },
            { where: { id: complainId }, transaction }
        );

        await transaction.commit();
        if (wantsJson) return res.json({ success: true });
        res.redirect('/dashboard/ppic');
    } catch (error) {
        await transaction.rollback();
        console.error('Error completing complain:', error);
        if (wantsJson) return res.status(500).json({ success: false, message: 'Error completing complain' });
        res.status(500).send('Error completing complain');
    }
};
