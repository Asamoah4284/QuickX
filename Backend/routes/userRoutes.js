const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Course = require('../models/Course');
const TutorProfile = require('../models/TutorProfile');
const PlatformSetting = require('../models/PlatformSetting');
const auth = require('../middleware/auth');
const bcrypt = require('bcryptjs');
const { body, validationResult } = require('express-validator');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { serializeUser } = require('../utils/serializeUser');
const { phoneHint } = require('../services/sms');
const otpService = require('../services/otpService');
const mailer = require('../services/mailer');

const requireApprovedCreator = require('../middleware/requireApprovedCreator');

// Rate limiter for auth endpoints (failed attempts only)
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { code: 'TOO_MANY_REQUESTS', message: 'Too many tries. Wait a few minutes and try again.' },
    skipSuccessfulRequests: true,
});

const validateRegistration = [
    body('email')
        .isEmail()
        .normalizeEmail()
        .withMessage('Please provide a valid email'),
    body('password')
        .isLength({ min: 8 })
        .withMessage('Password must be at least 8 characters long')
        .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/)
        .withMessage('Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character'),
    body('fullName')
        .trim()
        .isLength({ min: 2, max: 100 })
        .withMessage('Full name must be between 2 and 100 characters')
        .matches(/^[a-zA-Z\s]+$/)
        .withMessage('Full name can only contain letters and spaces'),
    body('phone')
        .trim()
        .notEmpty()
        .withMessage('Phone number is required')
        .customSanitizer((v) => String(v || '').replace(/[\s()+-]/g, ''))
        .matches(/^\d{9,15}$/)
        .withMessage('Please provide a valid phone number'),
    body('referralCode')
        .optional({ checkFalsy: true })
        .trim()
        .isLength({ min: 4, max: 20 })
        .withMessage('Referral code must be 4–20 characters'),
];

const validateLogin = [
    body('email')
        .isEmail()
        .normalizeEmail()
        .withMessage('Please provide a valid email'),
    body('password')
        .notEmpty()
        .withMessage('Password is required'),
];

const creatorProfileValidation = [
    body('headline').optional().isLength({ max: 120 }).withMessage('Headline must be 120 characters or fewer'),
    body('bio').optional().isLength({ max: 2000 }).withMessage('Bio must be 2000 characters or fewer'),
    // JSON bodies send numbers; express-validator's isInt() only accepts strings
    body('experienceYears')
        .optional()
        .custom((value) => {
            if (value === undefined || value === null || value === '') return true;
            const n = Number(value);
            return Number.isFinite(n) && Number.isInteger(n) && n >= 0 && n <= 80;
        })
        .withMessage('Experience years must be a whole number between 0 and 80'),
    body('subscriptionPricing').optional().custom((value) => {
        if (value == null || value === '') return true;
        if (typeof value !== 'object') return false;
        const keys = ['basic', 'premium', 'premiumPlus', 'diamond', 'month1', 'month2', 'month3', 'year1'];
        for (const k of keys) {
            if (value[k] === undefined || value[k] === null || value[k] === '') continue;
            const n = Number(value[k]);
            if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return false;
        }
        return true;
    }).withMessage('Subscription pricing must include valid numeric amounts'),
];

function signUserToken(user) {
    return jwt.sign(
        {
            userId: user._id,
            role: user.role || 'student',
            creatorStatus: user.creatorStatus || 'not_applied'
        },
        process.env.JWT_SECRET,
        { expiresIn: '24h' }
    );
}

function normalizeGhPhone(input) {
    const digits = String(input || '').replace(/\D/g, '');
    if (digits.startsWith('233') && digits.length === 12) return `0${digits.slice(3)}`;
    if (digits.length === 9) return `0${digits}`;
    if (digits.startsWith('0') && digits.length === 10) return digits;
    return '';
}

function phoneLookupValues(local) {
    const rest = local.slice(1);
    return [local, `233${rest}`, `+233${rest}`];
}

/** Several old accounts can share a number; the verified, oldest one wins. */
function findUserByPhone(local) {
    return User.findOne({ phone: { $in: phoneLookupValues(local) } }).sort({ isVerified: -1, createdAt: 1 });
}


function normalizeStringArray(value) {
    if (!value) return [];
    if (Array.isArray(value)) {
        return value
            .map((item) => String(item || '').trim())
            .filter(Boolean);
    }
    return String(value)
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
}

