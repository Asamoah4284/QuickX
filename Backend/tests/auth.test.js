const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const sms = require('../services/sms');
const otpService = require('../services/otpService');
const { sessionProblem } = require('../utils/userSession');
const { readUpdate } = require('../services/platformSettings');

/** A stand-in for a Mongoose user: enough for otpService. */
function fakeUser(extra = {}) {
    return {
        _id: 'u1',
        phone: '0559037872',
        email: '',
        saves: 0,
        async save() { this.saves += 1; },
        markModified() {},
        ...extra,
    };
}

function withEnv(vars, fn) {
    const old = {};
    for (const k of Object.keys(vars)) {
        old[k] = process.env[k];
        if (vars[k] === undefined) delete process.env[k];
        else process.env[k] = vars[k];
    }
    return Promise.resolve(fn()).finally(() => {
        for (const k of Object.keys(old)) {
            if (old[k] === undefined) delete process.env[k];
            else process.env[k] = old[k];
        }
    });
}

function stubPost(fn) {
    const original = axios.post;
    axios.post = fn;
    return () => { axios.post = original; };
}

function captureLogs() {
    const lines = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(' '));
    return { lines, restore: () => Object.assign(console, orig) };
}

test('phone numbers are sent to Moolre as 233XXXXXXXXX', () => {
    assert.equal(sms.toMoolreNumber('0559037872'), '233559037872');
    assert.equal(sms.toMoolreNumber('+233 55 903 7872'), '233559037872');
    assert.equal(sms.toMoolreNumber('233559037872'), '233559037872');
    assert.equal(sms.toMoolreNumber('559037872'), '233559037872');
    assert.equal(sms.toMoolreNumber('12345'), '');
});

test('the SMS request matches the Moolre docs', async () => {
    let seen;
    const restore = stubPost(async (url, data, opts) => {
        seen = { url, data, opts };
        return { data: { status: 1, code: 'SMS01', message: 'Success' } };
    });
    try {
        await withEnv({ MOOLRE_API_KEY: 'vas-key', MOOLRE_SENDER_ID: 'QuickX', MOOLRE_SMS_NETWORK: undefined }, async () => {
            const reply = await sms.sendOTP('0559037872', '123456');
            assert.equal(reply.code, 'SMS01');
        });
    } finally {
        restore();
    }
    assert.equal(seen.url, 'https://api.moolre.com/open/sms/send');
    assert.equal(seen.opts.headers['X-API-VASKEY'], 'vas-key');
    assert.equal(seen.data.type, 1);
    assert.equal(seen.data.senderid, 'QuickX');
    assert.equal(seen.data.messages[0].recipient, '233559037872');
    assert.match(seen.data.messages[0].message, /123456/);
    assert.ok(seen.data.messages[0].ref);
});

test('a refused text (no credit) is an error, and the code is never logged', async () => {
    const restore = stubPost(async () => {
        const err = new Error('Request failed with status code 400');
        err.response = { data: { status: 0, code: 'ASMS06', message: 'SMS Bundle Balance Insufficient' } };
        throw err;
    });
    const logs = captureLogs();
    try {
        await withEnv({ MOOLRE_API_KEY: 'vas-key' }, async () => {
            await assert.rejects(sms.sendOTP('0559037872', '654321'), (e) => e.code === 'ASMS06' && /credit/i.test(e.message));
        });
    } finally {
        restore();
        logs.restore();
    }
    assert.ok(logs.lines.length > 0);
    assert.ok(logs.lines.every((l) => !l.includes('654321')), 'code leaked into logs');
});

test('status 0 with HTTP 200 also counts as failed', async () => {
    const restore = stubPost(async () => ({ data: { status: 0, code: 'ASMS07', message: 'Unapproved Sender ID' } }));
    const logs = captureLogs();
    try {
        await withEnv({ MOOLRE_API_KEY: 'vas-key' }, async () => {
            await assert.rejects(sms.sendOTP('0559037872', '111111'), (e) => e.code === 'ASMS07');
        });
    } finally {
        restore();
        logs.restore();
    }
});

test('with no SMS key outside development, sending fails instead of pretending', async () => {
    const logs = captureLogs();
    try {
        await withEnv({ MOOLRE_API_KEY: undefined, NODE_ENV: 'production' }, async () => {
            await assert.rejects(sms.sendOTP('0559037872', '222222'), (e) => e.code === 'SMS_NOT_CONFIGURED');
        });
        // An unset NODE_ENV is not "development" either.
        await withEnv({ MOOLRE_API_KEY: undefined, NODE_ENV: undefined }, async () => {
            await assert.rejects(sms.sendOTP('0559037872', '222222'), (e) => e.code === 'SMS_NOT_CONFIGURED');
        });
    } finally {
        logs.restore();
    }
});

test('issue fails with SEND_FAILED when no text or email went out, and lets the person retry', async () => {
    const restore = stubPost(async () => ({ data: { status: 0, code: 'ASMS06' } }));
    const logs = captureLogs();
    const user = fakeUser();
    try {
        await withEnv({ MOOLRE_API_KEY: 'k', SENDGRID_API_KEY: undefined, NODE_ENV: 'production' }, async () => {
            await assert.rejects(otpService.issue(user, 'verify'), (e) => e.code === 'SEND_FAILED' && e.smsError.code === 'ASMS06');
        });
    } finally {
        restore();
        logs.restore();
    }
    assert.equal(user.otp.sentAt, undefined, 'a failed send must not start the one-minute wait');
});

