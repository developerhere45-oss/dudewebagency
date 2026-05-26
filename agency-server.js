const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const nodemailer = require("nodemailer");
const twilio = require("twilio");
const fs = require("node:fs/promises");
const path = require("node:path");

dotenv.config({ quiet: true });

const app = express();
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, "data");
const LEADS_FILE = path.join(DATA_DIR, "agency-leads.json");
const PORT = Number(process.env.PORT || process.env.AGENCY_PORT || 4321);
const recentSubmissions = new Map();

app.use(cors({ origin: true }));
app.use(express.json({ limit: "150kb" }));
app.use(express.urlencoded({ extended: true, limit: "150kb" }));

app.get("/api/health", (_request, response) => {
  response.json({
    ok: true,
    service: "Dude Web Agency contact backend",
    mailConfigured: hasMailConfig(),
    whatsappConfigured: hasWhatsAppConfig(),
    telegramConfigured: hasTelegramConfig(),
    webhookConfigured: Boolean(process.env.BOT_WEBHOOK_URL)
  });
});

app.post("/api/contact", async (request, response) => {
  try {
    const ip = request.headers["x-forwarded-for"] || request.socket.remoteAddress || "unknown";
    enforceRateLimit(String(ip));

    const lead = normalizeLead(request.body);
    await saveLead(lead);

    const deliveries = ["local"];
    const deliveryErrors = [];

    if (hasMailConfig()) {
      try {
        await sendLeadEmail(lead);
        deliveries.push("email");
      } catch (error) {
        deliveryErrors.push(`email: ${error.message}`);
      }
    }

    if (hasWhatsAppConfig()) {
      try {
        await sendWhatsAppMessage(lead);
        deliveries.push("whatsapp");
      } catch (error) {
        deliveryErrors.push(`whatsapp: ${error.message}`);
      }
    }

    if (hasTelegramConfig()) {
      try {
        await sendTelegramMessage(lead);
        deliveries.push("telegram");
      } catch (error) {
        deliveryErrors.push(`telegram: ${error.message}`);
      }
    }

    if (process.env.BOT_WEBHOOK_URL) {
      try {
        await sendBotWebhook(lead);
        deliveries.push("bot-webhook");
      } catch (error) {
        deliveryErrors.push(`bot-webhook: ${error.message}`);
      }
    }

    if (deliveryErrors.length && deliveries.length === 1 && process.env.REQUIRE_CONTACT_DELIVERY === "true") {
      return response.status(502).json({
        ok: false,
        message: "Message saved, but notification delivery failed. Check backend settings.",
        errors: deliveryErrors
      });
    }

    response.json({
      ok: true,
      message: "Thank you. Your message has been received. We will contact you soon.",
      delivered: deliveries,
      notificationsConfigured: deliveries.length > 1,
      warning: deliveryErrors.length ? deliveryErrors.join("; ") : undefined
    });
  } catch (error) {
    const status = error.statusCode || 400;
    response.status(status).json({
      ok: false,
      message: error.message || "Please check the form and try again."
    });
  }
});

app.use(express.static(ROOT_DIR, { extensions: ["html"] }));

app.listen(PORT, () => {
  console.log(`Dude Web Agency backend running on http://127.0.0.1:${PORT}`);
});

function normalizeLead(body) {
  const lead = {
    name: cleanText(body.name, 80),
    contact: cleanText(body.contact || body.emailOrPhone, 120),
    project: cleanText(body.project, 80),
    message: cleanText(body.message, 1600),
    createdAt: new Date().toISOString()
  };

  if (!lead.name || lead.name.length < 2) throw badRequest("Please enter your name.");
  if (!lead.contact || lead.contact.length < 5) throw badRequest("Please enter a valid email or phone number.");
  if (!lead.project) throw badRequest("Please select a project type.");
  if (!lead.message || lead.message.length < 10) throw badRequest("Please share a few project details.");

  return lead;
}

