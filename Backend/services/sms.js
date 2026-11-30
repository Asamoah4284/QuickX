const axios = require('axios');

/**
 * Text messages through Moolre (https://docs.moolre.com/api/sms/send).
 *
 *   POST https://api.moolre.com/open/sms/send
 *   X-API-VASKEY: <SMS key from app.moolre.com, SMS Service > Manage API Keys>
 *   { type: 1, senderid, network?, messages: [{ recipient, message, ref }] }
 *
 * Moolre answers { status: 1, code: 'SMS01' } when it accepts the message. Anything else is
 * a failure and is thrown as an SmsError, so callers can tell the person the text did not go.
 * Never log the message body: it holds the code.
 */

const SMS_URL = process.env.MOOLRE_SMS_URL || 'https://api.moolre.com/open/sms/send';

const MOOLRE_REASONS = {
    ASMS02: 'No sender ID is set (MOOLRE_SENDER_ID).',
    ASMS03: 'Moolre refused the phone number.',
    ASMS04: 'Moolre refused the message text.',
    ASMS06: 'The SMS credit on Moolre is finished. Top up at app.moolre.com.',
    ASMS07: 'The sender ID is not approved yet. Check it at app.moolre.com.',
    ASMS10: 'The SMS gateway did not answer. Try again.',
    ASMQ11: 'The sender ID has characters Moolre does not allow.',
    AIN01: 'Moolre rejected the SMS key (MOOLRE_API_KEY).',
    AIN11: 'Moolre rejected the SMS key (MOOLRE_API_KEY).',
};

class SmsError extends Error {
    constructor(code, reason, details) {
        super(reason || 'Could not send the text message');
        this.name = 'SmsError';
        this.code = code || 'SMS_FAILED';
        this.details = details || null;
    }
}

/** 0XXXXXXXXX, 233XXXXXXXXX, +233 XX XXX XXXX or 9 digits → 233XXXXXXXXX. Else ''. */
function toMoolreNumber(input) {
    const digits = String(input || '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('233')) return digits;
    if (digits.length === 10 && digits.startsWith('0')) return `233${digits.slice(1)}`;
    if (digits.length === 9) return `233${digits}`;
    return '';
}

/** "…872", safe to log or show. */
function phoneHint(input) {
    const digits = String(input || '').replace(/\D/g, '');
    return digits.length >= 3 ? `…${digits.slice(-3)}` : '';
}

function isConfigured() {
    return Boolean(process.env.MOOLRE_API_KEY);
}

/** True only on a developer machine with no SMS key: codes go to the console instead. */
function isMockMode() {
    return !isConfigured() && process.env.NODE_ENV === 'development';
}

/**
 * Send one text. Resolves with Moolre's reply ({ status, code, message }) or throws SmsError.
 */
async function sendSms(phone, message, { ref } = {}) {
    const recipient = toMoolreNumber(phone);
    if (!recipient) throw new SmsError('BAD_NUMBER', 'That phone number does not look like a Ghana number.');

    if (!isConfigured()) {
        if (isMockMode()) {
            console.log(`[SMS mock] to ${phoneHint(recipient)}: ${message}`);
            return { status: 1, code: 'MOCK', message: 'Not sent: development mode with no MOOLRE_API_KEY' };
        }
        console.error('[SMS] MOOLRE_API_KEY is not set, so no text messages can be sent.');
        throw new SmsError('SMS_NOT_CONFIGURED', 'Text messages are not set up on the server (MOOLRE_API_KEY).');
    }

    const data = {
        type: 1,
        senderid: process.env.MOOLRE_SENDER_ID || 'QuickX',
        messages: [{ recipient, message, ref: ref || `qx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }],
    };
    if (process.env.MOOLRE_SMS_NETWORK) data.network = process.env.MOOLRE_SMS_NETWORK;

    let reply;
    try {
        const response = await axios.post(SMS_URL, data, {
            headers: { 'X-API-VASKEY': process.env.MOOLRE_API_KEY, 'Content-Type': 'application/json' },
            timeout: 15000,
        });
        reply = response.data;
    } catch (error) {
        // Moolre sends 400/401 with a JSON body for refused requests.
        reply = error.response?.data;
        if (!reply || typeof reply !== 'object') {
            console.error(`[SMS] to ${phoneHint(recipient)} failed: ${error.message}`);
            throw new SmsError('SMS_GATEWAY', 'Could not reach Moolre. Try again.', { message: error.message });
        }
    }

    if (Number(reply?.status) === 1) {
        console.log(`[SMS] sent to ${phoneHint(recipient)} (${reply.code || 'ok'})`);
        return reply;
    }
    const code = reply?.code || 'UNKNOWN';
    const reason = MOOLRE_REASONS[code] || reply?.message || 'Moolre did not accept the message.';
    console.error(`[SMS] to ${phoneHint(recipient)} refused: ${code} ${reply?.message || ''}`);
    throw new SmsError(code, reason, { status: reply?.status, code, message: reply?.message });
}

/** The sign-in / sign-up / reset code. */
function sendOTP(phone, code) {
    return sendSms(phone, `Your QuickX code is ${code}. It expires in 10 minutes. Do not share it.`, {
        ref: `qx_otp_${Date.now()}`,
    });
}

module.exports = { sendSms, sendOTP, SmsError, toMoolreNumber, phoneHint, isConfigured, isMockMode, MOOLRE_REASONS };
