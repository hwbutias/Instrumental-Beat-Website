'use strict';
const fs = require('node:fs');
const path = require('node:path');
const nodemailer = require('nodemailer');
const config = require('../config');

let transport;
function getTransport() {
  if (transport) return transport;
  if (config.smtp.host) {
    transport = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    });
  } else {
    // No SMTP configured: render emails to data/outbox so they can be inspected.
    transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  }
  return transport;
}

async function send({ to, subject, text, html, replyTo }) {
  const info = await getTransport().sendMail({ from: config.mailFrom, to, subject, text, html, replyTo });
  if (!config.smtp.host) {
    const file = path.join(config.paths.outbox, `${Date.now()}-${subject.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}.eml`);
    fs.writeFileSync(file, info.message);
    if (!process.env.QUIET_MAIL) console.log(`[mail] SMTP not configured; wrote "${subject}" for ${to} to ${file}`);
  }
  return info;
}

module.exports = { send };
