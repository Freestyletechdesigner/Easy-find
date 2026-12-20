'use strict';

const path   = require('path');
const fs     = require('fs').promises;
const fsSync = require('fs');
const AgentUser = require('../model/AgentUser.js');
const crypto = require('crypto');
const multer = require('multer');
const sharp  = require('sharp');
const User   = require('../model/User.js');
const rateLimit = require('express-rate-limit');
const ADMIN  = require('../model/ADMIN.js');
const { OAuth2Client } = require('google-auth-library');

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

const ROOT           = path.join(__dirname, '..');
const USER_PFP_DIR   = path.join(ROOT, 'user-profiles');
if (!fsSync.existsSync(USER_PFP_DIR)) fsSync.mkdirSync(USER_PFP_DIR, { recursive: true });

// ── Rate limiters ──────────────────────────────────────────────────────────
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { success: false, message: 'Too many attempts. Please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'development'
});

// ── Multer for user profile picture ───────────────────────────────────────
const pfpStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, USER_PFP_DIR),
    filename:    (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const pfpUpload = multer({
    storage: pfpStorage,
    fileFilter: (req, file, cb) => {
        const ok = ['image/jpeg','image/jpg','image/png','image/webp'].includes(file.mimetype);
        cb(ok ? null : new Error('Only JPEG, PNG and WebP allowed'), ok);
    },
    limits: { fileSize: 6 * 1024 * 1024 }
});

// ── Helpers ────────────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
    if (!req.session.admin) return res.status(403).json({ success: false, message: 'Admin authentication required' });
    next();
}

function isAuth(req, res, next) {
    if (!req.session.userId) return res.status(401).json({ success: false, message: 'Not authenticated' });
    next();
}

