const PlatformSetting = require('../models/PlatformSetting');
const { toMoolreNumber } = require('./sms');

/** Settings anyone may read: display currency and how to reach support. */

const DEFAULTS = {
    defaultCurrency: 'GHS',
    exchangeRateUsdToGhs: 15.5,
    supportWhatsapp: '233559037872',
    supportEmail: 'support@quickxlearn.com',
};

function latest() {
    return PlatformSetting.findOne().sort({ createdAt: -1 });
}

function toPublic(settings) {
    return {
        defaultCurrency: settings?.defaultCurrency || DEFAULTS.defaultCurrency,
        exchangeRateUsdToGhs: Number(settings?.exchangeRateUsdToGhs) || DEFAULTS.exchangeRateUsdToGhs,
        support: {
            whatsapp: settings?.supportWhatsapp || DEFAULTS.supportWhatsapp,
            email: settings?.supportEmail || DEFAULTS.supportEmail,
        },
    };
}

async function getPublicSettings() {
    try {
        return toPublic(await latest().lean());
    } catch {
        return toPublic(null);
    }
}

/**
 * Apply only the fields that were sent. Returns { update } or { error }.
 * The WhatsApp number may be typed as 055..., +233 55... or 23355...; it is stored as 233XXXXXXXXX.
 */
function readUpdate(body = {}) {
    const update = {};
    if (body.defaultCurrency !== undefined) update.defaultCurrency = body.defaultCurrency === 'USD' ? 'USD' : 'GHS';
    if (body.exchangeRateUsdToGhs !== undefined) {
        const rate = Number(body.exchangeRateUsdToGhs);
        if (!(rate > 0 && rate < 1000)) return { error: 'The exchange rate must be between 0 and 1000.' };
        update.exchangeRateUsdToGhs = rate;
    }
    const whatsapp = body.supportWhatsapp ?? body.support?.whatsapp;
    if (whatsapp !== undefined) {
        const number = toMoolreNumber(whatsapp);
        if (!number) return { error: 'Enter the WhatsApp number as a Ghana number, like 055 903 7872.' };
        update.supportWhatsapp = number;
    }
    const email = body.supportEmail ?? body.support?.email;
    if (email !== undefined) {
        const clean = String(email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return { error: 'Enter a valid support email.' };
        update.supportEmail = clean;
    }
    return { update };
}

async function saveSettings(body) {
    const { update, error } = readUpdate(body);
    if (error) return { error };
    const current = await latest();
    const saved = current
        ? await PlatformSetting.findByIdAndUpdate(current._id, update, { new: true })
        : await PlatformSetting.create(update);
    return { settings: toPublic(saved) };
}

module.exports = { getPublicSettings, saveSettings, readUpdate, toPublic, DEFAULTS };