function clampExperienceYears(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(80, Math.floor(n)));
}

function clampPrice(value, fallback = 0) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(1_000_000, Math.round(n)));
}

function sanitizeSubscriptionPricing(pricing = {}, existing = {}) {
    const merged = {
        ...(existing && typeof existing === 'object' ? existing : {}),
        ...(pricing && typeof pricing === 'object' ? pricing : {}),
    };

    const basic = clampPrice(
        merged.basic !== undefined && merged.basic !== null && merged.basic !== ''
            ? merged.basic
            : merged.month1,
        49
    );
    const premium = clampPrice(merged.premium, 99);
    const premiumPlus = clampPrice(
        merged.premiumPlus !== undefined && merged.premiumPlus !== null && merged.premiumPlus !== ''
            ? merged.premiumPlus
            : merged.month3 !== undefined && merged.month3 !== null && merged.month3 !== ''
              ? merged.month3
              : merged.month2,
        249
    );
    const diamond = clampPrice(
        merged.diamond !== undefined && merged.diamond !== null && merged.diamond !== ''
            ? merged.diamond
            : merged.year1,
        599
    );

    // Keep legacy keys aligned with current plan prices so UI never falls back to stale defaults
    return {
        basic,
        premium,
        premiumPlus,
        diamond,
        month1: clampPrice(merged.month1, basic),
        month2: clampPrice(merged.month2, premium),
        month3: clampPrice(merged.month3, premiumPlus),
        year1: clampPrice(merged.year1, diamond),
    };
}

function sanitizeCreatorDraft(body = {}) {
    const socialLinks = body.socialLinks || {};
    const pricing = body.subscriptionPricing || {};

    return {
        headline: String(body.headline || '').trim(),
        bio: String(body.bio || '').trim(),
        expertise: normalizeStringArray(body.expertise),
        experienceYears: clampExperienceYears(body.experienceYears),
        languages: normalizeStringArray(body.languages || body.languagesSpoken),
        socialLinks: {
            website: String(socialLinks.website || body.website || '').trim(),
            youtube: String(socialLinks.youtube || '').trim()
        },
        certificates: Array.isArray(body.certificates)
            ? body.certificates
                .map((item) => ({
                    title: String(item?.title || '').trim(),
                    issuer: String(item?.issuer || '').trim(),
                    year: String(item?.year || '').trim(),
                    fileUrl: String(item?.fileUrl || '').trim()
                }))
                .filter((item) => item.title)
            : [],
        teachingCategories: normalizeStringArray(body.teachingCategories),
        preferredCourseLanguage: String(body.preferredCourseLanguage || 'English').trim(),
        teachesFreeCourses: Boolean(body.teachesFreeCourses),
        teachesPaidCourses: body.teachesPaidCourses === undefined ? true : Boolean(body.teachesPaidCourses),
        offersMentorship: Boolean(body.offersMentorship),
        idDocumentUrl: String(body.idDocumentUrl || '').trim(),
        avatar: String(body.avatar || '').trim(),
        profilePicture: String(body.profilePicture || body.avatar || '').trim(),
        payoutDetails: {
            accountName: String(body.payoutDetails?.accountName || '').trim(),
            provider: String(body.payoutDetails?.provider || '').trim(),
            accountNumber: String(body.payoutDetails?.accountNumber || '').trim(),
            currency: String(body.payoutDetails?.currency || 'GHS').trim()
        },
        subscriptionPricing: sanitizeSubscriptionPricing(pricing)
    };
}

/**
 * Sign-up, sign-in and codes.
 *
 * Nobody gets a session until they have entered a code we sent them: /register, /login and
 * /otp/request never return a token for an unverified account. Codes live in otpService.
 */

const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/;
const PASSWORD_MESSAGE = 'Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character';

// Code requests per IP, on top of the per-account limits in otpService.
const codeSendLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { code: 'TOO_MANY_REQUESTS', message: 'Too many codes asked for from this network. Try again later.' },
});

/** An unverified account with nothing bought, which a new sign-up for the same email may take over. */
async function isAbandoned(user) {
    if (!user || user.isVerified) return false;
    if ((user.purchasedCourses || []).length || (user.purchasedBooks || []).length) return false;
    if (Number(user.walletBalance || 0) > 0) return false;
    const Entitlement = require('../models/Entitlement');
    const Payment = require('../models/Payment');
    const [ent, paid] = await Promise.all([
        Entitlement.exists({ userId: user._id }),
        Payment.exists({ userId: user._id, status: 'completed' }),
    ]);
    return !ent && !paid;
}