// ── Verify a Google token and return { email, name, googleId, picture } ───
async function verifyGoogleToken(token) {
    const ticket  = await client.verifyIdToken({ idToken: token, audience: process.env.GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    if (!payload?.email) throw new Error('Invalid Google token payload');
    return {
        email:    payload.email.trim().toLowerCase(),
        name:     (payload.name || '').trim(),
        googleId: payload.sub,
        picture:  payload.picture || null
    };
}

// ── Derive a display name from an email prefix ────────────────────────────
// "john.doe123@gmail.com" → "John Doe"
// "johndoe@yahoo.com"     → "Johndoe"
function _nameFromEmail(email) {
    const prefix  = (email || '').split('@')[0];
    const cleaned = prefix
        .replace(/[._\-\+]/g, ' ')
        .replace(/\d+/g, '')
        .trim();
    if (!cleaned) return prefix;
    return cleaned
        .split(' ')
        .filter(w => w.length > 0)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ');
}

// ── Shared Google upsert — single atomic operation, never touches `number` ─
// Uses findOneAndUpdate so there is only ONE database write regardless of
// whether the user is new or returning. This eliminates the double-save
// that was triggering E11000 on the number_1 sparse index.
async function _upsertGoogleUser({ email, name, googleId, picture, req }) {
    const randomPassword = crypto.randomBytes(16).toString('hex') + 'Aa1!';
    const ip = req?.ip || req?.socket?.remoteAddress || null;

    // findOneAndUpdate with upsert — single atomic write, never touches `number` field
    // setDefaultsOnInsert is intentionally OFF to prevent Mongoose applying schema
    // defaults that could trigger the number_1 unique index on null values
    const user = await User.findOneAndUpdate(
        { email },
        {
            $setOnInsert: {
                name,
                email,
                password:         randomPassword,
                profilePicture:   picture || null,
                status:           'active',
                registrationDate: new Date(),
                ipAddress:        ip,
            },
            $set: {
                googleId,
                lastLogin: new Date(),
            },
            $inc: { loginCount: 1 },
        },
        { upsert: true, new: true, setDefaultsOnInsert: false }
    );
    return user;
}

// ── One-time index repair flag ─────────────────────────────────────────────
// Runs once per server lifetime to ensure number_1 is sparse.
let _numberIndexFixed = false;
async function _ensureNumberIndexSparse() {
    if (_numberIndexFixed) return;
    try {
        const col     = User.collection;
        const indexes = await col.indexes();
        const idx     = indexes.find(i => i.key && i.key.number === 1);
        if (idx && !idx.sparse) {
            await col.dropIndex('number_1');
            await col.createIndex({ number: 1 }, { unique: true, sparse: true });
            console.log('[DB] ✅ Rebuilt users.number_1 as sparse unique index');
        }
        _numberIndexFixed = true;
    } catch (e) {
        console.warn('[DB] Index repair warning:', e.message);
    }
}

// ── Agent-first login helper ───────────────────────────────────────────────
// If the email belongs to an agent account, establish an agent session and
// return agent data so the client treats them as an agent everywhere.
// Returns the response object on success, null if the email is not an agent.
async function _tryAgentLogin(email, req, res) {
    const agentAccount = await AgentUser.findOne({ email: email.toLowerCase() })
        .select('_id name email profilePicture role number')
        .lean();
    if (!agentAccount) return null;

    // Set agent session — same structure as /api/agent/login
    req.session.agent = {
        id:             agentAccount._id,
        name:           agentAccount.name,
        email:          agentAccount.email,
        role:           agentAccount.role || 'agent',
        profilePicture: agentAccount.profilePicture || null,
    };

    return res.json({
        success: true,
        message: 'Welcome back!',
        // Return in the same shape the AI.js client expects for a user,
        // but mark isAgent so renderUserProfile sends them to /agent-loged
        user: {
            id:             agentAccount._id,
            name:           agentAccount.name,
            email:          agentAccount.email,
            profilePicture: agentAccount.profilePicture || null,
            isAgent:        true,
        },
    });
}

// ── Module export ──────────────────────────────────────────────────────────
module.exports = function(app) {

    // ── Signup / Login via Google ID token ──────────────────────────────
    app.post('/api/signup', authLimiter, async (req, res) => {
        // Self-heal the number_1 index on first call if it isn't sparse yet
        await _ensureNumberIndexSparse();
        try {
            const { googleToken } = req.body;
            if (!googleToken) return res.status(400).json({ success: false, message: 'Google token required' });

            let googleData;
            try { googleData = await verifyGoogleToken(googleToken); }
            catch (e) { return res.status(401).json({ success: false, message: 'Google authentication failed' }); }

            const { email, name, googleId, picture } = googleData;

            // ── Agent-first check ──────────────────────────────────────
            // If this email belongs to an agent account, log them in as an
            // agent instead of creating / updating a user account.
            const agentResponse = await _tryAgentLogin(email, req, res);
            if (agentResponse) return agentResponse;

            const user = await _upsertGoogleUser({ email, name, googleId, picture, req });
            req.session.userId = user._id;

            return res.json({
                success: true,
                message: 'Welcome!',
                user: { id: user._id, name: user.name, email: user.email, profilePicture: user.profilePicture }
            });
        } catch (error) {
            console.error('Signup error:', error.message);
            res.status(500).json({ success: false, message: 'Server error. Please try again.' });
        }
    });

    // ── Email + Password login ───────────────────────────────────────────
    // Creates an account if the email doesn't exist yet, using the nameHint
    // derived from the email prefix on the client side.
    app.post('/api/login/email', authLimiter, async (req, res) => {
        try {
            const { email, password, nameHint } = req.body;
            if (!email || !password)
                return res.status(400).json({ success: false, message: 'Email and password are required.' });

            const cleanEmail = email.trim().toLowerCase();

            // ── Agent-first check ──────────────────────────────────────
            // If this email belongs to an agent account, log them in as an
            // agent instead of a regular user. The password they entered
            // is their agent password — verify it against the agent account.
            const agentAccount = await AgentUser.findOne({ email: cleanEmail })
                .select('_id name email profilePicture role password status')
                .lean();
            if (agentAccount) {
                const bcrypt = require('bcryptjs');
                const ok = await bcrypt.compare(password, agentAccount.password);
                if (!ok) return res.status(401).json({ success: false, message: 'Incorrect password.' });
                if (agentAccount.status && agentAccount.status !== 'active')
                    return res.status(401).json({ success: false, message: 'Agent account inactive. Contact support.' });

                req.session.agent = {
                    id:             agentAccount._id,
                    name:           agentAccount.name,
                    email:          agentAccount.email,
                    role:           agentAccount.role || 'agent',
                    profilePicture: agentAccount.profilePicture || null,
                };
                return res.json({
                    success: true,
                    message: 'Welcome back!',
                    user: {
                        id:             agentAccount._id,
                        name:           agentAccount.name,
                        email:          agentAccount.email,
                        profilePicture: agentAccount.profilePicture || null,
                        isAgent:        true,
                    },
                });
            }

            let user = await User.findOne({ email: cleanEmail });

            if (user) {
                // Existing account — verify password
                const bcrypt = require('bcryptjs');
                const ok = await bcrypt.compare(password, user.password);
                if (!ok) return res.status(401).json({ success: false, message: 'Incorrect password.' });
                if (user.status !== 'active')
                    return res.status(401).json({ success: false, message: 'Account inactive. Contact support.' });
            } else {
                // New account — create with the provided password
                if (password.length < 6)
                    return res.status(400).json({ success: false, message: 'Password must be at least 6 characters.' });
                const derivedName = nameHint?.trim() || _nameFromEmail(cleanEmail);
                user = new User({
                    name:            derivedName,
                    email:           cleanEmail,
                    password,                        // pre-save hook hashes it
                    status:          'active',
                    registrationDate: new Date(),
                    loginCount:      0,
                    ipAddress:       req.ip || req.socket?.remoteAddress
                });
                await user.save();
            }

            req.session.userId  = user._id;
            user.lastLogin      = new Date();
            user.loginCount     = (user.loginCount || 0) + 1;
            await user.save();

            return res.json({
                success: true,
                message: 'Welcome!',
                user: { id: user._id, name: user.name, email: user.email, profilePicture: user.profilePicture }
            });
        } catch (err) {
            console.error('Email login error:', err);
            if (err.code === 11000)
                return res.status(400).json({ success: false, message: 'Account already exists. Try signing in.' });
            res.status(500).json({ success: false, message: 'Server error. Please try again.' });
        }
    });

    // ── Google authorization-code exchange ───────────────────────────────
    // Called by the initCodeClient popup flow — the server exchanges the code
    // for tokens using the google-auth-library.
    app.post('/api/signup/google-code', authLimiter, async (req, res) => {
        try {
            const { code } = req.body;
            if (!code) return res.status(400).json({ success: false, message: 'No authorization code provided.' });

            // Exchange code for tokens
            const { tokens } = await client.getToken({
                code,
                redirect_uri: 'postmessage',   // required for popup / no-redirect flow
            });
            if (!tokens.id_token)
                return res.status(401).json({ success: false, message: 'Google did not return an ID token.' });

            // Verify and decode the ID token
            let googleData;
            try { googleData = await verifyGoogleToken(tokens.id_token); }
            catch (e) { return res.status(401).json({ success: false, message: 'Google authentication failed.' }); }

            const { email, name, googleId, picture } = googleData;
            let user = await User.findOne({ email });

            if (user) {
                if (!user.googleId) { user.googleId = googleId; await user.save(); }
            } else {
                const randomPassword = crypto.randomBytes(16).toString('hex') + 'Aa1!';
                user = new User({
                    name, email, password: randomPassword, googleId,
                    profilePicture:  picture || null,
                    status:          'active',
                    registrationDate: new Date(),
                    loginCount:      0,
                    ipAddress:       req.ip || req.socket?.remoteAddress
                });
                await user.save();
            }

            req.session.userId  = user._id;
            user.lastLogin      = new Date();
            user.loginCount     = (user.loginCount || 0) + 1;
            await user.save();

            return res.json({
                success: true,
                message: 'Welcome!',
                user: { id: user._id, name: user.name, email: user.email, profilePicture: user.profilePicture }
            });
        } catch (err) {
            console.error('Google code exchange error:', err.message);
            if (err.code === 11000) {
                try {
                    const existing = await User.findOne({ email: err.keyValue?.email });
                    if (existing) {
                        req.session.userId  = existing._id;
                        existing.lastLogin  = new Date();
                        existing.loginCount = (existing.loginCount || 0) + 1;
                        await existing.save();
                        return res.json({
                            success: true, message: 'Welcome back!',
                            user: { id: existing._id, name: existing.name, email: existing.email, profilePicture: existing.profilePicture }
                        });
                    }
                } catch (_) {}
            }
            res.status(500).json({ success: false, message: 'Server error. Please try again.' });
        }
    });

    // ── Google sign-in via access token + userinfo (mobile popup flow) ──────
    app.post('/api/signup/google-userinfo', authLimiter, async (req, res) => {
        await _ensureNumberIndexSparse();
        try {
            const { accessToken, userInfo } = req.body;
            if (!accessToken || !userInfo?.sub)
                return res.status(400).json({ success: false, message: 'Missing token or user info.' });

            const email = (userInfo.email || '').trim().toLowerCase();
            if (!email) return res.status(400).json({ success: false, message: 'No email from Google.' });

            // ── Agent-first check ──────────────────────────────────────
            const agentResponse = await _tryAgentLogin(email, req, res);
            if (agentResponse) return agentResponse;

            const user = await _upsertGoogleUser({
                email,
                name:     (userInfo.name    || '').trim(),
                googleId: userInfo.sub,
                picture:  userInfo.picture  || null,
                req,
            });
            req.session.userId = user._id;

            return res.json({
                success: true,
                message: 'Welcome!',
                user: { id: user._id, name: user.name, email: user.email, profilePicture: user.profilePicture },
            });
        } catch (err) {
            console.error('Google userinfo login error:', err.message);
            res.status(500).json({ success: false, message: 'Server error. Please try again.' });
        }
    });

    // ── Login ────────────────────────────────────────────────────────────
    app.post('/api/login', authLimiter, async (req, res) => {        try {
            const { email, password, googleToken, accessToken, googleUserInfo } = req.body;
            let targetEmail = '';

            // ── OAuth2 access token path (mobile popup flow) ──────────────
            if (accessToken && googleUserInfo) {
                try {
                    // Verify the access token is valid by calling Google's tokeninfo endpoint
                    const axios = require('axios');
                    const tokenInfoRes = await axios.get(
                        `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${accessToken}`
                    );
                    const tokenInfo = tokenInfoRes.data;
                    if (!tokenInfo.sub || tokenInfo.aud !== process.env.GOOGLE_CLIENT_ID) {
                        return res.status(401).json({ success: false, message: 'Invalid Google token' });
                    }
                    targetEmail = (googleUserInfo.email || '').trim().toLowerCase();
                    if (!targetEmail) return res.status(400).json({ success: false, message: 'No email from Google' });

                    let user = await User.findOne({ email: targetEmail });
                    if (!user) {
                        const randomPassword = crypto.randomBytes(16).toString('hex') + 'Aa1!';
                        user = new User({
                            name:            (googleUserInfo.name || '').trim(),
                            email:           targetEmail,
                            password:        randomPassword,
                            googleId:        googleUserInfo.sub,
                            profilePicture:  googleUserInfo.picture || null,
                            status:          'active',
                            registrationDate: new Date(),
                            loginCount:      0,
                            ipAddress:       req.ip || req.socket?.remoteAddress
                        });
                        await user.save();
                    } else if (!user.googleId) {
                        user.googleId = googleUserInfo.sub;
                        await user.save();
                    }

                    req.session.userId = user._id;
                    user.lastLogin  = new Date();
                    user.loginCount = (user.loginCount || 0) + 1;
                    await user.save();

                    return res.json({
                        success: true,
                        message: 'Welcome back!',
                        user: { id: user._id, name: user.name, email: user.email, profilePicture: user.profilePicture }
                    });
                } catch (e) {
                    console.error('Access token login error:', e.message);
                    return res.status(401).json({ success: false, message: 'Google authentication failed' });
                }
            }

            if (googleToken) {
                try {
                    const g = await verifyGoogleToken(googleToken);
                    targetEmail = g.email;

                    // Auto-create account if this Google user has never signed up
                    let user = await User.findOne({ email: targetEmail });
                    if (!user) {
                        const randomPassword = crypto.randomBytes(16).toString('hex') + 'Aa1!';
                        user = new User({
                            name:     g.name,
                            email:    targetEmail,
                            password: randomPassword,
                            googleId: g.googleId,
                            profilePicture: g.picture || null,
                            status:   'active',
                            registrationDate: new Date(),
                            loginCount: 0,
                            ipAddress: req.ip || req.socket?.remoteAddress
                        });
                        await user.save();
                    } else if (!user.googleId) {
                        user.googleId = g.googleId;
                        await user.save();
                    }
                } catch (e) {
                    return res.status(401).json({ success: false, message: 'Google authentication failed' });
                }
            } else {
                if (!email || !password) return res.status(400).json({ success: false, message: 'Email and password are required' });
                targetEmail = email.trim().toLowerCase();
            }

            // Check admin first
            const admin = await ADMIN.findOne({ email: targetEmail });
            if (admin) {
                if (!googleToken) {
                    const ok = await admin.comparePassword(password);
                    if (!ok) return res.status(401).json({ success: false, message: 'Invalid email or password' });
                }
                req.session.admin = { id: admin._id, email: admin.email, role: admin.role };
                return res.json({ success: true, message: 'Login successful', admin: { id: admin._id, email: admin.email, role: admin.role } });
            }

            // Standard users must use Google
            if (!googleToken) return res.status(401).json({ success: false, message: 'Please sign in with Google' });

            const user = await User.findOne({ email: targetEmail });
            if (!user) return res.status(401).json({ success: false, message: 'Account not found' });
            if (user.status !== 'active') return res.status(401).json({ success: false, message: 'Account inactive. Contact support.' });

            req.session.userId = user._id;
            user.lastLogin  = new Date();
            user.loginCount = (user.loginCount || 0) + 1;
            await user.save();

            return res.json({
                success: true,
                message: 'Login successful',
                user: { id: user._id, name: user.name, email: user.email, profilePicture: user.profilePicture }
            });

        } catch (error) {
            console.error('Login error:', error);
            res.status(500).json({ success: false, message: 'Server error. Please try again later.' });
        }
    });

    // ── User profile (GET) ───────────────────────────────────────────────
    app.get('/api/user/profile', isAuth, async (req, res) => {
        try {
            const user = await User.findById(req.session.userId).select('-password').lean();
            if (!user) return res.status(404).json({ success: false, message: 'User not found' });
            res.json({ success: true, ...user });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Server error' });
        }
    });

    // ── User profile (PATCH — update name) ──────────────────────────────
    app.patch('/api/user/profile', isAuth, async (req, res) => {
        try {
            const { name } = req.body;
            if (!name || name.trim().length < 2) return res.status(400).json({ success: false, message: 'Name must be at least 2 characters' });
            if (name.trim().length > 60)          return res.status(400).json({ success: false, message: 'Name too long' });
            const user = await User.findByIdAndUpdate(req.session.userId, { name: name.trim() }, { new: true }).select('-password').lean();
            res.json({ success: true, message: 'Name updated', user });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Server error' });
        }
    });

    // ── User profile picture (POST) ──────────────────────────────────────
    app.post('/api/user/profile/picture', isAuth, pfpUpload.single('profilePicture'), async (req, res) => {
        try {
            if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

            const userId   = req.session.userId.toString();
            const filename = `${userId}_${Date.now()}.webp`;
            const finalPath = path.join(USER_PFP_DIR, filename);
            const publicPath = `/user-profiles/${filename}`;

            // Convert to compressed webp
            await sharp(req.file.path).webp({ quality: 70, effort: 5 }).toFile(finalPath);

            // Delete temp upload
            try { await fs.unlink(req.file.path); } catch (_) {}

            // Delete old picture from disk
            const user = await User.findById(userId);
            if (!user) return res.status(404).json({ success: false, message: 'User not found' });

            if (user.profilePicture && user.profilePicture.startsWith('/user-profiles/')) {
                try { await fs.unlink(path.join(ROOT, user.profilePicture)); } catch (_) {}
            }

            user.profilePicture = publicPath;
            await user.save();

            res.json({ success: true, message: 'Profile picture updated', profilePicture: publicPath });
        } catch (err) {
            console.error('Profile picture upload error:', err);
            res.status(500).json({ success: false, message: 'Upload failed' });
        }
    });

    // ── User profile picture (DELETE) ────────────────────────────────────
    app.delete('/api/user/profile/picture', isAuth, async (req, res) => {
        try {
            const user = await User.findById(req.session.userId);
            if (!user) return res.status(404).json({ success: false, message: 'User not found' });
            if (user.profilePicture && user.profilePicture.startsWith('/user-profiles/')) {
                try { await fs.unlink(path.join(ROOT, user.profilePicture)); } catch (_) {}
            }
            user.profilePicture = null;
            await user.save();
            res.json({ success: true, message: 'Profile picture removed' });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Server error' });
        }
    });

    // ── Session check ────────────────────────────────────────────────────
    app.get('/api/user/session', (req, res) => {
        if (req.session.userId) return res.json({ success: true, loggedIn: true });
        res.json({ success: true, loggedIn: false });
    });

    // ── Logout ───────────────────────────────────────────────────────────
    app.post('/api/logout', (req, res) => {
        req.session.destroy(() => { res.clearCookie('connect.sid'); res.json({ success: true }); });
    });

    // ── Admin logout ─────────────────────────────────────────────────────
    app.post('/api/admin/logout', (req, res) => {
        req.session.destroy(() => { res.clearCookie('connect.sid'); res.json({ success: true }); });
    });

    // ── Admin session check ──────────────────────────────────────────────
    app.get('/api/admin/session', (req, res) => {
        if (req.session.admin) return res.json({ success: true, admin: req.session.admin });
        res.status(401).json({ success: false, message: 'Not authenticated' });
    });

    app.get('/api/admin/status', requireAdmin, (req, res) => {
        res.json({ success: true, isAdmin: true, admin: { email: req.session.admin.email, role: req.session.admin.role } });
    });

    // ── Admin: get all users ─────────────────────────────────────────────
    app.get('/api/users', requireAdmin, async (req, res) => {
        try {
            const users = await User.find().select('name email number status registrationDate lastLogin loginCount').lean();
            res.json({ success: true, users });
        } catch (error) {
            res.status(500).json({ success: false, message: 'Error fetching users' });
        }
    });

    // ── Admin: update user status ────────────────────────────────────────
    app.patch('/api/users/:id', requireAdmin, async (req, res) => {
        try {
            const { status } = req.body;
            if (!['active','inactive','suspended'].includes(status))
                return res.status(400).json({ success: false, message: 'Invalid status' });
            const user = await User.findByIdAndUpdate(req.params.id, { status }, { new: true });
            if (!user) return res.status(404).json({ success: false, message: 'User not found' });
            res.json({ success: true, message: 'Status updated' });
        } catch (error) {
            res.status(500).json({ success: false, message: 'Error updating user' });
        }
    });
};
