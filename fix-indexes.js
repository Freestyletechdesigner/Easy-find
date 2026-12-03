/**
 * One-time script to fix stale unique indexes on agentusers collection.
 * Run once: node fix-indexes.js
 * Then delete this file.
 */
require('dotenv').config();
const mongoose = require('mongoose');

async function fix() {
    await mongoose.connect(process.env.MONGO_URI);
    console.log('Connected');

    const db  = mongoose.connection.db;
    const col = db.collection('agentusers');

    const indexes = await col.indexes();
    console.log('Current indexes:', indexes.map(i => `${i.name} unique=${i.unique} sparse=${i.sparse}`));

    // Drop and recreate every index that should be sparse but isn't
    const toFix = [
        { name: 'referralCode_1', key: { referralCode: 1 }, unique: true,  sparse: true },
        { name: 'number_1',       key: { number: 1 },       unique: false, sparse: true },
    ];

    for (const { name, key, unique, sparse } of toFix) {
        try {
            await col.dropIndex(name);
            console.log(`Dropped ${name}`);
        } catch (e) {
            console.log(`${name} not found or already dropped`);
        }
        const opts = { sparse };
        if (unique) opts.unique = true;
        await col.createIndex(key, opts);
        console.log(`Created ${name} unique=${unique} sparse=${sparse}`);
    }

    console.log('Done. All indexes fixed.');
    await mongoose.disconnect();
    process.exit(0);
}

fix().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
});
