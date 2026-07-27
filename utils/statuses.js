/**
 * Konstanta status terpusat.
 *
 * Nilai string SAMA dengan yang sudah dipakai di DB/kode supaya value-preserving
 * (kecuali perbaikan casing yang disengaja, lihat catatan di bawah). Tujuannya
 * menghilangkan typo & "magic string" yang tersebar di banyak controller.
 *
 * Catatan casing: status ComplainItem sebelumnya ditulis 'Ready To Deliver'
 * (huruf T besar), sementara Order memakai 'Ready to Deliver'. Keduanya
 * diseragamkan ke 'Ready to Deliver'.
 */

// Status Order (penjualan)
const ORDER_STATUS = Object.freeze({
    PENDING: 'Pending',
    // NOTE: 'Processing' was removed. No dashboard ever queried it — the PPIC board lists
    // [Pending, On Production, Production Completed] and the Finance table lists
    // [Approved, Paid, Partially Delivered] — so an order set to 'Processing' vanished from
    // every role with no way back. The only writer (POST /orders/process/:id) is gone too.
    ON_PRODUCTION: 'On Production',
    PRODUCTION_COMPLETED: 'Production Completed',
    APPROVED: 'Approved',
    PAID: 'Paid',
    READY_TO_DELIVER: 'Ready to Deliver',
    ON_DELIVERY: 'On Delivery',
    PARTIALLY_DELIVERED: 'Partially Delivered',
    DELIVERED: 'Delivered',
    DECLINED: 'Declined',
});

// Status ProductionRequest & Production
const PRODUCTION_STATUS = Object.freeze({
    PENDING: 'Pending',
    SCHEDULED: 'Scheduled',
    IN_PRODUCTION: 'In Production',
    PRINTED: 'Printed',
    COMPLETED: 'Completed',
    QUARANTINED: 'Quarantined',
    APPROVED: 'Approved',
    DECLINED: 'Declined',
});

// Status Production/ProductionRequest yang sudah selesai (tidak boleh diubah lagi).
const TERMINAL_PRODUCTION_STATUSES = Object.freeze([
    PRODUCTION_STATUS.COMPLETED,
    PRODUCTION_STATUS.QUARANTINED,
    PRODUCTION_STATUS.DECLINED,
]);

// Status request raw material / packaging (request & vendor split)
const REQUEST_STATUS = Object.freeze({
    PENDING: 'Pending',
    VENDOR_ASSIGNED: 'Vendor Assigned',
    FORWARDED_TO_FINANCE: 'Forwarded to Finance',
    APPROVED: 'Approved',
    PAID: 'Paid',
    RECEIVED: 'Received',
    QC_TESTING: 'QC Testing',
    COMPLETED: 'Completed',
    QUARANTINED: 'Quarantined',
    RETURNED: 'Returned',
    NO_RETURN: 'No Return',
    DESTROYED: 'Destroyed',
    DECLINED: 'Declined',
});

// Status QC (dipakai di field qcStatus)
const QC_STATUS = Object.freeze({
    PENDING: 'Pending',
    PASS: 'Pass',
    FAIL: 'Fail',
    REJECT_PARTIAL: 'Reject Sebagian',
});

/**
 * Status ComplainItem — the per-product line of a complaint. This is the one that travels
 * through the rework workflow. The column is a free-form STRING.
 */
const COMPLAIN_STATUS = Object.freeze({
    OPEN: 'Open',
    PENDING: 'Pending',
    FORMULA_REQUESTED: 'Formula Requested',
    RAW_MATERIALS_ADDED: 'Raw Materials Added',
    SENT_TO_QC: 'Sent to QC',
    SENT_TO_PRODUCTION: 'Sent to Production',
    SENT_TO_PPIC: 'Sent to PPIC',
    IN_PRODUCTION: 'In Production',
    REWORK_APPROVED: 'Rework Approved',
    SCHEDULED: 'Scheduled',
    READY_TO_DELIVER: 'Ready to Deliver',
    DELIVERED: 'Delivered',
    QUARANTINED: 'Quarantined',
    REJECTED: 'Rejected',
    COMPLETED: 'Completed',
});

