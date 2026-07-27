const PackagingRequest = require('../models/packagingRequest');
const PackagingRequestVendor = require('../models/packagingRequestVendor');
const Packaging = require('../models/packaging');
const Vendor = require('../models/vendor');
const Order = require('../models/order');
const Inbound = require('../models/inbound');
const { Op } = require('sequelize');
const sequelize = require('../config/database');
const { adjustStock, roundQty } = require('../utils/stock');
const { REQUEST_STATUS, QC_STATUS } = require('../utils/statuses');

exports.getPackagingRequests = async (req, res) => {
    try {
        const { inboundStartDate, inboundEndDate } = req.query;

        const today = new Date();
        const defaultInboundStartDate = new Date(today);
        defaultInboundStartDate.setDate(today.getDate() - 7); // 7 days ago
        const defaultInboundEndDate = today.toISOString().split('T')[0];

        // Where clause for filtering PackagingRequestVendor with statuses that are not 'Completed' or 'Quarantined'
        const pendingPackagingWhereClause = {
            status: {
                [Op.notIn]: ['Completed', 'Quarantined']
            }
        };

        // Fetch PackagingRequestVendor entries that are in a pending state
        const pendingPackagingRequests = await PackagingRequestVendor.findAll({
            where: pendingPackagingWhereClause,
            include: [
                {
                    model: PackagingRequest,
                    include: [{ model: Packaging }]
                },
                {
                    model: Vendor,
                    attributes: ['name']
                }
            ]
        });

        // Set the start and end times to the beginning and end of the day for inbound date filtering
        const inboundPackagingWhereClause = {
            status: 'Completed',
            updatedAt: {}
        };

        if (inboundStartDate) {
            const inboundStart = new Date(inboundStartDate);
            inboundStart.setHours(0, 0, 0, 0); // Set to start of the day
            inboundPackagingWhereClause.updatedAt[Op.gte] = inboundStart;
        } else {
            const defaultInboundStart = new Date(defaultInboundStartDate);
            defaultInboundStart.setHours(0, 0, 0, 0); // Set to start of the day
            inboundPackagingWhereClause.updatedAt[Op.gte] = defaultInboundStart;
        }

        if (inboundEndDate) {
            const inboundEnd = new Date(inboundEndDate);
            inboundEnd.setHours(23, 59, 59, 999); // Set to end of the day
            inboundPackagingWhereClause.updatedAt[Op.lte] = inboundEnd;
        } else {
            const defaultInboundEnd = new Date(today);
            defaultInboundEnd.setHours(23, 59, 59, 999); // Set to end of the day
            inboundPackagingWhereClause.updatedAt[Op.lte] = defaultInboundEnd;
        }

        const inboundPackagingRequests = await PackagingRequestVendor.findAll({
            where: inboundPackagingWhereClause,
            include: [
                {
                    model: PackagingRequest,
                    include: [{ model: Packaging }]
                },
                {
                    model: Vendor,
                    attributes: ['name']
                }
            ]
        });

        const userRole = req.user.role;
        const packagings = await Packaging.findAll();

        res.render('dashboards/raw-material-warehouse', {
            pendingPackagingRequests,
            inboundPackagingRequests,
            packagings,
            userRole,
            inboundStartDate,
            inboundEndDate,
            defaultInboundStartDate: defaultInboundStartDate.toISOString().split('T')[0],
            defaultInboundEndDate,
            path: '/dashboard/raw-material-warehouse'
        });
    } catch (error) {
        console.error('Error fetching packaging requests:', error);
        res.status(400).send('Something went wrong. Please try again.');
    }
};

exports.requestPackagingForm = async (req, res) => {
    try {
        const packagings = await Packaging.findAll();
        const userRole = req.user.role;
        res.render('production/requestPackaging', { 
            packagings, 
            userRole,
            path: '/packaging/requestPackaging'
        });
    } catch (error) {
        console.error('Error fetching packagings:', error);
        res.status(400).send('Something went wrong. Please try again.');
    }
};

