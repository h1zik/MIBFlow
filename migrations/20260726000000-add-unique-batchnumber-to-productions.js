'use strict';

/**
 * Enforce unique production batch numbers, and unique username on Users.
 *
 * batchNumber: produceBatch built the number as `DD.MM.YY.<tank>-<stirSequence>`, and
 * stirSequence restarts at 1 for every production request. Two batches scheduled into the
 * same tank on the same day therefore received an identical batch number. That string is
 * the traceability key for QC labels, retained samples and the Inbound/Outbound ledger, so
 * a collision makes a recall ambiguous. Existing duplicates are renumbered to the next free
 * sequence for their day+tank before the index is added.
 *
 * username: models/user.js never declared `unique`, so the same username could be created
 * twice. `User.findOne({ where: { username } })` returns only the first row, which means the
 * owner of every later duplicate can never log in — their password is compared against
 * somebody else's hash. Duplicates are suffixed before the index is added; affected accounts
 * need their new username communicated to them (they are printed to the migration output).
 */
module.exports = {
    async up(queryInterface) {
        // ---------- Productions.batchNumber ----------
        const [rows] = await queryInterface.sequelize.query(
            'SELECT id, batchNumber FROM `Productions` WHERE batchNumber IS NOT NULL ORDER BY id ASC'
        );

        // Split `DD.MM.YY.<tank>-<seq>` into its prefix and numeric sequence.
        const parse = (bn) => {
            const m = /^(.*-)(\d+)$/.exec(bn || '');
            return m ? { prefix: m[1], seq: parseInt(m[2], 10) } : null;
        };

        const maxByPrefix = {};
        for (const { batchNumber } of rows) {
            const p = parse(batchNumber);
            if (p) maxByPrefix[p.prefix] = Math.max(maxByPrefix[p.prefix] || 0, p.seq);
        }

        const seenBatch = new Set();
        for (const { id, batchNumber } of rows) {
            if (!seenBatch.has(batchNumber)) {
                seenBatch.add(batchNumber); // first occurrence keeps its number
                continue;
            }
            const p = parse(batchNumber);
            if (!p) continue; // non-conforming value — leave it alone
            const next = (maxByPrefix[p.prefix] || 0) + 1;
            maxByPrefix[p.prefix] = next;
            const newBatch = `${p.prefix}${String(next).padStart(2, '0')}`;
            seenBatch.add(newBatch);
            console.log(`  renumbering duplicate batch ${batchNumber} -> ${newBatch} (Production #${id})`);
            await queryInterface.sequelize.query(
                'UPDATE `Productions` SET batchNumber = ? WHERE id = ?',
                { replacements: [newBatch, id] }
            );
        }

        // Idempotent: this dev DB is built with sequelize.sync(), so the index may already
        // exist out-of-band. Guard so a later `db:migrate` cannot fail on it.
        const [batchIdx] = await queryInterface.sequelize.query(
            "SELECT 1 FROM information_schema.STATISTICS " +
            "WHERE table_schema = DATABASE() AND table_name = 'Productions' " +
            "AND index_name = 'productions_batchnumber_unique' LIMIT 1"
        );
        if (batchIdx.length === 0) {
            await queryInterface.addConstraint('Productions', {
                fields: ['batchNumber'],
                type: 'unique',
                name: 'productions_batchnumber_unique',
            });
        }

        // ---------- Users.username ----------
        const [users] = await queryInterface.sequelize.query(
            'SELECT id, username FROM `Users` ORDER BY id ASC'
        );
        const seenUser = new Set();
        for (const { id, username } of users) {
            if (!seenUser.has(username)) {
                seenUser.add(username); // the account that could actually log in keeps its name
                continue;
            }
            let candidate = `${username}${id}`;
            let n = 1;
            while (seenUser.has(candidate)) candidate = `${username}${id}_${n++}`;
            seenUser.add(candidate);
            console.log(`  renaming duplicate username '${username}' -> '${candidate}' (User #${id}) — tell this user their new username`);
            await queryInterface.sequelize.query(
                'UPDATE `Users` SET username = ? WHERE id = ?',
                { replacements: [candidate, id] }
            );
        }

        const [userIdx] = await queryInterface.sequelize.query(
            "SELECT 1 FROM information_schema.STATISTICS " +
            "WHERE table_schema = DATABASE() AND table_name = 'Users' " +
            "AND index_name = 'users_username_unique' LIMIT 1"
        );
        if (userIdx.length === 0) {
            await queryInterface.addConstraint('Users', {
                fields: ['username'],
                type: 'unique',
                name: 'users_username_unique',
            });
        }
    },

    async down(queryInterface) {
        for (const [table, name] of [
            ['Productions', 'productions_batchnumber_unique'],
            ['Users', 'users_username_unique'],
        ]) {
            const [existing] = await queryInterface.sequelize.query(
                "SELECT 1 FROM information_schema.STATISTICS " +
                "WHERE table_schema = DATABASE() AND table_name = ? " +
                "AND index_name = ? LIMIT 1",
                { replacements: [table, name] }
            );
            if (existing.length > 0) {
                await queryInterface.removeConstraint(table, name);
            }
        }
    },
};