function cleanText(value, maxLength) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function enforceRateLimit(key) {
  const now = Date.now();
  const last = recentSubmissions.get(key) || 0;
  if (now - last < 15_000) {
    const error = new Error("Please wait a few seconds before sending another message.");
    error.statusCode = 429;
    throw error;
  }
  recentSubmissions.set(key, now);
}

async function saveLead(lead) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  let leads = [];
  try {
    const raw = await fs.readFile(LEADS_FILE, "utf8");
    leads = JSON.parse(raw);
    if (!Array.isArray(leads)) leads = [];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  leads.unshift(lead);
  await fs.writeFile(LEADS_FILE, JSON.stringify(leads.slice(0, 500), null, 2));
}

function hasMailConfig() {
  return Boolean(
    process.env.SMTP_HOST &&
    process.env.SMTP_PORT &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS &&
    getMailTo()
  );
}

function getMailTo() {
  return process.env.CONTACT_MAIL_TO || process.env.MAIL_TO || "";
}

async function sendLeadEmail(lead) {
  const port = Number(process.env.SMTP_PORT);
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });

  await transporter.sendMail({
    from: process.env.CONTACT_MAIL_FROM || process.env.SMTP_USER,
    to: getMailTo(),
    replyTo: lead.contact.includes("@") ? lead.contact : undefined,
    subject: `New project enquiry: ${lead.project}`,
    text: createPlainMessage(lead),
    html: createHtmlMessage(lead)
  });
}

function hasTelegramConfig() {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
}

function hasWhatsAppConfig() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.WHATSAPP_FROM &&
    process.env.WHATSAPP_TO
  );
}

async function sendWhatsAppMessage(lead) {
  const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  await client.messages.create({
    from: normalizeWhatsAppNumber(process.env.WHATSAPP_FROM),
    to: normalizeWhatsAppNumber(process.env.WHATSAPP_TO),
    body: createWhatsAppLeadMessage(lead)
  });
}

function normalizeWhatsAppNumber(value) {
  const text = String(value || "").trim();
  return text.startsWith("whatsapp:") ? text : `whatsapp:${text}`;
}

function createWhatsAppLeadMessage(lead) {
  return [
    "New Dude Web Agency enquiry",
    "",
    `Name: ${lead.name}`,
    `Contact: ${lead.contact}`,
    `Project: ${lead.project}`,
    "",
    `Message: ${lead.message}`,
    "",
    `Time: ${lead.createdAt}`
  ].join("\n");
}

async function sendTelegramMessage(lead) {
  const url = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: process.env.TELEGRAM_CHAT_ID,
      text: createPlainMessage(lead)
    })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Telegram API ${response.status}: ${text.slice(0, 180)}`);
  }
}

async function sendBotWebhook(lead) {
  const response = await fetch(process.env.BOT_WEBHOOK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(process.env.BOT_WEBHOOK_SECRET ? { Authorization: `Bearer ${process.env.BOT_WEBHOOK_SECRET}` } : {})
    },
    body: JSON.stringify({
      source: "dude-web-agency-contact",
      lead
    })
  });

  if (!response.ok) {
    throw new Error(`Webhook ${response.status}`);
  }
}

function createPlainMessage(lead) {
  return [
    "New Dude Web Agency enquiry",
    "",
    `Name: ${lead.name}`,
    `Contact: ${lead.contact}`,
    `Project: ${lead.project}`,
    `Message: ${lead.message}`,
    `Time: ${lead.createdAt}`
  ].join("\n");
}

function createHtmlMessage(lead) {
  return `
    <h2>New Dude Web Agency enquiry</h2>
    <p><strong>Name:</strong> ${escapeHtml(lead.name)}</p>
    <p><strong>Contact:</strong> ${escapeHtml(lead.contact)}</p>
    <p><strong>Project:</strong> ${escapeHtml(lead.project)}</p>
    <p><strong>Message:</strong><br>${escapeHtml(lead.message)}</p>
    <p><strong>Time:</strong> ${escapeHtml(lead.createdAt)}</p>
  `;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