function codeSentReply(sent, extra = {}) {
    const where = sent.channels.includes('sms') ? `your phone (${sent.phoneHint})` : 'your email';
    return {
        codeSent: true,
        channels: sent.channels,
        phoneHint: sent.phoneHint,
        message: `We sent a 6-digit code to ${where}.`,
        ...(sent.devCode ? { devCode: sent.devCode } : {}),
        ...extra,
    };
}

/**
 * Send a code, but turn "you asked less than a minute ago" into a normal reply: the earlier
 * code still works. Other failures come back as { codeSent:false, code, message }.
 */
async function trySendCode(user, purpose) {
    try {
        return codeSentReply(await otpService.issue(user, purpose));
    } catch (error) {
        if (error instanceof otpService.OtpError && error.code === 'TOO_SOON') {
            return {
                codeSent: true,
                channels: [],
                phoneHint: phoneHint(user.phone),
                retryAfter: error.retryAfter,
                message: 'We already sent you a code. Use that one, or ask again in a minute.',
            };
        }
        if (error instanceof otpService.OtpError) {
            if (error.smsError) console.error(`[otp] text not sent: ${error.smsError.code} ${error.smsError.message}`);
            return {
                codeSent: false,
                code: error.code === 'SEND_FAILED' ? 'SMS_FAILED' : error.code,
                retryAfter: error.retryAfter,
                phoneHint: phoneHint(user.phone),
                message: error.message,
            };
        }
        throw error;
    }
}

function signedIn(res, user, extra = {}) {
    return res.json({ token: signUserToken(user), user: serializeUser(user), ...extra });
}

// Register with email + password. The account stays locked until the code is entered.
router.post('/register', authLimiter, codeSendLimiter, validateRegistration, async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const { email, password, fullName, country = '', avatar = '', referralCode = '' } = req.body;
        const cleanEmail = email.toLowerCase();
        const phone = normalizeGhPhone(req.body.phone) || String(req.body.phone || '').replace(/\D/g, '');

        let user = await User.findOne({ email: cleanEmail });
        if (user && !(await isAbandoned(user))) {
            return res.status(400).json({
                code: 'ACCOUNT_EXISTS',
                message: user.isVerified
                    ? 'An account with this email already exists. Sign in instead.'
                    : 'An account with this email already exists. Sign in and we will send you a code.',
            });
        }

        const local = normalizeGhPhone(phone);
        if (local) {
            const phoneOwner = await User.findOne({ phone: { $in: phoneLookupValues(local) }, isVerified: true });
            if (phoneOwner && (!user || String(phoneOwner._id) !== String(user._id))) {
                return res.status(400).json({ code: 'PHONE_TAKEN', message: 'This phone number already has an account. Sign in instead.' });
            }
        }

        let referredBy = null;
        const code = String(referralCode || '').trim().toUpperCase();
        if (code) {
            const referrer = await User.findOne({ referralCode: code }).select('_id');
            if (!referrer) {
                return res.status(400).json({ message: 'Invalid referral code' });
            }
            referredBy = referrer._id;
        }

        if (!user) user = new User({ email: cleanEmail, isVerified: false });
        user.password = password;
        user.fullName = fullName.trim();
        user.phone = phone;
        user.country = String(country || '').trim();
        user.avatar = String(avatar || '').trim();
        user.profilePicture = String(avatar || '').trim();
        user.referredBy = referredBy;
        user.pendingProfile = undefined;
        await user.save();

        const sent = await trySendCode(user, 'verify');
        res.status(201).json({
            needsVerification: true,
            email: user.email,
            ...sent,
            message: sent.codeSent
                ? `Account created. ${sent.message}`
                : `Account created, but ${sent.message.charAt(0).toLowerCase()}${sent.message.slice(1)}`,
        });
    } catch (error) {
        console.error('Registration error:', error.message);
        res.status(500).json({ message: 'Could not create the account. Try again.' });
    }
});

