const sgMail = require('@sendgrid/mail');

/** Email through SendGrid. Needs SENDGRID_API_KEY and SENDGRID_FROM_EMAIL. */

let keySet = false;

function isConfigured() {
    return Boolean(process.env.SENDGRID_API_KEY && process.env.SENDGRID_FROM_EMAIL);
}

async function sendMail({ to, subject, html, text }) {
    if (!isConfigured()) throw new Error('Email is not set up on the server (SENDGRID_API_KEY, SENDGRID_FROM_EMAIL).');
    if (!keySet) {
        sgMail.setApiKey(process.env.SENDGRID_API_KEY);
        keySet = true;
    }
    await sgMail.send({ to, from: process.env.SENDGRID_FROM_EMAIL, subject, html, text });
}

module.exports = { sendMail, isConfigured };