exports.requestPackaging = async (req, res) => {
    const { packagingId, quantity } = req.body;
    const orderId = req.body.orderId || null;

    try {
        const packaging = await Packaging.findByPk(packagingId);

        if (!packaging) {
            return res.status(400).send('Packaging not found');
        }

        const newRequest = await PackagingRequest.create({
            packagingName: packaging.name,
            quantity,
            packagingId: packaging.id,
            orderId
        });

        // Send SSE notification for new packaging request
        req.app.locals.sendNotification({
            type: 'newIndividualPackagingRequest',
            packagingName: packaging.name,
            quantity: quantity,
            audio: 'purchase.mp3'
        });

        res.redirect('/dashboard/ppic');
    } catch (error) {
        console.error('Error requesting packaging:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.getPackagingRequestsForPpic = async (req, res) => {
    try {
        const packagingRequests = await PackagingRequest.findAll({
            where: {
                status: {
                    [Op.notIn]: ['Completed']
                }
            },
            include: [
                { model: Order },
                { model: Packaging }
            ]
        });
        
        res.render('dashboards/ppic', { 
            packagingRequests,
            userRole: req.user.role,
            path: '/dashboard/ppic'
        });
    } catch (error) {
        console.error('Error fetching packaging requests:', error);
        res.status(400).send('Something went wrong. Please try again.');
    }
};

exports.viewPackagingRequest = async (req, res) => {
    try {
        const { id } = req.params;
        const request = await PackagingRequest.findByPk(id, {
            include: [
                { model: Order },
                { model: Packaging }
            ]
        });

        if (!request) {
            return res.status(404).send('Packaging request not found');
        }

        res.render('packaging/viewRequest', {
            request,
            userRole: req.user.role,
            path: '/packaging/view'
        });
    } catch (error) {
        console.error('Error viewing packaging request:', error);
        res.status(500).send('Internal Server Error');
    }
};

const ROMAN_MONTHS = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];

// Cari nomor urut berikutnya untuk bulan ini. Dibaca di dalam transaksi dengan
// lock agar dua submit konkuren tidak menghasilkan nomor yang sama.
const getNextPoNumber = async (Model, transaction) => {
    const currentMonth = new Date().getMonth() + 1;
    const last = await Model.findOne({
        where: sequelize.where(
            sequelize.fn('MONTH', sequelize.col('createdAt')),
            currentMonth
        ),
        order: [['createdAt', 'DESC']],
        transaction,
        lock: transaction ? transaction.LOCK.UPDATE : undefined,
    });

    if (last && last.ponumber) {
        return parseInt(last.ponumber.split('/')[0], 10) + 1;
    }
    return 1;
};

const formatPoNumber = (orderNumber, infix) => {
    const currentMonth = new Date().getMonth() + 1;
    const currentYear = new Date().getFullYear().toString().slice(-2);
    const romanMonth = ROMAN_MONTHS[currentMonth - 1];
    return `${orderNumber.toString().padStart(3, '0')}/${infix}/MIB/${romanMonth}/${currentYear}`;
};

const generatePackagingPoNumber = async (transaction) => {
    const orderNumber = await getNextPoNumber(PackagingRequest, transaction);
    return formatPoNumber(orderNumber, 'POPK');
};

exports.submitSplitQuantities = async (req, res) => {
    const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1);
    const transaction = await sequelize.transaction();
    try {
        const { vendorIds, splitQuantities, taxes, paymentTypes } = req.body;
        const requestId = req.params.id;

        const fail = async (status, message) => {
            await transaction.rollback();
            if (wantsJson) return res.status(status).json({ success: false, message });
            return res.status(status).send(message);
        };

        const vendorIdList = Array.isArray(vendorIds) ? vendorIds : (vendorIds != null ? [vendorIds] : []);
        const quantityList = Array.isArray(splitQuantities) ? splitQuantities : (splitQuantities != null ? [splitQuantities] : []);
        const taxList = Array.isArray(taxes) ? taxes : (taxes != null ? [taxes] : []);
        const paymentList = Array.isArray(paymentTypes) ? paymentTypes : (paymentTypes != null ? [paymentTypes] : []);

        if (vendorIdList.length === 0) {
            return fail(400, 'Select at least one vendor before submitting the split.');
        }
        if (quantityList.length !== vendorIdList.length) {
            return fail(400, 'Every selected vendor needs a quantity.');
        }

        const request = await PackagingRequest.findOne({
            where: { id: requestId },
            include: [{ model: Packaging }, { model: PackagingRequestVendor }],
            transaction
        });
        if (!request) {
            return fail(404, 'Packaging request not found.');
        }

        // Don't wipe a split Finance has already acted on: this handler destroys the vendor
        // rows and recreates them, so re-submitting silently deleted rows that were already
        // Approved / Paid, taking the payment record with them.
        const committed = (request.PackagingRequestVendors || []).filter(
            v => v.status !== REQUEST_STATUS.PENDING
        );
        if (committed.length > 0) {
            return fail(409,
                `This request already has ${committed.length} vendor PO(s) that Finance has acted on ` +
                `(${committed.map(v => `${v.ponumber || '#' + v.id}: ${v.status}`).join(', ')}). ` +
                `Decline those POs first if the split really needs to change.`);
        }

        if (request.realQuantity == null) {
            return fail(400,
                'Set the Real Quantity for this request first — the vendor split is checked against it.');
        }

        // Packaging is counted in whole units, so integer arithmetic is correct here
        // (unlike raw materials, which are fractional kg).
        let totalSplitQuantity = 0;
        for (const qty of quantityList) {
            const parsed = parseInt(qty, 10);
            if (!Number.isInteger(parsed) || parsed <= 0) {
                return fail(400, 'Every split quantity must be a whole number greater than zero.');
            }
            totalSplitQuantity += parsed;
        }
        if (totalSplitQuantity !== request.realQuantity) {
            return fail(400,
                `The split adds up to ${totalSplitQuantity} but the Real Quantity is ${request.realQuantity}. ` +
                `Adjust the quantities so they match.`);
        }

        // Generate PO number for the main request (serial, locked)
        const poNumber = await generatePackagingPoNumber(transaction);
        await PackagingRequest.update(
            { ponumber: poNumber },
            { where: { id: requestId }, transaction }
        );

        // Clear existing splits (all still Pending — guarded above)
        await PackagingRequestVendor.destroy({ where: { packagingRequestId: requestId }, transaction });

        // Hitung nomor vendor sekali (locked) lalu increment lokal supaya unik per submit.
        let vendorPoSeq = await getNextPoNumber(PackagingRequestVendor, transaction);

        // Create PackagingRequestVendor records for each split
        for (let i = 0; i < vendorIdList.length; i++) {
            const paymentType = paymentList[i] || '';
            let paymentDueDate = null;
            if (paymentType.startsWith('TOP')) {
                const days = parseInt(paymentType.replace('TOP', ''), 10);
                if (Number.isFinite(days)) {
                    paymentDueDate = new Date();
                    paymentDueDate.setDate(paymentDueDate.getDate() + days);
                }
            }

            const vendorPoNumber = formatPoNumber(vendorPoSeq++, 'PO');
            await PackagingRequestVendor.create({
                packagingRequestId: requestId,
                vendorId: vendorIdList[i],
                splitQuantity: parseInt(quantityList[i], 10),
                tax: taxList[i],
                paymentType,
                paymentDueDate,
                ponumber: vendorPoNumber,
                status: REQUEST_STATUS.PENDING
            }, { transaction });
        }

        // Update original request status
        await PackagingRequest.update(
            { status: REQUEST_STATUS.VENDOR_ASSIGNED },
            { where: { id: requestId }, transaction }
        );

        await transaction.commit();

        // Send SSE notification for finance
        const packagingRequest = await PackagingRequest.findByPk(requestId);
        req.app.locals.sendNotification({
            type: 'newFinancePackaging',
            packagingName: packagingRequest.packagingName,
            quantity: packagingRequest.realQuantity,
            audio: 'finance.mp3'
        });
        if (wantsJson) {
            return res.json({ success: true, status: 'Vendor Assigned', message: 'Vendor splits submitted successfully.' });
        }
        res.redirect('/dashboard/purchase');
    } catch (error) {
        await transaction.rollback();
        console.error('Error submitting split quantities:', error);
        if (wantsJson) {
            return res.status(500).json({
                success: false,
                message: 'Error submitting vendor splits'
            });
        }
        res.status(500).send('Internal Server Error');
    }
};