// Enter the code sent after /register (or after signing in to an unverified account).
router.post('/verify-account', authLimiter, [
    body('email').isEmail().normalizeEmail().withMessage('Valid email is required'),
    body('code').trim().isLength({ min: 6, max: 6 }).withMessage('6-digit code is required')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const user = await User.findOne({ email: req.body.email.toLowerCase() });
        if (!user) return res.status(400).json({ code: 'NO_CODE', message: 'Ask for a code first.' });

        await otpService.check(user, ['verify', 'login'], req.body.code);
        user.isVerified = true;
        await user.save();
        signedIn(res, user, { message: 'Account confirmed' });
    } catch (error) {
        otpService.sendOtpError(res, error);
    }
});

// Send the code again, by email address or phone number.
router.post('/resend-otp', codeSendLimiter, [
    body('email').optional({ checkFalsy: true }).isEmail().normalizeEmail(),
    body('phone').optional({ checkFalsy: true }).trim(),
], async (req, res) => {
    try {
        const generic = { codeSent: true, message: 'If that account still needs a code, we sent a new one.' };
        let user = null;
        if (req.body.email) user = await User.findOne({ email: req.body.email.toLowerCase() });
        else if (normalizeGhPhone(req.body.phone)) user = await findUserByPhone(normalizeGhPhone(req.body.phone));
        if (!user || user.isVerified) return res.json(generic);

        const sent = await trySendCode(user, 'verify');
        if (!sent.codeSent) return res.status(sent.code === 'SMS_FAILED' ? 502 : 429).json(sent);
        res.json(sent);
    } catch (error) {
        otpService.sendOtpError(res, error);
    }
});

// Sign in with email + password. Unverified accounts get a code instead of a session.
router.post('/login', authLimiter, validateLogin, async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const { email, password } = req.body;
        const user = await User.findOne({ email: email.toLowerCase() });
        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(400).json({ message: 'Incorrect email or password' });
        }

        if (!user.isVerified) {
            const sent = await trySendCode(user, 'verify');
            return res.status(403).json({
                code: 'NOT_VERIFIED',
                email: user.email,
                ...sent,
                sendError: sent.codeSent ? undefined : sent.code,
                message: sent.codeSent
                    ? `Confirm your account first. ${sent.message}`
                    : `Confirm your account first, but ${sent.message.charAt(0).toLowerCase()}${sent.message.slice(1)}`,
            });
        }

        signedIn(res, user);
    } catch (error) {
        console.error('Login error:', error.message);
        res.status(500).json({ message: 'Could not sign in. Try again.' });
    }
});

// Phone sign-in / sign-up: step 1, send the code.
router.post('/otp/request', authLimiter, codeSendLimiter, [
    body('phone').trim().notEmpty().withMessage('Phone number is required'),
    body('purpose').isIn(['login', 'signup']).withMessage('Purpose must be login or signup'),
    body('fullName').optional({ checkFalsy: true }).trim(),
    body('email').optional({ checkFalsy: true }).trim(),
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const phone = normalizeGhPhone(req.body.phone);
        if (!phone) {
            return res.status(400).json({ message: 'Enter a valid Ghana number (10 digits starting with 0).' });
        }

        const purpose = req.body.purpose;
        let user = await findUserByPhone(phone);

        if (purpose === 'login') {
            if (!user) {
                return res.status(400).json({ code: 'NO_ACCOUNT', message: 'No account with this number. Create one instead.' });
            }
        } else {
            const fullName = String(req.body.fullName || '').trim();
            const email = String(req.body.email || '').trim().toLowerCase();
            if (!/^[a-zA-Z\s]{2,100}$/.test(fullName)) {
                return res.status(400).json({ message: 'Enter your full name using letters only.' });
            }
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                return res.status(400).json({ message: 'Enter a valid email address.' });
            }
            if (user && user.isVerified) {
                return res.status(400).json({ code: 'PHONE_TAKEN', message: 'This number already has an account. Sign in instead.' });
            }

            const emailOwner = await User.findOne({ email });
            const ownedByOther = emailOwner && (!user || String(emailOwner._id) !== String(user._id));
            if (ownedByOther && !(await isAbandoned(emailOwner))) {
                return res.status(400).json({ code: 'EMAIL_TAKEN', message: 'This email is already in use. Sign in with it instead.' });
            }

            if (!user) {
                if (ownedByOther) {
                    // An abandoned sign-up holds this email. The new person proves their phone first.
                    user = new User({
                        email: `pending-${crypto.randomBytes(6).toString('hex')}@signup.quickx.invalid`,
                        password: `Qx${crypto.randomBytes(8).toString('hex')}A1!`,
                        fullName,
                        phone,
                        country: 'Ghana',
                        isVerified: false,
                        pendingProfile: { fullName, email },
                    });
                } else {
                    user = new User({
                        email,
                        password: `Qx${crypto.randomBytes(8).toString('hex')}A1!`,
                        fullName,
                        phone,
                        country: 'Ghana',
                        isVerified: false,
                    });
                }
            } else {
                // Never change an existing account's name or email before its phone is proved.
                user.pendingProfile = { fullName, email };
            }
            await user.save();
        }

        const sent = await trySendCode(user, purpose === 'login' ? 'login' : 'verify');
        if (!sent.codeSent) return res.status(sent.code === 'SMS_FAILED' ? 502 : 429).json(sent);
        res.json(sent);
    } catch (error) {
        console.error('OTP request error:', error.message);
        res.status(500).json({ message: 'Could not send the code. Try again.' });
    }
});

