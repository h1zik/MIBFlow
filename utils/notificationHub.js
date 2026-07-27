'use strict';

/**
 * Central hub for Server-Sent Events (SSE) notifications.
 *
 * Previously every notification was broadcast to every connected browser with no
 * authentication and no targeting — each dashboard then filtered by `data.type`
 * on the client. That leaked every business event (orders, finance amounts,
 * customers, …) to every logged-in browser and made delivery fragile.
 *
 * Now each client registers with its role, and a notification is delivered only
 * to the roles that actually display its `type`.
 */

// type -> roles that display it. This is transcribed from the dashboards' own
// EventSource handlers (each `views/dashboards/*.ejs` filters on `data.type`), so it
// is the single source of truth for who should receive each notification. When you
// add a new notification type + a dashboard listener for it, add it here too.
const AUDIENCE = {
    // R&D
    newTdsMsdsRequest: ['R&D'],
    rdFormula: ['R&D'],
    newFormulaRequest: ['R&D'],
    // Marketing
    tdsMsdsRequestApproved: ['Marketing'],
    tdsMsdsRequestDeclined: ['Marketing'],
    // Purchase
    newRawMaterialRequest: ['Purchase'],
    newPackagingRequest: ['Purchase'],
    newIndividualPackagingRequest: ['Purchase'],
    newIndividualRawMaterialRequest: ['Purchase'],
    qcFailRawMaterial: ['Purchase'],
    qcFailPackaging: ['Purchase'],
    qcRejectSebagianRawMaterial: ['Purchase', 'Raw Material Warehouse'],
    // Product Warehouse
    newDeliveryOrder: ['Product Warehouse'],
    newComplain: ['Product Warehouse'],
    rework: ['Product Warehouse', 'Production'],
    // Raw Material Warehouse
    newDeliveryRawMaterial: ['Raw Material Warehouse'],
    newDeliveryPackaging: ['Raw Material Warehouse'],
    qcPassRawMaterial: ['Raw Material Warehouse'],
    qcPassPackaging: ['Raw Material Warehouse'],
    qcRejectSebagianPackaging: ['Raw Material Warehouse'],
    returnRawMaterial: ['Raw Material Warehouse'],
    noReturnRawMaterial: ['Raw Material Warehouse'],
    returnPackaging: ['Raw Material Warehouse'],
    noReturnPackaging: ['Raw Material Warehouse'],
    // QC
    newProductCheck: ['QC'],
    newQCRequest: ['QC'],
    newComplainQC: ['QC'],
    // Production
    productionPrinted: ['Production'],
    qcStatusUpdated: ['Production'],
    reworkQcStatus: ['Production'],
    newProductionRequest: ['Production'],
    // PPIC
    newOrder: ['PPIC'],
    ppicRework: ['PPIC'],
    ppicRawMaterials: ['PPIC'],
    productCheckQCStatus: ['PPIC'],
    // Sibling of productCheckQCStatus, fired when a partially-rejected product check is
    // closed and the reject quantity has been written off stock. It was the only emitted
    // type with no entry here, so it fell through to the broadcast fallback and every
    // logged-in role received it.
    productCheckCompleted: ['PPIC'],
    // Finance
    newFinanceRawMaterial: ['Finance'],
    newFinanceOrder: ['Finance'],
    newFinancePackaging: ['Finance'],
};

class NotificationHub {
    constructor() {
        this.clients = new Map(); // id -> { res, role, userId }
        this._nextId = 1;         // monotonic, collision-free (Date.now() collided)
    }

    addClient(res, { role = null, userId = null } = {}) {
        const id = this._nextId++;
        this.clients.set(id, { res, role, userId });
        return id;
    }

    removeClient(id) {
        this.clients.delete(id);
    }

    /**
     * Resolve the target of a notification.
     * - explicit `options.roles` / `options.userId` win (lets a caller target directly);
     * - otherwise route by `data.type` via AUDIENCE;
     * - an unmapped type falls back to broadcast (never silently dropped) and is flagged.
     */
    resolveTarget(data, options = {}) {
        const userId = options.userId != null ? options.userId : null;
        if (Array.isArray(options.roles) && options.roles.length) {
            return { roles: options.roles, userId, known: true };
        }
        const roles = data && data.type ? AUDIENCE[data.type] : null;
        if (roles) return { roles, userId, known: true };
        return { roles: null, userId, known: false }; // broadcast fallback
    }

    /**
     * Deliver a notification. Returns the number of connections written to.
     * `options`: { roles?: string[], userId?: number } to target explicitly.
     */
    send(data, options = {}) {
        const { roles, userId, known } = this.resolveTarget(data, options);
        if (!known) {
            console.warn(`[notifications] no audience mapping for type "${data && data.type}" — broadcasting to all. Add it to AUDIENCE in utils/notificationHub.js.`);
        }

        const payload = `data: ${JSON.stringify(data)}\n\n`;
        let delivered = 0;

        for (const [id, client] of this.clients) {
            const roleMatch = !roles || (client.role && roles.includes(client.role));
            const userMatch = userId == null || client.userId === userId;
            if (!roleMatch || !userMatch) continue;
            try {
                client.res.write(payload);
                delivered++;
            } catch (err) {
                // Dead/closed connection: drop it so it can't break future sends.
                this.clients.delete(id);
            }
        }
        return delivered;
    }

    get size() {
        return this.clients.size;
    }
}

module.exports = { NotificationHub, AUDIENCE };