exports.updatePackagingStock = async (req, res) => {
    const { id } = req.params;
    const { rejectQuantity, realQuantity } = req.body;

    const transaction = await sequelize.transaction();

    try {
        const requestVendor = await PackagingRequestVendor.findByPk(id, {
            include: [
                {
                    model: PackagingRequest,
                    include: [{ model: Packaging }]
                },
                {
                    model: Vendor,
                    attributes: ['name']
                }
            ],
            transaction
        });

        if (!requestVendor) {
            await transaction.rollback();
            return res.status(404).json({ success: false, message: 'Request vendor not found' });
        }

        // Idempotency guard: never add the same delivery to stock twice. Without this a
        // double-click or refresh re-ran the block and inflated packaging stock again,
        // plus wrote a duplicate Inbound row.
        if (requestVendor.status === REQUEST_STATUS.COMPLETED) {
            await transaction.rollback();
            return res.status(400).json({
                success: false,
                message: 'This delivery has already been received into stock.'
            });
        }

        const packaging = await Packaging.findByPk(requestVendor.PackagingRequest.packagingId, { transaction });
        if (!packaging) {
            await transaction.rollback();
            return res.status(404).json({ success: false, message: 'Packaging not found' });
        }

        const parsedRejectQty = parseInt(rejectQuantity, 10);

        // Tentukan berapa banyak unit yang benar-benar masuk stok (stockDelta).
        let stockDelta = 0;

        if (requestVendor.qcStatus === QC_STATUS.PASS) {
            if (requestVendor.rejectQuantity > 0) {
                stockDelta = requestVendor.rejectQuantity;
                requestVendor.splitQuantity += requestVendor.rejectQuantity;
                requestVendor.rejectQuantity = 0;
            } else {
                stockDelta = requestVendor.splitQuantity;
            }
        } else if (requestVendor.qcStatus === QC_STATUS.REJECT_PARTIAL) {
            if (!rejectQuantity) {
                await transaction.rollback();
                return res.status(400).json({ success: false, message: 'Reject quantity is required for partially rejected items' });
            }
            if (!Number.isInteger(parsedRejectQty) || parsedRejectQty < 0 || parsedRejectQty > requestVendor.splitQuantity + requestVendor.rejectQuantity) {
                await transaction.rollback();
                return res.status(400).json({
                    success: false,
                    message: `Reject quantity must be a whole number between 0 and ${requestVendor.splitQuantity + requestVendor.rejectQuantity}.`
                });
            }

            if (requestVendor.rejectQuantity > 0) {
                // Penyesuaian rejection kedua atau lebih.
                const amountToAddBack = requestVendor.rejectQuantity - parsedRejectQty;
                stockDelta = amountToAddBack;
                requestVendor.splitQuantity += amountToAddBack;
                requestVendor.rejectQuantity = parsedRejectQty;
            } else {
                // Rejection pertama: hanya bagian yang lolos masuk stok.
                const nonRejectedQty = requestVendor.splitQuantity - parsedRejectQty;
                stockDelta = nonRejectedQty;
                requestVendor.rejectQuantity = parsedRejectQty;
                requestVendor.splitQuantity -= parsedRejectQty;
            }
        } else if (requestVendor.status === REQUEST_STATUS.NO_RETURN) {
            stockDelta = requestVendor.splitQuantity;
        } else {
            // QC still Pending, or Fail with no Return/No-Return decision: there is nothing
            // to book in. Previously this fell through, marked the row Completed and wrote an
            // Inbound row of 0 — closing the delivery without ever receiving it.
            await transaction.rollback();
            return res.status(400).json({
                success: false,
                message: `Cannot receive this delivery into stock while its QC status is '${requestVendor.qcStatus || 'Pending'}'. ` +
                    `Wait for QC to pass it, or record a Return / No Return decision first.`
            });
        }

        // Update stok packaging (integer unit) secara atomic dengan lock.
        if (stockDelta !== 0) {
            await adjustStock(Packaging, packaging.id, stockDelta, { transaction, integer: true });
        }

        requestVendor.status = REQUEST_STATUS.COMPLETED;
        await requestVendor.save({ transaction });

        // Create inbound record — kuantitas = jumlah unit yang benar-benar masuk stok.
        await Inbound.create({
            date: new Date(),
            poSoNumber: requestVendor.ponumber || 'N/A',
            batchNumber: 'N/A',
            item: requestVendor.PackagingRequest.packagingName,
            vendor: requestVendor.Vendor?.name || 'Unknown',
            quantity: Math.round(stockDelta),
            expiredDate: requestVendor.expiredDate,
            type: 'Packaging',
            reason: requestVendor.qcStatus === QC_STATUS.PASS ? 'Lolos QC' : 'Tolak Beberapa',
            notes: `QC Status: ${requestVendor.qcStatus}`
        }, { transaction });

        await transaction.commit();
        res.json({ success: true, status: REQUEST_STATUS.COMPLETED });
    } catch (error) {
        await transaction.rollback();
        console.error('Error updating packaging stock:', error);
        res.status(400).json({ success: false, message: error.message });
    }
};