// Phone sign-in / sign-up: step 2, check the code and sign in.
router.post('/otp/verify', authLimiter, [
    body('phone').trim().notEmpty().withMessage('Phone number is required'),
    body('code').trim().isLength({ min: 6, max: 6 }).withMessage('Enter the 6-digit code'),
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const phone = normalizeGhPhone(req.body.phone);
        if (!phone) {
            return res.status(400).json({ message: 'Enter a valid Ghana number (10 digits starting with 0).' });
        }

        const user = await findUserByPhone(phone);
        if (!user) {
            return res.status(400).json({ code: 'NO_ACCOUNT', message: 'No account found for this number.' });
        }

        // Check the email is still free before using up the code.
        const pending = user.pendingProfile && user.pendingProfile.email ? user.pendingProfile : null;
        let staleHolder = null;
        if (pending && pending.email !== user.email) {
            const holder = await User.findOne({ email: pending.email });
            if (holder && String(holder._id) !== String(user._id)) {
                if (!(await isAbandoned(holder))) {
                    return res.status(400).json({ code: 'EMAIL_TAKEN', message: 'That email was just used by another account. Start again with a different email.' });
                }
                staleHolder = holder;
            }
        }

        await otpService.check(user, ['login', 'verify'], req.body.code);

        if (pending) {
            if (staleHolder) await User.deleteOne({ _id: staleHolder._id, isVerified: false });
            user.fullName = pending.fullName || user.fullName;
            user.email = pending.email;
        }
        user.pendingProfile = undefined;
        user.isVerified = true;
        await user.save();
        signedIn(res, user);
    } catch (error) {
        otpService.sendOtpError(res, error);
    }
});