/**
 * Status Complain — the PARENT record.
 *
 * Careful: this is a different vocabulary from COMPLAIN_STATUS above. `Complains.status` is a
 * MySQL ENUM('Open','In Progress','Scheduled','Resolved','Closed'), so writing an item status
 * such as 'Completed' to it fails with a database error. Keeping the two sets separate makes
 * that impossible to get wrong by accident.
 */
const COMPLAIN_PARENT_STATUS = Object.freeze({
    OPEN: 'Open',
    IN_PROGRESS: 'In Progress',
    SCHEDULED: 'Scheduled',
    RESOLVED: 'Resolved',
    CLOSED: 'Closed',
});

// Order yang masih dalam pipeline produksi (dipakai dashboard PPIC, dll)
const ACTIVE_PRODUCTION_ORDER_STATUSES = Object.freeze([
    ORDER_STATUS.PENDING,
    ORDER_STATUS.ON_PRODUCTION,
    ORDER_STATUS.PRODUCTION_COMPLETED,
]);

/**
 * Transisi status Order yang sah.
 *
 * Sebelumnya setiap handler menulis `order.status = '...'` tanpa melihat status
 * sekarang, sehingga order yang sudah 'Delivered' masih bisa di-Decline, dan
 * "Mark as Paid" bisa memundurkan 'Ready to Deliver' kembali ke 'Paid' sampai
 * order hilang dari antrean gudang. Semua perpindahan status order sekarang lewat
 * `assertOrderTransition` / `canOrderTransition`.
 *
 * Catatan TOP: order TOP (bayar N hari setelah kirim) SAH berpindah
 * 'Approved' → 'Ready to Deliver' tanpa melunasi lebih dulu. Yang dijaga di
 * financeController adalah order non-TOP (CBD/DP) yang harus lunas dulu.
 */
const ORDER_TRANSITIONS = Object.freeze({
    [ORDER_STATUS.PENDING]: [
        ORDER_STATUS.ON_PRODUCTION,
        ORDER_STATUS.APPROVED,
        ORDER_STATUS.PARTIALLY_DELIVERED,
        ORDER_STATUS.DECLINED,
    ],
    [ORDER_STATUS.ON_PRODUCTION]: [
        ORDER_STATUS.PRODUCTION_COMPLETED,
        ORDER_STATUS.PENDING, // request produksi dibatalkan → kembali ke antrean PPIC
        ORDER_STATUS.DECLINED,
    ],
    [ORDER_STATUS.PRODUCTION_COMPLETED]: [
        ORDER_STATUS.APPROVED,
        ORDER_STATUS.PARTIALLY_DELIVERED,
        ORDER_STATUS.DECLINED,
    ],
    [ORDER_STATUS.APPROVED]: [
        ORDER_STATUS.PAID,
        ORDER_STATUS.READY_TO_DELIVER,
        ORDER_STATUS.PARTIALLY_DELIVERED,
        ORDER_STATUS.DECLINED,
    ],
    [ORDER_STATUS.PARTIALLY_DELIVERED]: [
        ORDER_STATUS.APPROVED, // sisa pengiriman sudah lengkap
        ORDER_STATUS.PAID,
        ORDER_STATUS.READY_TO_DELIVER,
        ORDER_STATUS.PARTIALLY_DELIVERED,
        ORDER_STATUS.DECLINED,
    ],
    [ORDER_STATUS.PAID]: [
        ORDER_STATUS.READY_TO_DELIVER,
        ORDER_STATUS.PARTIALLY_DELIVERED,
        ORDER_STATUS.DECLINED,
    ],
    [ORDER_STATUS.READY_TO_DELIVER]: [
        ORDER_STATUS.ON_DELIVERY,
        ORDER_STATUS.PARTIALLY_DELIVERED,
    ],
    [ORDER_STATUS.ON_DELIVERY]: [
        ORDER_STATUS.DELIVERED,
        ORDER_STATUS.PARTIALLY_DELIVERED,
    ],
    // Terminal
    [ORDER_STATUS.DELIVERED]: [],
    [ORDER_STATUS.DECLINED]: [],
});