exports.testToQC = async (req, res) => {
    const { id } = req.params;

    try {
        const requestVendor = await PackagingRequestVendor.findByPk(id, {
            include: [
                {
                    model: PackagingRequest,
                    include: [{ model: Packaging }]
                }
            ]
        });
        
        if (!requestVendor) {
            return res.status(404).send({ error: 'Packaging Request Vendor not found' });
        }

        requestVendor.qcStatus = 'Pending';
        requestVendor.status = 'QC Testing';
        await requestVendor.save();

        // Send notification to QC
        req.app.locals.sendNotification({
            type: 'newQCRequest',
            packagingName: requestVendor.PackagingRequest.packagingName,
            source: 'Packaging',
            status: 'Pending',
            audio: 'qc.mp3'
        });

        res.json({ success: true, status: 'QC Testing' });
    } catch (error) {
        console.error('Error updating QC status:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
};

exports.markAsReceived = async (req, res) => {
    const { id } = req.params;

    try {
        const requestVendor = await PackagingRequestVendor.findByPk(id);
        if (!requestVendor) {
            return res.status(404).send({ error: 'Packaging Request Vendor not found' });
        }

        requestVendor.status = 'Received';
        await requestVendor.save();

        res.json({ success: true, status: 'Received' });
    } catch (error) {
        console.error('Error marking as received:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
};

exports.setRealQuantity = async (req, res) => {
    const { id } = req.params;
    const { realQuantity } = req.body;

    try {
        const request = await PackagingRequest.findByPk(id);
        if (!request) {
            if (req.xhr || req.headers.accept.indexOf('json') > -1) {
                return res.status(404).json({
                    success: false,
                    message: 'Request not found'
                });
            }
            return res.status(404).send({ error: 'Request not found' });
        }

        request.realQuantity = realQuantity;
        await request.save();

        if (req.xhr || req.headers.accept.indexOf('json') > -1) {
            return res.json({
                success: true,
                message: 'Real quantity updated successfully'
            });
        }
        res.redirect('/dashboard/purchase');
    } catch (error) {
        console.error('Error setting real quantity:', error);
        if (req.xhr || req.headers.accept.indexOf('json') > -1) {
            return res.status(500).json({
                success: false,
                message: 'Error setting real quantity'
            });
        }
        res.status(500).send('Internal Server Error');
    }
};

// REMOVED: forwardToFinance.
//
// It set the vendor row to 'Pending' and the parent request to 'Forwarded to Finance'. But
// Finance lists vendor rows with status in [Approved, Pending, Paid], and submitSplitQuantities
// already creates them as 'Pending' — so Finance saw the PO before this button was ever
// pressed. The step gave the illusion of a gate that did not exist, and it was not referenced
// by any view. Its route mount is gone too (see routes/packagingRequestRoutes.js).

exports.returnPackagingVendor = async (req, res) => {
    const { id } = req.params;

    try {
        const requestVendor = await PackagingRequestVendor.findByPk(id, {
            include: [{
                model: PackagingRequest,
                include: [{ model: Packaging }]
            }]
        });
        if (!requestVendor) {
            return res.status(404).send({ error: 'Packaging Request Vendor not found' });
        }

        requestVendor.status = 'Returned';
        await requestVendor.save();

        req.app.locals.sendNotification({
            type: 'returnPackaging',
            packagingName: requestVendor.PackagingRequest.Packaging.name,
            status: 'Returned',
            quantity: requestVendor.rejectQuantity,
            audio: 'raw.mp3'
        });

        res.redirect('/dashboard/purchase');
    } catch (error) {
        console.error('Error returning packaging:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.noReturnPackagingVendor = async (req, res) => {
    const { id } = req.params;

    try {
        const requestVendor = await PackagingRequestVendor.findByPk(id, {
            include: [{
                model: PackagingRequest,
                include: [{ model: Packaging }]
            }]
        });
        if (!requestVendor) {
            return res.status(404).send({ error: 'Packaging Request Vendor not found' });
        }

        requestVendor.status = 'No Return';
        await requestVendor.save();

        req.app.locals.sendNotification({
            type: 'noReturnPackaging',
            packagingName: requestVendor.PackagingRequest.Packaging.name,
            status: 'No Return',
            quantity: requestVendor.rejectQuantity,
            audio: 'raw.mp3'
        });

        res.redirect('/dashboard/purchase');
    } catch (error) {
        console.error('Error marking packaging as no return:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.receivedFailedPackaging = async (req, res) => {
    const { id } = req.params;

    try {
        const requestVendor = await PackagingRequestVendor.findByPk(id);
        if (!requestVendor) {
            return res.status(404).send({ error: 'Packaging Request Vendor not found' });
        }

        requestVendor.status = 'Quarantined';
        await requestVendor.save();

        res.json({ success: true, status: 'Quarantined' });
    } catch (error) {
        console.error('Error marking packaging as quarantined:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
};

exports.updatePoNumber = async (req, res) => {
    const { id } = req.params;
    const { ponumber } = req.body;

    try {
        const requestVendor = await PackagingRequestVendor.findByPk(id);
        if (!requestVendor) {
            return res.status(404).send({ error: 'Packaging Request Vendor not found' });
        }

        requestVendor.ponumber = ponumber;
        await requestVendor.save();

        res.redirect('/dashboard/purchase');
    } catch (error) {
        console.error('Error updating PO number:', error);
        res.status(500).send('Internal Server Error');
    }
};

exports.completePackagingRequest = async (req, res) => {
    const { id } = req.params;
    const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') > -1);

    try {
        const request = await PackagingRequest.findByPk(id);
        if (!request) {
            if (wantsJson) return res.status(404).json({ success: false, message: 'Packaging request not found' });
            return res.status(404).send('Packaging request not found');
        }

        request.status = 'Completed';
        await request.save();

        if (wantsJson) { return res.json({ success: true }); }
        res.redirect('/dashboard/ppic');
    } catch (error) {
        console.error('Error completing packaging request:', error);
        if (wantsJson) return res.status(500).json({ success: false, message: 'Internal Server Error' });
        res.status(500).send('Internal Server Error');
    }
};

exports.createPackagingRequest = async (req, res) => {
    const { orderId, packagingName, quantity } = req.body;

    try {
        const packaging = await Packaging.findOne({ where: { name: packagingName } });

        if (!packaging) {
            return res.status(404).json({ success: false, message: 'Packaging not found.' });
        }

        const requestQuantity = parseInt(quantity);
        if (requestQuantity <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid quantity requested.' });
        }

        // Guard against duplicate requests: if this order already has an active
        // (non-terminal) request for this packaging, don't create another one.
        if (orderId) {
            const existingRequest = await PackagingRequest.findOne({
                where: {
                    orderId,
                    packagingId: packaging.id,
                    status: { [Op.notIn]: ['Completed', 'Declined', 'Rejected'] }
                }
            });
            if (existingRequest) {
                return res.status(200).json({ success: true, skipped: true, message: 'A packaging request already exists for this order.' });
            }
        }

        const packagingRequest = await PackagingRequest.create({
            packagingName,
            quantity: requestQuantity,
            orderId,
            packagingId: packaging.id,
        });

        // Send SSE notification for new packaging request
        req.app.locals.sendNotification({
            type: 'newPackagingRequest',
            packagingName: packagingName,
            quantity: requestQuantity,
            audio: 'purchase.mp3'
        });

        res.status(200).json({ success: true, message: 'Packaging request created successfully!' });
    } catch (error) {
        console.error('Error handling packaging request:', error);
        res.status(500).json({ success: false, message: 'Failed to handle packaging request.' });
    }
};

exports.getPackagingRequestHistory = async (req, res) => {
    try {
        const packagingRequests = await PackagingRequestVendor.findAll({
            include: [
                {
                    model: PackagingRequest,
                    include: [{ model: Packaging }]
                },
                {
                    model: Vendor,
                    attributes: ['name']
                }
            ],
            order: [['createdAt', 'DESC']]
        });

        const userRole = req.user.role;
        res.render('products/packagingRequestHistory', { 
            packagingRequests,
            userRole,
            path: '/packaging/history'
        });
    } catch (error) {
        console.error('Error fetching packaging request history:', error);
        res.status(500).send('Internal Server Error');
    }
};