// Validate token and check auth status
router.get('/validate-token', auth, async (req, res) => {
    try {
        res.json({
            isAuthenticated: true,
            user: serializeUser(req.user)
        });
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

// Get user profile
router.get('/profile', auth, async (req, res) => {
    try {
        const user = await User.findById(req.userId)
            .select('-password')
            .populate('purchasedCourses', 'title thumbnail price')
            .populate('purchasedBooks', 'title coverImage price');
        
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }
        
        res.json(user);
    } catch (error) {
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

router.get('/me', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user._id)
            .select('-password') // Exclude password
            .populate(
                'purchasedBooks',
                'title author description thumbnail fileUrl type price'
            )
            .lean(); // Convert to plain JavaScript object

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        // Drop null refs (deleted books) after populate
        if (Array.isArray(user.purchasedBooks)) {
            user.purchasedBooks = user.purchasedBooks.filter(Boolean);
        }

        // Ensure referral fields are properly formatted
        user.referralEarnings = user.referralEarnings || 0;
        user.referralCode = user.referralCode || '';
        user.avatar = user.avatar || user.profilePicture || '';
        user.profilePicture = user.profilePicture || user.avatar || '';

        res.json(user);
    } catch (error) {
        console.error('Error fetching user data:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

/** What stops this account being deleted right now, and the money left on it. */
router.get('/me/deletion-check', auth, async (req, res) => {
    try {
        const { deletionCheck } = require('../services/accountDeletionService');
        const check = await deletionCheck(req.user._id);
        res.json({ balance: check.balance || 0, blockers: check.blockers });
    } catch (error) {
        console.error('deletion check:', error);
        res.status(500).json({ message: 'Could not check your account. Please try again.' });
    }
});

/**
 * Delete my account. Body: { confirm: 'DELETE', acceptLoss?: true }.
 * acceptLoss gives up any money left in the wallet and referral earnings.
 */
router.delete('/me', auth, async (req, res) => {
    try {
        if (String(req.body?.confirm || '').trim().toUpperCase() !== 'DELETE') {
            return res.status(400).json({ code: 'CONFIRM', message: 'Type DELETE to confirm.' });
        }
        const { deleteAccount } = require('../services/accountDeletionService');
        const result = await deleteAccount(req.user._id, { acceptLoss: req.body?.acceptLoss === true });
        if (!result.deleted) {
            const first = result.blockers[0];
            return res.status(409).json({ code: first.code, message: first.message, blockers: result.blockers });
        }
        res.json({ message: 'Your account has been deleted.' });
    } catch (error) {
        console.error('delete account:', error);
        res.status(500).json({ message: 'Could not delete your account. Please try again or contact support.' });
    }
});

router.patch('/me/account', auth, async (req, res) => {
    try {
        const allowed = ['fullName', 'phone', 'country', 'avatar', 'profilePicture'];
        const updates = {};

        for (const key of allowed) {
            if (req.body[key] !== undefined) {
                const val = String(req.body[key] ?? '').trim();
                // fullName is required on User, never persist empty (would fail validators)
                if (key === 'fullName' && !val) {
                    continue;
                }
                updates[key] = val;
            }
        }

        // Sync fields and handle empty strings correctly
        if (updates.avatar !== undefined || updates.profilePicture !== undefined) {
             const finalAvatar = updates.avatar || updates.profilePicture || '';
             const finalProfilePicture = updates.profilePicture || updates.avatar || '';
             
             // Check if they were explicitly set to empty/invalid and reset them
             updates.avatar = (finalAvatar && finalAvatar !== 'undefined' && finalAvatar !== 'null') ? finalAvatar : '';
             updates.profilePicture = (finalProfilePicture && finalProfilePicture !== 'undefined' && finalProfilePicture !== 'null') ? finalProfilePicture : '';
        }

        if (Object.keys(updates).length === 0) {
            const user = await User.findById(req.user._id);
            if (!user) {
                return res.status(404).json({ message: 'User not found' });
            }
            return res.json({ user: serializeUser(user) });
        }

        const user = await User.findByIdAndUpdate(
            req.user._id,
            { $set: updates },
            { new: true, runValidators: true }
        );

        res.json({ user: serializeUser(user) });
    } catch (error) {
        console.error('update /me/account:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

router.get('/creator/profile', auth, requireApprovedCreator, async (req, res) => {
    try {
        const [user, tutorProfile, settings] = await Promise.all([
            User.findById(req.user._id).select('-password'),
            TutorProfile.findOne({ userId: req.user._id }),
            PlatformSetting.findOne().sort({ createdAt: -1 }).lean()
        ]);

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json({
            user: serializeUser(user),
            tutorProfile,
            settings: settings || {
                commissionRate: 15,
                courseAutoApproval: false,
                creatorAutoApproval: false
            }
        });
    } catch (error) {
        console.error('GET /creator/profile:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

router.put('/creator/profile', auth, requireApprovedCreator, creatorProfileValidation, async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const bodyKeys = Object.keys(req.body || {});
        const pricingOnly =
            bodyKeys.length > 0 &&
            bodyKeys.every((key) => key === 'subscriptionPricing');

        if (pricingOnly) {
            const pricing = req.body.subscriptionPricing || {};
            const existingProfile = await TutorProfile.findOne({ userId: req.user._id }).lean();
            const tutorProfile = await TutorProfile.findOneAndUpdate(
                { userId: req.user._id },
                {
                    $set: {
                        userId: req.user._id,
                        subscriptionPricing: sanitizeSubscriptionPricing(
                            pricing,
                            existingProfile?.subscriptionPricing
                        ),
                    },
                },
                { new: true, upsert: true, setDefaultsOnInsert: true }
            );
            const user = await User.findById(req.user._id);
            return res.json({
                user: serializeUser(user),
                tutorProfile,
            });
        }

        const payload = sanitizeCreatorDraft(req.body);
        const [user, tutorProfile] = await Promise.all([
            User.findById(req.user._id),
            TutorProfile.findOneAndUpdate(
                { userId: req.user._id },
                {
                    $set: {
                        userId: req.user._id,
                        ...payload,
                        applicationStatus: 'draft'
                    }
                },
                { new: true, upsert: true, setDefaultsOnInsert: true }
            )
        ]);

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        user.creatorHeadline = payload.headline;
        user.creatorBio = payload.bio;
        user.expertise = payload.expertise;
        user.languagesSpoken = payload.languages;
        user.socialLinks = payload.socialLinks;
        
        if (payload.avatar) {
            user.avatar = payload.avatar;
            user.profilePicture = payload.avatar;
        }
        
        await user.save();
        console.log(`[API] Tutor profile updated for user: ${req.user._id}`);

        res.json({
            user: serializeUser(user),
            tutorProfile
        });
    } catch (error) {
        console.error('PUT /creator/profile:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

// Get user's referral history
router.get('/referrals', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user._id)
            .select('referralHistory referralEarnings referralCode')
            .populate('referralHistory.referredUser', 'fullName email')
            .populate('referralHistory.courseId', 'title');

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json({
            referralCode: user.referralCode,
            referralEarnings: user.referralEarnings,
            referralHistory: user.referralHistory
        });
    } catch (error) {
        console.error('Error fetching referral history:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
});

/** Find an account from what the person typed: an email address or a Ghana phone number. */
async function findByIdentifier(raw) {
    const value = String(raw || '').trim();
    if (!value) return null;
    if (value.includes('@')) return User.findOne({ email: value.toLowerCase() });
    const local = normalizeGhPhone(value);
    return local ? findUserByPhone(local) : null;
}

// Forgot password, step 1: send a reset code by SMS (and email when it is set up).
router.post('/forgot-password', authLimiter, codeSendLimiter, async (req, res) => {
    try {
        const identifier = String(req.body.identifier || req.body.email || req.body.phone || '').trim();
        if (!identifier) {
            return res.status(400).json({ message: 'Enter your phone number or email.' });
        }
        const generic = {
            sent: true,
            codeSent: true,
            channels: [],
            message: 'If an account matches, we sent it a 6-digit code.',
        };
        const user = await findByIdentifier(identifier);
        if (!user) return res.json(generic);

        const sent = await trySendCode(user, 'reset');
        if (!sent.codeSent) return res.status(sent.code === 'SMS_FAILED' ? 502 : 429).json(sent);
        res.json({ ...generic, ...sent, sent: true });
    } catch (error) {
        console.error('Forgot password error:', error.message);
        res.status(500).json({ message: 'Could not send the code. Try again.' });
    }
});

// Forgot password, step 2: the code and a new password. Signs the person in.
// Still accepts { token, password } from reset links emailed before codes existed.
router.post('/reset-password', authLimiter, [
    body('password')
        .isLength({ min: 8 })
        .withMessage('Password must be at least 8 characters long')
        .matches(PASSWORD_RULE)
        .withMessage(PASSWORD_MESSAGE)
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({ errors: errors.array() });
        }

        const { token, identifier, code, password } = req.body;
        let user;
        if (token) {
            user = await User.findOne({ resetPasswordToken: String(token), resetPasswordExpires: { $gt: Date.now() } });
            if (!user) return res.status(400).json({ code: 'EXPIRED', message: 'This reset link is invalid or has expired. Ask for a new code.' });
            user.resetPasswordToken = undefined;
            user.resetPasswordExpires = undefined;
        } else {
            user = await findByIdentifier(identifier);
            if (!user) return res.status(400).json({ code: 'NO_CODE', message: 'Ask for a code first.' });
            await otpService.check(user, ['reset'], code);
        }

        // The code (or link) reached their phone or inbox, so the account is theirs.
        user.isVerified = true;
        user.password = password;
        user.passwordChangedAt = new Date();
        await user.save();

        if (mailer.isConfigured() && user.email && !user.email.endsWith('.invalid')) {
            mailer
                .sendMail({
                    to: user.email,
                    subject: 'Your QuickX password was changed',
                    html: '<p>Your QuickX password was just changed.</p><p>If this was not you, reply to this email or contact support right away.</p>',
                })
                .catch((e) => console.error('[reset] confirmation email failed:', e.message));
        }

        signedIn(res, user, { message: 'Password changed' });
    } catch (error) {
        otpService.sendOtpError(res, error, 'Could not change the password. Try again.');
    }
});

module.exports = router; 