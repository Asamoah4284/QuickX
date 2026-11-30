const crypto = require('crypto');
const sms = require('./sms');
const mailer = require('./mailer');

/**
 * Six-digit codes for proving you own a phone or email: sign-up, sign-in and password reset.
 *
 * - Stored as a hash on the user (`otp`), never in plain text, never logged.
 * - 10 minutes to use it, 5 wrong tries and it is dead.
 * - One send a minute, five an hour, per account.
 * - Sent by SMS when the account has a phone, and by email when email is set up. It counts as
 *   sent when at least one of them went; if none did, `issue` throws so the person is told.
 */

const TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_GAP_MS = 60 * 1000;
const MAX_SENDS_PER_HOUR = 5;

class OtpError extends Error {
    constructor(code, message, extra = {}) {
        super(message);
        this.name = 'OtpError';
        this.code = code;
        Object.assign(this, extra);
    }
}

function hashCode(userId, code) {
    const secret = process.env.JWT_SECRET || 'quickx-otp';
    return crypto.createHmac('sha256', secret).update(`${userId}:${String(code).trim()}`).digest('hex');
}

function makeCode() {
    return String(crypto.randomInt(100000, 1000000));
}

function sameHash(a, b) {
    const x = Buffer.from(String(a || ''), 'hex');
    const y = Buffer.from(String(b || ''), 'hex');
    return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Throws OtpError('TOO_SOON' | 'TOO_MANY_SENDS') when the account must wait. */
function checkSendLimits(user, now = Date.now()) {
    const otp = user.otp || {};
    if (otp.sentAt && now - new Date(otp.sentAt).getTime() < RESEND_GAP_MS) {
        const retryAfter = Math.ceil((RESEND_GAP_MS - (now - new Date(otp.sentAt).getTime())) / 1000);
        throw new OtpError('TOO_SOON', `Wait ${retryAfter} seconds before asking for another code.`, { retryAfter });
    }
    const windowStart = otp.windowStart ? new Date(otp.windowStart).getTime() : 0;
    if (now - windowStart < 60 * 60 * 1000 && (otp.sendsInWindow || 0) >= MAX_SENDS_PER_HOUR) {
        const retryAfter = Math.ceil((windowStart + 60 * 60 * 1000 - now) / 1000);
        throw new OtpError('TOO_MANY_SENDS', 'Too many codes asked for. Try again in an hour.', { retryAfter });
    }
}

function emailHtml(code, purpose) {
    const what = purpose === 'reset' ? 'reset your password' : 'confirm your account';
    return `<div style="font-family:Arial,sans-serif;font-size:15px;color:#0b1220">
<p>Use this code to ${what} on QuickX:</p>
<p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p>
<p>It expires in 10 minutes. If you did not ask for it, ignore this email.</p></div>`;
}

/**
 * Make a fresh code for `purpose`, save it, then send it.
 * Returns { channels: ['sms','email'], phoneHint, devCode? }.
 * Throws OtpError for limits, or OtpError('SEND_FAILED') with `smsError` when nothing went out.
 */
async function issue(user, purpose, { channels = ['sms', 'email'], now = Date.now() } = {}) {
    checkSendLimits(user, now);
    const code = makeCode();
    const prev = user.otp || {};
    const windowStart = prev.windowStart && now - new Date(prev.windowStart).getTime() < 60 * 60 * 1000
        ? prev.windowStart
        : new Date(now);
    user.otp = {
        hash: hashCode(user._id, code),
        purpose,
        expiresAt: new Date(now + TTL_MS),
        attempts: 0,
        sentAt: new Date(now),
        windowStart,
        sendsInWindow: (windowStart === prev.windowStart ? prev.sendsInWindow || 0 : 0) + 1,
    };
    // The old plain-text fields are retired.
    user.verificationCode = undefined;
    user.verificationCodeExpires = undefined;
    await user.save();

    const sent = [];
    let smsError = null;
    if (channels.includes('sms') && user.phone) {
        try {
            await sms.sendOTP(user.phone, code);
            sent.push('sms');
        } catch (error) {
            smsError = error;
        }
    }
    if (channels.includes('email') && user.email && mailer.isConfigured()) {
        try {
            await mailer.sendMail({
                to: user.email,
                subject: purpose === 'reset' ? 'Your QuickX password reset code' : 'Your QuickX code',
                html: emailHtml(code, purpose),
                text: `Your QuickX code is ${code}. It expires in 10 minutes.`,
            });
            sent.push('email');
        } catch (error) {
            console.error(`[otp] email to user ${user._id} failed: ${error.message}`);
        }
    }

    const result = { channels: sent, phoneHint: sms.phoneHint(user.phone) };
    if (sms.isMockMode()) {
        result.devCode = code;
        if (!sent.length) result.channels = ['console'];
    }
    if (!result.channels.length) {
        // Let the person ask again straight away: nothing reached them.
        user.otp.sentAt = undefined;
        await user.save();
        throw new OtpError('SEND_FAILED', 'We could not send your code. Try again in a minute.', { smsError });
    }
    return result;
}

/**
 * Check a code. On success the code is used up and true is returned.
 * Throws OtpError('NO_CODE' | 'EXPIRED' | 'TOO_MANY_TRIES' | 'WRONG_CODE').
 * `purposes` lists which kinds of code are accepted here.
 */
async function check(user, purposes, code, { now = Date.now() } = {}) {
    const allowed = Array.isArray(purposes) ? purposes : [purposes];
    const clean = String(code || '').replace(/\D/g, '');
    const otp = user.otp || {};

    if (!otp.hash || !allowed.includes(otp.purpose)) {
        // A code sent before this change, kept in plain text. Accept it once.
        if (user.verificationCode && user.verificationCodeExpires && clean === String(user.verificationCode)) {
            if (new Date(user.verificationCodeExpires).getTime() < now) throw new OtpError('EXPIRED', 'That code has expired. Ask for a new one.');
            user.verificationCode = undefined;
            user.verificationCodeExpires = undefined;
            return true;
        }
        throw new OtpError('NO_CODE', 'Ask for a code first.');
    }
    if (new Date(otp.expiresAt).getTime() < now) throw new OtpError('EXPIRED', 'That code has expired. Ask for a new one.');
    if ((otp.attempts || 0) >= MAX_ATTEMPTS) {
        throw new OtpError('TOO_MANY_TRIES', 'Too many wrong tries. Ask for a new code.');
    }
    if (!sameHash(otp.hash, hashCode(user._id, clean))) {
        user.otp.attempts = (otp.attempts || 0) + 1;
        user.markModified('otp');
        await user.save();
        const left = MAX_ATTEMPTS - user.otp.attempts;
        if (left <= 0) throw new OtpError('TOO_MANY_TRIES', 'Too many wrong tries. Ask for a new code.');
        throw new OtpError('WRONG_CODE', `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`, { attemptsLeft: left });
    }
    // Used up. Keep the send counters so the hourly limit still holds.
    user.otp = { sentAt: otp.sentAt, windowStart: otp.windowStart, sendsInWindow: otp.sendsInWindow };
    user.markModified('otp');
    return true;
}

/** Send an OtpError (or anything else) back to the client in one shape. */
function sendOtpError(res, error, fallback = 'Something went wrong. Try again.') {
    if (error instanceof OtpError) {
        const status = { TOO_SOON: 429, TOO_MANY_SENDS: 429, SEND_FAILED: 502 }[error.code] || 400;
        if (error.smsError) {
            console.error(`[otp] text not sent: ${error.smsError.code} ${error.smsError.message}`);
        }
        return res.status(status).json({
            code: error.code === 'SEND_FAILED' ? 'SMS_FAILED' : error.code,
            message: error.message,
            ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
            ...(error.attemptsLeft != null ? { attemptsLeft: error.attemptsLeft } : {}),
        });
    }
    console.error('[otp]', error);
    return res.status(500).json({ message: fallback });
}

module.exports = {
    issue,
    check,
    checkSendLimits,
    hashCode,
    OtpError,
    sendOtpError,
    TTL_MS,
    MAX_ATTEMPTS,
    RESEND_GAP_MS,
    MAX_SENDS_PER_HOUR,
};