test('codes are hashed, expire, and die after 5 wrong tries', async () => {
    const restore = stubPost(async () => ({ data: { status: 1, code: 'SMS01' } }));
    const logs = captureLogs();
    let sentCode;
    const origSend = sms.sendOTP;
    sms.sendOTP = async (phone, code) => { sentCode = code; return { status: 1 }; };
    const user = fakeUser();
    try {
        await withEnv({ MOOLRE_API_KEY: 'k', SENDGRID_API_KEY: undefined }, async () => {
            const sent = await otpService.issue(user, 'verify');
            assert.deepEqual(sent.channels, ['sms']);
            assert.equal(sent.devCode, undefined);
        });
        assert.match(sentCode, /^\d{6}$/);
        assert.notEqual(user.otp.hash, sentCode);
        assert.ok(!JSON.stringify(user.otp).includes(sentCode));

        // A reset code cannot be used to verify, and vice versa.
        await assert.rejects(otpService.check(user, ['reset'], sentCode), (e) => e.code === 'NO_CODE');

        const wrong = sentCode === '000000' ? '111111' : '000000';
        for (let i = 1; i <= 4; i += 1) {
            await assert.rejects(otpService.check(user, ['verify'], wrong), (e) => e.code === 'WRONG_CODE' && e.attemptsLeft === 5 - i);
        }
        await assert.rejects(otpService.check(user, ['verify'], wrong), (e) => e.code === 'TOO_MANY_TRIES');
        // Even the right code is refused now.
        await assert.rejects(otpService.check(user, ['verify'], sentCode), (e) => e.code === 'TOO_MANY_TRIES');
    } finally {
        sms.sendOTP = origSend;
        restore();
        logs.restore();
    }
});

test('the right code works once, and an old code expires', async () => {
    const origSend = sms.sendOTP;
    let sentCode;
    sms.sendOTP = async (phone, code) => { sentCode = code; return { status: 1 }; };
    const user = fakeUser();
    try {
        await withEnv({ MOOLRE_API_KEY: 'k', SENDGRID_API_KEY: undefined }, async () => {
            const t0 = Date.now();
            await otpService.issue(user, 'reset', { now: t0 });
            assert.equal(await otpService.check(user, ['reset'], sentCode, { now: t0 + 1000 }), true);
            await assert.rejects(otpService.check(user, ['reset'], sentCode, { now: t0 + 2000 }), (e) => e.code === 'NO_CODE');

            await otpService.issue(user, 'reset', { now: t0 + 61_000 });
            await assert.rejects(
                otpService.check(user, ['reset'], sentCode, { now: t0 + 61_000 + otpService.TTL_MS + 1 }),
                (e) => e.code === 'EXPIRED'
            );
        });
    } finally {
        sms.sendOTP = origSend;
    }
});

test('one code a minute and five an hour', async () => {
    const origSend = sms.sendOTP;
    sms.sendOTP = async () => ({ status: 1 });
    const user = fakeUser();
    try {
        await withEnv({ MOOLRE_API_KEY: 'k', SENDGRID_API_KEY: undefined }, async () => {
            const t0 = Date.now();
            await otpService.issue(user, 'verify', { now: t0 });
            await assert.rejects(otpService.issue(user, 'verify', { now: t0 + 30_000 }), (e) => e.code === 'TOO_SOON' && e.retryAfter === 30);
            for (let i = 1; i < 5; i += 1) await otpService.issue(user, 'verify', { now: t0 + i * 61_000 });
            await assert.rejects(otpService.issue(user, 'verify', { now: t0 + 6 * 61_000 }), (e) => e.code === 'TOO_MANY_SENDS');
            await otpService.issue(user, 'verify', { now: t0 + 61 * 60_000 });
        });
    } finally {
        sms.sendOTP = origSend;
    }
});

test('unverified accounts and tokens from before a password change are refused', () => {
    assert.equal(sessionProblem({ isVerified: false }, {}).body.code, 'NOT_VERIFIED');
    assert.equal(sessionProblem({ isVerified: true }, { iat: 1 }), null);
    const changed = new Date('2026-01-01T10:00:00Z');
    const before = Math.floor(changed.getTime() / 1000) - 60;
    const after = Math.floor(changed.getTime() / 1000);
    assert.equal(sessionProblem({ isVerified: true, passwordChangedAt: changed }, { iat: before }).body.code, 'SESSION_ENDED');
    assert.equal(sessionProblem({ isVerified: true, passwordChangedAt: changed }, { iat: after }), null);
});

test('support number from admin is stored as 233XXXXXXXXX and only sent fields change', () => {
    assert.deepEqual(readUpdate({ supportWhatsapp: '055 903 7872' }).update, { supportWhatsapp: '233559037872' });
    assert.deepEqual(readUpdate({ support: { whatsapp: '+233559037872' } }).update, { supportWhatsapp: '233559037872' });
    assert.ok(readUpdate({ supportWhatsapp: '12' }).error);
    assert.deepEqual(readUpdate({ defaultCurrency: 'USD', exchangeRateUsdToGhs: 12 }).update, { defaultCurrency: 'USD', exchangeRateUsdToGhs: 12 });
});