const canOrderTransition = (from, to) => {
    if (from === to) return true; // menulis status yang sama = no-op, selalu aman
    return (ORDER_TRANSITIONS[from] || []).includes(to);
};

/**
 * Lempar error deskriptif bila perpindahan status tidak sah.
 * @throws {Error} dengan properti `statusCode = 409` supaya handler bisa membalas rapi.
 */
const assertOrderTransition = (from, to) => {
    if (canOrderTransition(from, to)) return;
    const err = new Error(`Order berstatus '${from}' tidak bisa dipindah ke '${to}'.`);
    err.statusCode = 409;
    throw err;
};

/**
 * Transisi status PO vendor (RawMaterialRequestVendor / PackagingRequestVendor).
 * Sebelumnya Finance bisa langsung membayar PO yang belum pernah disetujui karena
 * urutannya hanya dijaga oleh tombol di UI, bukan oleh server.
 */
const VENDOR_PO_TRANSITIONS = Object.freeze({
    [REQUEST_STATUS.PENDING]: [REQUEST_STATUS.APPROVED, REQUEST_STATUS.DECLINED],
    [REQUEST_STATUS.APPROVED]: [REQUEST_STATUS.PAID, 'On Delivery', REQUEST_STATUS.DECLINED],
    [REQUEST_STATUS.PAID]: ['On Delivery', REQUEST_STATUS.DECLINED],
    'On Delivery': [REQUEST_STATUS.RECEIVED, REQUEST_STATUS.QC_TESTING],
    [REQUEST_STATUS.RECEIVED]: [REQUEST_STATUS.QC_TESTING, REQUEST_STATUS.COMPLETED, REQUEST_STATUS.QUARANTINED],
    [REQUEST_STATUS.QC_TESTING]: [
        REQUEST_STATUS.COMPLETED,
        REQUEST_STATUS.QUARANTINED,
        REQUEST_STATUS.RETURNED,
        REQUEST_STATUS.NO_RETURN,
    ],
    [REQUEST_STATUS.QUARANTINED]: [REQUEST_STATUS.RETURNED, REQUEST_STATUS.NO_RETURN, REQUEST_STATUS.DESTROYED],
    [REQUEST_STATUS.NO_RETURN]: [REQUEST_STATUS.COMPLETED],
    [REQUEST_STATUS.RETURNED]: [],
    [REQUEST_STATUS.DESTROYED]: [],
    [REQUEST_STATUS.COMPLETED]: [],
    [REQUEST_STATUS.DECLINED]: [],
});

const canVendorPoTransition = (from, to) => {
    if (from === to) return true;
    return (VENDOR_PO_TRANSITIONS[from] || []).includes(to);
};

const assertVendorPoTransition = (from, to) => {
    if (canVendorPoTransition(from, to)) return;
    const err = new Error(`PO vendor berstatus '${from}' tidak bisa dipindah ke '${to}'.`);
    err.statusCode = 409;
    throw err;
};

module.exports = {
    ORDER_STATUS,
    PRODUCTION_STATUS,
    REQUEST_STATUS,
    QC_STATUS,
    COMPLAIN_STATUS,
    COMPLAIN_PARENT_STATUS,
    ACTIVE_PRODUCTION_ORDER_STATUSES,
    TERMINAL_PRODUCTION_STATUSES,
    ORDER_TRANSITIONS,
    canOrderTransition,
    assertOrderTransition,
    VENDOR_PO_TRANSITIONS,
    canVendorPoTransition,
    assertVendorPoTransition,
};
