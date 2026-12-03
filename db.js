require('dotenv').config();
require('dotenv').config({ path: '/etc/secrets/.env' });
const mongoose = require('mongoose');

const connectDB = async () => {
    const atlasUri = process.env.MONGO_URI;
    const localUri = 'mongodb://127.0.0.1:27017/easyfind';
    
    // Try Atlas first if MONGO_URI is set
    if (atlasUri && !atlasUri.includes('127.0.0.1')) {
        console.log('Attempting to connect to MongoDB Atlas...');
        try {
            await mongoose.connect(atlasUri, {
                tlsAllowInvalidCertificates: false,
                serverSelectionTimeoutMS: 10000,
                socketTimeoutMS: 45000,
                retryWrites: true,
                retryReads: true,
                maxPoolSize: 50,
                minPoolSize: 5,
                waitQueueTimeoutMS: 10000
            });
            console.log('✅ MongoDB Atlas Connected');
            await _fixIndexes();
            return;
        } catch (err) {
            if (process.env.NODE_ENV === 'development') {
                console.warn('Atlas connection failed:', err.message);
                console.log('Falling back to local MongoDB (development only)...');
            } else {
                console.error('MongoDB Atlas connection failed:', err.message);
                process.exit(1);
            }
        }
    }
    
    // Fallback to local MongoDB (development only)
    try {
        console.log('Connecting to local MongoDB...');
        await mongoose.connect(localUri, {
            serverSelectionTimeoutMS: 5000
        });
        console.log('Local MongoDB Connected');
        await _fixIndexes();
    } catch (err) {
        console.error('MongoDB Connection Error:', err.message);
        process.exit(1);
    }
};

// Drop and recreate any stale non-sparse unique indexes that cause
// E11000 on null values (e.g. users.number_1 created before sparse:true was set)
async function _fixIndexes() {
    try {
        const db = mongoose.connection.db;

        // Fix users.number_1 — must be sparse so multiple null values are allowed
        const userColl = db.collection('users');
        const userIndexes = await userColl.indexes();
        const userNumIdx  = userIndexes.find(i => i.key && i.key.number === 1);
        if (userNumIdx && !userNumIdx.sparse) {
            await userColl.dropIndex('number_1');
            await userColl.createIndex({ number: 1 }, { unique: true, sparse: true });
            console.log('✅ Rebuilt users.number_1 as sparse unique index');
        }

        // Fix agentusers.number_1 — same issue, scraper-created agents have null numbers
        const agentColl   = db.collection('agentusers');
        const agentIndexes = await agentColl.indexes();
        const agentNumIdx  = agentIndexes.find(i => i.key && i.key.number === 1);
        if (agentNumIdx && !agentNumIdx.sparse) {
            await agentColl.dropIndex('number_1');
            await agentColl.createIndex({ number: 1 }, { unique: true, sparse: true });
            console.log('✅ Rebuilt agentusers.number_1 as sparse unique index');
        }
    } catch (e) {
        console.warn('Index migration warning:', e.message);
    }
}

module.exports = connectDB;
